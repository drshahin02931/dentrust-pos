'use strict';

const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;

let _installmentTablesPromise = null;
async function ensureInstallmentTables(posDb) {
  if (_installmentTablesPromise) return _installmentTablesPromise;
  _installmentTablesPromise = (async () => {
    await posDb.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_limit NUMERIC DEFAULT 0`).catch(() => {});
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS installment_plans (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
        plan_type TEXT NOT NULL DEFAULT 'sale',
        principal_amount NUMERIC NOT NULL DEFAULT 0,
        down_payment NUMERIC NOT NULL DEFAULT 0,
        fee_amount NUMERIC NOT NULL DEFAULT 0,
        financed_amount NUMERIC NOT NULL DEFAULT 0,
        installment_count INTEGER NOT NULL DEFAULT 1,
        frequency TEXT NOT NULL DEFAULT 'monthly',
        status TEXT NOT NULL DEFAULT 'active',
        notes TEXT DEFAULT '',
        created_by TEXT DEFAULT 'النظام',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS installment_items (
        id SERIAL PRIMARY KEY,
        plan_id INTEGER NOT NULL REFERENCES installment_plans(id) ON DELETE CASCADE,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
        installment_number INTEGER NOT NULL DEFAULT 1,
        amount NUMERIC NOT NULL,
        paid_amount NUMERIC NOT NULL DEFAULT 0,
        due_date DATE NOT NULL,
        original_due_date DATE,
        paid_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'pending',
        reschedule_count INTEGER NOT NULL DEFAULT 0,
        reschedule_reason TEXT DEFAULT '',
        wallet_code TEXT,
        notes TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_inst_items_cust_status ON installment_items (customer_id, status)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_inst_items_due_status ON installment_items (due_date, status)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_inst_items_sale ON installment_items (sale_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_inst_plans_sale ON installment_plans (sale_id)`).catch(() => {});
  })().catch((err) => {
    _installmentTablesPromise = null;
    console.error('[Installment Tables Init Error]:', err.message);
  });
  return _installmentTablesPromise;
}

function addIntervalToDate(baseDateStr, stepIndex, frequency) {
  const base = baseDateStr ? new Date(baseDateStr + 'T00:00:00') : new Date();
  if (Number.isNaN(base.getTime())) return new Date().toISOString().slice(0, 10);
  const d = new Date(base.getTime());
  if (frequency === 'weekly') {
    d.setDate(d.getDate() + stepIndex * 7);
  } else if (frequency === 'biweekly') {
    d.setDate(d.getDate() + stepIndex * 14);
  } else {
    d.setMonth(d.getMonth() + stepIndex);
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function buildInstallmentScheduleItems({ financedAmount, count, frequency = 'monthly', firstDueDate, customItems = null }) {
  const financed = r2(financedAmount);
  if (financed <= 0) return [];
  if (Array.isArray(customItems) && customItems.length > 0) {
    return customItems
      .map((it, idx) => ({
        installment_number: idx + 1,
        amount: r2(it.amount),
        due_date: String(it.due_date || '').slice(0, 10) || addIntervalToDate(firstDueDate, idx, frequency),
      }))
      .filter((it) => it.amount > 0);
  }
  const n = Math.max(1, Math.min(60, parseInt(count || 1, 10)));
  const baseAmt = Math.floor((financed / n) * 100) / 100;
  const items = [];
  let acc = 0;
  const start = firstDueDate || addIntervalToDate(new Date().toISOString().slice(0, 10), 1, frequency);
  for (let i = 0; i < n; i++) {
    const amt = i === n - 1 ? r2(financed - acc) : r2(baseAmt);
    acc = r2(acc + amt);
    items.push({
      installment_number: i + 1,
      amount: amt,
      due_date: addIntervalToDate(start, i, frequency),
    });
  }
  return items;
}

async function createInstallmentPlanTx(dbClient, {
  customerId,
  saleId = null,
  planType = 'sale',
  principalAmount = 0,
  downPayment = 0,
  feeAmount = 0,
  frequency = 'monthly',
  count = 1,
  firstDueDate = null,
  customItems = null,
  notes = '',
  createdBy = 'النظام',
}) {
  const principal = r2(principalAmount);
  const down = r2(downPayment);
  const fee = r2(feeAmount);
  const financed = r2(Math.max(0, principal + fee - down));
  if (financed <= 0) return null;

  const schedule = buildInstallmentScheduleItems({
    financedAmount: financed,
    count,
    frequency,
    firstDueDate,
    customItems,
  });
  if (!schedule.length) return null;

  const { rows: [plan] } = await dbClient.query(
    `INSERT INTO installment_plans
       (customer_id, sale_id, plan_type, principal_amount, down_payment, fee_amount, financed_amount, installment_count, frequency, status, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11)
     RETURNING *`,
    [customerId, saleId || null, planType, principal, down, fee, financed, schedule.length, frequency || 'monthly', String(notes || '').trim(), createdBy || 'النظام']
  );

  const insertedItems = [];
  for (const it of schedule) {
    const { rows: [row] } = await dbClient.query(
      `INSERT INTO installment_items
         (plan_id, customer_id, sale_id, installment_number, amount, paid_amount, due_date, original_due_date, status)
       VALUES ($1,$2,$3,$4,$5,0,$6,$6,'pending')
       RETURNING *`,
      [plan.id, customerId, saleId || null, it.installment_number, it.amount, it.due_date]
    );
    insertedItems.push(row);
  }
  return { plan, items: insertedItems };
}

async function computeDeferredProfitSummary(db, customerId = null) {
  try {
    const params = [];
    let custFilter = '';
    if (customerId != null) {
      params.push(parseInt(customerId, 10));
      custFilter = `AND s.customer_id = $1`;
    }
    // Walk credit/split/installment invoices NEWEST-FIRST per customer and cap total unpaid
    // strictly at customers.total_debt (since FIFO payments settle oldest invoices first,
    // any remaining real debt ALWAYS lives on the newest invoices — preventing legacy
    // unpaid-flag invoices from inflating deferred profit!).
    const { rows } = await db.query(
      `SELECT
         s.id,
         s.customer_id,
         COALESCE(c.total_debt, 0) AS cust_total_debt,
         s.total_amount,
         COALESCE(s.delivery_amount, 0) AS delivery_amount,
         COALESCE(s.discount_amount, 0) AS discount_amount,
         s.payment_method,
         s.payment_split,
         COALESCE(s.amount_received, 0) AS amount_received,
         COALESCE(s.paid_amount, 0) AS paid_amount,
         COALESCE(prof.items_profit, 0) AS items_profit,
         COALESCE(ret.total_refund, 0) AS refunded
       FROM sales s
       JOIN customers c ON c.id = s.customer_id
       LEFT JOIN (
         SELECT si.sale_id,
                SUM(
                  GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0))
                  * (si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0))
                ) AS items_profit
         FROM sale_items si
         LEFT JOIN (SELECT sale_item_id, SUM(quantity) AS ret_qty FROM return_items GROUP BY sale_item_id) ri ON ri.sale_item_id = si.id
         LEFT JOIN products p ON p.id = si.product_id
         GROUP BY si.sale_id
       ) prof ON prof.sale_id = s.id
       LEFT JOIN (
         SELECT sale_id, SUM(total_refund) AS total_refund FROM returns GROUP BY sale_id
       ) ret ON ret.sale_id = s.id
       WHERE s.customer_id IS NOT NULL
         AND COALESCE(c.total_debt, 0) > 0.01
         AND s.payment_method IN ('credit', 'split', 'installment')
         ${custFilter}
       ORDER BY s.customer_id ASC, s.date DESC, s.id DESC`,
      params
    );

    const remCapByCust = {};
    const byCustomer = {};
    let totalDeferredProfit = 0;

    for (const s of rows) {
      const cid = parseInt(s.customer_id, 10);
      if (remCapByCust[cid] === undefined) {
        remCapByCust[cid] = Math.max(0, parseFloat(s.cust_total_debt || 0));
      }
      if (remCapByCust[cid] <= 0.01) continue;

      let origDebt = 0;
      if (s.payment_method === 'split') {
        try { origDebt = parseFloat(JSON.parse(s.payment_split || '{}').credit || 0); } catch (_) {}
      } else {
        origDebt = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(s.amount_received || 0));
      }
      const invNetDebt = Math.max(0, origDebt - parseFloat(s.refunded || 0));
      if (invNetDebt <= 0.01) continue;

      // Portion of the customer's actual current debt that belongs to this invoice
      const unpaidOnThisInv = Math.min(invNetDebt, remCapByCust[cid]);
      remCapByCust[cid] = r2(remCapByCust[cid] - unpaidOnThisInv);

      const netTotal = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(s.refunded || 0));
      const netProfit = parseFloat(s.items_profit || 0) - parseFloat(s.discount_amount || 0);
      const ratio = netTotal > 0 ? Math.max(-1, Math.min(1, netProfit / netTotal)) : 0;
      const deferred = unpaidOnThisInv * ratio;

      if (Math.abs(deferred) > 0.001) {
        byCustomer[cid] = r2((byCustomer[cid] || 0) + deferred);
        totalDeferredProfit += deferred;
      }
    }

    return {
      byCustomer,
      totalDeferredProfit: r2(totalDeferredProfit),
    };
  } catch (err) {
    console.error('[computeDeferredProfitSummary Error]:', err.message);
    return { byCustomer: {}, totalDeferredProfit: 0 };
  }
}

async function computeScheduledDebtSummary(db, customerId = null) {
  try {
    await ensureInstallmentTables(db);
    const params = [];
    let custFilter = '';
    if (customerId != null) {
      params.push(parseInt(customerId, 10));
      custFilter = `AND customer_id = $1`;
    }
    const { rows } = await db.query(
      `SELECT
         customer_id,
         COALESCE(SUM(CASE WHEN status IN ('pending','partial') THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS scheduled_debt,
         COUNT(*) FILTER (WHERE status IN ('pending','partial')) AS active_count,
         COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date < CURRENT_DATE) AS overdue_count,
         COALESCE(SUM(CASE WHEN status IN ('pending','partial') AND due_date < CURRENT_DATE THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS overdue_amount,
         COALESCE(SUM(reschedule_count), 0) AS reschedule_total,
         MIN(due_date) FILTER (WHERE status IN ('pending','partial')) AS next_due_date
       FROM installment_items
       WHERE status != 'cancelled' ${custFilter}
       GROUP BY customer_id`,
      params
    );
    const byCustomer = {};
    let totalScheduledDebt = 0;
    for (const r of rows) {
      const cid = parseInt(r.customer_id, 10);
      const sd = r2(r.scheduled_debt);
      byCustomer[cid] = {
        scheduled_debt: sd,
        active_count: parseInt(r.active_count || 0, 10),
        overdue_count: parseInt(r.overdue_count || 0, 10),
        overdue_amount: r2(r.overdue_amount),
        reschedule_total: parseInt(r.reschedule_total || 0, 10),
        next_due_date: r.next_due_date ? String(r.next_due_date).slice(0, 10) : null,
      };
      totalScheduledDebt += sd;
    }
    return { byCustomer, totalScheduledDebt: r2(totalScheduledDebt) };
  } catch (err) {
    console.error('[computeScheduledDebtSummary Error]:', err.message);
    return { byCustomer: {}, totalScheduledDebt: 0 };
  }
}

async function allocateFifoOpenSales(dbClient, {
  customerId,
  settledAmount,
  prevTotalDebt = null,
  computeSaleProfitRatio,
  safeUpdateSaleCreditStatus,
}) {
  let remToAllocate = r2(settledAmount);
  if (remToAllocate <= 0 || !customerId) return 0;

  const { rows: allCreditSales } = await dbClient.query(
    `SELECT
       s.id,
       s.total_amount,
       s.amount_received,
       s.payment_method,
       s.payment_split,
       COALESCE(s.paid_amount, 0) AS paid_amount,
       s.credit_paid,
       COALESCE(ret.total_refund, 0) AS refunded
     FROM sales s
     LEFT JOIN (
       SELECT sale_id, SUM(total_refund) AS total_refund FROM returns GROUP BY sale_id
     ) ret ON ret.sale_id = s.id
     WHERE s.customer_id = $1
       AND s.payment_method IN ('credit', 'split', 'installment')
     ORDER BY s.date DESC, s.id DESC`,
    [customerId]
  );

  // Identify only the truly open invoices that make up the customer's current total_debt
  // (walking newest-first prevents legacy already-paid invoices with credit_paid=0 from hijacking FIFO)
  const trulyOpen = [];
  const cap = prevTotalDebt != null ? Math.max(0, parseFloat(prevTotalDebt || 0)) : null;

  if (cap !== null && cap > 0.01) {
    let remCap = cap;
    for (const sale of allCreditSales) {
      if (remCap <= 0.01) break;
      let origDebt = 0;
      if (sale.payment_method === 'split') {
        try { origDebt = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0); } catch (_) {}
      } else {
        origDebt = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(sale.amount_received || 0));
      }
      const netOrigDebt = Math.max(0, origDebt - parseFloat(sale.refunded || 0));
      if (netOrigDebt <= 0.01) continue;
      const unpaidOnThisInv = Math.min(netOrigDebt, remCap);
      remCap = r2(remCap - unpaidOnThisInv);
      trulyOpen.push({ ...sale, netOrigDebt, unpaidOnThisInv });
    }
    // Reverse to allocate oldest-first (FIFO) among the truly open invoices
    trulyOpen.reverse();
  } else if (cap === null) {
    // Fallback when prevTotalDebt is not supplied: filter unpaid flag oldest-first
    const ascending = [...allCreditSales].reverse();
    for (const sale of ascending) {
      const cpStr = String(sale.credit_paid || '');
      if (cpStr === 'true' || cpStr === '1') continue;
      let origDebt = 0;
      if (sale.payment_method === 'split') {
        try { origDebt = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0); } catch (_) {}
      } else {
        origDebt = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(sale.amount_received || 0));
      }
      const netOrigDebt = Math.max(0, origDebt - parseFloat(sale.refunded || 0));
      const currentPaid = parseFloat(sale.paid_amount || 0);
      const unpaidOnThisInv = Math.max(0, netOrigDebt - currentPaid);
      if (unpaidOnThisInv > 0.01) {
        trulyOpen.push({ ...sale, netOrigDebt, unpaidOnThisInv });
      }
    }
  }

  let totalRealizedProfit = 0;
  for (const sale of trulyOpen) {
    if (remToAllocate <= 0.001) break;
    const payThis = Math.min(sale.unpaidOnThisInv, remToAllocate);
    const alreadyPaidBefore = r2(Math.max(0, sale.netOrigDebt - sale.unpaidOnThisInv));
    const newPaid = r2(alreadyPaidBefore + payThis);
    const isFullyPaid = newPaid >= sale.netOrigDebt - 0.01;
    await safeUpdateSaleCreditStatus(dbClient, sale.id, newPaid, isFullyPaid);
    const ratio = await computeSaleProfitRatio(dbClient, sale.id);
    totalRealizedProfit += payThis * ratio;
    remToAllocate = r2(remToAllocate - payThis);
  }
  return r2(totalRealizedProfit);
}

async function syncInstallmentsOnReturn(dbClient, { saleId, refundAmount }) {
  const ref = r2(refundAmount);
  if (!saleId || ref <= 0) return;
  try {
    await ensureInstallmentTables(dbClient);
    const { rows: items } = await dbClient.query(
      `SELECT * FROM installment_items
       WHERE sale_id = $1 AND status IN ('pending', 'partial')
       ORDER BY installment_number DESC, id DESC`,
      [saleId]
    );
    if (!items.length) return;

    let rem = ref;
    const touchedPlans = new Set();
    for (const it of items) {
      if (rem <= 0.001) break;
      touchedPlans.add(it.plan_id);
      const unpaid = r2(Math.max(0, parseFloat(it.amount) - parseFloat(it.paid_amount || 0)));
      if (unpaid <= 0) continue;
      const deduct = Math.min(unpaid, rem);
      const newAmount = r2(parseFloat(it.amount) - deduct);
      const paidAmt = r2(it.paid_amount || 0);
      if (newAmount <= 0.01 && paidAmt <= 0.01) {
        await dbClient.query(
          `UPDATE installment_items SET amount = 0, status = 'cancelled', notes = TRIM(CONCAT(COALESCE(notes,''), ' [مرتجع فاتورة]')) WHERE id = $1`,
          [it.id]
        );
      } else if (newAmount <= paidAmt + 0.01) {
        await dbClient.query(
          `UPDATE installment_items SET amount = $1, status = 'paid', paid_at = COALESCE(paid_at, NOW()), notes = TRIM(CONCAT(COALESCE(notes,''), ' [تعديل مرتجع]')) WHERE id = $2`,
          [paidAmt, it.id]
        );
      } else {
        await dbClient.query(
          `UPDATE installment_items SET amount = $1, notes = TRIM(CONCAT(COALESCE(notes,''), ' [خصم مرتجع ', $2::text, ' ج]')) WHERE id = $3`,
          [newAmount, deduct, it.id]
        );
      }
      rem = r2(rem - deduct);
    }

    for (const planId of touchedPlans) {
      const { rows: [left] } = await dbClient.query(
        `SELECT COUNT(*) AS cnt FROM installment_items WHERE plan_id = $1 AND status IN ('pending', 'partial')`,
        [planId]
      );
      if (parseInt(left?.cnt || 0, 10) === 0) {
        await dbClient.query(`UPDATE installment_plans SET status = 'completed' WHERE id = $1`, [planId]);
      }
    }
  } catch (err) {
    console.warn('[syncInstallmentsOnReturn Warning]:', err.message);
  }
}

async function syncInstallmentsOnDebtPayment(dbClient, { customerId, totalSettled, prevTotalDebt, walletCode = 'cashier_drawer' }) {
  const settled = r2(totalSettled);
  if (!customerId || settled <= 0.001) return { applied: 0, settledNumbers: [] };
  try {
    await ensureInstallmentTables(dbClient);
    const { rows: openItems } = await dbClient.query(
      `SELECT * FROM installment_items
       WHERE customer_id = $1 AND status IN ('pending', 'partial')
       ORDER BY due_date ASC, installment_number ASC, id ASC`,
      [customerId]
    );
    if (!openItems.length) return { applied: 0, settledNumbers: [] };

    const scheduledBefore = r2(openItems.reduce((s, it) => s + Math.max(0, parseFloat(it.amount) - parseFloat(it.paid_amount || 0)), 0));
    const openDebtBefore = r2(Math.max(0, parseFloat(prevTotalDebt || 0) - scheduledBefore));
    let rem = r2(Math.max(0, settled - openDebtBefore));
    if (rem <= 0.001) return { applied: 0, settledNumbers: [] };

    const appliedTotal = rem;
    const settledNumbers = [];
    const touchedPlans = new Set();

    for (const it of openItems) {
      if (rem <= 0.001) break;
      const itemRem = r2(Math.max(0, parseFloat(it.amount) - parseFloat(it.paid_amount || 0)));
      if (itemRem <= 0.001) continue;
      const take = Math.min(itemRem, rem);
      const newPaid = r2(parseFloat(it.paid_amount || 0) + take);
      const isPaid = newPaid >= parseFloat(it.amount) - 0.01;
      await dbClient.query(
        `UPDATE installment_items
         SET paid_amount = $1,
             status = $2,
             paid_at = CASE WHEN $2 = 'paid' THEN NOW() ELSE paid_at END,
             wallet_code = COALESCE($3, wallet_code)
         WHERE id = $4`,
        [newPaid, isPaid ? 'paid' : 'partial', walletCode, it.id]
      );
      settledNumbers.push(`#${it.installment_number}`);
      touchedPlans.add(it.plan_id);
      rem = r2(rem - take);
    }

    for (const pid of touchedPlans) {
      const { rows: [chk] } = await dbClient.query(
        `SELECT COUNT(*) AS cnt FROM installment_items WHERE plan_id = $1 AND status IN ('pending', 'partial')`,
        [pid]
      );
      if (parseInt(chk?.cnt || 0, 10) === 0) {
        await dbClient.query(`UPDATE installment_plans SET status = 'completed' WHERE id = $1`, [pid]);
      }
    }

    return { applied: r2(appliedTotal - rem), settledNumbers };
  } catch (err) {
    console.warn('[syncInstallmentsOnDebtPayment Warning]:', err.message);
    return { applied: 0, settledNumbers: [] };
  }
}

async function syncInstallmentsOnSaleDelete(dbClient, { saleId }) {
  if (!saleId) return;
  try {
    await ensureInstallmentTables(dbClient);
    await dbClient.query(
      `UPDATE installment_items SET status = 'cancelled', notes = TRIM(CONCAT(COALESCE(notes,''), ' [حذف فاتورة]')) WHERE sale_id = $1 AND status IN ('pending', 'partial')`,
      [saleId]
    );
    await dbClient.query(
      `UPDATE installment_plans SET status = 'cancelled' WHERE sale_id = $1 AND status = 'active'`,
      [saleId]
    );
  } catch (err) {
    console.warn('[syncInstallmentsOnSaleDelete Warning]:', err.message);
  }
}

function registerInstallmentRoutes(app, {
  posDb,
  BASE,
  isMgr,
  hasPerm,
  renderPage,
  ensureTreasuryTables,
  recordTreasuryTx,
  normalizeWalletCode,
  computeSaleProfitRatio,
  safeUpdateSaleCreditStatus,
  safeInsertCustomerPayment,
  clearManualDebtsIfZero,
}) {
  const canViewInstallments = (req) => isMgr(req) || hasPerm(req, 'installments') || hasPerm(req, 'installments_manage') || hasPerm(req, 'customers');
  const canManageInstallments = (req) => isMgr(req) || hasPerm(req, 'installments_manage');
  const canEditCreditLimit = (req) => isMgr(req) || hasPerm(req, 'credit_limit_edit');

  // ── Page Route ──────────────────────────────────────────────────────────────
  app.get([`${BASE}/installments`, '/installments'], (req, res) => {
    if (!canViewInstallments(req)) return res.redirect(`${BASE}/`);
    renderPage(req, res, 'installments', {
      canManageInstallments: canManageInstallments(req),
      canEditCreditLimit: canEditCreditLimit(req),
    });
  });

  // ── Lightweight Sidebar Badge Count ─────────────────────────────────────────
  app.get(`${BASE}/api/installments/badge`, async (req, res) => {
    try {
      await ensureInstallmentTables(posDb);
      const { rows: [r] } = await posDb.query(`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date < CURRENT_DATE) AS overdue,
          COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date = CURRENT_DATE) AS today
        FROM installment_items
      `);
      const overdue = parseInt(r?.overdue || 0, 10);
      const today = parseInt(r?.today || 0, 10);
      res.json({ overdue, today, total: overdue + today });
    } catch (err) {
      res.json({ overdue: 0, today: 0, total: 0 });
    }
  });

  // ── Dashboard List & KPIs ───────────────────────────────────────────────────
  app.get(`${BASE}/api/installments/dashboard`, async (req, res) => {
    if (!canViewInstallments(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureInstallmentTables(posDb);
      const filter = String(req.query.filter || 'all');
      const q = String(req.query.q || '').trim().toLowerCase();

      const { rows: [kpi] } = await posDb.query(`
        SELECT
          COALESCE(SUM(CASE WHEN status IN ('pending','partial') AND due_date = CURRENT_DATE THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS due_today_amount,
          COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date = CURRENT_DATE) AS due_today_count,
          COALESCE(SUM(CASE WHEN status IN ('pending','partial') AND due_date < CURRENT_DATE THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS overdue_amount,
          COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date < CURRENT_DATE) AS overdue_count,
          COALESCE(SUM(CASE WHEN status IN ('pending','partial') AND due_date > CURRENT_DATE AND due_date <= CURRENT_DATE + INTERVAL '2 days' THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS due_48h_amount,
          COUNT(*) FILTER (WHERE status IN ('pending','partial') AND due_date > CURRENT_DATE AND due_date <= CURRENT_DATE + INTERVAL '2 days') AS due_48h_count,
          COALESCE(SUM(CASE WHEN status IN ('pending','partial') THEN GREATEST(0, amount - paid_amount) ELSE 0 END), 0) AS total_remaining_amount,
          COUNT(*) FILTER (WHERE status IN ('pending','partial')) AS total_active_count
        FROM installment_items
      `);

      let where = `ii.status != 'cancelled'`;
      if (filter === 'overdue') {
        where += ` AND ii.status IN ('pending','partial') AND ii.due_date < CURRENT_DATE`;
      } else if (filter === 'today') {
        where += ` AND ii.status IN ('pending','partial') AND ii.due_date = CURRENT_DATE`;
      } else if (filter === 'upcoming48') {
        where += ` AND ii.status IN ('pending','partial') AND ii.due_date >= CURRENT_DATE AND ii.due_date <= CURRENT_DATE + INTERVAL '2 days'`;
      } else if (filter === 'paid') {
        where += ` AND ii.status = 'paid'`;
      } else if (filter === 'active') {
        where += ` AND ii.status IN ('pending','partial')`;
      }

      const params = [];
      if (q) {
        params.push(`%${q}%`);
        where += ` AND (LOWER(c.name) LIKE $1 OR LOWER(COALESCE(c.phone,'')) LIKE $1)`;
      }

      const { rows: items } = await posDb.query(
        `SELECT
           ii.*,
           TO_CHAR(ii.due_date, 'YYYY-MM-DD') AS due_date_str,
           TO_CHAR(ii.original_due_date, 'YYYY-MM-DD') AS original_due_date_str,
           c.name AS customer_name,
           c.phone AS customer_phone,
           COALESCE(c.total_debt, 0) AS customer_total_debt,
           COALESCE(c.credit_limit, 0) AS customer_credit_limit,
           ip.plan_type,
           ip.installment_count,
           ip.financed_amount,
           ip.frequency,
           (SELECT COALESCE(SUM(reschedule_count), 0) FROM installment_items WHERE customer_id = ii.customer_id) AS customer_reschedule_total
         FROM installment_items ii
         JOIN installment_plans ip ON ip.id = ii.plan_id
         JOIN customers c ON c.id = ii.customer_id
         WHERE ${where}
         ORDER BY
           CASE WHEN ii.status IN ('pending','partial') AND ii.due_date < CURRENT_DATE THEN 0
                WHEN ii.status IN ('pending','partial') AND ii.due_date = CURRENT_DATE THEN 1
                WHEN ii.status IN ('pending','partial') THEN 2
                ELSE 3 END,
           ii.due_date ASC,
           ii.installment_number ASC
         LIMIT 300`,
        params
      );

      res.json({
        kpis: {
          due_today_amount: r2(kpi?.due_today_amount),
          due_today_count: parseInt(kpi?.due_today_count || 0, 10),
          overdue_amount: r2(kpi?.overdue_amount),
          overdue_count: parseInt(kpi?.overdue_count || 0, 10),
          due_48h_amount: r2(kpi?.due_48h_amount),
          due_48h_count: parseInt(kpi?.due_48h_count || 0, 10),
          total_remaining_amount: r2(kpi?.total_remaining_amount),
          total_active_count: parseInt(kpi?.total_active_count || 0, 10),
        },
        items,
      });
    } catch (err) {
      console.error('[GET /api/installments/dashboard Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // ── Customer Installments Overview ──────────────────────────────────────────
  app.get(`${BASE}/api/customers/:cid/installments`, async (req, res) => {
    if (!canViewInstallments(req)) return res.status(403).json({ error: 'غير مصرح' });
    const cid = parseInt(req.params.cid, 10);
    try {
      await ensureInstallmentTables(posDb);
      const { rows: [cust] } = await posDb.query(
        'SELECT id, name, phone, COALESCE(total_debt, 0) AS total_debt, COALESCE(credit_limit, 0) AS credit_limit FROM customers WHERE id = $1',
        [cid]
      );
      if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });

      const { rows: plans } = await posDb.query(
        `SELECT ip.*,
                (SELECT COALESCE(SUM(GREATEST(0, amount - paid_amount)), 0) FROM installment_items WHERE plan_id = ip.id AND status IN ('pending','partial')) AS remaining_amount,
                (SELECT COUNT(*) FROM installment_items WHERE plan_id = ip.id AND status = 'paid') AS paid_count
         FROM installment_plans ip
         WHERE ip.customer_id = $1 AND ip.status != 'cancelled'
         ORDER BY ip.created_at DESC`,
        [cid]
      );

      const { rows: items } = await posDb.query(
        `SELECT ii.*,
                TO_CHAR(ii.due_date, 'YYYY-MM-DD') AS due_date_str,
                TO_CHAR(ii.original_due_date, 'YYYY-MM-DD') AS original_due_date_str,
                ip.plan_type,
                ip.installment_count
         FROM installment_items ii
         JOIN installment_plans ip ON ip.id = ii.plan_id
         WHERE ii.customer_id = $1 AND ii.status != 'cancelled'
         ORDER BY
           CASE WHEN ii.status IN ('pending','partial') THEN 0 ELSE 1 END,
           ii.due_date ASC,
           ii.installment_number ASC`,
        [cid]
      );

      const schedSum = await computeScheduledDebtSummary(posDb, cid);
      const defSum = await computeDeferredProfitSummary(posDb, cid);
      const schedInfo = schedSum.byCustomer[cid] || { scheduled_debt: 0, active_count: 0, overdue_count: 0, overdue_amount: 0, reschedule_total: 0, next_due_date: null };
      const totalDebt = r2(cust.total_debt);
      const scheduledDebt = r2(Math.min(totalDebt, schedInfo.scheduled_debt));
      const openDebt = r2(Math.max(0, totalDebt - scheduledDebt));

      res.json({
        customer: cust,
        summary: {
          total_debt: totalDebt,
          scheduled_debt: scheduledDebt,
          open_debt: openDebt,
          deferred_profit: r2(defSum.byCustomer[cid] || 0),
          credit_limit: r2(cust.credit_limit),
          overdue_count: schedInfo.overdue_count,
          overdue_amount: schedInfo.overdue_amount,
          reschedule_total: schedInfo.reschedule_total,
          next_due_date: schedInfo.next_due_date,
        },
        plans,
        items,
      });
    } catch (err) {
      console.error('[GET /api/customers/:cid/installments Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // ── Update Customer Credit Limit ────────────────────────────────────────────
  app.put(`${BASE}/api/customers/:cid/credit-limit`, async (req, res) => {
    if (!canEditCreditLimit(req)) return res.status(403).json({ error: 'ليس لديك صلاحية تعديل الحد الائتماني' });
    const cid = parseInt(req.params.cid, 10);
    const limit = r2(Math.max(0, parseFloat(req.body?.credit_limit || 0)));
    try {
      await ensureInstallmentTables(posDb);
      const { rows: [cust] } = await posDb.query(
        'UPDATE customers SET credit_limit = $1 WHERE id = $2 RETURNING id, name, credit_limit, total_debt',
        [limit, cid]
      );
      if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'credit_limit_update', $3, '', $4)`,
        [cid, cust.name || '', `تعديل الحد الائتماني إلى ${limit} ج`, req.session?.username || 'المدير']
      ).catch(() => {});
      res.json({ ok: true, customer: cust });
    } catch (err) {
      console.error('[PUT /api/customers/:cid/credit-limit Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // ── Schedule Open Debt into Installments (No Fake Sale Invoice) ─────────────
  app.post(`${BASE}/api/customers/:cid/schedule-debt`, async (req, res) => {
    if (!canManageInstallments(req)) return res.status(403).json({ error: 'ليس لديك صلاحية جدولة الآجل' });
    const cid = parseInt(req.params.cid, 10);
    const d = req.body || {};
    const client = await posDb.connect();
    try {
      await ensureInstallmentTables(posDb);
      await client.query('BEGIN');

      const { rows: [cust] } = await client.query(
        'SELECT id, name, phone, COALESCE(total_debt, 0) AS total_debt FROM customers WHERE id = $1 FOR UPDATE',
        [cid]
      );
      if (!cust) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'العميل غير موجود' }); }

      const schedSum = await computeScheduledDebtSummary(client, cid);
      const alreadyScheduled = r2(schedSum.byCustomer[cid]?.scheduled_debt || 0);
      const maxOpenDebt = r2(Math.max(0, parseFloat(cust.total_debt || 0) - alreadyScheduled));

      const principal = r2(Math.min(maxOpenDebt, Math.max(0, parseFloat(d.amount || maxOpenDebt))));
      if (principal <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'لا يوجد آجل مفتوح (غير مجدول) قابل للجدولة لهذا الدكتور' });
      }

      const downPayment = r2(Math.min(principal, Math.max(0, parseFloat(d.down_payment || 0))));
      const feeAmount = r2(Math.max(0, parseFloat(d.fee_amount || 0)));
      const financed = r2(principal + feeAmount - downPayment);
      if (financed <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'المبلغ المتبقي بعد المقدم يجب أن يكون أكبر من صفر' });
      }

      const wallet = normalizeWalletCode(d.wallet_code || 'cashier_drawer');
      let downRealizedProfit = 0;

      // If doctor paid a down payment now during debt scheduling
      if (downPayment > 0) {
        await client.query(
          'UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id = $2',
          [downPayment, cid]
        );
        downRealizedProfit = await allocateFifoOpenSales(client, {
          customerId: cid,
          settledAmount: downPayment,
          prevTotalDebt: parseFloat(cust.total_debt || 0),
          computeSaleProfitRatio,
          safeUpdateSaleCreditStatus,
        });
        const cashAmt = (wallet === 'cashier_drawer' || wallet === 'main_safe') ? downPayment : 0;
        const instaAmt = wallet === 'instapay' ? downPayment : 0;
        const vodaAmt = wallet === 'vodafone_cash' ? downPayment : 0;
        await safeInsertCustomerPayment(
          client, cid, downPayment, cashAmt, instaAmt,
          `مقدم جدولة آجل${d.notes ? ' — ' + d.notes : ''}`,
          vodaAmt, 0, downRealizedProfit, 0
        );
        await ensureTreasuryTables(posDb);
        await recordTreasuryTx(client, {
          txType: 'credit_payment',
          toWallet: wallet,
          amount: downPayment,
          title: `مقدم جدولة آجل — د. ${cust.name}`,
          notes: d.notes || null,
          referenceType: 'customer',
          referenceId: cid,
          userName: req.session?.username || 'الكاشير',
        });
      }

      // If an installment fee was added on top of scheduled debt, reflect it in customer total_debt
      if (feeAmount > 0) {
        await client.query(
          'UPDATE customers SET total_debt = COALESCE(total_debt, 0) + $1 WHERE id = $2',
          [feeAmount, cid]
        );
      }

      const created = await createInstallmentPlanTx(client, {
        customerId: cid,
        saleId: null,
        planType: 'debt_schedule',
        principalAmount: principal,
        downPayment,
        feeAmount,
        frequency: d.frequency || 'monthly',
        count: parseInt(d.count || 3, 10),
        firstDueDate: d.first_due_date || null,
        customItems: Array.isArray(d.custom_items) ? d.custom_items : null,
        notes: d.notes || 'جدولة رصيد آجل سابق',
        createdBy: req.session?.username || 'المدير',
      });

      await client.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'schedule_debt', $3, '', $4)`,
        [cid, cust.name || '', `جدولة آجل بقيمة ${principal} ج (مقدم ${downPayment} ج — متبقي ${financed} ج على ${created.items.length} قسط)`, req.session?.username || 'المدير']
      ).catch(() => {});

      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        plan: created.plan,
        items: created.items,
        down_realized_profit: downRealizedProfit,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[POST /api/customers/:cid/schedule-debt Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي في جدولة الآجل' });
    } finally {
      client.release();
    }
  });

  // ── Collect a Single Installment (Full or Partial) ──────────────────────────
  app.post(`${BASE}/api/installments/:itemId/collect`, async (req, res) => {
    if (!canViewInstallments(req)) return res.status(403).json({ error: 'ليس لديك صلاحية تحصيل الأقساط' });
    const itemId = parseInt(req.params.itemId, 10);
    const d = req.body || {};
    const wallet = normalizeWalletCode(d.wallet_code || 'cashier_drawer');
    const note = String(d.note || '').trim();
    const client = await posDb.connect();
    try {
      await ensureInstallmentTables(posDb);
      await client.query('BEGIN');

      const { rows: [item] } = await client.query(
        `SELECT ii.*, c.name AS customer_name, c.phone AS customer_phone, COALESCE(c.total_debt, 0) AS customer_debt
         FROM installment_items ii
         JOIN customers c ON c.id = ii.customer_id
         WHERE ii.id = $1 FOR UPDATE OF ii`,
        [itemId]
      );
      if (!item) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'القسط غير موجود' }); }
      if (item.status === 'paid' || item.status === 'cancelled') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'هذا القسط مسدد أو ملغي بالفعل' });
      }

      const remainingOnItem = r2(Math.max(0, parseFloat(item.amount) - parseFloat(item.paid_amount || 0)));
      const payAmt = r2(d.amount != null ? Math.min(remainingOnItem, Math.max(0, parseFloat(d.amount))) : remainingOnItem);
      if (payAmt <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'أدخل مبلغ تحصيل أكبر من صفر' });
      }

      const newPaidAmt = r2(parseFloat(item.paid_amount || 0) + payAmt);
      const isItemFullyPaid = newPaidAmt >= parseFloat(item.amount) - 0.01;
      const newStatus = isItemFullyPaid ? 'paid' : 'partial';

      await client.query(
        `UPDATE installment_items
         SET paid_amount = $1, status = $2, paid_at = CASE WHEN $2 = 'paid' THEN NOW() ELSE paid_at END, wallet_code = $3,
             notes = CASE WHEN $4 != '' THEN TRIM(CONCAT(COALESCE(notes,''), ' ', $4)) ELSE notes END
         WHERE id = $5`,
        [newPaidAmt, newStatus, wallet, note, itemId]
      );

      // Update plan status if all items in plan are paid
      const { rows: [planRem] } = await client.query(
        `SELECT COALESCE(SUM(GREATEST(0, amount - paid_amount)), 0) AS rem,
                COUNT(*) FILTER (WHERE status IN ('pending','partial')) AS active_cnt
         FROM installment_items WHERE plan_id = $1 AND status != 'cancelled'`,
        [item.plan_id]
      );
      if (parseInt(planRem?.active_cnt || 0, 10) === 0) {
        await client.query(`UPDATE installment_plans SET status = 'completed' WHERE id = $1`, [item.plan_id]);
      }

      // Reduce customer total_debt
      const { rows: [updatedCust] } = await client.query(
        'UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id = $2 RETURNING total_debt',
        [payAmt, item.customer_id]
      );

      // FIFO Realized Profit Allocation across open sales (oldest first)
      const realizedProfit = await allocateFifoOpenSales(client, {
        customerId: item.customer_id,
        settledAmount: payAmt,
        prevTotalDebt: parseFloat(item.customer_debt || 0),
        computeSaleProfitRatio,
        safeUpdateSaleCreditStatus,
      });

      const cashAmt = (wallet === 'cashier_drawer' || wallet === 'main_safe') ? payAmt : 0;
      const instaAmt = wallet === 'instapay' ? payAmt : 0;
      const vodaAmt = wallet === 'vodafone_cash' ? payAmt : 0;
      const paymentNote = `تحصيل قسط #${item.installment_number}${note ? ' — ' + note : ''}`;

      await safeInsertCustomerPayment(
        client, item.customer_id, payAmt, cashAmt, instaAmt, paymentNote,
        vodaAmt, 0, realizedProfit, 0
      );

      await ensureTreasuryTables(posDb);
      await recordTreasuryTx(client, {
        txType: 'credit_payment',
        toWallet: wallet,
        amount: payAmt,
        title: `تحصيل قسط #${item.installment_number} — د. ${item.customer_name}`,
        notes: note || null,
        referenceType: 'installment',
        referenceId: itemId,
        userName: req.session?.username || 'الكاشير',
      });

      await clearManualDebtsIfZero(client, item.customer_id, req.session?.username || 'الكاشير');

      // Find next upcoming installment for WhatsApp receipt
      const { rows: [nextIt] } = await client.query(
        `SELECT installment_number, GREATEST(0, amount - paid_amount) AS rem, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date_str
         FROM installment_items
         WHERE customer_id = $1 AND status IN ('pending','partial')
         ORDER BY due_date ASC, installment_number ASC LIMIT 1`,
        [item.customer_id]
      );

      await client.query('COMMIT');

      res.json({
        ok: true,
        paid_amount: payAmt,
        item_status: newStatus,
        realized_profit: realizedProfit,
        remaining_plan: r2(planRem?.rem || 0),
        remaining_debt: r2(updatedCust?.total_debt || 0),
        customer_name: item.customer_name,
        customer_phone: item.customer_phone || '',
        installment_number: item.installment_number,
        next_installment: nextIt ? {
          number: nextIt.installment_number,
          amount: r2(nextIt.rem),
          due_date: nextIt.due_date_str,
        } : null,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[POST /api/installments/:itemId/collect Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي في تحصيل القسط' });
    } finally {
      client.release();
    }
  });

  // ── Bulk / Lump-Sum Collect (Oldest Installment First) ──────────────────────
  app.post(`${BASE}/api/customers/:cid/installments/bulk-collect`, async (req, res) => {
    if (!canViewInstallments(req)) return res.status(403).json({ error: 'ليس لديك صلاحية تحصيل الأقساط' });
    const cid = parseInt(req.params.cid, 10);
    const d = req.body || {};
    const payTotal = r2(Math.max(0, parseFloat(d.amount || 0)));
    const wallet = normalizeWalletCode(d.wallet_code || 'cashier_drawer');
    const note = String(d.note || '').trim();
    if (payTotal <= 0) return res.status(400).json({ error: 'أدخل مبلغ سداد أكبر من صفر' });

    const client = await posDb.connect();
    try {
      await ensureInstallmentTables(posDb);
      await client.query('BEGIN');

      const { rows: [cust] } = await client.query(
        'SELECT id, name, phone, COALESCE(total_debt, 0) AS total_debt FROM customers WHERE id = $1 FOR UPDATE',
        [cid]
      );
      if (!cust) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'العميل غير موجود' }); }

      const { rows: openItems } = await client.query(
        `SELECT * FROM installment_items
         WHERE customer_id = $1 AND status IN ('pending','partial')
         ORDER BY due_date ASC, installment_number ASC, id ASC FOR UPDATE`,
        [cid]
      );

      let rem = payTotal;
      const settledNumbers = [];
      const touchedPlans = new Set();

      for (const it of openItems) {
        if (rem <= 0.001) break;
        const itemRem = r2(Math.max(0, parseFloat(it.amount) - parseFloat(it.paid_amount || 0)));
        if (itemRem <= 0) continue;
        const take = Math.min(itemRem, rem);
        const newPaid = r2(parseFloat(it.paid_amount || 0) + take);
        const isPaid = newPaid >= parseFloat(it.amount) - 0.01;
        await client.query(
          `UPDATE installment_items
           SET paid_amount = $1, status = $2, paid_at = CASE WHEN $2 = 'paid' THEN NOW() ELSE paid_at END, wallet_code = $3
           WHERE id = $4`,
          [newPaid, isPaid ? 'paid' : 'partial', wallet, it.id]
        );
        settledNumbers.push(`#${it.installment_number}`);
        touchedPlans.add(it.plan_id);
        rem = r2(rem - take);
      }

      for (const pid of touchedPlans) {
        const { rows: [chk] } = await client.query(
          `SELECT COUNT(*) AS cnt FROM installment_items WHERE plan_id = $1 AND status IN ('pending','partial')`,
          [pid]
        );
        if (parseInt(chk?.cnt || 0, 10) === 0) {
          await client.query(`UPDATE installment_plans SET status = 'completed' WHERE id = $1`, [pid]);
        }
      }

      // Reduce total_debt by full payTotal (even if leftover spills over into open unscheduled debt)
      const { rows: [updatedCust] } = await client.query(
        'UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id = $2 RETURNING total_debt',
        [payTotal, cid]
      );

      // FIFO profit recognition across open invoices (oldest first)
      const realizedProfit = await allocateFifoOpenSales(client, {
        customerId: cid,
        settledAmount: payTotal,
        prevTotalDebt: parseFloat(cust.total_debt || 0),
        computeSaleProfitRatio,
        safeUpdateSaleCreditStatus,
      });

      const cashAmt = (wallet === 'cashier_drawer' || wallet === 'main_safe') ? payTotal : 0;
      const instaAmt = wallet === 'instapay' ? payTotal : 0;
      const vodaAmt = wallet === 'vodafone_cash' ? payTotal : 0;
      const payNote = `سداد مجمّع للأقساط (${settledNumbers.join('، ') || 'رصيد'})${note ? ' — ' + note : ''}`;

      await safeInsertCustomerPayment(
        client, cid, payTotal, cashAmt, instaAmt, payNote,
        vodaAmt, 0, realizedProfit, 0
      );

      await ensureTreasuryTables(posDb);
      await recordTreasuryTx(client, {
        txType: 'credit_payment',
        toWallet: wallet,
        amount: payTotal,
        title: `سداد مجمّع أقساط — د. ${cust.name}`,
        notes: payNote,
        referenceType: 'customer',
        referenceId: cid,
        userName: req.session?.username || 'الكاشير',
      });

      await clearManualDebtsIfZero(client, cid, req.session?.username || 'الكاشير');

      const { rows: [nextIt] } = await client.query(
        `SELECT installment_number, GREATEST(0, amount - paid_amount) AS rem, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date_str
         FROM installment_items
         WHERE customer_id = $1 AND status IN ('pending','partial')
         ORDER BY due_date ASC, installment_number ASC LIMIT 1`,
        [cid]
      );

      await client.query('COMMIT');
      res.json({
        ok: true,
        paid_amount: payTotal,
        settled_installments: settledNumbers,
        realized_profit: realizedProfit,
        remaining_debt: r2(updatedCust?.total_debt || 0),
        customer_name: cust.name,
        customer_phone: cust.phone || '',
        next_installment: nextIt ? {
          number: nextIt.installment_number,
          amount: r2(nextIt.rem),
          due_date: nextIt.due_date_str,
        } : null,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[POST /api/customers/:cid/installments/bulk-collect Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي في السداد المجمّع' });
    } finally {
      client.release();
    }
  });

  // ── Reschedule / Snooze an Installment Due Date ─────────────────────────────
  app.post(`${BASE}/api/installments/:itemId/reschedule`, async (req, res) => {
    if (!canManageInstallments(req)) return res.status(403).json({ error: 'ليس لديك صلاحية تأجيل الأقساط' });
    const itemId = parseInt(req.params.itemId, 10);
    const newDate = String(req.body?.due_date || '').slice(0, 10);
    const reason = String(req.body?.reason || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
      return res.status(400).json({ error: 'يرجى اختيار تاريخ استحقاق صحيح' });
    }
    try {
      await ensureInstallmentTables(posDb);
      const { rows: [item] } = await posDb.query(
        `SELECT ii.*, c.name AS customer_name, TO_CHAR(ii.due_date, 'YYYY-MM-DD') AS old_due_str
         FROM installment_items ii JOIN customers c ON c.id = ii.customer_id WHERE ii.id = $1`,
        [itemId]
      );
      if (!item) return res.status(404).json({ error: 'القسط غير موجود' });
      if (item.status === 'paid' || item.status === 'cancelled') {
        return res.status(400).json({ error: 'لا يمكن تأجيل قسط مسدد أو ملغي' });
      }
      const { rows: [updated] } = await posDb.query(
        `UPDATE installment_items
         SET due_date = $1,
             reschedule_count = COALESCE(reschedule_count, 0) + 1,
             reschedule_reason = $2
         WHERE id = $3
         RETURNING *, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date_str`,
        [newDate, reason || 'تأجيل بناءً على طلب العميل', itemId]
      );
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'installment_reschedule', $3, '', $4)`,
        [item.customer_id, item.customer_name || '', `تأجيل قسط #${item.installment_number} من ${item.old_due_str} إلى ${newDate}${reason ? ' — السبب: ' + reason : ''}`, req.session?.username || 'المدير']
      ).catch(() => {});
      res.json({ ok: true, item: updated });
    } catch (err) {
      console.error('[POST /api/installments/:itemId/reschedule Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // ── Cancel an Unpaid Debt-Schedule Plan (Returns Balance to Open Debt & Reverses Added Fee) ──
  app.delete(`${BASE}/api/installments/plans/:planId`, async (req, res) => {
    if (!canManageInstallments(req)) return res.status(403).json({ error: 'ليس لديك صلاحية إلغاء خطة الأقساط' });
    const planId = parseInt(req.params.planId, 10);
    const client = await posDb.connect();
    try {
      await ensureInstallmentTables(posDb);
      await client.query('BEGIN');
      const { rows: [plan] } = await client.query('SELECT * FROM installment_plans WHERE id = $1 FOR UPDATE', [planId]);
      if (!plan) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'خطة الأقساط غير موجودة' }); }
      if (plan.status === 'cancelled') { await client.query('ROLLBACK'); return res.json({ ok: true }); }

      // If this was a debt_schedule plan with an added fee_amount, reverse the added fee from total_debt
      const feeToReverse = (plan.plan_type === 'debt_schedule') ? r2(plan.fee_amount || 0) : 0;
      if (feeToReverse > 0 && plan.customer_id) {
        await client.query(
          'UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id = $2',
          [feeToReverse, plan.customer_id]
        );
      }

      await client.query(
        `UPDATE installment_items SET status = 'cancelled' WHERE plan_id = $1 AND status IN ('pending','partial')`,
        [planId]
      );
      await client.query(`UPDATE installment_plans SET status = 'cancelled' WHERE id = $1`, [planId]);
      await client.query('COMMIT');
      res.json({ ok: true, fee_reversed: feeToReverse });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    } finally {
      client.release();
    }
  });
}

module.exports = {
  ensureInstallmentTables,
  buildInstallmentScheduleItems,
  createInstallmentPlanTx,
  computeDeferredProfitSummary,
  computeScheduledDebtSummary,
  allocateFifoOpenSales,
  syncInstallmentsOnReturn,
  syncInstallmentsOnDebtPayment,
  syncInstallmentsOnSaleDelete,
  registerInstallmentRoutes,
};
