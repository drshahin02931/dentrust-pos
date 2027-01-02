'use strict';
process.env.CUSTOMER_TOKEN_SECRET = 'test-secret-for-clinic-phase4-minimum-32-chars-999';

const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const express = require('express');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

const { signCustomerToken } = require('../customer-auth');
const { ensureClinicFoundationSchema, registerClinicFoundationRoutes } = require('../clinic-tenant');
const { registerClinicManagementRoutes, hashStaffPassword } = require('../clinic-management');
const { registerClinicDashboardRoutes } = require('../clinic-dashboard');
const { registerClinicClinicalRoutes } = require('../clinic-clinical');

function reqJson(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode, body: raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  const dataDir = path.join(os.tmpdir(), `dentrust-phase4-pg-${Date.now()}`);
  const pgPort = 5500 + Math.floor(Math.random() * 400);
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
  const pool = new Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${pgPort}/postgres` });

  let server;
  try {
    await pool.query(`
      CREATE TABLE customers (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, customer_code TEXT, address TEXT, city TEXT, clinic_lat NUMERIC, clinic_lng NUMERIC, addresses JSONB DEFAULT '[]'::jsonb);
      INSERT INTO customers (id, name, phone) VALUES (1, 'Dr. Owner', '01111111111'), (2, 'Dr. Assoc', '01222222222');
    `);
    await ensureClinicFoundationSchema(pool);

    const app = express();
    app.use(express.json());
    const webCors = (_req, _res, next) => next();
    const { clinicCache } = registerClinicFoundationRoutes(app, { posDb: pool, BASE: '', webCors });
    registerClinicManagementRoutes(app, { posDb: pool, BASE: '', webCors, clinicCache });
    registerClinicDashboardRoutes(app, { posDb: pool, BASE: '', webCors });
    registerClinicClinicalRoutes(app, { posDb: pool, BASE: '', webCors });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const ownerToken = signCustomerToken(1);
    const assocToken = signCustomerToken(2);

    // Seed clinic + branch + owner + associate + 2 staff (full vs reception-only)
    const { rows: [c] } = await pool.query(`INSERT INTO clinics (owner_customer_id, name, slug) VALUES (1, 'Test Clinic', 'test-clinic') RETURNING *`);
    const { rows: [b] } = await pool.query(`INSERT INTO clinic_branches (clinic_id, name, is_primary) VALUES ($1, 'Main Branch', TRUE) RETURNING *`, [c.id]);
    const { rows: [ownerMem] } = await pool.query(
      `INSERT INTO clinic_memberships (clinic_id, customer_id, display_name, role, branch_id, invite_status) VALUES ($1, 1, 'Dr. Owner', 'owner', $2, 'active') RETURNING *`,
      [c.id, b.id]
    );
    await pool.query(
      `INSERT INTO clinic_memberships (clinic_id, customer_id, display_name, role, branch_id, invite_status) VALUES ($1, 2, 'Dr. Assoc', 'associate', $2, 'active')`,
      [c.id, b.id]
    );
    const passHash = await hashStaffPassword('secret123');
    const { rows: [fullStaff] } = await pool.query(
      `INSERT INTO clinic_memberships (clinic_id, staff_username, staff_password_hash, display_name, role, title, permissions, branch_id, monthly_salary, invite_status)
       VALUES ($1, 'full.staff', $2, 'Sara Full', 'staff', 'Assistant', '{"reception":true,"clinical":true,"inventory":true,"lab":true,"billing":true}'::jsonb, $3, 4000, 'active') RETURNING *`,
      [c.id, passHash, b.id]
    );
    await pool.query(
      `INSERT INTO clinic_memberships (clinic_id, staff_username, staff_password_hash, display_name, role, title, permissions, branch_id, monthly_salary, invite_status)
       VALUES ($1, 'rec.only', $2, 'Mona Rec', 'staff', 'Reception', '{"reception":true}'::jsonb, $3, 3000, 'active')`,
      [c.id, passHash, b.id]
    );
    await pool.query(
      `INSERT INTO clinic_payroll_adjustments (clinic_id, membership_id, adjustment_type, amount, reason)
       VALUES ($1, $2, 'bonus', 500, 'Great job'), ($1, $2, 'deduction', 100, 'Late')`,
      [c.id, fullStaff.id]
    );
    await pool.query(
      `INSERT INTO clinic_appointments (clinic_id, branch_id, doctor_membership_id, patient_name, appointment_date, start_time, end_time, fee_amount, deposit_paid, payment_method, status)
       VALUES
         ($1, $2, $3, 'P1', CURRENT_DATE, '11:00', '12:00', 1000, 1000, 'cash', 'completed'),
         ($1, $2, $3, 'P2', CURRENT_DATE, '12:00', '13:00', 2000, 1200, 'instapay', 'confirmed'),
         ($1, $2, $3, 'P3', CURRENT_DATE, '13:00', '14:00', 1500, 1500, 'visa', 'completed'),
         ($1, $2, $3, 'P4', CURRENT_DATE, '14:00', '15:00', 2000, 1000, 'vodafone', 'confirmed')`,
      [c.id, b.id, ownerMem.id]
    );

    const ownerH = { Authorization: `Bearer ${ownerToken}`, 'x-clinic-id': String(c.id) };
    const assocH = { Authorization: `Bearer ${assocToken}`, 'x-clinic-id': String(c.id) };

    // 1. Staff logins
    const fullLogin = await reqJson(port, 'POST', '/api/clinic/v2/staff-login', {}, { username: 'full.staff', password: 'secret123' });
    assert.strictEqual(fullLogin.status, 200);
    const fullH = { Authorization: `Bearer ${fullLogin.body.staff_token}`, 'x-clinic-id': String(c.id) };

    const recLogin = await reqJson(port, 'POST', '/api/clinic/v2/staff-login', {}, { username: 'rec.only', password: 'secret123' });
    assert.strictEqual(recLogin.status, 200);
    const recH = { Authorization: `Bearer ${recLogin.body.staff_token}`, 'x-clinic-id': String(c.id) };

    // 2. Owner dashboard revenue_by_method breakdown
    const dash = await reqJson(port, 'GET', '/api/clinic/v2/dashboard', ownerH);
    assert.strictEqual(dash.status, 200);
    const rm = dash.body.budget.revenue_by_method;
    assert.strictEqual(rm.cash, 1000);
    assert.strictEqual(rm.instapay, 1200);
    assert.strictEqual(rm.visa, 1500);
    assert.strictEqual(rm.vodafone_gross, 1000);
    assert.strictEqual(rm.vodafone_fee, 10);
    assert.strictEqual(rm.vodafone_net, 990);
    console.log('PASS 1: Owner Dashboard revenue_by_method breakdown (Cash, InstaPay, Visa, Vodafone 1%)');

    // 3. Billing summary permission enforcement
    const recBilling = await reqJson(port, 'GET', '/api/clinic/v2/billing/summary', recH);
    assert.strictEqual(recBilling.status, 403);
    const fullBilling = await reqJson(port, 'GET', '/api/clinic/v2/billing/summary', fullH);
    assert.strictEqual(fullBilling.status, 200);
    assert.strictEqual(fullBilling.body.totals.net_collected, 4690);
    console.log('PASS 2: Billing summary enforces permission and returns exact payment breakdown');

    // 4. Staff My Account (/staff-me)
    const staffMe = await reqJson(port, 'GET', '/api/clinic/v2/staff-me', fullH);
    assert.strictEqual(staffMe.status, 200);
    assert.strictEqual(staffMe.body.payroll.base_salary, 4000);
    assert.strictEqual(staffMe.body.payroll.bonuses, 500);
    assert.strictEqual(staffMe.body.payroll.deductions, 100);
    assert.strictEqual(staffMe.body.payroll.net_salary, 4400);
    console.log('PASS 3: Staff My Account returns salary + bonuses - deductions = net_salary');

    // 5. Patients CRUD + Strict Confidentiality & Anti-Poaching for Associate Doctor
    const ptCreate = await reqJson(port, 'POST', '/api/clinic/v2/patients', ownerH, {
      full_name: 'Owner Only Patient',
      phone: '01099991111',
      dob: '2019-01-01',
      red_flags: ['Penicillin Allergy'],
    });
    assert.strictEqual(ptCreate.status, 201);
    const pid = ptCreate.body.patient.id;

    // Associate doctor MUST NOT see Owner's patient in list OR open their chart/files (403)!
    const assocPtsEmpty = await reqJson(port, 'GET', '/api/clinic/v2/patients', assocH);
    assert.strictEqual(assocPtsEmpty.status, 200);
    assert.strictEqual(assocPtsEmpty.body.patients.length, 0, 'Associate must not see other doctors patients');
    const assocChartBlocked = await reqJson(port, 'GET', `/api/clinic/v2/patients/${pid}/chart`, assocH);
    assert.strictEqual(assocChartBlocked.status, 403);

    // When Associate registers/is assigned their own patient, they see ONLY that patient with phone masked!
    const assocPtCreate = await reqJson(port, 'POST', '/api/clinic/v2/patients', assocH, {
      full_name: 'Assoc Own Patient',
      phone: '01088887777',
    });
    assert.strictEqual(assocPtCreate.status, 201);
    const assocPts = await reqJson(port, 'GET', '/api/clinic/v2/patients', assocH);
    assert.strictEqual(assocPts.body.patients.length, 1);
    assert.strictEqual(assocPts.body.patients[0].full_name, 'Assoc Own Patient');
    assert.strictEqual(assocPts.body.patients[0].phone, '');
    console.log('PASS 4: Strict Patient Confidentiality & Anti-Poaching verified for Associate Doctor');

    // 6. Palmer Chart + Treatment Plan + Rx save & reload + doctor-only plan guard
    const recChart = await reqJson(port, 'GET', `/api/clinic/v2/patients/${pid}/chart`, recH);
    assert.strictEqual(recChart.status, 403);
    // Doctor (owner) writes Treatment Plan & Rx
    const docSaveChart = await reqJson(port, 'PUT', `/api/clinic/v2/patients/${pid}/chart`, ownerH, {
      dentition_mode: 'mixed',
      chart_data: { UR6: { condition: 'caries', diagnosis: 'Severe / Deep Caries' } },
      diagnosis_notes: 'Deep caries on UR6',
      treatment_plan: [{ id: '1', tooth: 'UR6', procedure: 'Endo', detail: 'Severe', cost: 2500, status: 'planned' }],
      prescriptions: [{ id: 'rx1', drug: 'Augmentin 1g', dosage: 'q12h', duration: '5 days' }],
    });
    assert.strictEqual(docSaveChart.status, 200);
    // Assistant tries to overwrite treatment_plan & prescriptions -> server keeps Doctor's plan & Rx intact!
    const staffSaveChart = await reqJson(port, 'PUT', `/api/clinic/v2/patients/${pid}/chart`, fullH, {
      dentition_mode: 'mixed',
      chart_data: { UR6: { condition: 'caries', diagnosis: 'Severe / Deep Caries' }, UL5: { condition: 'missed' } },
      diagnosis_notes: 'Assistant updated chart diagnosis',
      treatment_plan: [],
      prescriptions: [],
    });
    assert.strictEqual(staffSaveChart.status, 200);
    const loadChart = await reqJson(port, 'GET', `/api/clinic/v2/patients/${pid}/chart`, fullH);
    assert.strictEqual(loadChart.body.record.dentition_mode, 'mixed');
    assert.strictEqual(loadChart.body.record.chart_data.UL5.condition, 'missed');
    assert.strictEqual(loadChart.body.record.treatment_plan.length, 1, 'Doctor treatment plan must not be overwritten by staff');
    assert.strictEqual(loadChart.body.record.prescriptions.length, 1, 'Doctor Rx must not be overwritten by staff');
    console.log('PASS 5: Palmer Chart saved & Treatment Plan/Rx strictly protected for Doctors only');

    // 7. Lab orders + Restock requests
    const labCreate = await reqJson(port, 'POST', '/api/clinic/v2/lab-orders', fullH, {
      patient_name: 'Ahmed Patient',
      lab_name: 'Nile Lab',
      restoration_type: 'Zirconia Crown',
      shade: 'A2',
      lab_cost: 1200,
    });
    assert.strictEqual(labCreate.status, 201);
    const labUpd = await reqJson(port, 'PUT', `/api/clinic/v2/lab-orders/${labCreate.body.lab_order.id}`, fullH, { status: 'received' });
    assert.strictEqual(labUpd.status, 200);
    assert.strictEqual(labUpd.body.lab_order.status, 'received');

    const restockCreate = await reqJson(port, 'POST', '/api/clinic/v2/restock-requests', fullH, { item_name: 'Composite A2', quantity: 5 });
    assert.strictEqual(restockCreate.status, 201);
    const restockApprove = await reqJson(port, 'PUT', `/api/clinic/v2/restock-requests/${restockCreate.body.request.id}`, ownerH, { status: 'approved' });
    assert.strictEqual(restockApprove.status, 200);
    assert.strictEqual(restockApprove.body.request.status, 'approved');
    console.log('PASS 6: Dental Lab Tracker & Branch Restock Requests verified');

    // 8. Clinic Custom Price List (auto-seed + owner price update + staff read-only guard)
    const svcList = await reqJson(port, 'GET', '/api/clinic/v2/services', fullH);
    assert.strictEqual(svcList.status, 200);
    assert.ok(svcList.body.services.length >= 20, 'Should auto-seed standard dental procedures');
    const firstSvc = svcList.body.services[0];
    const staffEditDenied = await reqJson(port, 'PUT', `/api/clinic/v2/services/${firstSvc.id}`, fullH, { default_price: 9999 });
    assert.strictEqual(staffEditDenied.status, 403);
    const ownerEdit = await reqJson(port, 'PUT', `/api/clinic/v2/services/${firstSvc.id}`, ownerH, { default_price: 1350 });
    assert.strictEqual(ownerEdit.status, 200);
    assert.strictEqual(Number(ownerEdit.body.service.default_price), 1350);
    console.log('PASS 7: Clinic Price List auto-seeded, editable by owner only, readable by staff');

    // 9. Patient X-Rays & PDFs (Private 5-min Signed URL + Confidentiality + Owner-only Delete)
    const samplePdfB64 = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF').toString('base64');
    const fileUpload = await reqJson(port, 'POST', `/api/clinic/v2/patients/${pid}/files`, fullH, {
      category: 'pdf',
      title: 'CBC Lab Report',
      file_name: 'cbc.pdf',
      mime_type: 'application/pdf',
      file_data_base64: samplePdfB64,
    });
    assert.strictEqual(fileUpload.status, 201);
    assert.ok(fileUpload.body.file.view_url.includes('token='));
    const fid = fileUpload.body.file.id;

    // Associate doctor blocked from viewing Owner's patient files
    const assocFilesBlocked = await reqJson(port, 'GET', `/api/clinic/v2/patients/${pid}/files`, assocH);
    assert.strictEqual(assocFilesBlocked.status, 403);

    // Signed URL works; tampered token returns 403
    const viewOk = await reqJson(port, 'GET', fileUpload.body.file.view_url);
    assert.strictEqual(viewOk.status, 200);
    const viewBad = await reqJson(port, 'GET', `/api/clinic/v2/files/${fid}/view?token=tampered.token`);
    assert.strictEqual(viewBad.status, 403);

    // Staff cannot delete; Owner can delete
    const staffDelDenied = await reqJson(port, 'DELETE', `/api/clinic/v2/files/${fid}`, fullH);
    assert.strictEqual(staffDelDenied.status, 403);
    const ownerDelOk = await reqJson(port, 'DELETE', `/api/clinic/v2/files/${fid}`, ownerH);
    assert.strictEqual(ownerDelOk.status, 200);
    console.log('PASS 8: Patient X-Rays & PDFs signed 5-min URLs, confidentiality & owner-only delete verified');

    console.log('\nALL 8 PHASE-4 TESTS PASSED!');
  } finally {
    if (server) server.close();
    await pool.end().catch(() => {});
    await Promise.race([pg.stop().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
