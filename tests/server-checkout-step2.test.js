'use strict';
/**
 * Step 2 Verification Suite — Authoritative Server-Side Website Checkout
 * Runs against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5439).
 * NEVER touches production Supabase.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

process.env.CUSTOMER_TOKEN_SECRET = 'test_step2_checkout_secret_at_least_32_chars_long_12345';

const { signCustomerToken } = require('../customer-auth');
const { registerWebsiteCheckoutRoutes } = require('../website-checkout');

function httpRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (_) {}
          resolve({ status: res.statusCode, json, raw: data });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-step2-pg-${Date.now()}`);
  const pgPort = 5439;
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
  let syncCalls = [];

  try {
    // Set up minimal isolated schema matching public + pos_data tables used by checkout
    await pool.query(`
      CREATE TABLE public.products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        price NUMERIC(10,2) NOT NULL DEFAULT 0,
        wholesale_price NUMERIC(10,2),
        wholesale_min_qty INTEGER DEFAULT 0,
        stock INTEGER DEFAULT 0,
        is_sold_out BOOLEAN DEFAULT FALSE,
        is_hidden BOOLEAN DEFAULT FALSE,
        checkbox_values TEXT
      );
      CREATE TABLE public.orders (
        id SERIAL PRIMARY KEY,
        customer_name TEXT,
        phone TEXT,
        city TEXT,
        region TEXT,
        street TEXT,
        building_number TEXT,
        landmark TEXT,
        total_price NUMERIC(10,2),
        shipping_fee NUMERIC(10,2),
        payment_method TEXT,
        instapay_amount NUMERIC(10,2),
        promo_code TEXT,
        discount_amount NUMERIC(10,2),
        clinic_lat NUMERIC,
        clinic_lng NUMERIC,
        status TEXT DEFAULT 'pending',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE public.order_items (
        id SERIAL PRIMARY KEY,
        order_id INTEGER REFERENCES public.orders(id) ON DELETE CASCADE,
        product_id INTEGER,
        product_name TEXT,
        quantity INTEGER,
        unit_price NUMERIC(10,2),
        selected_option TEXT
      );
      CREATE TABLE public.settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE store_settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
      CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        name TEXT,
        phone TEXT,
        addresses TEXT,
        is_vip BOOLEAN DEFAULT FALSE,
        customer_code TEXT
      );
      CREATE TABLE sales (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER,
        promo_code TEXT
      );
      CREATE TABLE promo_codes (
        id SERIAL PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        discount_type TEXT NOT NULL,
        discount_value NUMERIC(10,2) NOT NULL,
        min_order NUMERIC(10,2) DEFAULT 0,
        max_uses INTEGER DEFAULT 0,
        usage_count INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT TRUE,
        expires_at TIMESTAMPTZ,
        customer_phone TEXT,
        once_per_customer BOOLEAN DEFAULT TRUE,
        exclude_bulk BOOLEAN DEFAULT TRUE
      );
      CREATE TABLE promo_code_usages (
        id SERIAL PRIMARY KEY,
        promo_id INTEGER,
        code TEXT,
        customer_phone TEXT,
        sale_id INTEGER,
        order_id TEXT,
        discount_amount NUMERIC(10,2)
      );
    `);

    // Seed realistic products (including exact tova guard alcohol variants from production!)
    await pool.query(
      `INSERT INTO public.products (id, name, price, wholesale_price, wholesale_min_qty, stock, is_sold_out, is_hidden, checkbox_values)
       VALUES
         (101, 'tova guard alcohol', 80.00, 75.00, 10, 16, FALSE, FALSE, $1),
         (102, 'Composite Syringe A2', 250.00, NULL, 0, 5, FALSE, FALSE, NULL)`,
      [
        JSON.stringify({
          'حجم::1لتر': { checked: true, stock: 13, min_stock: 5, sale_price: 80, wholesale_price: 75 },
          'حجم::5 لتر': { checked: true, stock: 3, min_stock: 2, sale_price: 350, wholesale_price: 340 },
        }),
      ]
    );

    // Seed shipping settings (Alexandria default 50, Smouha district 40, outside Alex 150)
    await pool.query(
      `INSERT INTO store_settings (key, value) VALUES ('website_shipping_settings', $1)`,
      [JSON.stringify({ defaultFee: 50, cityFees: { Alexandria: 50 }, districtFees: { سموحة: 40 } })]
    );

    // Seed promo codes
    await pool.query(`
      INSERT INTO promo_codes (code, discount_type, discount_value, min_order, max_uses, is_active, exclude_bulk)
      VALUES
        ('SAVE10', 'percentage', 10, 100, 100, TRUE, TRUE),
        ('EXPIRED50', 'fixed', 50, 0, 100, TRUE, TRUE)
    `);
    await pool.query(`UPDATE promo_codes SET expires_at = NOW() - INTERVAL '1 day' WHERE code='EXPIRED50'`);

    // Seed a regular customer & VIP customer
    await pool.query(`
      INSERT INTO customers (id, name, phone, is_vip, customer_code)
      VALUES
        (1, 'Dr. Ahmed', '01011112222', FALSE, 'DT-1001'),
        (2, 'Dr. VIP', '01099998888', TRUE, 'VIP-2001')
    `);

    const app = express();
    app.use(express.json());
    registerWebsiteCheckoutRoutes(app, {
      BASE: '',
      posDb: pool,
      dentrustDb: pool,
      webCors: cors(),
      processOrderPlacedSync: async (payload) => {
        syncCalls.push(payload);
        return { ok: true, sale_id: 999 };
      },
    });

    server = app.listen(0);
    const port = server.address().port;

    const authHeaders1 = { Authorization: `Bearer ${signCustomerToken(1)}` };
    const authHeaders2 = { Authorization: `Bearer ${signCustomerToken(2)}` };

    // TEST 0: Unauthenticated direct POST /api/website/checkout must be rejected with 401
    const r0 = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Unauth Guest',
      phone: '01011112222',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'شارع فوزي معاذ',
      items: [{ productId: 102, quantity: 1 }],
    });
    assert.strictEqual(r0.status, 401, `Unauthenticated checkout must return 401, got ${r0.status}`);
    console.log('PASS 0: Unauthenticated direct checkout rejected with 401');

    // TEST 1: Normal retail checkout with district shipping fee (Smouha = 40) + Clinic 1 GPS pin
    const r1 = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Dr. Ahmed',
      phone: '01011112222',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'شارع فوزي معاذ',
      clinicLat: 31.2156,
      clinicLng: 29.9553,
      items: [{ productId: 102, quantity: 2 }],
    }, authHeaders1);
    assert.strictEqual(r1.status, 201, `Test 1 failed: ${r1.raw}`);
    assert.strictEqual(r1.json.items[0].unitPrice, 250);
    assert.strictEqual(r1.json.shippingFee, 40);
    assert.strictEqual(r1.json.totalPrice, 540);
    assert.strictEqual(r1.json.clinicLat, 31.2156);
    assert.strictEqual(r1.json.clinicLng, 29.9553);
    assert.ok(r1.json.orderToken, 'Expected signed orderToken');
    assert.strictEqual(syncCalls.length, 1);
    const { rows: [savedO1] } = await pool.query('SELECT clinic_lat, clinic_lng FROM public.orders WHERE id=$1', [r1.json.id]);
    assert.strictEqual(Number(savedO1.clinic_lat), 31.2156, 'public.orders must persist clinic_lat per order');
    assert.strictEqual(Number(savedO1.clinic_lng), 29.9553, 'public.orders must persist clinic_lng per order');
    const { rows: [custAfter1] } = await pool.query('SELECT addresses FROM customers WHERE id=1');
    const addrs1 = JSON.parse(custAfter1.addresses || '[]');
    assert.strictEqual(addrs1.length, 1);
    assert.strictEqual(Number(addrs1[0].lat), 31.2156, 'Clinic 1 GPS must be saved inside customers.addresses');
    console.log('PASS 1: Normal retail checkout + server shipping fee + per-order & per-clinic GPS + POS sync');

    // TEST 2: Price tampering attack (client sends unitPrice=1, totalPrice=1, discountAmount=9999, shippingFee=0)
    const r2 = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Attacker',
      phone: '01022223333',
      city: 'Cairo',
      region: 'Nasr City',
      street: 'Abbas El Akkad',
      unitPrice: 1,
      totalPrice: 1,
      discountAmount: 9999,
      shippingFee: 0,
      items: [{ productId: 101, quantity: 2, selectedOption: '1لتر', unitPrice: 1 }],
    }, authHeaders1);
    assert.strictEqual(r2.status, 201, `Test 2 failed: ${r2.raw}`);
    assert.strictEqual(r2.json.items[0].unitPrice, 80, 'Server must ignore client unitPrice=1');
    assert.strictEqual(r2.json.shippingFee, 150, 'Cairo must be 150 EGP shipping');
    assert.strictEqual(r2.json.discountAmount, 0, 'Server must ignore client discountAmount=9999');
    assert.strictEqual(r2.json.totalPrice, 310, 'Expected 2*80 + 150 = 310');
    console.log('PASS 2: Price tampering completely ignored by server');

    // TEST 3: Mix-and-match per-variant wholesale (7x 1L @ 75 + 3x 5L @ 340 = 1545; VIP free shipping = 0)
    const r3 = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Dr. VIP',
      phone: '01099998888',
      city: 'Cairo',
      region: 'Maadi',
      street: 'Road 9',
      items: [
        { productId: 101, quantity: 7, selectedOption: '1لتر' },
        { productId: 101, quantity: 3, selectedOption: '5 لتر' },
      ],
    }, authHeaders2);
    assert.strictEqual(r3.status, 201, `Test 3 failed: ${r3.raw}`);
    assert.strictEqual(r3.json.items[0].unitPrice, 75);
    assert.strictEqual(r3.json.items[1].unitPrice, 340, '5L variant must use 340, NEVER 75');
    assert.strictEqual(r3.json.shippingFee, 0, 'VIP customer gets free shipping');
    assert.strictEqual(r3.json.totalPrice, 1545);
    console.log('PASS 3: Per-variant wholesale (75 & 340) + VIP free shipping');

    // TEST 4: Combined stock overflow across two lines for same variant (1L stock is 13; requesting 8 + 6 = 14)
    const { rows: [{ count: beforeOrders }] } = await pool.query('SELECT COUNT(*)::int AS count FROM public.orders');
    const r4 = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Dr. Overflow',
      phone: '01033334444',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'Test St',
      items: [
        { productId: 101, quantity: 8, selectedOption: '1لتر' },
        { productId: 101, quantity: 6, selectedOption: '1لتر' },
      ],
    }, authHeaders1);
    assert.strictEqual(r4.status, 400, `Test 4 should reject with 400, got ${r4.status}`);
    const { rows: [{ count: afterOrders }] } = await pool.query('SELECT COUNT(*)::int AS count FROM public.orders');
    assert.strictEqual(afterOrders, beforeOrders, 'Zero rows must be inserted on stock overflow');
    console.log('PASS 4: Combined stock overflow rejected with 400 and zero DB writes');

    // TEST 5: Promo code validation (valid SAVE10 -> 10% off 500 = 50; expired EXPIRED50 -> 400)
    const r5Bad = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Dr. Promo',
      phone: '01044445555',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'Test St',
      promoCode: 'EXPIRED50',
      items: [{ productId: 102, quantity: 2 }],
    }, authHeaders1);
    assert.strictEqual(r5Bad.status, 400, 'Expired promo code must be rejected');

    const r5Good = await httpRequest(port, 'POST', '/api/website/checkout', {
      customerName: 'Dr. Promo',
      phone: '01044445555',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'Test St',
      promoCode: 'SAVE10',
      items: [{ productId: 102, quantity: 2 }],
    }, authHeaders1);
    assert.strictEqual(r5Good.status, 201, `Test 5 good failed: ${r5Good.raw}`);
    assert.strictEqual(r5Good.json.discountAmount, 50);
    assert.strictEqual(r5Good.json.totalPrice, 490); // 500 - 50 + 40 shipping
    console.log('PASS 5: Valid promo applied server-side, expired promo rejected');

    // TEST 6: GET /api/website/orders/:id protected by signed orderToken or matching customer Bearer token
    const orderId1 = r1.json.id;
    const token1 = r1.json.orderToken;

    const r6NoAuth = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}`);
    assert.strictEqual(r6NoAuth.status, 401, 'Missing token must return 401');

    const r6BadToken = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}?token=fake.token`);
    assert.strictEqual(r6BadToken.status, 401, 'Invalid token must return 401');

    const r6WrongOrderToken = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}?token=${encodeURIComponent(r2.json.orderToken)}`);
    assert.strictEqual(r6WrongOrderToken.status, 401, 'Token for another order must return 401');

    const r6GoodToken = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}?token=${encodeURIComponent(token1)}`);
    assert.strictEqual(r6GoodToken.status, 200);
    assert.strictEqual(r6GoodToken.json.id, orderId1);
    assert.strictEqual(r6GoodToken.json.totalPrice, 540);

    const cust1Token = signCustomerToken(1); // Dr. Ahmed (01011112222) owns orderId1
    const cust2Token = signCustomerToken(2); // Dr. VIP (01099998888) does NOT own orderId1
    const r6OwnerBearer = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}`, null, {
      Authorization: `Bearer ${cust1Token}`,
    });
    assert.strictEqual(r6OwnerBearer.status, 200, 'Owner customer Bearer token should access own order');

    const r6OtherBearer = await httpRequest(port, 'GET', `/api/website/orders/${orderId1}`, null, {
      Authorization: `Bearer ${cust2Token}`,
    });
    assert.strictEqual(r6OtherBearer.status, 403, 'Different customer Bearer token must get 403');
    console.log('PASS 6: GET /api/website/orders/:id strictly protected by orderToken / owner Bearer');

    console.log('\nALL 6 SERVER-CHECKOUT STEP 2 TESTS PASSED!');
  } finally {
    if (server) server.close();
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
