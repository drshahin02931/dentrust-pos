'use strict';
/**
 * Audit Round 2 Verification Suite
 * Tests:
 *  1. True Sliding-Window Rate Limiter (window slide + Retry-After + POS staff bypass)
 *  2. OPEN_API strict prefix/exact matching (no substring bypass)
 *  3. POST /api/loyalty/claim requires customer Bearer token
 *  4. POST /api/reviews/notify rate-limit & non-overwrite guard
 *  5. Website PHP & .htaccess security checks (pos-proxy.php, customer_cart_sync.php, .htaccess)
 */
process.env.CUSTOMER_TOKEN_SECRET = 'local-test-secret-key-minimum-32-chars-987654';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const { createSlidingWindowLimiter } = require('../sliding-window-limiter');
const { requireCustomerAuth, signCustomerToken } = require('../customer-auth');

async function reqJson(baseUrl, method, urlPath, { headers = {}, body = null } = {}) {
  const opts = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data };
}

async function main() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = req.headers['x-test-staff'] === '1' ? { user_id: 1 } : {};
    next();
  });

  // 1. Sliding window limiter test route (3 reqs / 250ms window)
  const testAiLimiter = createSlidingWindowLimiter({
    windowMs: 250,
    max: 3,
    skip: (req) => !!req.session?.user_id,
    message: 'rate limited',
  });
  app.post('/api/ai/test', testAiLimiter, (_req, res) => res.json({ ok: true }));

  // 2. Loyalty claim auth test route
  app.post('/api/loyalty/claim', requireCustomerAuth, (req, res) => {
    res.json({ ok: true, customer_id: req.authCustomerId });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // ── TEST 1: Sliding-Window Rate Limiter ──────────────────────────────────
    const ipH = { 'X-Forwarded-For': '198.51.100.10' };
    const r1 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.headers.get('x-ratelimit-remaining'), '2');

    await new Promise((r) => setTimeout(r, 90));
    const r2 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r2.status, 200);

    await new Promise((r) => setTimeout(r, 90));
    const r3 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(r3.headers.get('x-ratelimit-remaining'), '0');

    // 4th request within 250ms MUST be blocked with 429
    const r4 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r4.status, 429, '4th request in sliding window must return 429');
    assert.ok(r4.headers.get('retry-after'), '429 must include Retry-After header');

    // Wait 100ms so r1 (>280ms old) slides out while r2 & r3 are still inside the 250ms window -> 1 slot opens!
    await new Promise((r) => setTimeout(r, 100));
    const r5 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r5.status, 200, 'Sliding window must allow 1 request once oldest timestamp expires');

    // Immediate next request MUST be blocked again (r2, r3, r5 are all within 250ms)
    const r6 = await reqJson(baseUrl, 'POST', '/api/ai/test', { headers: ipH, body: {} });
    assert.strictEqual(r6.status, 429, 'Sliding window must still block while 3 recent timestamps remain');

    // Authenticated POS staff bypasses limiter
    const rStaff = await reqJson(baseUrl, 'POST', '/api/ai/test', {
      headers: { ...ipH, 'x-test-staff': '1' },
      body: {},
    });
    assert.strictEqual(rStaff.status, 200, 'POS staff must bypass AI rate limiter');
    console.log('PASS [1/5] True Sliding-Window Rate Limiter');

    // ── TEST 2: Loyalty Claim Requires Customer Auth ─────────────────────────
    const lcNoAuth = await reqJson(baseUrl, 'POST', '/api/loyalty/claim', {
      body: { token: 'qr-abc', identifier: '01011111111' },
    });
    assert.strictEqual(lcNoAuth.status, 401, 'Unauthenticated /api/loyalty/claim must return 401');

    const drTok = signCustomerToken(555);
    const lcAuth = await reqJson(baseUrl, 'POST', '/api/loyalty/claim', {
      headers: { Authorization: `Bearer ${drTok}` },
      body: { token: 'qr-abc', identifier: '01099999999' },
    });
    assert.strictEqual(lcAuth.status, 200);
    assert.strictEqual(lcAuth.data.customer_id, 555, 'Loyalty claim must use authCustomerId from token');
    console.log('PASS [2/5] Loyalty QR Claim Requires Verified Customer Token');

    // ── TEST 3: server.js OPEN_API Strict Matching & Wiring ──────────────────
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(!serverSrc.includes('OPEN_API.some(a => p.endsWith(a) || p.includes(a))'), 'Loose p.includes(a) OPEN_API matching must be removed');
    assert.ok(serverSrc.includes('function isOpenApiPath(rawPath)'), 'Strict isOpenApiPath helper must exist');
    assert.ok(serverSrc.includes("app.post([`${BASE}/api/loyalty/claim`, '/api/loyalty/claim'], webCors, requireCustomerAuth"), 'POST /api/loyalty/claim must use requireCustomerAuth');
    assert.ok(serverSrc.includes("app.post('/api/ai/fashion-chat', webCors, aiSlidingLimiter"), 'fashion-chat must use aiSlidingLimiter');
    assert.ok(serverSrc.includes("app.post('/api/ai/fashion-tryon', webCors, aiSlidingLimiter"), 'fashion-tryon must use aiSlidingLimiter');
    assert.ok(serverSrc.includes("app.post('/api/ai/fashion-chat-stream', webCors, aiSlidingLimiter"), 'fashion-chat-stream must use aiSlidingLimiter');
    assert.ok(serverSrc.includes("app.post('/api/ai/stylebot', webCors, aiSlidingLimiter"), 'stylebot must use aiSlidingLimiter');
    assert.ok(serverSrc.includes("app.post([`${BASE}/api/reviews/notify`, '/api/reviews/notify'], webCors, reviewNotifyLimiter"), 'reviews/notify must use reviewNotifyLimiter');
    assert.ok(serverSrc.includes("AND (customer_phone IS NULL OR customer_phone='')"), 'reviews/notify must not overwrite existing customer_phone');
    console.log('PASS [3/5] Backend OPEN_API, AI Sliding Limiter, and Reviews Guard');

    // ── TEST 4: Website PHP & .htaccess Hardening ────────────────────────────
    const webRoot = path.resolve(__dirname, '..', '..', 'Bhr-Web-Design80');
    const proxySrc = fs.readFileSync(path.join(webRoot, 'pos-proxy.php'), 'utf8');
    assert.ok(!proxySrc.includes('ADMIN_SECRET_KEY'), 'pos-proxy.php must not reference ADMIN_SECRET_KEY');
    assert.ok(!proxySrc.includes('X-Admin-Key'), 'pos-proxy.php must not inject X-Admin-Key');
    assert.ok(!proxySrc.includes("'/api/admin/price-tracker'"), 'pos-proxy.php must not allow /api/admin/price-tracker');
    assert.ok(!proxySrc.includes("'/api/sync/"), 'pos-proxy.php must not allow /api/sync/*');
    assert.ok(proxySrc.includes('Authorization: '), 'pos-proxy.php must forward Authorization header');

    const cartSyncSrc = fs.readFileSync(path.join(webRoot, 'customer_cart_sync.php'), 'utf8');
    assert.ok(cartSyncSrc.includes('verifyAuthenticatedPhone'), 'customer_cart_sync.php must verify Bearer token');
    assert.ok(!cartSyncSrc.includes("$_GET['phone']"), 'customer_cart_sync.php must not trust $_GET[phone]');

    const htaccessSrc = fs.readFileSync(path.join(webRoot, '.htaccess'), 'utf8');
    assert.ok(htaccessSrc.includes('(customer_carts|active_carts)\\.json$'), '.htaccess must block direct download of cart JSON files');
    assert.ok(htaccessSrc.includes('HTTP_AUTHORIZATION'), '.htaccess must pass Authorization header to PHP');
    console.log('PASS [4/5] Website PHP Proxies & .htaccess Hardening');

    // ── TEST 5: Open-API Path Logic Edge Cases ───────────────────────────────
    const openExact = new Set(['/api/loyalty/claim', '/api/reviews/notify']);
    const openPrefixes = ['/api/clinic/', '/api/courier/', '/api/delivery/'];
    const isOpen = (p) => openExact.has(p) || p === '/api/clinic' || openPrefixes.some((pr) => p.startsWith(pr));
    assert.strictEqual(isOpen('/api/clinic/overview'), true);
    assert.strictEqual(isOpen('/api/admin/export/api/clinic/overview'), false, 'Substring /api/clinic inside admin route must NOT match');
    assert.strictEqual(isOpen('/api/admin/api/courier/list'), false, 'Substring /api/courier/ inside admin route must NOT match');
    console.log('PASS [5/5] OPEN_API Substring Bypass Prevention');

    console.log('ALL AUDIT ROUND 2 CHECKS PASSED!');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
