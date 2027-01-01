'use strict';
/**
 * Google Auth Verification Suite — Isolated local embedded PostgreSQL (127.0.0.1:5442).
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

process.env.CUSTOMER_TOKEN_SECRET = 'test_google_auth_secret_at_least_32_chars_long_123456';

const { verifyCustomerToken } = require('../customer-auth');
const { registerGoogleAuthRoutes } = require('../google-auth');

function httpPost(port, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (_) {}
          resolve({ status: res.statusCode, json, raw: data });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-gauth-pg-${Date.now()}`);
  const pgPort = 5442;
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
      CREATE TABLE customers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT,
        email TEXT,
        google_sub TEXT,
        avatar_url TEXT,
        password_hash TEXT,
        customer_code TEXT,
        barcode TEXT,
        extra_phones TEXT,
        city TEXT,
        region TEXT,
        address TEXT,
        addresses TEXT,
        clinic_lat NUMERIC,
        clinic_lng NUMERIC,
        is_vip BOOLEAN DEFAULT FALSE,
        points_balance INTEGER DEFAULT 0,
        points_expires_at TIMESTAMPTZ,
        total_debt NUMERIC DEFAULT 0
      );
      CREATE TABLE store_settings (
        key TEXT PRIMARY KEY,
        value TEXT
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
      INSERT INTO customers (name, phone, customer_code, points_balance)
      VALUES ('Dr. Existing', '01055556666', 'DT-9001', 120);
    `);

    const app = express();
    app.use(express.json());
    registerGoogleAuthRoutes(app, {
      BASE: '',
      posDb: pool,
      webCors: cors(),
      verifyTokenFn: async (cred) => {
        if (cred === 'valid_new_doctor') {
          return { sub: 'g-sub-new-1', email: 'newdoc@gmail.com', name: 'Dr. New', picture: 'https://lh3.googleusercontent.com/avatar1' };
        }
        if (cred === 'valid_existing_phone_doc') {
          return { sub: 'g-sub-exist-2', email: 'existing@gmail.com', name: 'Dr. Existing Google' };
        }
        if (cred === 'valid_third_google') {
          return { sub: 'g-sub-third-3', email: 'third@gmail.com', name: 'Dr. Third' };
        }
        return null;
      },
    });

    server = app.listen(0);
    const port = server.address().port;

    // TEST 1: Invalid Google token -> 401
    const r1 = await httpPost(port, '/api/customer/google-auth', { credential: 'bad_token' });
    assert.strictEqual(r1.status, 401);
    console.log('PASS 1: Invalid Google credential rejected with 401');

    // TEST 2: New doctor without phone -> needs_phone: true
    const r2 = await httpPost(port, '/api/customer/google-auth', { credential: 'valid_new_doctor' });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.json.needs_phone, true);
    assert.strictEqual(r2.json.google_profile.email, 'newdoc@gmail.com');
    console.log('PASS 2: New Google user prompted for Egyptian phone');

    // TEST 3: New doctor submits phone + GPS pin -> created with 50 points + clinic_lat/lng + valid HMAC token
    const r3 = await httpPost(port, '/api/customer/google-auth', {
      credential: 'valid_new_doctor',
      phone: '01012345678',
      city: 'Alexandria',
      region: 'سموحة',
      street: 'شارع فوزي معاذ',
      clinicLat: 31.2156,
      clinicLng: 29.9553,
    });
    assert.strictEqual(r3.status, 201, `Test 3 failed: ${r3.raw}`);
    assert.strictEqual(r3.json.is_new, true);
    assert.strictEqual(r3.json.points_awarded, 50);
    assert.strictEqual(r3.json.customer.points_balance, 50);
    assert.strictEqual(Number(r3.json.customer.clinic_lat), 31.2156);
    assert.strictEqual(Number(r3.json.customer.clinic_lng), 29.9553);
    assert.strictEqual(r3.json.customer.avatar_url, 'https://lh3.googleusercontent.com/avatar1');
    assert.strictEqual(Number(r3.json.customer.addresses[0].lat), 31.2156);
    const verified = verifyCustomerToken(r3.json.token);
    assert.ok(verified && verified.cid === r3.json.customer.id, 'Token must be a valid HMAC customer token');
    console.log('PASS 3: New doctor created with 50 points, GPS pin, and valid HMAC token');

    // TEST 4: Returning Google doctor signs in with 1 click (no phone needed, no duplicate 50 points!)
    const r4 = await httpPost(port, '/api/customer/google-auth', { credential: 'valid_new_doctor' });
    assert.strictEqual(r4.status, 200);
    assert.strictEqual(r4.json.is_new, false);
    assert.strictEqual(r4.json.customer.points_balance, 50, 'Must NOT double-award 50 points');
    console.log('PASS 4: Returning Google user signs in in 1 click without duplicate points');

    // TEST 5: Existing POS customer linking Google by phone -> preserves existing 120 points, saves GPS
    const r5 = await httpPost(port, '/api/customer/google-auth', {
      credential: 'valid_existing_phone_doc',
      phone: '01055556666',
      clinicLat: 31.111,
      clinicLng: 29.787,
    });
    assert.strictEqual(r5.status, 200);
    assert.strictEqual(r5.json.linked_existing, true);
    assert.strictEqual(r5.json.customer.points_balance, 120, 'Must keep existing 120 points');
    assert.strictEqual(Number(r5.json.customer.clinic_lat), 31.111);
    console.log('PASS 5: Existing POS customer linked cleanly with Google & GPS preserved');

    // TEST 6: Strict 1-to-1 — SAME Google account trying to register a SECOND different phone -> 409!
    const r6 = await httpPost(port, '/api/customer/google-auth', {
      credential: 'valid_new_doctor',
      phone: '01199887766',
    });
    assert.strictEqual(r6.status, 409, `Expected 409 for 2nd phone on same Google account, got ${r6.status}`);
    console.log('PASS 6: Same Google account blocked from registering a second phone (409)');

    // TEST 7: Strict 1-to-1 — DIFFERENT Google account trying to claim an already-linked phone -> 409!
    const r7 = await httpPost(port, '/api/customer/google-auth', {
      credential: 'valid_third_google',
      phone: '01012345678',
    });
    assert.strictEqual(r7.status, 409, `Expected 409 for 2nd Google account on same phone, got ${r7.status}`);
    console.log('PASS 7: Different Google account blocked from hijacking linked phone (409)');

    console.log('\nALL 7 GOOGLE AUTH TESTS PASSED!');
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
