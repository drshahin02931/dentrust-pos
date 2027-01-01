'use strict';
/**
 * Security Audit (5 Findings) Verification Suite
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5444).
 * NEVER touches production Supabase.
 */
process.env.CUSTOMER_TOKEN_SECRET = 'local-test-secret-key-minimum-32-chars-123456';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

const {
  signCustomerToken,
  verifyCustomerToken,
  requireCustomerAuth,
  signCourierToken,
  verifyCourierToken,
  requireCourierAuth,
} = require('../customer-auth');
const { registerCourierRoutes } = require('../courier-routes');

async function reqJson(baseUrl, method, urlPath, { headers = {}, body = null } = {}) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
  };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-audit5-pg-${Date.now()}`);
  const pgPort = 5444;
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

  let server;
  try {
    // 1. Create isolated local schema
    await pool.query(`
      CREATE TABLE store_settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        customer_code TEXT,
        address TEXT,
        city TEXT DEFAULT 'الإسكندرية',
        clinic_lat NUMERIC,
        clinic_lng NUMERIC
      );
      CREATE TABLE couriers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        username TEXT UNIQUE,
        pin_code TEXT NOT NULL,
        vehicle_info TEXT,
        fixed_fee NUMERIC DEFAULT 35,
        is_active BOOLEAN DEFAULT TRUE,
        is_online BOOLEAN DEFAULT FALSE,
        current_lat NUMERIC DEFAULT 31.111417,
        current_lng NUMERIC DEFAULT 29.787056,
        last_ping_at TIMESTAMPTZ DEFAULT NOW(),
        push_subscription TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE sales (
        id SERIAL PRIMARY KEY,
        date TIMESTAMPTZ DEFAULT NOW(),
        customer_id INTEGER,
        customer_name TEXT,
        customer_phone TEXT,
        total_amount NUMERIC DEFAULT 0,
        delivery_amount NUMERIC DEFAULT 0,
        delivery_type TEXT DEFAULT 'delivery',
        payment_method TEXT DEFAULT 'cash',
        amount_received NUMERIC DEFAULT 0,
        change_due NUMERIC DEFAULT 0,
        vodafone_fee NUMERIC DEFAULT 0,
        payment_split TEXT,
        courier_id INTEGER,
        delivery_status TEXT DEFAULT 'assigned',
        tracking_token TEXT UNIQUE,
        clinic_lat NUMERIC,
        clinic_lng NUMERIC,
        clinic_address TEXT,
        area_label TEXT,
        route_order INTEGER DEFAULT 0,
        assigned_at TIMESTAMPTZ DEFAULT NOW(),
        picked_up_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ,
        driver_collected_cash NUMERIC DEFAULT 0,
        driver_collected_instapay NUMERIC DEFAULT 0,
        driver_collected_vodafone NUMERIC DEFAULT 0,
        driver_collection_notes TEXT,
        custody_settled BOOLEAN DEFAULT FALSE,
        custody_settled_at TIMESTAMPTZ,
        courier_fee_excluded BOOLEAN DEFAULT FALSE,
        dentrust_order_id INTEGER
      );
      CREATE TABLE website_order_alerts (
        id SERIAL PRIMARY KEY,
        dentrust_order_id TEXT,
        status TEXT,
        clinic_lat NUMERIC,
        clinic_lng NUMERIC
      );
      CREATE TABLE promo_codes (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL,
        discount_type TEXT DEFAULT 'percentage',
        discount_value NUMERIC DEFAULT 10,
        min_order_amount NUMERIC DEFAULT 0,
        max_uses INTEGER,
        used_count INTEGER DEFAULT 0,
        expires_at TIMESTAMPTZ,
        is_active BOOLEAN DEFAULT TRUE,
        customer_phone TEXT
      );
      CREATE TABLE push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        customer_id INTEGER,
        customer_phone TEXT,
        customer_code TEXT,
        customer_name TEXT,
        device_info TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE clinic_inventory_items (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        quantity NUMERIC DEFAULT 1
      );
    `);

    // Seed 2 customers, 2 couriers, 2 sales, 2 personal promos
    await pool.query(`
      INSERT INTO customers (id, name, phone, customer_code, address) VALUES
        (101, 'Dr. Ahmed', '01011111111', 'C101', 'Smouha Clinic'),
        (102, 'Dr. Mona',  '01022222222', 'C102', 'Roushdy Clinic');
      INSERT INTO couriers (id, name, phone, username, pin_code, fixed_fee, is_active) VALUES
        (1, 'Driver One', '01110000001', 'driver1', '1234', 35, TRUE),
        (2, 'Driver Two', '01110000002', 'driver2', '5678', 35, TRUE);
      INSERT INTO sales (id, customer_id, customer_name, customer_phone, total_amount, delivery_amount, courier_id, delivery_status, tracking_token, clinic_lat, clinic_lng, clinic_address) VALUES
        (601, 101, 'Dr. Ahmed', '01011111111', 1500, 35, 1, 'picked_up', 'secret-track-601-xyz', 31.2136, 29.9462, 'Smouha'),
        (602, 102, 'Dr. Mona',  '01022222222', 2400, 35, 2, 'assigned',  'secret-track-602-abc', 31.2292, 29.9515, 'Roushdy');
      INSERT INTO promo_codes (code, discount_type, discount_value, customer_phone, is_active) VALUES
        ('AHMED20', 'percentage', 20, '01011111111', TRUE),
        ('MONA50',  'fixed',      50, '01022222222', TRUE);
      INSERT INTO clinic_inventory_items (customer_id, name, quantity) VALUES
        (101, 'Composite A2', 5),
        (102, 'Bonding Agent', 9);
    `);

    // 2. Mount real courier-routes + mirrored server.js handlers on local Express app
    const app = express();
    app.use(express.json());
    // Optional test header to simulate POS staff session
    app.use((req, _res, next) => {
      if (req.headers['x-test-pos-staff'] === '1') {
        req.session = { user_id: 1, role: 'admin' };
      } else {
        req.session = {};
      }
      next();
    });

    const webCors = (_req, _res, next) => next();
    const isMgr = (req, res, next) => (req.session?.user_id ? next() : res.status(401).json({ error: 'auth' }));
    const getSettings = async () => ({ store_lat: '31.111417', store_lng: '29.787056', store_location_label: 'Agamy' });
    registerCourierRoutes(app, { posDb: pool, BASE: '', isMgr, webCors, renderPage: (_q, s) => s.send('ok'), getSettings, webpush: null });

    // Mirror server.js resolveClinicCustomer + /api/clinic/overview
    async function resolveClinicCustomer(req) {
      const isPosStaff = Boolean(req.session?.user_id);
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const payload = bearer ? verifyCustomerToken(bearer) : null;
      if (payload && payload.cid) {
        const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [payload.cid]);
        return rows[0] || null;
      }
      if (isPosStaff) {
        const cid = req.query.customer_id || req.body?.customer_id;
        if (cid) {
          const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1 LIMIT 1', [parseInt(cid, 10)]);
          return rows[0] || null;
        }
      }
      return null;
    }

    app.get('/api/clinic/overview', async (req, res) => {
      const cust = await resolveClinicCustomer(req);
      if (!cust) return res.status(401).json({ error: 'يرجى تسجيل الدخول بحساب الدكتور أولاً' });
      const { rows } = await pool.query('SELECT * FROM clinic_inventory_items WHERE customer_id = $1', [cust.id]);
      res.json({ ok: true, customer_id: cust.id, items: rows });
    });

    // Mirror server.js GET /api/promo/customer-active
    app.get('/api/promo/customer-active', requireCustomerAuth, async (req, res) => {
      const { rows: [cust] } = await pool.query('SELECT phone FROM customers WHERE id = $1', [req.authCustomerId]);
      const rawPhone = String(cust?.phone || '').replace(/\D/g, '');
      const phoneVariants = [...new Set([rawPhone, rawPhone.slice(-10)])].filter(Boolean);
      const { rows } = await pool.query(
        `SELECT code, discount_type, discount_value FROM promo_codes WHERE is_active = TRUE AND customer_phone = ANY($1::text[])`,
        [phoneVariants]
      );
      res.json({ ok: true, promos: rows });
    });

    // Mirror server.js POST /api/push/subscribe
    app.post('/api/push/subscribe', async (req, res) => {
      const { endpoint, keys, customer_phone, customer_code } = req.body || {};
      if (!endpoint || !keys?.p256dh || !keys?.auth) return res.status(400).json({ error: 'missing fields' });
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const authPayload = bearer ? verifyCustomerToken(bearer) : null;
      const isPosStaff = Boolean(req.session?.user_id);
      const wantsCustomerLink = Boolean(customer_phone || customer_code);
      if (wantsCustomerLink && !authPayload && !isPosStaff) {
        return res.status(401).json({ error: 'يرجى تسجيل الدخول لربط الإشعارات بحسابك' });
      }
      let resolvedCustomerId = authPayload ? authPayload.cid : null;
      let resolvedPhone = null;
      if (resolvedCustomerId) {
        const { rows: [c] } = await pool.query('SELECT id, phone FROM customers WHERE id = $1', [resolvedCustomerId]);
        if (c) resolvedPhone = c.phone;
      }
      await pool.query(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, customer_id, customer_phone)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (endpoint) DO UPDATE SET customer_id = EXCLUDED.customer_id, customer_phone = EXCLUDED.customer_phone`,
        [endpoint, keys.p256dh, keys.auth, resolvedCustomerId, resolvedPhone]
      );
      res.json({ ok: true, customer_id: resolvedCustomerId, customer_phone: resolvedPhone });
    });

    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const dr1Token = signCustomerToken(101);
    const dr2Token = signCustomerToken(102);

    // ════════════════════════════════════════════════════════════════════════
    // TEST 1: Finding #1 — Courier API Auth & Cross-Courier Isolation
    // ════════════════════════════════════════════════════════════════════════
    const cNoAuthMe = await reqJson(baseUrl, 'GET', '/api/courier/me?courier_id=1');
    assert.strictEqual(cNoAuthMe.status, 401, 'Unauthenticated /api/courier/me must return 401');

    const cNoAuthDeliver = await reqJson(baseUrl, 'POST', '/api/courier/deliver-order', {
      body: { courier_id: 1, sale_id: 601, collected_cash: 0, mark_delivered: true },
    });
    assert.strictEqual(cNoAuthDeliver.status, 401, 'Unauthenticated /api/courier/deliver-order must return 401');

    const cLogin = await reqJson(baseUrl, 'POST', '/api/courier/login', {
      body: { username: 'driver1', password: '1234' },
    });
    assert.strictEqual(cLogin.status, 200, 'Valid courier login must succeed');
    assert.ok(cLogin.data.courier_token, 'Courier login must return signed courier_token');
    const c1Token = cLogin.data.courier_token;
    assert.strictEqual(verifyCourierToken(c1Token).courier_id, 1, 'Courier token must decode to courier 1');

    // Driver 1 tries to spoof courier_id=2 -> MUST still receive ONLY Driver 1's own data!
    const cSpoof = await reqJson(baseUrl, 'GET', '/api/courier/me?courier_id=2', {
      headers: { Authorization: `Bearer ${c1Token}` },
    });
    assert.strictEqual(cSpoof.status, 200, 'Authenticated driver /api/courier/me must return 200');
    assert.strictEqual(cSpoof.data.courier.id, 1, 'Driver 1 must NEVER see Driver 2 data even with courier_id=2');
    assert.strictEqual(cSpoof.data.active_orders.every(o => o.id === 601), true, 'Driver 1 must only see order 601');

    // POS staff admin session CAN still inspect Driver 2
    const cAdmin = await reqJson(baseUrl, 'GET', '/api/courier/me?courier_id=2', {
      headers: { 'x-test-pos-staff': '1' },
    });
    assert.strictEqual(cAdmin.status, 200, 'POS staff session must still access /api/courier/me?courier_id=2');
    assert.strictEqual(cAdmin.data.courier.id, 2, 'POS staff sees Driver 2');
    console.log('PASS [1/5] Courier API Auth & Cross-Courier Isolation');

    // ════════════════════════════════════════════════════════════════════════
    // TEST 2: Finding #2 — Manage My Clinic OS Auth (/api/clinic/*)
    // ════════════════════════════════════════════════════════════════════════
    const clNoAuth = await reqJson(baseUrl, 'GET', '/api/clinic/overview?customer_id=101&phone=01011111111');
    assert.strictEqual(clNoAuth.status, 401, 'Unauthenticated /api/clinic/overview must return 401');

    // Dr. 1 passes Dr. 2's customer_id & phone in query -> MUST still only see Dr. 1's clinic!
    const clSpoof = await reqJson(baseUrl, 'GET', '/api/clinic/overview?customer_id=102&phone=01022222222', {
      headers: { Authorization: `Bearer ${dr1Token}` },
    });
    assert.strictEqual(clSpoof.status, 200, 'Authenticated Dr. 1 clinic overview must return 200');
    assert.strictEqual(clSpoof.data.customer_id, 101, 'Dr. 1 must NEVER access Dr. 2 clinic inventory');
    assert.strictEqual(clSpoof.data.items[0].name, 'Composite A2', 'Dr. 1 gets only Dr. 1 inventory');
    console.log('PASS [2/5] Manage My Clinic OS Auth & Doctor Isolation');

    // ════════════════════════════════════════════════════════════════════════
    // TEST 3: Finding #3 — Delivery Tracking & Confirm-Receipt IDOR
    // ════════════════════════════════════════════════════════════════════════
    const trNoAuth = await reqJson(baseUrl, 'GET', '/api/delivery/track?sale_id=601');
    assert.strictEqual(trNoAuth.status, 401, 'Unauthenticated /api/delivery/track?sale_id=601 must return 401');

    const trWrongDr = await reqJson(baseUrl, 'GET', '/api/delivery/track?sale_id=601', {
      headers: { Authorization: `Bearer ${dr2Token}` },
    });
    assert.strictEqual(trWrongDr.status, 403, 'Dr. 2 requesting Dr. 1 sale_id must return 403');

    const trOwnerDr = await reqJson(baseUrl, 'GET', '/api/delivery/track?sale_id=601', {
      headers: { Authorization: `Bearer ${dr1Token}` },
    });
    assert.strictEqual(trOwnerDr.status, 200, 'Dr. 1 requesting own sale_id with token must return 200');

    const trSecretTok = await reqJson(baseUrl, 'GET', '/api/delivery/track?token=secret-track-601-xyz');
    assert.strictEqual(trSecretTok.status, 200, 'Public tracking link with secret token must return 200');

    const cfNoAuth = await reqJson(baseUrl, 'POST', '/api/delivery/confirm-receipt', { body: { sale_id: 601 } });
    assert.strictEqual(cfNoAuth.status, 401, 'Unauthenticated confirm-receipt by sale_id must return 401');

    const cfWrongDr = await reqJson(baseUrl, 'POST', '/api/delivery/confirm-receipt', {
      headers: { Authorization: `Bearer ${dr2Token}` },
      body: { sale_id: 601 },
    });
    assert.strictEqual(cfWrongDr.status, 403, 'Dr. 2 confirm-receipt on Dr. 1 sale_id must return 403');
    console.log('PASS [3/5] Delivery Tracking & Confirm-Receipt IDOR Protection');

    // ════════════════════════════════════════════════════════════════════════
    // TEST 4: Finding #4 — Personal Promo Code Disclosure
    // ════════════════════════════════════════════════════════════════════════
    const prNoAuth = await reqJson(baseUrl, 'GET', '/api/promo/customer-active?phone=01022222222');
    assert.strictEqual(prNoAuth.status, 401, 'Unauthenticated /api/promo/customer-active must return 401');

    const prDr1Spoof = await reqJson(baseUrl, 'GET', '/api/promo/customer-active?phone=01022222222', {
      headers: { Authorization: `Bearer ${dr1Token}` },
    });
    assert.strictEqual(prDr1Spoof.status, 200, 'Authenticated Dr. 1 promo lookup must return 200');
    assert.deepStrictEqual(prDr1Spoof.data.promos.map(p => p.code), ['AHMED20'], 'Dr. 1 must only see AHMED20, never MONA50');
    console.log('PASS [4/5] Personal Promo Code Disclosure Protection');

    // ════════════════════════════════════════════════════════════════════════
    // TEST 5: Finding #5 — Push Subscription Hijacking
    // ════════════════════════════════════════════════════════════════════════
    const puNoAuth = await reqJson(baseUrl, 'POST', '/api/push/subscribe', {
      body: {
        endpoint: 'https://push.example/attacker',
        keys: { p256dh: 'k1', auth: 'a1' },
        customer_phone: '01022222222',
      },
    });
    assert.strictEqual(puNoAuth.status, 401, 'Binding push subscription to customer phone without token must return 401');

    const puDr1Spoof = await reqJson(baseUrl, 'POST', '/api/push/subscribe', {
      headers: { Authorization: `Bearer ${dr1Token}` },
      body: {
        endpoint: 'https://push.example/dr1-device',
        keys: { p256dh: 'k2', auth: 'a2' },
        customer_phone: '01022222222', // tries to hijack Dr. 2's notifications
      },
    });
    assert.strictEqual(puDr1Spoof.status, 200, 'Authenticated push subscribe must return 200');
    assert.strictEqual(puDr1Spoof.data.customer_id, 101, 'Push subscription must bind to token owner (101), never spoofed phone');
    assert.strictEqual(puDr1Spoof.data.customer_phone, '01011111111', 'Push phone must be resolved from DB for token owner');
    console.log('PASS [5/5] Push Subscription Hijacking Protection');

    // ════════════════════════════════════════════════════════════════════════
    // STATIC CHECKS: Verify real server.js + frontend callers are wired
    // ════════════════════════════════════════════════════════════════════════
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes("app.get(`${BASE}/api/promo/customer-active`, webCors, requireCustomerAuth"), 'server.js must protect /api/promo/customer-active with requireCustomerAuth');
    assert.ok(serverSrc.includes('يرجى تسجيل الدخول لربط الإشعارات بحسابك'), 'server.js must protect /api/push/subscribe customer binding');
    assert.ok(serverSrc.includes('verifyCustomerToken(bearerTok)'), 'server.js resolveClinicCustomer must verify Bearer customer token');

    const driverSrc = fs.readFileSync(path.join(__dirname, '..', 'views', 'driver_app.ejs'), 'utf8');
    assert.ok(driverSrc.includes("const TOKEN_KEY = 'dentrust_courier_token'"), 'driver_app.ejs must store courier_token');
    assert.ok(driverSrc.includes('courierAuthHeaders'), 'driver_app.ejs must send courierAuthHeaders');

    console.log('ALL 5 SECURITY AUDIT FIXES VERIFIED SUCCESSFULLY!');
  } finally {
    if (server) await new Promise(r => server.close(r));
    await pool.end().catch(() => {});
    await Promise.race([pg.stop().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
