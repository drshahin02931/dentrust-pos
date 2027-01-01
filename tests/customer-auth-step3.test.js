'use strict';
/**
 * Step 3 Verification Suite — Protected Customer Profile & My Orders (Bearer Token)
 * Runs against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5440).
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

process.env.CUSTOMER_TOKEN_SECRET = 'test_step3_customer_secret_at_least_32_chars_long_98765';

const { signCustomerToken, requireCustomerAuth } = require('../customer-auth');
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
  const dataDir = path.join(os.tmpdir(), `dentrust-step3-pg-${Date.now()}`);
  const pgPort = 5440;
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
    await pool.query(`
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
      CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        name TEXT,
        phone TEXT,
        extra_phones TEXT,
        is_vip BOOLEAN DEFAULT FALSE,
        customer_code TEXT
      );
    `);

    await pool.query(`
      INSERT INTO customers (id, name, phone, extra_phones, is_vip, customer_code)
      VALUES
        (1, 'Dr. Ahmed', '01011112222', '', FALSE, 'DT-1001'),
        (2, 'Dr. Sara', '01099998888', '01233334444', TRUE, 'VIP-2002')
    `);

    await pool.query(`
      INSERT INTO public.orders (id, customer_name, phone, city, region, street, total_price, shipping_fee, payment_method, status)
      VALUES
        (501, 'Dr. Ahmed', '01011112222', 'Alexandria', 'Smouha', 'St 1', 300, 40, 'cod', 'pending'),
        (502, 'Dr. Sara', '01099998888', 'Cairo', 'Maadi', 'St 2', 950, 0, 'cod', 'shipped')
    `);
    await pool.query(`
      INSERT INTO public.order_items (order_id, product_id, product_name, quantity, unit_price)
      VALUES
        (501, 101, 'Alcohol 1L', 2, 80),
        (502, 102, 'Composite A2', 3, 250)
    `);

    const app = express();
    app.use(express.json());
    registerWebsiteCheckoutRoutes(app, {
      BASE: '',
      posDb: pool,
      dentrustDb: pool,
      webCors: cors(),
      processOrderPlacedSync: async () => ({ ok: true }),
    });

    // Simulate protected profile route using exact requireCustomerAuth middleware
    app.get('/api/customer/profile', requireCustomerAuth, async (req, res) => {
      const { rows: [c] } = await pool.query('SELECT id, name, phone FROM customers WHERE id=$1', [req.authCustomerId]);
      res.json({ ok: true, customer: c });
    });

    server = app.listen(0);
    const port = server.address().port;

    const ahmedToken = signCustomerToken(1);
    const saraToken = signCustomerToken(2);
    const expiredToken = signCustomerToken(1, -10);

    // TEST 1: Unauthenticated my-orders & profile must return 401
    const r1a = await httpRequest(port, 'GET', '/api/website/my-orders?phone=01011112222');
    assert.strictEqual(r1a.status, 401, 'Unauthenticated my-orders must return 401');
    const r1b = await httpRequest(port, 'GET', '/api/customer/profile?phone=01011112222');
    assert.strictEqual(r1b.status, 401, 'Unauthenticated profile must return 401');
    console.log('PASS 1: Unauthenticated requests blocked with 401 even when phone is supplied');

    // TEST 2: Expired or tampered token blocked with 401
    const r2a = await httpRequest(port, 'GET', '/api/website/my-orders', null, { Authorization: `Bearer ${expiredToken}` });
    assert.strictEqual(r2a.status, 401, 'Expired token must return 401');
    const r2b = await httpRequest(port, 'GET', '/api/website/my-orders', null, { Authorization: 'Bearer fake.token' });
    assert.strictEqual(r2b.status, 401, 'Tampered token must return 401');
    console.log('PASS 2: Expired and tampered tokens rejected with 401');

    // TEST 3: Dr. Ahmed sees ONLY his own order (#501) even if he passes Sara's phone in query
    const r3 = await httpRequest(port, 'GET', '/api/website/my-orders?phone=01099998888', null, {
      Authorization: `Bearer ${ahmedToken}`,
    });
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(r3.json.length, 1);
    assert.strictEqual(r3.json[0].id, 501);
    assert.strictEqual(r3.json[0].items.length, 1);
    console.log('PASS 3: Dr. Ahmed sees ONLY order #501 (spoofed ?phone ignored)');

    // TEST 4: Dr. Sara sees ONLY her own order (#502) and her own profile
    const r4a = await httpRequest(port, 'GET', '/api/website/my-orders', null, {
      Authorization: `Bearer ${saraToken}`,
    });
    assert.strictEqual(r4a.status, 200);
    assert.strictEqual(r4a.json.length, 1);
    assert.strictEqual(r4a.json[0].id, 502);

    const r4b = await httpRequest(port, 'GET', '/api/customer/profile?phone=01011112222', null, {
      Authorization: `Bearer ${saraToken}`,
    });
    assert.strictEqual(r4b.status, 200);
    assert.strictEqual(r4b.json.customer.id, 2, 'Profile must return authenticated customer (Sara), NEVER spoofed phone (Ahmed)');
    console.log('PASS 4: Dr. Sara sees ONLY her own order & profile');

    console.log('\nALL 4 CUSTOMER-AUTH STEP 3 TESTS PASSED!');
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
