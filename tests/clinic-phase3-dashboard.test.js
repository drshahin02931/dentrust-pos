'use strict';
/**
 * Clinic OS Phase 3 — Branch Budget, Expenses, Live Attendance & Appointments Test Suite
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5447).
 * NEVER touches production Supabase.
 */
process.env.CUSTOMER_TOKEN_SECRET = 'phase3-local-test-secret-minimum-32-chars-778899';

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
const { registerClinicDashboardRoutes } = require('../clinic-dashboard');

async function reqJson(baseUrl, method, urlPath, { headers = {}, body = null } = {}) {
  const opts = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-phase3-pg-${Date.now()}`);
  const pgPort = 5447;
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
      CREATE TABLE customers (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT);
      INSERT INTO customers (id, name, phone) VALUES
        (401, 'Dr. Owner',    '01066660001'),
        (402, 'Dr. Assoc',    '01066660002'),
        (403, 'Dr. Outsider', '01066660003');
    `);

    await ensureClinicFoundationSchema(pool);

    const app = express();
    app.use(express.json());
    const webCors = (_req, _res, next) => next();
    const { clinicCache } = registerClinicFoundationRoutes(app, { posDb: pool, BASE: '', webCors });
    registerClinicManagementRoutes(app, { posDb: pool, BASE: '', webCors, clinicCache });
    registerClinicDashboardRoutes(app, { posDb: pool, BASE: '', webCors });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const ownerTok = signCustomerToken(401);
    const assocTok = signCustomerToken(402);
    const outsiderTok = signCustomerToken(403);

    // Setup clinic + 2 branches + staff + associate
    const cRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
      headers: { Authorization: `Bearer ${ownerTok}` },
      body: { name: 'Asnana+ Elzamalek', branch_name: 'Zamalek HQ' },
    });
    const clinicId = cRes.data.clinic.id;
    const branch1Id = cRes.data.branch.id;
    const ownerMemId = cRes.data.membership.id;

    const b2 = await reqJson(baseUrl, 'POST', '/api/clinic/v2/branches', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { name: 'Maadi Branch' },
    });
    const branch2Id = b2.data.branch.id;

    const stRes = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { display_name: 'Mona Rec', title: 'استقبال', username: 'mona.z', password: 'Password123', monthly_salary: 5000, branch_id: branch1Id, permissions: { reception: true } },
    });
    const staffId = stRes.data.staff.id;
    const stLogin = await reqJson(baseUrl, 'POST', '/api/clinic/v2/staff-login', {
      body: { username: 'mona.z', password: 'Password123' },
    });
    const staffTok = stLogin.data.staff_token;

    // Invite & accept associate doctor (50% commission)
    const inv = await reqJson(baseUrl, 'POST', '/api/clinic/v2/associates/invite', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { phone: '01066660002', commission_pct: 50, branch_id: branch1Id },
    });
    const assocMemId = inv.data.invite.id;
    await reqJson(baseUrl, 'POST', `/api/clinic/v2/invites/${assocMemId}/respond`, {
      headers: { Authorization: `Bearer ${assocTok}` },
      body: { accept: true },
    });

    // ── TEST 1: Expenses + Appointment Revenue + Exact Net Profit Calculation ─
    const today = new Date().toISOString().slice(0, 10);
    const month = today.slice(0, 7);

    // Record 3 expenses: materials 1000, utilities 500, lab 700 (total opEx = 2200)
    await reqJson(baseUrl, 'POST', '/api/clinic/v2/expenses', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { branch_id: branch1Id, category: 'materials', amount: 1000, description: 'Composite', expense_date: today },
    });
    await reqJson(baseUrl, 'POST', '/api/clinic/v2/expenses', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { branch_id: branch1Id, category: 'utilities', amount: 500, description: 'Electricity', expense_date: today },
    });
    await reqJson(baseUrl, 'POST', '/api/clinic/v2/expenses', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { branch_id: branch1Id, category: 'lab', amount: 700, description: 'Zirconia crown', expense_date: today },
    });

    // Add payroll deduction of 200 EGP for staff (base 5000 - 200 = 4800 net salary)
    await reqJson(baseUrl, 'POST', `/api/clinic/v2/team/${staffId}/adjustment`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { type: 'deduction', amount: 200, reason: 'تأخير' },
    });

    // Book completed appointment for Owner (10000 EGP cash) + Associate (2000 EGP vodafone -> 20 EGP fee, 1000 EGP commission)
    const ap1 = await reqJson(baseUrl, 'POST', '/api/clinic/v2/appointments', {
      headers: { Authorization: `Bearer ${staffTok}` },
      body: { branch_id: branch1Id, doctor_membership_id: ownerMemId, patient_name: 'Patient A', patient_phone: '01111111111', appointment_date: today, start_time: '12:00', end_time: '12:30', fee_amount: 10000, payment_method: 'cash', status: 'completed' },
    });
    assert.strictEqual(ap1.status, 201);

    const ap2 = await reqJson(baseUrl, 'POST', '/api/clinic/v2/appointments', {
      headers: { Authorization: `Bearer ${staffTok}` },
      body: { branch_id: branch1Id, doctor_membership_id: assocMemId, patient_name: 'Patient B', patient_phone: '01222222222', appointment_date: today, start_time: '13:00', end_time: '13:45', fee_amount: 2000, payment_method: 'vodafone', status: 'completed' },
    });
    assert.strictEqual(ap2.status, 201);

    // ── TEST 2: Cross-Branch Double-Booking Prevention (409) ─────────────────
    const overlap = await reqJson(baseUrl, 'POST', '/api/clinic/v2/appointments', {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
      body: { branch_id: branch2Id, doctor_membership_id: ownerMemId, patient_name: 'Patient C', appointment_date: today, start_time: '12:15', end_time: '12:45' },
    });
    assert.strictEqual(overlap.status, 409, 'Double-booking same doctor across branches MUST return 409');
    console.log('PASS [1/5] Cross-Branch Double-Booking Guard (409)');

    // ── TEST 3: Anti-Poaching (Associate Does NOT See Patient Phone) ─────────
    const assocAppts = await reqJson(baseUrl, 'GET', `/api/clinic/v2/appointments?date=${today}`, {
      headers: { Authorization: `Bearer ${assocTok}`, 'x-clinic-id': String(clinicId) },
    });
    assert.strictEqual(assocAppts.status, 200);
    assert.strictEqual(assocAppts.data.appointments.length, 1, 'Associate sees only own appointments');
    assert.strictEqual(assocAppts.data.appointments[0].patient_phone, '', 'Associate MUST NOT see patient phone (Anti-Poaching)');
    console.log('PASS [2/5] Anti-Poaching Phone Masking for Associates');

    // ── TEST 4: Live Staff Attendance Check-In -> Dashboard Shows ACTIVE ─────
    const ci = await reqJson(baseUrl, 'POST', '/api/clinic/v2/attendance/check-in', {
      headers: { Authorization: `Bearer ${staffTok}` },
      body: { branch_id: branch1Id },
    });
    assert.strictEqual(ci.status, 201);

    const dash = await reqJson(baseUrl, 'GET', `/api/clinic/v2/dashboard?branch_id=${branch1Id}&month=${month}`, {
      headers: { Authorization: `Bearer ${ownerTok}`, 'x-clinic-id': String(clinicId) },
    });
    assert.strictEqual(dash.status, 200);
    // Gross = 12000, Vodafone 1% on 2000 = 20 -> Net Revenue = 11980
    // OpEx = 2200, Net Salaries = 4800, Associate Commission (50% of 2000) = 1000 -> Total Costs = 8000
    // Real Net Profit = 11980 - 8000 = 3980
    assert.strictEqual(dash.data.budget.net_revenue, 11980);
    assert.strictEqual(dash.data.budget.operating_expenses, 2200);
    assert.strictEqual(dash.data.budget.net_salaries, 4800);
    assert.strictEqual(dash.data.budget.associate_commissions, 1000);
    assert.strictEqual(dash.data.budget.net_profit, 3980);
    const monaStatus = dash.data.team_status.find((t) => t.membership_id === staffId);
    assert.strictEqual(monaStatus.status, 'active', 'Checked-in staff MUST show ACTIVE on dashboard');
    console.log('PASS [3/5] Exact Branch Budget, Vodafone 1% Fee & Net Profit Math');

    // Check-out -> status changes to checked_out
    const co = await reqJson(baseUrl, 'POST', '/api/clinic/v2/attendance/check-out', {
      headers: { Authorization: `Bearer ${staffTok}` },
      body: {},
    });
    assert.strictEqual(co.status, 200);
    assert.strictEqual(co.data.attendance.status, 'checked_out');
    console.log('PASS [4/5] Staff Live Check-In / Check-Out Attendance');

    // ── TEST 5: Cross-Tenant Dashboard Block (403) ───────────────────────────
    const outsiderDash = await reqJson(baseUrl, 'GET', `/api/clinic/v2/dashboard?month=${month}`, {
      headers: { Authorization: `Bearer ${outsiderTok}`, 'x-clinic-id': String(clinicId) },
    });
    assert.strictEqual(outsiderDash.status, 403, 'Outsider MUST get 403 on clinic dashboard');
    console.log('PASS [5/5] Cross-Tenant Dashboard Isolation (403)');

    console.log('ALL PHASE 3 DASHBOARD TESTS PASSED (5/5)!');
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
