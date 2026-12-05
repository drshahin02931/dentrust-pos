'use strict';

const WALLET_META = {
  cashier_drawer: { code: 'cashier_drawer', name_ar: 'درج الكاشير', icon: '💵', sort: 1 },
  main_safe:      { code: 'main_safe',      name_ar: 'الخزنة الكبرى', icon: '🏦', sort: 2 },
  instapay:       { code: 'instapay',       name_ar: 'إنستاباي', icon: '⚡', sort: 3 },
  vodafone_cash:  { code: 'vodafone_cash',  name_ar: 'فودافون كاش', icon: '📱', sort: 4 },
};

const VALID_WALLETS = new Set(Object.keys(WALLET_META));
const r2 = (n) => Math.round((parseFloat(n) || 0) * 100) / 100;

function normalizeWalletCode(code) {
  if (!code) return 'cashier_drawer';
  const c = String(code).trim().toLowerCase();
  if (VALID_WALLETS.has(c)) return c;
  if (c === 'cash' || c === 'drawer' || c === 'cashier') return 'cashier_drawer';
  if (c === 'safe' || c === 'vault' || c === 'main') return 'main_safe';
  if (c === 'insta' || c === 'instapay') return 'instapay';
  if (c === 'vodafone' || c === 'voda' || c === 'vodafone_cash') return 'vodafone_cash';
  return 'cashier_drawer';
}

let _treasuryReadyPromise = null;
async function ensureTreasuryTables(posDb) {
  if (_treasuryReadyPromise) return _treasuryReadyPromise;
  _treasuryReadyPromise = (async () => {
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS treasury_wallets (
        code TEXT PRIMARY KEY,
        name_ar TEXT NOT NULL,
        balance NUMERIC DEFAULT 0,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    for (const w of Object.values(WALLET_META)) {
      await posDb.query(
        `INSERT INTO treasury_wallets (code, name_ar, balance)
         VALUES ($1, $2, 0)
         ON CONFLICT (code) DO UPDATE SET name_ar = EXCLUDED.name_ar`,
        [w.code, w.name_ar]
      );
    }
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS treasury_ledger (
        id SERIAL PRIMARY KEY,
        tx_type TEXT NOT NULL,
        from_wallet TEXT,
        to_wallet TEXT,
        amount NUMERIC NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        reference_type TEXT,
        reference_id INTEGER,
        vodafone_fee NUMERIC DEFAULT 0,
        courier_amount NUMERIC DEFAULT 0,
        settlement_discount NUMERIC DEFAULT 0,
        user_name TEXT NOT NULL DEFAULT 'النظام',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS wallet_code TEXT DEFAULT 'cashier_drawer'`).catch(() => {});
    await posDb.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS delete_reason TEXT`).catch(() => {});
  })().catch((err) => {
    _treasuryReadyPromise = null;
    console.error('[Treasury Init Error]:', err.message);
  });
  return _treasuryReadyPromise;
}

async function recordTreasuryTx(dbClient, {
  txType,
  fromWallet = null,
  toWallet = null,
  amount = 0,
  title = '',
  notes = null,
  referenceType = null,
  referenceId = null,
  vodafoneFee = 0,
  courierAmount = 0,
  settlementDiscount = 0,
  userName = 'النظام',
}) {
  const amt = r2(amount);
  const vFee = r2(vodafoneFee);
  const cAmt = r2(courierAmount);
  const sDisc = r2(settlementDiscount);
  if (amt <= 0 && sDisc <= 0) return null;

  const fw = fromWallet ? normalizeWalletCode(fromWallet) : null;
  const tw = toWallet ? normalizeWalletCode(toWallet) : null;

  if (fw && amt > 0) {
    await dbClient.query(
      `UPDATE treasury_wallets SET balance = COALESCE(balance, 0) - $1, updated_at = NOW() WHERE code = $2`,
      [amt, fw]
    );
  }
  if (tw && amt > 0) {
    await dbClient.query(
      `UPDATE treasury_wallets SET balance = COALESCE(balance, 0) + $1, updated_at = NOW() WHERE code = $2`,
      [amt, tw]
    );
  }

  const { rows: [row] } = await dbClient.query(
    `INSERT INTO treasury_ledger
       (tx_type, from_wallet, to_wallet, amount, title, notes, reference_type, reference_id, vodafone_fee, courier_amount, settlement_discount, user_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [
      txType,
      fw,
      tw,
      amt,
      (title || 'حركة خزنة').trim(),
      notes ? String(notes).trim() : null,
      referenceType,
      referenceId ? parseInt(referenceId, 10) : null,
      vFee,
      cAmt,
      sDisc,
      (userName || 'النظام').trim(),
    ]
  );
  return row;
}

function parseSaleWalletBreakdown(sale) {
  const method = String(sale.payment_method || 'cash').toLowerCase();
  const total = r2(sale.total_amount || 0);
  const delivery = r2(sale.delivery_amount || 0);
  let sp = {};
  if (sale.payment_split) {
    try {
      sp = typeof sale.payment_split === 'string' ? JSON.parse(sale.payment_split) : sale.payment_split;
    } catch (_) { sp = {}; }
  }

  const entries = [];
  if (method === 'split') {
    const cash = r2(sp.cash || 0);
    const insta = r2(sp.instapay || 0);
    const vodaBase = r2(sp.vodafone || sp.vodafone_cash || 0);
    const vodaFee = r2(sp.vodafone_fee != null ? sp.vodafone_fee : (vodaBase > 0 ? vodaBase * 0.01 : 0));
    if (cash > 0) entries.push({ wallet: 'cashier_drawer', amount: cash, vodafoneFee: 0 });
    if (insta > 0) entries.push({ wallet: 'instapay', amount: insta, vodafoneFee: 0 });
    if (vodaBase > 0) entries.push({ wallet: 'vodafone_cash', amount: r2(vodaBase + vodaFee), vodafoneFee: vodaFee });
  } else if (method === 'vodafone' || method === 'vodafone_cash') {
    const vodaFee = r2(sp.vodafone_fee != null ? sp.vodafone_fee : total * 0.01);
    entries.push({ wallet: 'vodafone_cash', amount: r2(total + vodaFee), vodafoneFee: vodaFee });
  } else if (method === 'instapay') {
    entries.push({ wallet: 'instapay', amount: total, vodafoneFee: 0 });
  } else if (method === 'credit' || method === 'installment') {
    const cash = r2(sp.cash || 0);
    const insta = r2(sp.instapay || 0);
    const vodaBase = r2(sp.vodafone || sp.vodafone_cash || 0);
    const vodaFee = r2(sp.vodafone_fee != null ? sp.vodafone_fee : (vodaBase > 0 ? vodaBase * 0.01 : 0));
    if (cash > 0) entries.push({ wallet: 'cashier_drawer', amount: cash, vodafoneFee: 0 });
    if (insta > 0) entries.push({ wallet: 'instapay', amount: insta, vodafoneFee: 0 });
    if (vodaBase > 0) entries.push({ wallet: 'vodafone_cash', amount: r2(vodaBase + vodaFee), vodafoneFee: vodaFee });
    if (cash + insta + vodaBase === 0) {
      const rec = r2(sale.amount_received || 0);
      if (rec > 0) {
        const w = normalizeWalletCode(sp.down_wallet || sp.wallet || 'cashier_drawer');
        entries.push({ wallet: w, amount: rec, vodafoneFee: 0 });
      }
    }
  } else {
    if (total > 0) entries.push({ wallet: 'cashier_drawer', amount: total, vodafoneFee: 0 });
  }

  if (entries.length > 0 && delivery > 0) {
    entries[0].courierAmount = delivery;
  }
  return entries;
}

async function recordSaleToTreasury(dbClient, {
  saleId,
  totalAmount,
  paymentMethod,
  paymentSplit,
  amountReceived,
  deliveryAmount,
  customerName,
  userName,
  hasCourier = false,
}) {
  const entries = parseSaleWalletBreakdown({
    total_amount: totalAmount,
    payment_method: paymentMethod,
    payment_split: paymentSplit,
    amount_received: amountReceived,
    delivery_amount: deliveryAmount,
  });
  for (const e of entries) {
    // Cash-on-delivery with a courier stays as driver custody until handed over & settled!
    if (hasCourier && e.wallet === 'cashier_drawer') {
      continue;
    }
    const feeNote = e.vodafoneFee > 0 ? ` (شامل ${e.vodafoneFee} ج رسوم 1%)` : '';
    const delNote = e.courierAmount > 0 ? ` • توصيل ${e.courierAmount} ج` : '';
    await recordTreasuryTx(dbClient, {
      txType: 'sale',
      toWallet: e.wallet,
      amount: e.amount,
      title: `فاتورة بيع #${saleId}${customerName ? ' — ' + customerName : ''}${feeNote}${delNote}`,
      referenceType: 'sale',
      referenceId: saleId,
      vodafoneFee: e.vodafoneFee || 0,
      courierAmount: e.courierAmount || 0,
      userName: userName || 'الكاشير',
    });
  }
}

async function recordReturnToTreasury(dbClient, { sale, returnId, refundAmount, reason, userName }) {
  const refund = r2(refundAmount);
  if (refund <= 0) return;
  const method = String(sale.payment_method || 'cash').toLowerCase();
  // Pure unpaid credit/installment return reduces customer debt, not cash in drawer
  if ((method === 'credit' || method === 'installment') && !sale.credit_paid) {
    const origDebt = Math.max(0, r2(sale.total_amount || 0) - r2(sale.amount_received || 0) - r2(sale.paid_amount || 0));
    if (origDebt >= refund - 0.01 || (r2(sale.paid_amount || 0) <= 0 && r2(sale.amount_received || 0) <= 0)) {
      return;
    }
  }
  let wallet = 'cashier_drawer';
  let vodaFee = 0;
  if (method === 'instapay') wallet = 'instapay';
  else if (method === 'vodafone' || method === 'vodafone_cash') {
    wallet = 'vodafone_cash';
    vodaFee = r2(refund * 0.01);
  } else if (method === 'split') {
    let sp = {};
    try { sp = typeof sale.payment_split === 'string' ? JSON.parse(sale.payment_split) : (sale.payment_split || {}); } catch (_) {}
    if (r2(sp.cash || 0) > 0) wallet = 'cashier_drawer';
    else if (r2(sp.vodafone || sp.vodafone_cash || 0) > 0) { wallet = 'vodafone_cash'; vodaFee = r2(refund * 0.01); }
    else if (r2(sp.instapay || 0) > 0) wallet = 'instapay';
    else return; // split had only credit
  }
  const deductAmt = r2(refund + vodaFee);
  await recordTreasuryTx(dbClient, {
    txType: 'sale_return',
    fromWallet: wallet,
    amount: deductAmt,
    title: `مرتجع فاتورة #${sale.id} (إذن #${returnId})${reason ? ' — ' + reason : ''}`,
    referenceType: 'return',
    referenceId: returnId,
    vodafoneFee: vodaFee > 0 ? -vodaFee : 0,
    userName: userName || 'الكاشير',
  });
}

async function reverseSaleInTreasury(dbClient, { sale, deleteReason, userName }) {
  const sid = parseInt(sale.id, 10);
  const { rows: prevSaleRows } = await dbClient.query(
    `SELECT to_wallet, SUM(amount) AS amt, SUM(COALESCE(vodafone_fee,0)) AS vfee, SUM(COALESCE(courier_amount,0)) AS camt
     FROM treasury_ledger
     WHERE reference_type = 'sale' AND reference_id = $1 AND tx_type = 'sale'
     GROUP BY to_wallet`,
    [sid]
  );

  // Subtract any return deductions already applied to this sale
  const { rows: prevRetRows } = await dbClient.query(
    `SELECT from_wallet, SUM(amount) AS amt
     FROM treasury_ledger
     WHERE tx_type = 'sale_return' AND title LIKE $1
     GROUP BY from_wallet`,
    [`مرتجع فاتورة #${sid} %`]
  );
  const retByWallet = {};
  prevRetRows.forEach((r) => { retByWallet[r.from_wallet] = r2(r.amt || 0); });

  if (prevSaleRows.length > 0) {
    for (const row of prevSaleRows) {
      const netBack = r2(Math.max(0, r2(row.amt || 0) - (retByWallet[row.to_wallet] || 0)));
      if (netBack <= 0) continue;
      await recordTreasuryTx(dbClient, {
        txType: 'sale_delete',
        fromWallet: row.to_wallet,
        amount: netBack,
        title: `تم مسح فاتورة #${sid}${sale.customer_name ? ' (' + sale.customer_name + ')' : ''} — السبب: ${deleteReason}`,
        referenceType: 'sale',
        referenceId: sid,
        vodafoneFee: row.vfee > 0 ? -r2(row.vfee) : 0,
        courierAmount: row.camt > 0 ? -r2(row.camt) : 0,
        userName: userName || 'المدير',
      });
    }
  } else {
    // Fallback for invoices created before treasury ledger existed: still log the deletion & reverse paid part
    const entries = parseSaleWalletBreakdown(sale);
    for (const e of entries) {
      const netBack = r2(Math.max(0, e.amount - (retByWallet[e.wallet] || 0)));
      if (netBack <= 0) continue;
      await recordTreasuryTx(dbClient, {
        txType: 'sale_delete',
        fromWallet: e.wallet,
        amount: netBack,
        title: `تم مسح فاتورة #${sid}${sale.customer_name ? ' (' + sale.customer_name + ')' : ''} — السبب: ${deleteReason}`,
        referenceType: 'sale',
        referenceId: sid,
        vodafoneFee: e.vodafoneFee > 0 ? -e.vodafoneFee : 0,
        courierAmount: e.courierAmount > 0 ? -e.courierAmount : 0,
        userName: userName || 'المدير',
      });
    }
  }
}

async function reverseSaleConvertToCreditInTreasury(dbClient, {
  sale,
  paidAmount = 0,
  paidMethod = 'cash',
  paidVodaFee = 0,
  debtAmount = 0,
  customerName = '',
  userName = 'المدير',
}) {
  const sid = parseInt(sale.id, 10);
  const { rows: prevSaleRows } = await dbClient.query(
    `SELECT to_wallet, SUM(amount) AS amt, SUM(COALESCE(vodafone_fee,0)) AS vfee, SUM(COALESCE(courier_amount,0)) AS camt
     FROM treasury_ledger
     WHERE reference_type = 'sale' AND reference_id = $1 AND tx_type = 'sale'
     GROUP BY to_wallet`,
    [sid]
  );

  // Prevent double reversal
  const { rows: alreadyRev } = await dbClient.query(
    `SELECT id FROM treasury_ledger WHERE reference_type = 'sale' AND reference_id = $1 AND tx_type = 'sale_convert_credit' LIMIT 1`,
    [sid]
  );
  if (alreadyRev.length > 0) return false;

  const origRows = prevSaleRows.length > 0
    ? prevSaleRows.map((r) => ({ wallet: r.to_wallet, amount: r2(r.amt), vfee: r2(r.vfee), camt: r2(r.camt) }))
    : parseSaleWalletBreakdown(sale).map((e) => ({ wallet: e.wallet, amount: e.amount, vfee: e.vodafoneFee || 0, camt: e.courierAmount || 0 }));

  // 1. Reverse original paid entries out of their wallet(s)
  for (const row of origRows) {
    if (row.amount <= 0) continue;
    await recordTreasuryTx(dbClient, {
      txType: 'sale_convert_credit',
      fromWallet: row.wallet,
      amount: row.amount,
      title: `تحويل فاتورة #${sid}${customerName ? ' (' + customerName + ')' : ''} إلى آجل — خصم من الخزنة (آجل: ${r2(debtAmount)} ج)`,
      referenceType: 'sale',
      referenceId: sid,
      vodafoneFee: row.vfee > 0 ? -row.vfee : 0,
      courierAmount: row.camt > 0 ? -row.camt : 0,
      userName,
    });
  }

  // 2. If partial payment was kept on conversion, add ONLY that actual paid part into its wallet
  const paid = r2(paidAmount);
  if (paid > 0) {
    const destWallet = normalizeWalletCode(paidMethod);
    const vFee = destWallet === 'vodafone_cash' ? r2(paidVodaFee) : 0;
    const actualIn = r2(paid + vFee);
    await recordTreasuryTx(dbClient, {
      txType: 'credit_payment',
      toWallet: destWallet,
      amount: actualIn,
      title: `دفعة مقدمة عند تحويل فاتورة #${sid}${customerName ? ' (' + customerName + ')' : ''} لآجل جزئي${vFee > 0 ? ' (شامل ' + vFee + ' ج 1%)' : ''}`,
      referenceType: 'sale',
      referenceId: sid,
      vodafoneFee: vFee,
      userName,
    });
  }
  return true;
}

async function recordCustomerPaymentToTreasury(dbClient, {
  customerId,
  customerName,
  cashAmount = 0,
  instapayAmount = 0,
  vodafoneAmount = 0,
  vodafoneFee = 0,
  discountAmount = 0,
  notes = '',
  userName = 'الكاشير',
}) {
  const cAmt = r2(cashAmount);
  const iAmt = r2(instapayAmount);
  const vBase = r2(vodafoneAmount);
  const vFee = r2(vodafoneFee);
  const disc = r2(discountAmount);
  const discNote = disc > 0 ? ` (مع خصم تسوية ${disc} ج)` : '';
  const custLabel = customerName ? `د. ${customerName}` : `عميل #${customerId}`;

  let loggedDiscount = false;
  if (cAmt > 0) {
    await recordTreasuryTx(dbClient, {
      txType: 'credit_payment',
      toWallet: 'cashier_drawer',
      amount: cAmt,
      title: `سداد / تسوية حساب ${custLabel}${discNote}`,
      notes: notes || null,
      referenceType: 'customer_payment',
      referenceId: customerId,
      settlementDiscount: !loggedDiscount ? disc : 0,
      userName,
    });
    loggedDiscount = true;
  }
  if (iAmt > 0) {
    await recordTreasuryTx(dbClient, {
      txType: 'credit_payment',
      toWallet: 'instapay',
      amount: iAmt,
      title: `سداد / تسوية حساب ${custLabel} (إنستاباي)${!loggedDiscount ? discNote : ''}`,
      notes: notes || null,
      referenceType: 'customer_payment',
      referenceId: customerId,
      settlementDiscount: !loggedDiscount ? disc : 0,
      userName,
    });
    loggedDiscount = true;
  }
  if (vBase > 0) {
    const vTotal = r2(vBase + vFee);
    await recordTreasuryTx(dbClient, {
      txType: 'credit_payment',
      toWallet: 'vodafone_cash',
      amount: vTotal,
      title: `سداد / تسوية حساب ${custLabel} (فودافون كاش${vFee > 0 ? ' + ' + vFee + ' ج 1%' : ''})${!loggedDiscount ? discNote : ''}`,
      notes: notes || null,
      referenceType: 'customer_payment',
      referenceId: customerId,
      vodafoneFee: vFee,
      settlementDiscount: !loggedDiscount ? disc : 0,
      userName,
    });
    loggedDiscount = true;
  }
  // If pure settlement discount (0 cash received), still log it in audit ledger with amount=0 so it's visible!
  if (!loggedDiscount && disc > 0) {
    await recordTreasuryTx(dbClient, {
      txType: 'credit_payment',
      toWallet: null,
      amount: 0,
      title: `خصم تسوية فقط لحساب ${custLabel} (${disc} ج — لم يدخل الخزنة نقدية)`,
      notes: notes || null,
      referenceType: 'customer_payment',
      referenceId: customerId,
      settlementDiscount: disc,
      userName,
    });
  }
}

function buildDateWhere(col, period, dateStr) {
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { sql: `(${col} AT TIME ZONE 'Africa/Cairo')::date = $1::date`, params: [dateStr] };
  }
  if (period === 'today') return { sql: `(${col} AT TIME ZONE 'Africa/Cairo')::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date`, params: [] };
  if (period === 'yesterday') return { sql: `(${col} AT TIME ZONE 'Africa/Cairo')::date = ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 1)`, params: [] };
  if (period === 'week') return { sql: `(${col} AT TIME ZONE 'Africa/Cairo')::date >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 6)`, params: [] };
  if (period === 'month') return { sql: `TO_CHAR((${col} AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM')`, params: [] };
  if (period === '3months') return { sql: `(${col} AT TIME ZONE 'Africa/Cairo')::date >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 90)`, params: [] };
  if (period === 'year') return { sql: `TO_CHAR((${col} AT TIME ZONE 'Africa/Cairo')::date, 'YYYY') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY')`, params: [] };
  return { sql: '1=1', params: [] };
}

function registerTreasuryRoutes(app, { posDb, BASE, isMgr, hasPerm, renderPage }) {
  ensureTreasuryTables(posDb).catch(() => {});

  // ── Page: Doctor Profits Ranking (A3) ─────────────────────────────────────
  app.get([`${BASE}/doctor-profits`, '/doctor-profits'], (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'doctor_profits')) return res.redirect(`${BASE}/`);
    return renderPage(req, res, 'doctor_profits', { pageTitle: 'ربح الدكاترة' });
  });

  // ── API: Treasury Overview (for /accounting & /reports) ───────────────────
  app.get([`${BASE}/api/treasury/overview`, '/api/treasury/overview'], async (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'accounting') && !hasPerm(req, 'reports')) {
      return res.status(403).json({ error: 'غير مصرح لك بعرض الخزنة' });
    }
    try {
      await ensureTreasuryTables(posDb);
      const period = String(req.query.period || 'all');
      const dateStr = String(req.query.date || '');
      const walletFilter = String(req.query.wallet || 'all');
      const typeFilter = String(req.query.type || 'all');

      const { rows: walletRows } = await posDb.query(`SELECT code, name_ar, COALESCE(balance, 0) AS balance, updated_at FROM treasury_wallets`);
      const walletsMap = {};
      walletRows.forEach((w) => { walletsMap[w.code] = w; });
      const wallets = Object.values(WALLET_META)
        .sort((a, b) => a.sort - b.sort)
        .map((m) => ({
          code: m.code,
          name_ar: m.name_ar,
          icon: m.icon,
          balance: r2(walletsMap[m.code]?.balance || 0),
          updated_at: walletsMap[m.code]?.updated_at || null,
        }));
      const totalLiquidity = r2(wallets.reduce((s, w) => s + w.balance, 0));

      // Ledger query with filters
      const dw = buildDateWhere('created_at', period, dateStr);
      const conds = [dw.sql];
      const params = [...dw.params];
      if (walletFilter !== 'all' && VALID_WALLETS.has(walletFilter)) {
        params.push(walletFilter);
        conds.push(`(from_wallet = $${params.length} OR to_wallet = $${params.length})`);
      }
      if (typeFilter !== 'all') {
        params.push(typeFilter);
        conds.push(`tx_type = $${params.length}`);
      }
      const { rows: ledger } = await posDb.query(
        `SELECT * FROM treasury_ledger WHERE ${conds.join(' AND ')} ORDER BY id DESC LIMIT 200`,
        params
      );

      // Non-store funds breakdown (Vodafone 1% fees + settlement discounts + couriers per-driver breakdown)
      const { rows: [agg] } = await posDb.query(
        `SELECT
           COALESCE(SUM(vodafone_fee), 0) AS vfee_total,
           COALESCE(SUM(settlement_discount), 0) AS sdisc_total
         FROM treasury_ledger
         WHERE ${dw.sql}`,
        dw.params
      );
      const { rows: [allTimeAgg] } = await posDb.query(
        `SELECT COALESCE(SUM(vodafone_fee), 0) AS vfee_all FROM treasury_ledger`
      );

      // Per-courier breakdown (each driver's unsettled cash custody + earned delivery fees)
      let couriersBreakdown = [];
      let totalCouriersUnsettled = 0;
      let totalCouriersFees = 0;
      try {
        const { rows: cRows } = await posDb.query(`
          SELECT
            c.id,
            c.name,
            COALESCE(c.fixed_fee, 35) AS fixed_fee,
            COALESCE(SUM(CASE WHEN s.custody_settled = FALSE AND COALESCE(s.driver_collected_cash, 0) > 0 THEN s.driver_collected_cash ELSE 0 END), 0) AS unsettled_custody,
            COUNT(CASE WHEN s.delivery_status = 'delivered' AND COALESCE(s.courier_fee_excluded, FALSE) = FALSE
                        AND TO_CHAR((COALESCE(s.delivered_at, s.date::timestamptz) AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM')
                       THEN 1 END) AS month_delivered_cnt,
            COUNT(CASE WHEN s.delivery_status = 'delivered' AND COALESCE(s.courier_fee_excluded, FALSE) = FALSE
                        AND (COALESCE(s.delivered_at, s.date::timestamptz) AT TIME ZONE 'Africa/Cairo')::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date
                       THEN 1 END) AS today_delivered_cnt
          FROM couriers c
          LEFT JOIN sales s ON s.courier_id = c.id
          WHERE COALESCE(c.is_active, TRUE) = TRUE
          GROUP BY c.id, c.name, c.fixed_fee
          ORDER BY c.id ASC
        `);
        couriersBreakdown = cRows.map((c) => {
          const fee = r2(c.fixed_fee || 35);
          const todayFee = r2(parseInt(c.today_delivered_cnt || 0, 10) * fee);
          const monthFee = r2(parseInt(c.month_delivered_cnt || 0, 10) * fee);
          const custody = r2(c.unsettled_custody || 0);
          totalCouriersUnsettled = r2(totalCouriersUnsettled + custody);
          totalCouriersFees = r2(totalCouriersFees + monthFee);
          return {
            id: c.id,
            name: c.name,
            fixed_fee: fee,
            unsettled_custody: custody,
            today_orders: parseInt(c.today_delivered_cnt || 0, 10),
            today_fee: todayFee,
            month_orders: parseInt(c.month_delivered_cnt || 0, 10),
            month_fee: monthFee,
          };
        });
      } catch (_) {}

      // Expenses grouped by wallet for selected period/date
      let expDateSql = '1=1';
      const expParams = [];
      if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        expDateSql = `date::date = $1::date`;
        expParams.push(dateStr);
      } else if (period === 'today') {
        expDateSql = `date::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date`;
      } else if (period === 'yesterday') {
        expDateSql = `date::date = ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 1)`;
      } else if (period === 'week') {
        expDateSql = `date::date >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 6)`;
      } else if (period === 'month') {
        expDateSql = `TO_CHAR(date::date, 'YYYY-MM') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM')`;
      }
      const { rows: expByWalletRows } = await posDb.query(
        `SELECT COALESCE(NULLIF(wallet_code, ''), 'cashier_drawer') AS wallet_code,
                COUNT(*) AS cnt,
                COALESCE(SUM(amount), 0) AS total
         FROM expenses
         WHERE ${expDateSql} AND (title NOT LIKE 'مردود #%' OR title IS NULL)
         GROUP BY 1`,
        expParams
      );
      const { rows: expItemsRows } = await posDb.query(
        `SELECT id, title, amount, date, COALESCE(NULLIF(wallet_code, ''), 'cashier_drawer') AS wallet_code
         FROM expenses
         WHERE ${expDateSql} AND (title NOT LIKE 'مردود #%' OR title IS NULL)
         ORDER BY id DESC LIMIT 100`,
        expParams
      );

      const vfeeAll = r2(Math.max(0, allTimeAgg?.vfee_all || 0));
      const vfeePeriod = r2(Math.max(0, agg?.vfee_total || 0));
      const nonStoreTotal = r2(vfeeAll + totalCouriersFees);
      const storeNetLiquidity = r2(totalLiquidity - nonStoreTotal);

      res.json({
        ok: true,
        wallets,
        total_liquidity: totalLiquidity,
        breakdown: {
          vodafone_fees_period: vfeePeriod,
          vodafone_fees_total: vfeeAll,
          settlement_discounts_period: r2(agg?.sdisc_total || 0),
          couriers_unsettled_custody: totalCouriersUnsettled,
          couriers_month_fees: totalCouriersFees,
          couriers_breakdown: couriersBreakdown,
          non_store_total: nonStoreTotal,
          store_net_liquidity: storeNetLiquidity,
        },
        expenses_by_wallet: expByWalletRows.map((r) => ({
          wallet_code: r.wallet_code,
          wallet_name: WALLET_META[r.wallet_code]?.name_ar || r.wallet_code,
          count: parseInt(r.cnt || 0, 10),
          total: r2(r.total || 0),
        })),
        expenses_items: expItemsRows.map((r) => ({
          ...r,
          amount: r2(r.amount),
          wallet_name: WALLET_META[r.wallet_code]?.name_ar || r.wallet_code,
        })),
        ledger,
      });
    } catch (err) {
      console.error('[GET /api/treasury/overview Error]:', err);
      res.status(500).json({ error: 'تعذر تحميل بيانات الخزنة' });
    }
  });

  // ── API: Manual Deposit / Withdraw / Transfer ─────────────────────────────
  app.post([`${BASE}/api/treasury/deposit`, '/api/treasury/deposit'], async (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'accounting')) return res.status(403).json({ error: 'غير مصرح' });
    const wallet = normalizeWalletCode(req.body?.wallet);
    const amount = r2(req.body?.amount);
    const title = String(req.body?.title || '').trim();
    const notes = String(req.body?.notes || '').trim() || null;
    if (amount <= 0) return res.status(400).json({ error: 'أدخل مبلغاً أكبر من صفر' });
    if (!title) return res.status(400).json({ error: 'عنوان / سبب إضافة الفلوس إجباري' });
    const client = await posDb.connect();
    try {
      await ensureTreasuryTables(posDb);
      await client.query('BEGIN');
      const row = await recordTreasuryTx(client, {
        txType: 'deposit',
        toWallet: wallet,
        amount,
        title,
        notes,
        referenceType: 'manual',
        userName: req.session?.username || 'المدير',
      });
      await client.query('COMMIT');
      res.status(201).json({ ok: true, entry: row });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: 'فشل تسجيل الإيداع: ' + err.message });
    } finally { client.release(); }
  });

  app.post([`${BASE}/api/treasury/withdraw`, '/api/treasury/withdraw'], async (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'accounting')) return res.status(403).json({ error: 'غير مصرح' });
    const wallet = normalizeWalletCode(req.body?.wallet);
    const amount = r2(req.body?.amount);
    const title = String(req.body?.title || '').trim();
    const notes = String(req.body?.notes || '').trim() || null;
    if (amount <= 0) return res.status(400).json({ error: 'أدخل مبلغاً أكبر من صفر' });
    if (!title) return res.status(400).json({ error: 'عنوان / سبب السحب إجباري' });
    const client = await posDb.connect();
    try {
      await ensureTreasuryTables(posDb);
      await client.query('BEGIN');
      const row = await recordTreasuryTx(client, {
        txType: 'withdraw',
        fromWallet: wallet,
        amount,
        title,
        notes,
        referenceType: 'manual',
        userName: req.session?.username || 'المدير',
      });
      await client.query('COMMIT');
      res.status(201).json({ ok: true, entry: row });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: 'فشل تسجيل السحب: ' + err.message });
    } finally { client.release(); }
  });

  app.post([`${BASE}/api/treasury/transfer`, '/api/treasury/transfer'], async (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'accounting')) return res.status(403).json({ error: 'غير مصرح' });
    const fromWallet = normalizeWalletCode(req.body?.from_wallet);
    const toWallet = normalizeWalletCode(req.body?.to_wallet);
    const amount = r2(req.body?.amount);
    const title = String(req.body?.title || '').trim();
    const notes = String(req.body?.notes || '').trim() || null;
    if (fromWallet === toWallet) return res.status(400).json({ error: 'اختر محفظتين مختلفتين للتحويل' });
    if (amount <= 0) return res.status(400).json({ error: 'أدخل مبلغاً أكبر من صفر' });
    if (!title) return res.status(400).json({ error: 'سبب التحويل إجباري' });
    const client = await posDb.connect();
    try {
      await ensureTreasuryTables(posDb);
      await client.query('BEGIN');
      const row = await recordTreasuryTx(client, {
        txType: 'transfer',
        fromWallet,
        toWallet,
        amount,
        title: `تحويل من ${WALLET_META[fromWallet].name_ar} إلى ${WALLET_META[toWallet].name_ar} — ${title}`,
        notes,
        referenceType: 'manual',
        userName: req.session?.username || 'المدير',
      });
      await client.query('COMMIT');
      res.status(201).json({ ok: true, entry: row });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      res.status(500).json({ error: 'فشل تنفيذ التحويل: ' + err.message });
    } finally { client.release(); }
  });

  // ── API: Doctor Profits Ranking (A3) ──────────────────────────────────────
  app.get([`${BASE}/api/doctor-profits`, '/api/doctor-profits'], async (req, res) => {
    if (!isMgr(req) && !hasPerm(req, 'doctor_profits')) {
      return res.status(403).json({ error: 'غير مصرح لك بعرض أرباح الدكاترة' });
    }
    try {
      const period = String(req.query.period || 'all');
      const sort = String(req.query.sort || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
      const q = String(req.query.q || '').trim().toLowerCase();

      let dateFilter = '1=1';
      let payDateFilter = '1=1';
      if (period === 'today') {
        dateFilter = `s.date::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date`;
        payDateFilter = `cp.date::date = (NOW() AT TIME ZONE 'Africa/Cairo')::date`;
      } else if (period === 'month') {
        dateFilter = `TO_CHAR(s.date::date, 'YYYY-MM') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM')`;
        payDateFilter = `TO_CHAR(cp.date::date, 'YYYY-MM') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY-MM')`;
      } else if (period === '3months') {
        dateFilter = `s.date::date >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 90)`;
        payDateFilter = `cp.date::date >= ((NOW() AT TIME ZONE 'Africa/Cairo')::date - 90)`;
      } else if (period === 'year') {
        dateFilter = `TO_CHAR(s.date::date, 'YYYY') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY')`;
        payDateFilter = `TO_CHAR(cp.date::date, 'YYYY') = TO_CHAR((NOW() AT TIME ZONE 'Africa/Cairo')::date, 'YYYY')`;
      }

      // Fetch all sales with aggregated cost and returned amounts
      const { rows: saleRows } = await posDb.query(`
        SELECT
          s.id,
          s.customer_id,
          COALESCE(c.name, s.customer_name, 'عميل غير مسجل') AS doctor_name,
          COALESCE(c.phone, '') AS doctor_phone,
          COALESCE(c.is_vip, FALSE) AS is_vip,
          COALESCE(c.total_debt, 0) AS total_debt,
          COALESCE(s.total_amount, 0) AS total_amount,
          COALESCE(s.delivery_amount, 0) AS delivery_amount,
          COALESCE(s.amount_received, 0) AS amount_received,
          COALESCE(s.paid_amount, 0) AS paid_amount,
          s.credit_paid,
          s.payment_method,
          s.payment_split,
          COALESCE(ret.total_refund, 0) AS total_refund,
          COALESCE(ic.net_cost, 0) AS net_cost
        FROM sales s
        LEFT JOIN customers c ON c.id = s.customer_id
        LEFT JOIN (
          SELECT sale_id, SUM(total_refund) AS total_refund
          FROM returns
          GROUP BY sale_id
        ) ret ON ret.sale_id = s.id
        LEFT JOIN (
          SELECT
            si.sale_id,
            SUM(GREATEST(0, si.quantity - COALESCE(ri_s.ret_qty, 0)) * COALESCE(si.snapshot_purchase_price, p.purchase_price, 0)) AS net_cost
          FROM sale_items si
          LEFT JOIN products p ON p.id = si.product_id
          LEFT JOIN (
            SELECT sale_item_id, SUM(quantity) AS ret_qty
            FROM return_items
            GROUP BY sale_item_id
          ) ri_s ON ri_s.sale_item_id = si.id
          GROUP BY si.sale_id
        ) ic ON ic.sale_id = s.id
        WHERE ${dateFilter}
      `);

      // Settlement discounts per customer
      const discByCustomer = {};
      try {
        const { rows: discRows } = await posDb.query(`
          SELECT cp.customer_id, COALESCE(SUM(cp.discount_amount), 0) AS total_disc
          FROM customer_payments cp
          WHERE ${payDateFilter} AND COALESCE(cp.discount_amount, 0) > 0
          GROUP BY cp.customer_id
        `);
        discRows.forEach((r) => { discByCustomer[r.customer_id] = r2(r.total_disc || 0); });
      } catch (_) {}

      const byDoctor = new Map();
      for (const s of saleRows) {
        const key = s.customer_id ? `c_${s.customer_id}` : `n_${String(s.doctor_name || '').trim().toLowerCase()}`;
        if (!byDoctor.has(key)) {
          byDoctor.set(key, {
            customer_id: s.customer_id || null,
            name: s.doctor_name || 'عميل غير مسجل',
            phone: s.doctor_phone || '',
            is_vip: !!s.is_vip,
            total_debt: r2(s.total_debt || 0),
            invoices_count: 0,
            paid_invoices_count: 0,
            loss_invoices_count: 0,
            paid_revenue: 0,
            gross_profit_pos: 0,
            loss_total: 0,
            settlement_discounts: s.customer_id ? (discByCustomer[s.customer_id] || 0) : 0,
            net_profit: 0,
          });
        }
        const doc = byDoctor.get(key);
        doc.invoices_count += 1;

        const netTotalWithDel = Math.max(0, r2(s.total_amount) - r2(s.total_refund));
        const netGoodsRev = Math.max(0, netTotalWithDel - r2(s.delivery_amount));
        const saleProfit = r2(netGoodsRev - r2(s.net_cost));

        // Determine paid fraction (exact accounting cash-basis / FIFO logic)
        const method = String(s.payment_method || 'cash').toLowerCase();
        let paidFraction = 1;
        if (method === 'credit') {
          if (s.credit_paid === true || String(s.credit_paid) === '1' || String(s.credit_paid) === 'true') {
            paidFraction = 1;
          } else {
            const paidSoFar = r2(s.amount_received) + r2(s.paid_amount);
            paidFraction = netTotalWithDel > 0 ? Math.min(1, Math.max(0, paidSoFar / netTotalWithDel)) : 0;
          }
        } else if (method === 'split') {
          let sp = {};
          try { sp = typeof s.payment_split === 'string' ? JSON.parse(s.payment_split) : (s.payment_split || {}); } catch (_) {}
          const origCredit = r2(sp.credit || 0);
          if (origCredit <= 0 || s.credit_paid === true || String(s.credit_paid) === '1' || String(s.credit_paid) === 'true') {
            paidFraction = 1;
          } else {
            const nonCreditPaid = Math.max(0, r2(s.total_amount) - origCredit);
            const totalPaid = nonCreditPaid + r2(s.paid_amount);
            paidFraction = netTotalWithDel > 0 ? Math.min(1, Math.max(0, totalPaid / netTotalWithDel)) : 0;
          }
        }

        if (paidFraction <= 0.0001) continue; // Unpaid invoice contributes 0 profit!

        doc.paid_invoices_count += 1;
        doc.paid_revenue = r2(doc.paid_revenue + netGoodsRev * paidFraction);
        const realizedProfit = r2(saleProfit * paidFraction);
        if (realizedProfit >= 0) {
          doc.gross_profit_pos = r2(doc.gross_profit_pos + realizedProfit);
        } else {
          doc.loss_invoices_count += 1;
          doc.loss_total = r2(doc.loss_total + Math.abs(realizedProfit));
        }
      }

      let doctors = Array.from(byDoctor.values()).map((d) => {
        const net = r2(d.gross_profit_pos - d.loss_total - d.settlement_discounts);
        const marginPct = d.paid_revenue > 0 ? Math.round((net / d.paid_revenue) * 1000) / 10 : 0;
        return { ...d, net_profit: net, margin_pct: marginPct };
      });

      if (q) {
        doctors = doctors.filter((d) => d.name.toLowerCase().includes(q) || (d.phone || '').includes(q));
      }

      // Sort: default 'asc' (من تحت لفوق — lowest/loss first up to highest profit)
      doctors.sort((a, b) => sort === 'desc' ? (b.net_profit - a.net_profit) : (a.net_profit - b.net_profit));

      // Assign rank numbers
      doctors = doctors.map((d, idx) => ({ ...d, rank: idx + 1 }));

      const summary = {
        doctors_count: doctors.length,
        total_paid_revenue: r2(doctors.reduce((s, d) => s + d.paid_revenue, 0)),
        total_net_profit: r2(doctors.reduce((s, d) => s + d.net_profit, 0)),
        total_losses: r2(doctors.reduce((s, d) => s + d.loss_total, 0)),
        total_settlement_discounts: r2(doctors.reduce((s, d) => s + d.settlement_discounts, 0)),
      };

      res.json({ ok: true, sort, period, summary, doctors });
    } catch (err) {
      console.error('[GET /api/doctor-profits Error]:', err);
      res.status(500).json({ error: 'تعذر حساب أرباح الدكاترة' });
    }
  });
}

module.exports = {
  WALLET_META,
  normalizeWalletCode,
  ensureTreasuryTables,
  recordTreasuryTx,
  recordSaleToTreasury,
  recordReturnToTreasury,
  reverseSaleInTreasury,
  reverseSaleConvertToCreditInTreasury,
  recordCustomerPaymentToTreasury,
  registerTreasuryRoutes,
};
