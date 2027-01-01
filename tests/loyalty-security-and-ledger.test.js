'use strict';
/**
 * Loyalty Security, Stock Deduction, Per-Lot Expiry & Admin Adjust Verification Suite
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5443).
 * NEVER touches production Supabase.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

const {
  DEFAULT_POINTS_EXPIRY_DAYS,
  getPointsExpiryDays,
  reconcileCustomerPoints,
  grantCustomerPoints,
  deductCustomerPointsFifo,
} = require('../loyalty-ledger');

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-loyalty-pg-${Date.now()}`);
  const pgPort = 5443;
  const dbUrl = `postgresql://postgres:postgres@127.0.0.1:${pgPort}/postgres`;
  assert(!dbUrl.includes('supabase'), 'SAFETY: Test must NEVER run against Supabase');

  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port: pgPort,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });

  await pg.initialise();
  await pg.start();
  const pool = new Pool({ connectionString: dbUrl });

  try {
    await pool.query(`
      CREATE TABLE store_settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        customer_code TEXT,
        barcode TEXT,
        points_balance INTEGER DEFAULT 0,
        points_expires_at TIMESTAMPTZ
      );
      CREATE TABLE customer_points_ledger (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        points_earned INTEGER NOT NULL,
        points_remaining INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'order',
        reference_id TEXT,
        reason TEXT DEFAULT '',
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        stock INTEGER DEFAULT 0,
        price NUMERIC(10,2) DEFAULT 0,
        purchase_price NUMERIC(10,2) DEFAULT 0
      );
      CREATE TABLE loyalty_rewards (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        points_cost INTEGER NOT NULL,
        active BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE product_movement_logs (
        id SERIAL PRIMARY KEY,
        product_id INTEGER,
        product_name TEXT NOT NULL,
        movement_type TEXT NOT NULL,
        reference_id INTEGER,
        reference_title TEXT,
        quantity_change INTEGER NOT NULL,
        quantity_before INTEGER NOT NULL DEFAULT 0,
        quantity_after INTEGER NOT NULL DEFAULT 0,
        unit_price NUMERIC DEFAULT 0,
        unit_cost NUMERIC DEFAULT 0,
        user_name TEXT,
        notes TEXT
      );
      CREATE TABLE customer_audit_logs (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER,
        customer_code TEXT,
        customer_name TEXT,
        action_type TEXT,
        details TEXT,
        current_phones TEXT,
        user_name TEXT
      );
    `);

    // Seed default 180-day setting, customer, products, and rewards
    await pool.query(`INSERT INTO store_settings (key, value) VALUES ('points_expiry_days', '180')`);
    await pool.query(`INSERT INTO customers (id, name, phone, customer_code, points_balance) VALUES (1, 'Dr. Test', '01012345678', 'DT-1', 0)`);
    await pool.query(`
      INSERT INTO public.products (id, name, stock, price, purchase_price)
      VALUES
        (10, 'Dental Mirror Gift', 5, 100, 60),
        (11, 'Out Of Stock Gift', 0, 150, 90)
    `);
    await pool.query(`
      INSERT INTO loyalty_rewards (id, product_id, points_cost, active)
      VALUES
        (1, 10, 200, TRUE),
        (2, 10, 100, FALSE),
        (3, 11, 50, TRUE)
    `);

    // TEST 1: Configurable expiry setting defaults to 180 days (6 months) and reads store_settings
    const d1 = await getPointsExpiryDays(pool);
    assert.strictEqual(d1, DEFAULT_POINTS_EXPIRY_DAYS);
    assert.strictEqual(d1, 180);
    await pool.query(`UPDATE store_settings SET value = '90' WHERE key = 'points_expiry_days'`);
    const d2 = await getPointsExpiryDays(pool);
    assert.strictEqual(d2, 90);
    await pool.query(`UPDATE store_settings SET value = '180' WHERE key = 'points_expiry_days'`);
    console.log('PASS 1: Configurable points_expiry_days (default 180 days = 6 months)');

    // TEST 2: Independent per-lot expiry — expired lot zeroes out WITHOUT touching newer valid lot!
    await pool.query(`
      INSERT INTO customer_points_ledger (customer_id, points_earned, points_remaining, source, expires_at)
      VALUES
        (1, 100, 100, 'old_order', NOW() - INTERVAL '1 day'),
        (1, 120, 120, 'recent_order', NOW() + INTERVAL '10 days')
    `);
    await grantCustomerPoints(pool, { customerId: 1, points: 150, source: 'new_order', reason: 'New order' });
    const stateAfterReconcile = await reconcileCustomerPoints(pool, 1);
    assert.strictEqual(stateAfterReconcile.points_balance, 270, 'Expected 120 + 150 = 270 (expired 100 dropped)');
    console.log('PASS 2: Independent per-lot expiry drops ONLY expired lot (100) and keeps valid lots (270)');

    // TEST 3: FIFO deduction consumes soonest-expiring lot (120) BEFORE newer 180-day lot (150)
    const ded = await deductCustomerPointsFifo(pool, { customerId: 1, points: 140 });
    assert.strictEqual(ded.ok, true);
    assert.strictEqual(ded.points_balance, 130);
    const { rows: lotsAfter } = await pool.query(
      'SELECT source, points_remaining FROM customer_points_ledger WHERE customer_id = 1 ORDER BY id ASC'
    );
    assert.strictEqual(lotsAfter[0].points_remaining, 0); // expired lot
    assert.strictEqual(lotsAfter[1].points_remaining, 0); // soonest-expiring lot fully consumed first
    assert.strictEqual(lotsAfter[2].points_remaining, 130); // 20 taken from newer lot
    console.log('PASS 3: FIFO deduction consumes soonest-expiring lot first');

    // TEST 4: Authoritative DB redeem + stock deduction + movement log ("هدية استبدال")
    // Grant 100 more points -> total 230 (enough for reward #1 costing 200 in DB)
    await grantCustomerPoints(pool, { customerId: 1, points: 100, source: 'admin_adjust', reason: 'Bonus' });

    // Simulate exact transactional redeem logic from POST /api/customer/redeem
    async function runRedeem(rewardId, clientSpoofedCost) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [reward] } = await client.query(
          `SELECT lr.id, lr.product_id, lr.points_cost, lr.active, p.name AS product_name, p.stock AS quantity, p.purchase_price
           FROM loyalty_rewards lr JOIN public.products p ON p.id = lr.product_id WHERE lr.id = $1`,
          [rewardId]
        );
        if (!reward || reward.active !== true) {
          await client.query('ROLLBACK');
          return { status: 404 };
        }
        // Strictly ignore clientSpoofedCost!
        const cost = parseInt(reward.points_cost, 10);
        const { rows: [locked] } = await client.query('SELECT stock FROM public.products WHERE id = $1 FOR UPDATE', [reward.product_id]);
        const qtyBefore = parseInt(locked.stock, 10);
        if (qtyBefore < 1) {
          await client.query('ROLLBACK');
          return { status: 400, error: 'out_of_stock' };
        }
        const dRes = await deductCustomerPointsFifo(client, { customerId: 1, points: cost });
        if (!dRes.ok) {
          await client.query('ROLLBACK');
          return { status: 400, error: 'insufficient_points' };
        }
        await client.query('UPDATE public.products SET stock = $1 WHERE id = $2', [qtyBefore - 1, reward.product_id]);
        await client.query(
          `INSERT INTO product_movement_logs (product_id, product_name, movement_type, reference_id, reference_title, quantity_change, quantity_before, quantity_after, unit_price, unit_cost, user_name, notes)
           VALUES ($1, $2, 'هدية استبدال', $3, $4, -1, $5, $6, 0, $7, 'الموقع', $8)`,
          [reward.product_id, reward.product_name, reward.id, 'استبدال هدية', qtyBefore, qtyBefore - 1, reward.purchase_price, `cost=${cost}`]
        );
        await client.query('COMMIT');
        return { status: 200, newBalance: dRes.points_balance, chargedCost: cost };
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }

    // 4a. Inactive reward rejected with 404
    const resInactive = await runRedeem(2, 1);
    assert.strictEqual(resInactive.status, 404, 'Inactive reward must be rejected');

    // 4b. Out-of-stock reward rejected with 400 (0 points deducted)
    const resOos = await runRedeem(3, 1);
    assert.strictEqual(resOos.status, 400);
    assert.strictEqual(resOos.error, 'out_of_stock');

    // 4c. Client spoofs points_cost=1 -> server charges real DB 200 pts, deducts stock 5->4, logs "هدية استبدال"
    const resOk = await runRedeem(1, 1);
    assert.strictEqual(resOk.status, 200);
    assert.strictEqual(resOk.chargedCost, 200, 'Server must charge real DB cost 200, NEVER spoofed 1');
    assert.strictEqual(resOk.newBalance, 30, '230 - 200 = 30 remaining');

    const { rows: [pAfter] } = await pool.query('SELECT stock FROM public.products WHERE id = 10');
    assert.strictEqual(pAfter.stock, 4, 'Product stock must decrement from 5 to 4');

    const { rows: [mov] } = await pool.query("SELECT * FROM product_movement_logs WHERE movement_type = 'هدية استبدال'");
    assert.ok(mov, 'Movement log with type "هدية استبدال" must exist');
    assert.strictEqual(mov.quantity_change, -1);
    assert.strictEqual(mov.quantity_before, 5);
    assert.strictEqual(mov.quantity_after, 4);
    console.log('PASS 4: Redeem ignores spoofed cost, rejects inactive/OOS, deducts stock 5->4, logs "هدية استبدال"');

    // TEST 5: Admin adjust cannot over-deduct below zero
    const overDeduct = await deductCustomerPointsFifo(pool, { customerId: 1, points: 999 });
    assert.strictEqual(overDeduct.ok, false, 'Over-deduction must be rejected');
    assert.strictEqual(overDeduct.points_balance, 30, 'Balance must stay untouched at 30');
    console.log('PASS 5: Over-deduction blocked cleanly (balance stays 30)');

    console.log('\nALL 5 LOYALTY SECURITY & LEDGER TESTS PASSED!');
  } finally {
    await pool.end().catch(() => {});
    await Promise.race([pg.stop().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
