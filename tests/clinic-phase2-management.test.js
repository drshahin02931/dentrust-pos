'use strict';
/**
 * Clinic OS Phase 2 — Branches, Units, Staff, Associate Doctors & Staff Auth Test Suite
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5446).
 * NEVER touches production Supabase.
 */
process.env.CUSTOMER_TOKEN_SECRET = 'phase2-local-test-secret-minimum-32-chars-654321';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

const { signCustomerToken } = require('../customer-auth');
const { ensureClinicFoundationSchema, registerClinicFoundationRoutes } = require('../clinic-tenant');
const { registerClinicManagementRoutes } = require('../clinic-management');

async function reqJson(baseUrl, method, urlPath, { headers = {}, body = null } = {}) {
  const opts = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-phase2-pg-${Date.now()}`);
  const pgPort = 5446;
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
        phone TEXT
      );
      INSERT INTO customers (id, name, phone) VALUES
        (301, 'Dr. Owner',     '01055550001'),
        (302, 'Dr. Associate', '01055550002'),
        (303, 'Dr. Outsider',  '01055550003');
    `);

    await ensureClinicFoundationSchema(pool);

    const app = express();
    app.use(express.json());
    const webCors = (_req, _res, next) => next();
    const { clinicCache } = registerClinicFoundationRoutes(app, { posDb: pool, BASE: '', webCors });
    registerClinicManagementRoutes(app, { posDb: pool, BASE: '', webCors, clinicCache });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const ownerTok = signCustomerToken(301);
    const assocTok = signCustomerToken(302);
    const outsiderTok = signCustomerToken(303);

    // ── TEST 1: Create Clinic + Second Branch + Unit 2 ───────────────────────
    const cRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
      headers: { Authorization: `Bearer ${ownerTok}` },
      body: { name: 'Elite Dental Center', branch_name: 'Smouha HQ', city: 'Alexandria' },
    });
    assert.strictEqual(cRes.status, 201);
    const clinicId = cRes.data.clinic.id;
    const branch1Id = cRes.data.branch.id;

    const b2Res = await reqJson(baseUrl, 'POST', '/api/clinic/v2/branches', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { name: 'Roushdy Branch', city: 'Alexandria', address: 'Abu Qir St' },
    });
    assert.strictEqual(b2Res.status, 201);
    const branch2Id = b2Res.data.branch.id;

    const u2Res = await reqJson(baseUrl, 'POST', `/api/clinic/v2/branches/${branch1Id}/units`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { name: 'Unit 2' },
    });
    assert.strictEqual(u2Res.status, 201);

    // Outsider cannot add branches to Owner's clinic
    const outsiderBr = await reqJson(baseUrl, 'POST', '/api/clinic/v2/branches', {
      headers: { Authorization: `Bearer ${outsiderTok}`, 'x-clinic-id': String(clinicId) },
      body: { name: 'Hack Branch' },
    });
    assert.strictEqual(outsiderBr.status, 403);
    console.log('PASS [1/6] Branches & Units Management + Cross-Tenant Block');

    // ── TEST 2: Associate Doctor Invite -> Accept Flow ───────────────────────
    const invRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/associates/invite', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { phone: '01055550002', commission_pct: 40, commission_mode: 'after_lab', branch_id: branch1Id },
    });
    assert.strictEqual(invRes.status, 201);
    const inviteId = invRes.data.invite.id;

    // Outsider cannot accept Associate's invite
    const wrongAccept = await reqJson(baseUrl, 'POST', `/api/clinic/v2/invites/${inviteId}/respond`, {
      headers: { Authorization: `Bearer ${outsiderTok}` },
      body: { accept: true },
    });
    assert.strictEqual(wrongAccept.status, 404);

    // Associate accepts invite -> appears as active in /my-clinics
    const accRes = await reqJson(baseUrl, 'POST', `/api/clinic/v2/invites/${inviteId}/respond`, {
      headers: { Authorization: `Bearer ${assocTok}` },
      body: { accept: true },
    });
    assert.strictEqual(accRes.status, 200);
    assert.strictEqual(accRes.data.membership.invite_status, 'active');

    const assocClinics = await reqJson(baseUrl, 'GET', '/api/clinic/v2/my-clinics', {
      headers: { Authorization: `Bearer ${assocTok}` },
    });
    assert.strictEqual(assocClinics.data.clinics.some((c) => c.clinic_id === clinicId && c.invite_status === 'active'), true);
    console.log('PASS [2/6] Associate Doctor Invite & Accept Flow');

    // ── TEST 3: Staff Create + Temp Shift + Staff Login + Self Password Change ─
    const stRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: {
        display_name: 'Nour Reception',
        title: 'استقبال',
        phone: '01099998888',
        username: 'nour.rec',
        password: 'Password123',
        monthly_salary: 6000,
        branch_id: branch1Id,
        permissions: { reception: true, billing: true },
      },
    });
    assert.strictEqual(stRes.status, 201);
    const staffId = stRes.data.staff.id;

    // Assign temporary shift in Branch 2 for TODAY
    const todayYmd = new Date().toISOString().slice(0, 10);
    const tsRes = await reqJson(baseUrl, 'POST', `/api/clinic/v2/staff/${staffId}/temp-shift`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { branch_id: branch2Id, shift_date: todayYmd, from_time: '12:00', to_time: '20:00' },
    });
    assert.strictEqual(tsRes.status, 201);

    // Staff logs in -> active_branch_id MUST be Branch 2 (temp shift) while permanent_branch_id stays Branch 1!
    const loginRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-login', {
      body: { username: 'nour.rec', password: 'Password123' },
    });
    assert.strictEqual(loginRes.status, 200);
    assert.ok(loginRes.data.staff_token);
    assert.strictEqual(loginRes.data.staff.permanent_branch_id, branch1Id);
    assert.strictEqual(loginRes.data.staff.active_branch_id, branch2Id, 'Temp shift must override today active branch');
    assert.strictEqual(loginRes.data.staff.active_branch_is_temp, true);
    const oldStaffToken = loginRes.data.staff_token;

    // Staff changes own password -> old token is immediately revoked (Force Logout), fresh token works
    const pwRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-change-password', {
      headers: { Authorization: `Bearer ${oldStaffToken}` },
      body: { current_password: 'Password123', new_password: 'NewPassword456' },
    });
    assert.strictEqual(pwRes.status, 200);
    const freshStaffToken = pwRes.data.staff_token;

    const oldTokCtx = await reqJson(baseUrl, 'GET', '/api/clinic/v2/context', {
      headers: { Authorization: `Bearer ${oldStaffToken}` },
    });
    assert.strictEqual(oldTokCtx.status, 403, 'Old staff token must be invalidated after password change');

    const newTokCtx = await reqJson(baseUrl, 'GET', '/api/clinic/v2/context', {
      headers: { Authorization: `Bearer ${freshStaffToken}` },
    });
    assert.strictEqual(newTokCtx.status, 200);
    console.log('PASS [3/6] Staff Login, Temp Shift Override & Self Password Change');

    // ── TEST 4: Suspend Staff -> Instant Force Logout ────────────────────────
    const suspRes = await reqJson(baseUrl, 'POST', `/api/clinic/v2/staff/${staffId}/status`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { status: 'suspended', reason: 'إيقاف مؤقت للتجربة' },
    });
    assert.strictEqual(suspRes.status, 200);

    const afterSuspCtx = await reqJson(baseUrl, 'GET', '/api/clinic/v2/context', {
      headers: { Authorization: `Bearer ${freshStaffToken}` },
    });
    assert.strictEqual(afterSuspCtx.status, 403, 'Suspended staff token must be blocked immediately');
    console.log('PASS [4/6] Staff Suspend -> Instant Force Logout (403)');

    // ── TEST 5: Bonus (Optional Reason) vs Deduction (Mandatory Reason) ──────
    const badDed = await reqJson(baseUrl, 'POST', `/api/clinic/v2/team/${staffId}/adjustment`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { type: 'deduction', amount: 150, reason: '' },
    });
    assert.strictEqual(badDed.status, 400, 'Deduction without reason MUST be rejected with 400');

    const okDed = await reqJson(baseUrl, 'POST', `/api/clinic/v2/team/${staffId}/adjustment`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { type: 'deduction', amount: 150, reason: 'تأخير ساعتين بدون إذن' },
    });
    assert.strictEqual(okDed.status, 201);

    const okBonus = await reqJson(baseUrl, 'POST', `/api/clinic/v2/team/${staffId}/adjustment`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { type: 'bonus', amount: 300, reason: '' },
    });
    assert.strictEqual(okBonus.status, 201, 'Bonus with optional empty reason must succeed');
    console.log('PASS [5/6] Payroll Bonus & Mandatory-Reason Deduction');

    // ── TEST 6: Anti-Spam 5-Clinic Cap Per Doctor Account ────────────────────
    for (let i = 2; i <= 5; i++) {
      const r = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
        headers: { Authorization: `Bearer ${ownerTok}` },
        body: { name: `Clinic #${i}` },
      });
      assert.strictEqual(r.status, 201);
    }
    const sixth = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
      headers: { Authorization: `Bearer ${ownerTok}` },
      body: { name: 'Clinic #6' },
    });
    assert.strictEqual(sixth.status, 400, '6th clinic must hit default 5-clinic anti-spam cap');
    console.log('PASS [6/6] Default 5-Clinic Anti-Spam Cap Verified');

    // ── TEST 7: Manager Cannot Suspend/Modify Another Manager ────────────────
    const mgr1Res = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { display_name: 'Mgr One', title: 'مدير فرع', username: 'mgr.one', password: 'Password123', role: 'manager', branch_id: branch1Id },
    });
    const mgr2Res = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { display_name: 'Mgr Two', title: 'مدير فرع', username: 'mgr.two', password: 'Password123', role: 'manager', branch_id: branch2Id },
    });
    assert.strictEqual(mgr1Res.status, 201);
    assert.strictEqual(mgr2Res.status, 201);
    const mgr1Login = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-login', {
      headers: { 'X-Forwarded-For': '198.51.100.77' },
      body: { username: 'mgr.one', password: 'Password123' },
    });
    assert.strictEqual(mgr1Login.status, 200);
    const peerSuspend = await reqJson(baseUrl, 'POST', `/api/clinic/v2/staff/${mgr2Res.data.staff.id}/status`, {
      headers: { Authorization: `Bearer ${mgr1Login.data.staff_token}`, 'x-clinic-id': String(clinicId) },
      body: { status: 'suspended' },
    });
    assert.strictEqual(peerSuspend.status, 403, 'Manager MUST NOT suspend another manager');
    console.log('PASS [7/8] Manager Peer-Protection Enforced (403)');

    // ── TEST 8: Staff Login Brute-Force Sliding-Window Rate Limit ────────────
    const bfHeaders = { 'X-Forwarded-For': '203.0.113.99' };
    for (let i = 0; i < 10; i++) {
      const r = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-login', {
        headers: bfHeaders,
        body: { username: 'mgr.one', password: 'WrongPassword' },
      });
      assert.strictEqual(r.status, 401);
    }
    const blocked = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-login', {
      headers: bfHeaders,
      body: { username: 'mgr.one', password: 'WrongPassword' },
    });
    assert.strictEqual(blocked.status, 429, '11th login attempt in 15 min MUST be blocked with 429');
    console.log('PASS [8/8] Staff Login Brute-Force Sliding-Window Rate Limit (429)');

    console.log('ALL PHASE 2 MANAGEMENT TESTS PASSED (8/8)!');
  } finally {
    if (server) await new Promise((r) => server.close(r));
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
