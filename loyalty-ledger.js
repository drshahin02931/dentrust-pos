'use strict';

const DEFAULT_POINTS_EXPIRY_DAYS = 180; // 6 months default (configurable via store_settings.points_expiry_days)

async function getPointsExpiryDays(dbClient) {
  try {
    const { rows: [row] } = await dbClient.query(
      "SELECT value FROM store_settings WHERE key = 'points_expiry_days' LIMIT 1"
    );
    const parsed = parseInt(row?.value, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 3650) {
      return parsed;
    }
  } catch (_) {}
  return DEFAULT_POINTS_EXPIRY_DAYS;
}

async function syncLedgerFromLegacyIfNeeded(dbClient, customerId) {
  if (!customerId) return;
  const { rows: [{ cnt }] } = await dbClient.query(
    'SELECT COUNT(*)::int AS cnt FROM customer_points_ledger WHERE customer_id = $1',
    [customerId]
  );
  if (cnt > 0) return;

  const { rows: [cust] } = await dbClient.query(
    'SELECT COALESCE(points_balance, 0)::int AS points_balance, points_expires_at FROM customers WHERE id = $1',
    [customerId]
  );
  if (!cust || cust.points_balance <= 0) return;

  const expiryDays = await getPointsExpiryDays(dbClient);
  await dbClient.query(
    `INSERT INTO customer_points_ledger
       (customer_id, points_earned, points_remaining, source, reason, expires_at)
     VALUES ($1, $2, $2, 'legacy_migration', 'ترحيل رصيد النقاط السابق',
             COALESCE($3::timestamptz, NOW() + make_interval(days => $4)))`,
    [customerId, cust.points_balance, cust.points_expires_at || null, expiryDays]
  );
}

async function reconcileCustomerPoints(dbClient, customerId, dentrustDb = null) {
  if (!customerId) {
    return { points_balance: 0, points_expires_at: null, days_left: null, expired: false };
  }

  await syncLedgerFromLegacyIfNeeded(dbClient, customerId);

  // Expire any lots whose individual expires_at has passed
  const { rowCount: expiredCount } = await dbClient.query(
    `UPDATE customer_points_ledger
     SET points_remaining = 0
     WHERE customer_id = $1 AND points_remaining > 0 AND expires_at <= NOW()`,
    [customerId]
  );

  // Sum remaining valid points and find nearest upcoming expiry
  const { rows: [agg] } = await dbClient.query(
    `SELECT COALESCE(SUM(points_remaining), 0)::int AS total_valid,
            MIN(expires_at) AS nearest_expiry
     FROM customer_points_ledger
     WHERE customer_id = $1 AND points_remaining > 0 AND expires_at > NOW()`,
    [customerId]
  );

  const validBalance = parseInt(agg?.total_valid || 0, 10);
  const nearestExpiry = validBalance > 0 && agg?.nearest_expiry ? new Date(agg.nearest_expiry) : null;

  const { rows: [cust] } = await dbClient.query(
    `UPDATE customers
     SET points_balance = $1,
         points_expires_at = $2
     WHERE id = $3
     RETURNING phone`,
    [validBalance, nearestExpiry ? nearestExpiry.toISOString() : null, customerId]
  );

  if (dentrustDb && cust?.phone) {
    dentrustDb
      .query('UPDATE public.customers SET points_balance = $1 WHERE phone = $2', [validBalance, cust.phone.trim()])
      .catch(() => {});
  }

  const daysLeft = nearestExpiry
    ? Math.max(0, Math.ceil((nearestExpiry.getTime() - Date.now()) / 86400000))
    : null;

  return {
    points_balance: validBalance,
    points_expires_at: nearestExpiry ? nearestExpiry.toISOString() : null,
    days_left: daysLeft,
    expired: expiredCount > 0 && validBalance === 0,
  };
}

async function grantCustomerPoints(dbClient, {
  customerId,
  points,
  source = 'order',
  referenceId = null,
  reason = '',
  expiryDaysOverride = null,
  dentrustDb = null,
}) {
  const amt = parseInt(points, 10);
  if (!customerId || !Number.isFinite(amt) || amt <= 0) {
    return reconcileCustomerPoints(dbClient, customerId, dentrustDb);
  }

  await syncLedgerFromLegacyIfNeeded(dbClient, customerId);
  const expiryDays = expiryDaysOverride && expiryDaysOverride > 0
    ? parseInt(expiryDaysOverride, 10)
    : await getPointsExpiryDays(dbClient);

  await dbClient.query(
    `INSERT INTO customer_points_ledger
       (customer_id, points_earned, points_remaining, source, reference_id, reason, expires_at)
     VALUES ($1, $2, $2, $3, $4, $5, NOW() + make_interval(days => $6))`,
    [customerId, amt, String(source || 'order'), referenceId ? String(referenceId) : null, String(reason || ''), expiryDays]
  );

  return reconcileCustomerPoints(dbClient, customerId, dentrustDb);
}

async function deductCustomerPointsFifo(dbClient, {
  customerId,
  points,
  dentrustDb = null,
  allowPartial = false,
}) {
  const amt = parseInt(points, 10);
  if (!customerId || !Number.isFinite(amt) || amt <= 0) {
    const state = await reconcileCustomerPoints(dbClient, customerId, dentrustDb);
    return { ok: true, deducted: 0, ...state };
  }

  const beforeState = await reconcileCustomerPoints(dbClient, customerId, null);
  if (!allowPartial && beforeState.points_balance < amt) {
    return {
      ok: false,
      deducted: 0,
      points_balance: beforeState.points_balance,
      points_expires_at: beforeState.points_expires_at,
      days_left: beforeState.days_left,
      expired: beforeState.expired,
    };
  }

  const { rows: lots } = await dbClient.query(
    `SELECT id, points_remaining
     FROM customer_points_ledger
     WHERE customer_id = $1 AND points_remaining > 0 AND expires_at > NOW()
     ORDER BY expires_at ASC, id ASC
     FOR UPDATE`,
    [customerId]
  );

  let remainingToDeduct = Math.min(amt, beforeState.points_balance);
  let totalDeducted = 0;

  for (const lot of lots) {
    if (remainingToDeduct <= 0) break;
    const take = Math.min(parseInt(lot.points_remaining, 10), remainingToDeduct);
    if (take > 0) {
      await dbClient.query(
        'UPDATE customer_points_ledger SET points_remaining = points_remaining - $1 WHERE id = $2',
        [take, lot.id]
      );
      remainingToDeduct -= take;
      totalDeducted += take;
    }
  }

  const afterState = await reconcileCustomerPoints(dbClient, customerId, dentrustDb);
  return { ok: true, deducted: totalDeducted, ...afterState };
}

module.exports = {
  DEFAULT_POINTS_EXPIRY_DAYS,
  getPointsExpiryDays,
  syncLedgerFromLegacyIfNeeded,
  reconcileCustomerPoints,
  grantCustomerPoints,
  deductCustomerPointsFifo,
};
