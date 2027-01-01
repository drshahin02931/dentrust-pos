'use strict';
/**
 * Clinic OS Phase 0 — Multi-Tenant Isolation & Encrypted Backup Restore Test Suite
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5445).
 * NEVER touches production Supabase.
 */
process.env.CUSTOMER_TOKEN_SECRET = 'phase0-local-test-secret-minimum-32-chars-123456';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const { Pool } = require('pg');
const EmbeddedPostgres = require('embedded-postgres').default;

const { signCustomerToken } = require('../customer-auth');
const {
  ensureClinicFoundationSchema,
  TenantCache,
  signClinicFileToken,
  verifyClinicFileToken,
  registerClinicFoundationRoutes,
} = require('../clinic-tenant');
const { encryptBackupBuffer, decryptBackupBuffer } = require('../scripts/backup-encrypted');

async function reqJson(baseUrl, method, urlPath, { headers = {}, body = null } = {}) {
  const opts = { method, headers: { 'Content-Type': 'application/json', ...headers } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(`${baseUrl}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-phase0-pg-${Date.now()}`);
  const pgPort = 5445;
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
        (201, 'Dr. Khaled', '01033333331'),
        (202, 'Dr. Salma',  '01033333332'),
        (203, 'Assistant Sara', '01033333333');
    `);

    // 1. Run idempotent schema setup TWICE to verify non-destructive idempotency
    await ensureClinicFoundationSchema(pool);
    await ensureClinicFoundationSchema(pool);

    const app = express();
    app.use(express.json());
    const webCors = (_req, _res, next) => next();
    registerClinicFoundationRoutes(app, { posDb: pool, BASE: '', webCors });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const drAToken = signCustomerToken(201);
    const drBToken = signCustomerToken(202);
    const staffToken = signCustomerToken(203);

    // ── TEST 1: Create Clinic A (Dr. Khaled) & Clinic B (Dr. Salma) ──────────
    const createA = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
      headers: { Authorization: `Bearer ${drAToken}` },
      body: { name: 'Khaled Dental Center', branch_name: 'Smouha Branch', city: 'Alexandria' },
    });
    assert.strictEqual(createA.status, 201, 'Clinic A creation must succeed');
    const clinicAId = createA.data.clinic.id;

    const createB = await reqJson(baseUrl, 'POST', '/api/clinic/v2/clinics', {
      headers: { Authorization: `Bearer ${drBToken}` },
      body: { name: 'Salma Smile Clinic', branch_name: 'Maadi Branch', city: 'Cairo' },
    });
    assert.strictEqual(createB.status, 201, 'Clinic B creation must succeed');
    const clinicBId = createB.data.clinic.id;
    assert.notStrictEqual(clinicAId, clinicBId);
    console.log('PASS [1/7] Multi-Tenant Clinic Creation (Owner + Branch + Unit + Audit)');

    // ── TEST 2: Cross-Tenant Access Blocked (Query & Header Spoofing -> 403) ─
    const spoofQuery = await reqJson(baseUrl, 'GET', `/api/clinic/v2/context?clinic_id=${clinicBId}`, {
      headers: { Authorization: `Bearer ${drAToken}` },
    });
    assert.strictEqual(spoofQuery.status, 403, 'Dr. A passing ?clinic_id=B MUST get 403');

    const spoofHeader = await reqJson(baseUrl, 'GET', '/api/clinic/v2/context', {
      headers: { Authorization: `Bearer ${drAToken}`, 'x-clinic-id': String(clinicBId) },
    });
    assert.strictEqual(spoofHeader.status, 403, 'Dr. A passing x-clinic-id: B MUST get 403');

    const legitA = await reqJson(baseUrl, 'GET', '/api/clinic/v2/context', {
      headers: { Authorization: `Bearer ${drAToken}` },
    });
    assert.strictEqual(legitA.status, 200);
    assert.strictEqual(legitA.data.clinic.id, clinicAId, 'Dr. A sees only Clinic A');
    console.log('PASS [2/7] Cross-Tenant Spoofing Blocked (403)');

    // ── TEST 3: TenantCache Isolation ────────────────────────────────────────
    const cache = new TenantCache(60_000);
    cache.set(clinicAId, 'overview', { revenue: 10000 });
    cache.set(clinicBId, 'overview', { revenue: 99999 });
    assert.strictEqual(cache.get(clinicAId, 'overview').revenue, 10000);
    assert.strictEqual(cache.get(clinicBId, 'overview').revenue, 99999);
    cache.invalidateClinic(clinicAId);
    assert.strictEqual(cache.get(clinicAId, 'overview'), undefined);
    assert.strictEqual(cache.get(clinicBId, 'overview').revenue, 99999, 'Invalidating Clinic A must never clear Clinic B cache');
    console.log('PASS [3/7] TenantCache Strict Key Isolation');

    // ── TEST 4: Signed File URLs Bound to clinic_id & Expiry ─────────────────
    const fileTokA = signClinicFileToken(clinicAId, 'xrays/patient-1.png', 120);
    assert.ok(verifyClinicFileToken(fileTokA, clinicAId, 'xrays/patient-1.png'), 'Valid token for Clinic A must verify');
    assert.strictEqual(verifyClinicFileToken(fileTokA, clinicBId, 'xrays/patient-1.png'), null, 'Clinic A file token MUST fail for Clinic B');
    assert.strictEqual(verifyClinicFileToken(fileTokA, clinicAId, 'xrays/patient-2.png'), null, 'File token MUST fail for different path');
    console.log('PASS [4/7] Signed File URL Cross-Clinic Isolation');

    // ── TEST 5: Secret Audit Log — Owner/Manager Only & Clinic-Scoped ────────
    await pool.query(
      `INSERT INTO clinic_memberships (clinic_id, customer_id, display_name, role, title, invite_status)
       VALUES ($1, 203, 'Assistant Sara', 'staff', 'استقبال', 'active')`,
      [clinicAId]
    );
    const staffAudit = await reqJson(baseUrl, 'GET', `/api/clinic/v2/audit-logs?clinic_id=${clinicAId}`, {
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    assert.strictEqual(staffAudit.status, 403, 'Staff member MUST NOT view secret clinic audit logs');

    const crossAudit = await reqJson(baseUrl, 'GET', `/api/clinic/v2/audit-logs?clinic_id=${clinicAId}`, {
      headers: { Authorization: `Bearer ${drBToken}` },
    });
    assert.strictEqual(crossAudit.status, 403, 'Clinic B owner MUST NOT view Clinic A audit logs');

    const ownerAudit = await reqJson(baseUrl, 'GET', `/api/clinic/v2/audit-logs?clinic_id=${clinicAId}`, {
      headers: { Authorization: `Bearer ${drAToken}` },
    });
    assert.strictEqual(ownerAudit.status, 200);
    assert.strictEqual(ownerAudit.data.logs.every((l) => Number(l.clinic_id) === clinicAId), true);
    assert.ok(ownerAudit.data.logs.length >= 1, 'Clinic A creation audit log must exist');
    console.log('PASS [5/7] Secret Audit Log Role & Tenant Isolation');

    // ── TEST 6: Instant Suspend Blocks Access Immediately ────────────────────
    await pool.query(`UPDATE clinic_memberships SET invite_status = 'suspended' WHERE clinic_id = $1 AND customer_id = 203`, [clinicAId]);
    const suspendedCtx = await reqJson(baseUrl, 'GET', `/api/clinic/v2/context?clinic_id=${clinicAId}`, {
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    assert.strictEqual(suspendedCtx.status, 403, 'Suspended staff must be blocked immediately');
    console.log('PASS [6/7] Instant Suspend / Revocation Enforcement');

    // ── TEST 7: Encrypted Backup & Restore Round-Trip + Tamper Detection ─────
    const backupKey = 'super-strong-backup-encryption-key-2027';
    const samplePayload = Buffer.from(JSON.stringify({ clinicAId, records: [{ id: 1, patient: 'Test' }] }), 'utf8');
    const encrypted = encryptBackupBuffer(samplePayload, backupKey);
    assert.ok(!encrypted.toString('utf8').includes('Test'), 'Ciphertext must not expose plaintext');
    const decrypted = decryptBackupBuffer(encrypted, backupKey);
    assert.deepStrictEqual(decrypted, samplePayload, 'Restored backup must match original byte-for-byte');

    // Flip 1 byte in ciphertext -> MUST throw authentication error
    const tampered = Buffer.from(encrypted);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => decryptBackupBuffer(tampered, backupKey), 'Tampered backup MUST fail integrity check');
    console.log('PASS [7/7] AES-256-GCM Encrypted Backup & Restore Verification');

    console.log('ALL PHASE 0 FOUNDATION TESTS PASSED (7/7)!');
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
