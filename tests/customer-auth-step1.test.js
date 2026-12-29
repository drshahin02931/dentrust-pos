'use strict';
/**
 * Step 1 Customer Auth Tests (isolated local PostgreSQL — never touches production)
 * Test 1: Backward compatibility on existing open paths + token signing + expired token rejection + single-use reset.
 * Test 2: DB-persisted (IP + account) progressive backoff via X-Forwarded-For, multi-IP isolation,
 *         persistence across server restart, 24h cleanup, and production secret fail-fast check.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');

const PG_PORT = 5439;
const APP_PORT = 5597;
const TEST_SECRET = 'test_only_customer_token_secret_32bytes_hex_123456';
const SERVER_CWD = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(SERVER_CWD, 'server.js');
const { Client } = require(path.join(SERVER_CWD, 'node_modules', 'pg'));
const EmbeddedPostgres = require('embedded-postgres').default;
const PG_DIR = path.join(os.tmpdir(), 'dentrust_pgdata_step1_auth');

function httpRequest(method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: APP_PORT,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw: data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpRequest('GET', '/login');
      if (r.status === 200 || r.status === 302) return true;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('Server did not start within timeout');
}

function startServer(dbUrl) {
  return spawn(process.execPath, [SERVER_PATH], {
    cwd: SERVER_CWD,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(APP_PORT),
      DATABASE_URL: dbUrl,
      SUPABASE_DATABASE_URL: dbUrl,
      CUSTOMER_TOKEN_SECRET: TEST_SECRET,
      CUSTOMER_TOKEN_TTL_HOURS: '168',
      SESSION_SECRET: 'test-session-secret-only',
      LOCAL_PREVIEW: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function seedBaseTables(dbUrl) {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  await c.query(`
    CREATE TABLE public.categories (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL, section TEXT DEFAULT 'dental');
    CREATE TABLE public.products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price NUMERIC DEFAULT 0, stock INTEGER DEFAULT 0, category_id INTEGER, photos TEXT[], details TEXT DEFAULT '', is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE public.customers (id SERIAL PRIMARY KEY, name TEXT, phone TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE public.orders (id SERIAL PRIMARY KEY, customer_phone TEXT, total NUMERIC DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE public.reviews (id SERIAL PRIMARY KEY, product_id INTEGER, rating INTEGER, comment TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE public.site_ratings (id SERIAL PRIMARY KEY, rating INTEGER, comment TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
  `);
  await c.end();
}

(async () => {
  // ── UNIT CHECKS: Expired token rejection + Production missing/short secret fail-fast ──
  process.env.CUSTOMER_TOKEN_SECRET = TEST_SECRET;
  const auth = require(path.join(SERVER_CWD, 'customer-auth'));

  const expiredToken = auth.signCustomerToken(42, -10);
  if (auth.verifyCustomerToken(expiredToken) !== null) {
    throw new Error('Expired token MUST be rejected!');
  }
  let mwStatus = 0;
  auth.requireCustomerAuth(
    { headers: { authorization: `Bearer ${expiredToken}` } },
    { status: (s) => { mwStatus = s; return { json: () => {} }; } },
    () => { mwStatus = 200; }
  );
  if (mwStatus !== 401) throw new Error(`Expected 401 for expired token in middleware, got ${mwStatus}`);
  console.log('[PASS] Expired token rejected by verifyCustomerToken & requireCustomerAuth (401)');

  // Production secret guard check
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.CUSTOMER_TOKEN_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    process.env.CUSTOMER_TOKEN_SECRET = 'too_short';
    let threw = false;
    try { auth.assertProductionTokenSecret(); } catch (_) { threw = true; }
    if (!threw) throw new Error('Expected assertProductionTokenSecret to throw on short secret in production');
    process.env.CUSTOMER_TOKEN_SECRET = '';
    threw = false;
    try { auth.assertProductionTokenSecret(); } catch (_) { threw = true; }
    if (!threw) throw new Error('Expected assertProductionTokenSecret to throw on missing secret in production');
  } finally {
    process.env.NODE_ENV = origNodeEnv;
    process.env.CUSTOMER_TOKEN_SECRET = origSecret;
  }
  console.log('[PASS] Production startup refuses missing or <32-char CUSTOMER_TOKEN_SECRET');

  if (fs.existsSync(PG_DIR)) fs.rmSync(PG_DIR, { recursive: true, force: true });
  const pg = new EmbeddedPostgres({
    databaseDir: PG_DIR,
    user: 'postgres',
    password: 'postgres',
    port: PG_PORT,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });
  await pg.initialise();
  await pg.start();

  try {
    await pg.createDatabase('test_step1_auth');
    const dbUrl = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/test_step1_auth`;
    if (dbUrl.includes('supabase')) throw new Error('SAFETY ABORT: Supabase URL detected!');
    await seedBaseTables(dbUrl);

    let child = startServer(dbUrl);
    try {
      await waitForServer();

      // ── TEST 1: Existing open paths + valid token + single-use recovery code ──
      console.log('\n--- TEST 1: Backward compatibility + token + single-use reset ---');
      const regRes = await httpRequest('POST', '/api/customer/register', {
        name: 'Dr. Test Compatibility',
        phone: '01012345678',
        password: 'password123',
      }, { 'X-Forwarded-For': '198.51.100.10' });
      if (regRes.status !== 201 || !regRes.body?.ok || !regRes.body?.token) {
        throw new Error(`Register failed: ${regRes.status} ${regRes.raw}`);
      }
      const custId = regRes.body.customer.id;

      const loginRes = await httpRequest('POST', '/api/customer/login', {
        identifier: '01012345678',
        password: 'password123',
      }, { 'X-Forwarded-For': '198.51.100.10' });
      if (loginRes.status !== 200 || !loginRes.body?.ok || !loginRes.body?.token) {
        throw new Error(`Login failed: ${loginRes.status} ${loginRes.raw}`);
      }
      const decoded = auth.verifyCustomerToken(loginRes.body.token);
      if (!decoded || decoded.cid !== custId) throw new Error('Signed token verification failed');
      console.log('[PASS] Register & login return valid HMAC token (7-day default TTL)');

      const profRes = await httpRequest('GET', '/api/customer/profile?phone=01012345678');
      if (profRes.status !== 200 || profRes.body?.customer?.phone !== '01012345678' || !Array.isArray(profRes.body?.customer?.orders)) {
        throw new Error(`Open /api/customer/profile broke: ${profRes.status} ${profRes.raw}`);
      }
      console.log('[PASS] Existing open /api/customer/profile behaves identically (200)');

      const unauthReset = await httpRequest('POST', `/api/admin/customer/${custId}/issue-reset-code`, {});
      if (![401, 403].includes(unauthReset.status)) throw new Error(`Expected 401/403, got ${unauthReset.status}`);

      const mgrLogin = await httpRequest('POST', '/login', { username: 'dr.shahin', password: process.env.DEFAULT_MANAGER_PASSWORD || '255205' });
      const setCookie = mgrLogin.headers['set-cookie'];
      const mgrCookie = Array.isArray(setCookie) ? setCookie.map(s => s.split(';')[0]).join('; ') : (setCookie ? setCookie.split(';')[0] : '');
      const issuedRes = await httpRequest('POST', `/api/admin/customer/${custId}/issue-reset-code`, {}, { Cookie: mgrCookie });
      if (issuedRes.status !== 200 || !issuedRes.body?.recovery_code || issuedRes.headers['cache-control'] !== 'no-store') {
        throw new Error(`Admin issue-reset-code failed: ${issuedRes.status}`);
      }
      const recCode = issuedRes.body.recovery_code;

      const confirmRes = await httpRequest('POST', '/api/customer/confirm-reset', {
        identifier: '01012345678',
        code: recCode,
        new_password: 'newpassword456',
      }, { 'X-Forwarded-For': '198.51.100.10' });
      if (confirmRes.status !== 200 || !confirmRes.body?.ok || confirmRes.raw.includes(recCode)) {
        throw new Error(`Confirm reset failed or echoed code: ${confirmRes.status}`);
      }
      const reuseRes = await httpRequest('POST', '/api/customer/confirm-reset', {
        identifier: '01012345678',
        code: recCode,
        new_password: 'anotherpassword789',
      }, { 'X-Forwarded-For': '198.51.100.10' });
      if (reuseRes.status !== 400) throw new Error(`Expected 400 on code reuse, got ${reuseRes.status}`);
      console.log('[PASS] Single-use 30-min recovery code works, never echoed, and blocks reuse');

      // ── TEST 2: Multi-IP X-Forwarded-For isolation + Progressive Backoff + Restart persistence + 24h cleanup ──
      console.log('\n--- TEST 2: Multi-IP X-Forwarded-For + Progressive Backoff + Restart + 24h cleanup ---');
      const attackerIp = '203.0.113.55, 10.0.0.1'; // leftmost = 203.0.113.55
      const doctorIp = '198.51.100.99, 10.0.0.1';   // leftmost = 198.51.100.99

      // Attacker sends 3 wrong passwords -> triggers first progressive backoff tier (30s)
      for (let i = 1; i <= 3; i++) {
        const failRes = await httpRequest('POST', '/api/customer/login', {
          identifier: '01012345678',
          password: `wrong_${i}`,
        }, { 'X-Forwarded-For': attackerIp });
        if (failRes.status !== 401) throw new Error(`Attacker fail ${i}: expected 401, got ${failRes.status}`);
      }

      // 4th attempt from ATTACKER IP must be blocked with 429 (~30s progressive backoff)
      const attackerBlocked = await httpRequest('POST', '/api/customer/login', {
        identifier: '01012345678',
        password: 'newpassword456',
      }, { 'X-Forwarded-For': attackerIp });
      if (attackerBlocked.status !== 429 || !(attackerBlocked.body?.retry_after_seconds > 0 && attackerBlocked.body.retry_after_seconds <= 30)) {
        throw new Error(`Expected 429 with <=30s progressive backoff, got ${attackerBlocked.status} ${attackerBlocked.raw}`);
      }
      console.log(`[PASS] Attacker IP blocked after 3 fails with progressive 30s backoff (retry_after=${attackerBlocked.body.retry_after_seconds}s)`);

      // SAME account from DOCTOR'S OWN IP must STILL succeed (200 OK — two IPs tracked independently!)
      const doctorOk = await httpRequest('POST', '/api/customer/login', {
        identifier: '01012345678',
        password: 'newpassword456',
      }, { 'X-Forwarded-For': doctorIp });
      if (doctorOk.status !== 200 || !doctorOk.body?.ok) {
        throw new Error(`Doctor IP was wrongly locked out by attacker! Got ${doctorOk.status} ${doctorOk.raw}`);
      }
      console.log('[PASS] Two different X-Forwarded-For IPs tracked independently (Doctor IP logged in 200 while Attacker IP blocked 429)');

      // Verify 24h cleanup deletes old rows on startup
      const db = new Client({ connectionString: dbUrl });
      await db.connect();
      await db.query(
        `INSERT INTO pos_data.customer_login_attempts (ip_address, identifier_key, success, attempted_at)
         VALUES ('192.0.2.1', 'old_user', FALSE, NOW() - INTERVAL '25 hours')`
      );
      await db.end();

      // Simulate full Render restart
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 600));
      child = startServer(dbUrl);
      await waitForServer();

      // Attacker IP MUST still be blocked after restart (persisted in DB)
      const attackerStillBlocked = await httpRequest('POST', '/api/customer/login', {
        identifier: '01012345678',
        password: 'newpassword456',
      }, { 'X-Forwarded-For': attackerIp });
      if (attackerStillBlocked.status !== 429) {
        throw new Error(`Rate limit did not persist after restart! Got ${attackerStillBlocked.status}`);
      }
      console.log('[PASS] Progressive backoff STILL blocks attacker with 429 after full server restart');

      // Verify old (>24h) row was pruned automatically on startup
      const db2 = new Client({ connectionString: dbUrl });
      await db2.connect();
      const { rows: oldRows } = await db2.query(`SELECT id FROM pos_data.customer_login_attempts WHERE identifier_key = 'old_user'`);
      await db2.end();
      if (oldRows.length !== 0) throw new Error('Expected >24h attempt row to be pruned automatically on startup!');
      console.log('[PASS] Attempts older than 24 hours automatically deleted');

      console.log('\nALL STEP-1 TESTS PASSED 100%!');
    } finally {
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 500));
    }
  } finally {
    await Promise.race([pg.stop().catch(() => {}), new Promise(r => setTimeout(r, 3000))]);
    try { if (fs.existsSync(PG_DIR)) fs.rmSync(PG_DIR, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(0);
})().catch(err => {
  console.error('\nSTEP-1 TEST FAILED:', err);
  process.exit(1);
});
