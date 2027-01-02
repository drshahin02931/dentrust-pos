'use strict';
const crypto = require('crypto');
const { verifyCustomerToken, requireCustomerAuth } = require('./customer-auth');

// ── 1. Idempotent Non-Destructive Schema (Multi-Tenant Clinic OS Foundation) ──
async function ensureClinicFoundationSchema(posDb) {
  const stmts = [
    `CREATE TABLE IF NOT EXISTS clinics (
      id SERIAL PRIMARY KEY,
      owner_customer_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      slug TEXT UNIQUE,
      phone TEXT DEFAULT '',
      logo_url TEXT DEFAULT '',
      plan_tier TEXT NOT NULL DEFAULT 'basic',
      plan_override_tier TEXT,
      plan_override_until TIMESTAMPTZ,
      is_verified BOOLEAN NOT NULL DEFAULT FALSE,
      is_featured BOOLEAN NOT NULL DEFAULT FALSE,
      deposit_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      cancel_window_hours INTEGER NOT NULL DEFAULT 6,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_branches (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      address TEXT DEFAULT '',
      city TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      lat NUMERIC,
      lng NUMERIC,
      is_primary BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_units (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES clinic_branches(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_memberships (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      customer_id INTEGER,
      staff_username TEXT UNIQUE,
      staff_password_hash TEXT,
      display_name TEXT NOT NULL DEFAULT '',
      phone TEXT DEFAULT '',
      role TEXT NOT NULL,
      title TEXT DEFAULT '',
      permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
      branch_id INTEGER REFERENCES clinic_branches(id) ON DELETE SET NULL,
      commission_pct NUMERIC(5,2),
      commission_mode TEXT DEFAULT 'gross',
      monthly_salary NUMERIC(10,2) DEFAULT 0,
      work_schedule JSONB NOT NULL DEFAULT '{}'::jsonb,
      invite_status TEXT NOT NULL DEFAULT 'active',
      token_version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_audit_logs (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      actor_membership_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL DEFAULT '',
      action_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      before_data JSONB,
      after_data JSONB,
      reason TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS privacy_consents (
      id SERIAL PRIMARY KEY,
      subject_type TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      policy_version TEXT NOT NULL DEFAULT 'v1.0',
      accepted_ip TEXT DEFAULT '',
      accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_payroll_adjustments (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      membership_id INTEGER NOT NULL REFERENCES clinic_memberships(id) ON DELETE CASCADE,
      adjustment_type TEXT NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      reason TEXT DEFAULT '',
      created_by_membership_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_temp_shifts (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      membership_id INTEGER NOT NULL REFERENCES clinic_memberships(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES clinic_branches(id) ON DELETE CASCADE,
      shift_date DATE NOT NULL,
      from_time TEXT DEFAULT '',
      to_time TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_expenses (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES clinic_branches(id) ON DELETE SET NULL,
      category TEXT NOT NULL DEFAULT 'other',
      amount NUMERIC(10,2) NOT NULL,
      description TEXT DEFAULT '',
      expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
      created_by_membership_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_attendance (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      membership_id INTEGER NOT NULL REFERENCES clinic_memberships(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES clinic_branches(id) ON DELETE SET NULL,
      work_date DATE NOT NULL DEFAULT CURRENT_DATE,
      check_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      check_out_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_appointments (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      branch_id INTEGER NOT NULL REFERENCES clinic_branches(id) ON DELETE CASCADE,
      unit_id INTEGER REFERENCES clinic_units(id) ON DELETE SET NULL,
      doctor_membership_id INTEGER NOT NULL REFERENCES clinic_memberships(id) ON DELETE CASCADE,
      patient_name TEXT NOT NULL,
      patient_phone TEXT DEFAULT '',
      appointment_date DATE NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      service_name TEXT DEFAULT '',
      fee_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      deposit_paid NUMERIC(10,2) NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      status TEXT NOT NULL DEFAULT 'confirmed',
      notes TEXT DEFAULT '',
      created_by_membership_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_patients (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      patient_code TEXT NOT NULL DEFAULT '',
      full_name TEXT NOT NULL,
      phone TEXT DEFAULT '',
      national_id TEXT DEFAULT '',
      dob DATE,
      gender TEXT DEFAULT '',
      medical_history JSONB NOT NULL DEFAULT '{}'::jsonb,
      red_flags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      notes TEXT DEFAULT '',
      created_by_membership_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_dental_records (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      patient_id INTEGER NOT NULL REFERENCES clinic_patients(id) ON DELETE CASCADE,
      doctor_membership_id INTEGER REFERENCES clinic_memberships(id) ON DELETE SET NULL,
      dentition_mode TEXT NOT NULL DEFAULT 'permanent',
      chart_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      diagnosis_notes TEXT DEFAULT '',
      treatment_plan JSONB NOT NULL DEFAULT '[]'::jsonb,
      prescriptions JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_by_membership_id INTEGER,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (clinic_id, patient_id)
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_lab_orders (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES clinic_branches(id) ON DELETE SET NULL,
      patient_id INTEGER REFERENCES clinic_patients(id) ON DELETE SET NULL,
      patient_name TEXT NOT NULL,
      doctor_membership_id INTEGER REFERENCES clinic_memberships(id) ON DELETE SET NULL,
      lab_name TEXT NOT NULL DEFAULT '',
      restoration_type TEXT NOT NULL DEFAULT '',
      shade TEXT DEFAULT '',
      tooth_ref TEXT DEFAULT '',
      lab_cost NUMERIC(10,2) NOT NULL DEFAULT 0,
      sent_date DATE NOT NULL DEFAULT CURRENT_DATE,
      due_date DATE,
      status TEXT NOT NULL DEFAULT 'sent',
      notes TEXT DEFAULT '',
      created_by_membership_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_restock_requests (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      branch_id INTEGER REFERENCES clinic_branches(id) ON DELETE SET NULL,
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      notes TEXT DEFAULT '',
      requested_by_membership_id INTEGER REFERENCES clinic_memberships(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_services (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      default_price NUMERIC(10,2) NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS clinic_patient_files (
      id SERIAL PRIMARY KEY,
      clinic_id INTEGER NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
      patient_id INTEGER NOT NULL REFERENCES clinic_patients(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'opg',
      title TEXT DEFAULT '',
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      storage_mode TEXT NOT NULL DEFAULT 'db',
      storage_path TEXT DEFAULT '',
      file_data_base64 TEXT DEFAULT '',
      uploaded_by_membership_id INTEGER REFERENCES clinic_memberships(id) ON DELETE SET NULL,
      uploaded_by_name TEXT DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_patient_files_lookup ON clinic_patient_files(clinic_id, patient_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_clinics_owner ON clinics(owner_customer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_branches_clinic ON clinic_branches(clinic_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_units_clinic_branch ON clinic_units(clinic_id, branch_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_memberships_clinic ON clinic_memberships(clinic_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_memberships_customer ON clinic_memberships(customer_id) WHERE customer_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_audit_logs_clinic_date ON clinic_audit_logs(clinic_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_privacy_consents_subject ON privacy_consents(subject_type, subject_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_payroll_adj_clinic ON clinic_payroll_adjustments(clinic_id, membership_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_temp_shifts_lookup ON clinic_temp_shifts(clinic_id, membership_id, shift_date)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_expenses_clinic_date ON clinic_expenses(clinic_id, branch_id, expense_date DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_attendance_clinic_date ON clinic_attendance(clinic_id, work_date, membership_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_appointments_schedule ON clinic_appointments(clinic_id, branch_id, appointment_date, doctor_membership_id)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_patients_clinic ON clinic_patients(clinic_id, full_name)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_lab_orders_clinic ON clinic_lab_orders(clinic_id, status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_clinic_restock_clinic ON clinic_restock_requests(clinic_id, status, created_at DESC)`,
  ];

  for (const sql of stmts) {
    await posDb.query(sql);
  }
}

// ── 2. Tenant-Scoped In-Memory TTL Cache (Strict clinic_id Key Isolation) ─────
class TenantCache {
  constructor(defaultTtlMs = 60_000) {
    this.defaultTtlMs = defaultTtlMs;
    this.store = new Map();
  }

  _key(clinicId, key) {
    const cid = parseInt(clinicId, 10);
    if (!Number.isInteger(cid) || cid <= 0) {
      throw new Error('TenantCache requires a positive integer clinicId');
    }
    return `clinic:${cid}:${String(key)}`;
  }

  get(clinicId, key) {
    const fullKey = this._key(clinicId, key);
    const entry = this.store.get(fullKey);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(fullKey);
      return undefined;
    }
    return entry.value;
  }

  set(clinicId, key, value, ttlMs = this.defaultTtlMs) {
    const fullKey = this._key(clinicId, key);
    this.store.set(fullKey, { value, expiresAt: Date.now() + ttlMs });
  }

  invalidateClinic(clinicId) {
    const cid = parseInt(clinicId, 10);
    if (!Number.isInteger(cid) || cid <= 0) return;
    const prefix = `clinic:${cid}:`;
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) this.store.delete(k);
    }
  }
}

// ── 3. Signed File URLs Bound to clinic_id + storagePath + expiry ────────────
function getFileSignSecret() {
  const s = (process.env.CLINIC_FILE_SECRET || process.env.CUSTOMER_TOKEN_SECRET || '').trim();
  return s.length >= 32 ? s : null;
}

function signClinicFileToken(clinicId, storagePath, ttlSeconds = 300) {
  const secret = getFileSignSecret();
  const cid = parseInt(clinicId, 10);
  if (!secret || !Number.isInteger(cid) || cid <= 0 || !storagePath) return null;
  const exp = Math.floor(Date.now() / 1000) + Math.max(10, parseInt(ttlSeconds, 10) || 300);
  const payload = Buffer.from(JSON.stringify({ cid, p: String(storagePath), exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`clinic-file:${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyClinicFileToken(token, expectedClinicId, expectedPath = null) {
  const secret = getFileSignSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`clinic-file:${payload}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!data.exp || data.exp <= now) return null;
    if (expectedClinicId != null && Number(data.cid) !== Number(expectedClinicId)) return null;
    if (expectedPath != null && String(data.p) !== String(expectedPath)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

// ── 3B. Staff Session Tokens (HMAC-SHA256 + token_version for Force Logout) ──
const STAFF_TOKEN_TTL_SECONDS = 14 * 24 * 3600; // 14 days

function signStaffToken({ membershipId, clinicId, tokenVersion }, ttlSeconds = STAFF_TOKEN_TTL_SECONDS) {
  const secret = getFileSignSecret();
  if (!secret || !membershipId || !clinicId) return null;
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    mid: Number(membershipId),
    cid: Number(clinicId),
    tv: Number(tokenVersion || 1),
    iat: now,
    exp: now + ttlSeconds,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`clinic-staff:${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyStaffToken(token) {
  const secret = getFileSignSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`clinic-staff:${payload}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!data.mid || !data.cid || !data.exp || data.exp <= now) return null;
    return data;
  } catch (_) {
    return null;
  }
}

// ── 4. Secret Clinic Audit Log Helper ────────────────────────────────────────
async function recordClinicAudit(dbOrClient, {
  clinicId,
  actorMembershipId = null,
  actorName = '',
  actorRole = '',
  actionType,
  entityType,
  entityId = null,
  beforeData = null,
  afterData = null,
  reason = '',
}) {
  await dbOrClient.query(
    `INSERT INTO clinic_audit_logs
       (clinic_id, actor_membership_id, actor_name, actor_role, action_type, entity_type, entity_id, before_data, after_data, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      clinicId,
      actorMembershipId,
      String(actorName || ''),
      String(actorRole || ''),
      String(actionType),
      String(entityType),
      entityId != null ? String(entityId) : null,
      beforeData ? JSON.stringify(beforeData) : null,
      afterData ? JSON.stringify(afterData) : null,
      String(reason || ''),
    ]
  );
}

// ── 5. Server-Derived Tenant Guard Middleware ────────────────────────────────
// NEVER trusts req.body.clinic_id / req.query.clinic_id without verifying an
// active membership row for the authenticated principal in clinic_memberships.
function createTenantGuard(posDb, { requiredRoles = null, requiredPerm = null } = {}) {
  return async function tenantGuard(req, res, next) {
    try {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const custPayload = bearer ? verifyCustomerToken(bearer) : null;
      const staffPayload = (!custPayload && bearer) ? verifyStaffToken(bearer) : null;
      if (!custPayload && !staffPayload) {
        return res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً' });
      }

      const requestedClinicRaw =
        req.headers['x-clinic-id'] ??
        req.params?.clinicId ??
        req.query?.clinic_id ??
        req.body?.clinic_id ??
        null;
      const requestedClinicId = requestedClinicRaw != null && String(requestedClinicRaw).trim() !== ''
        ? parseInt(requestedClinicRaw, 10)
        : null;

      if (requestedClinicRaw != null && String(requestedClinicRaw).trim() !== '' && (!Number.isInteger(requestedClinicId) || requestedClinicId <= 0)) {
        return res.status(400).json({ error: 'معرف العيادة غير صالح' });
      }

      let activeMembership = null;
      if (staffPayload) {
        // Staff token is strictly pinned to one membership + token_version (Force Logout on suspend/terminate/pw reset)
        if (requestedClinicId !== null && requestedClinicId !== Number(staffPayload.cid)) {
          return res.status(403).json({ error: 'غير مصرح لك بالوصول إلى بيانات هذه العيادة' });
        }
        const { rows: [m] } = await posDb.query(
          `SELECT m.*, c.name AS clinic_name, c.plan_tier, c.plan_override_tier, c.plan_override_until, c.is_active AS clinic_active
           FROM clinic_memberships m
           JOIN clinics c ON c.id = m.clinic_id
           WHERE m.id = $1 AND m.clinic_id = $2 AND m.invite_status = 'active' AND c.is_active = TRUE
           LIMIT 1`,
          [staffPayload.mid, staffPayload.cid]
        );
        if (!m || Number(m.token_version || 1) !== Number(staffPayload.tv || 1)) {
          return res.status(403).json({ error: 'انتهت صلاحية الجلسة أو تم إيقاف الحساب، يرجى إعادة تسجيل الدخول' });
        }
        activeMembership = m;
      } else {
        const { rows: memberships } = await posDb.query(
          `SELECT m.*, c.name AS clinic_name, c.plan_tier, c.plan_override_tier, c.plan_override_until, c.is_active AS clinic_active
           FROM clinic_memberships m
           JOIN clinics c ON c.id = m.clinic_id
           WHERE m.customer_id = $1
             AND m.invite_status = 'active'
             AND c.is_active = TRUE
           ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.id ASC`,
          [custPayload.cid]
        );
        if (!memberships.length) {
          return res.status(403).json({ error: 'لا توجد عيادة مفعّلة مرتبطة بحسابك' });
        }
        if (requestedClinicId !== null) {
          activeMembership = memberships.find((m) => Number(m.clinic_id) === requestedClinicId) || null;
          if (!activeMembership) {
            return res.status(403).json({ error: 'غير مصرح لك بالوصول إلى بيانات هذه العيادة' });
          }
        } else {
          activeMembership = memberships[0];
        }
      }

      if (Array.isArray(requiredRoles) && requiredRoles.length > 0) {
        if (!requiredRoles.includes(activeMembership.role)) {
          return res.status(403).json({ error: 'هذه الصلاحية متاحة لمالك أو مدير العيادة فقط' });
        }
      }

      const perms = activeMembership.permissions && typeof activeMembership.permissions === 'object'
        ? activeMembership.permissions
        : {};
      if (requiredPerm && activeMembership.role !== 'owner' && activeMembership.role !== 'manager') {
        if (!perms[requiredPerm]) {
          return res.status(403).json({ error: 'ليس لديك صلاحية تنفيذ هذا الإجراء داخل العيادة' });
        }
      }

      req.clinicContext = {
        clinicId: Number(activeMembership.clinic_id),
        clinicName: activeMembership.clinic_name,
        membershipId: Number(activeMembership.id),
        customerId: activeMembership.customer_id ? Number(activeMembership.customer_id) : null,
        isStaffAccount: Boolean(staffPayload),
        role: activeMembership.role,
        displayName: activeMembership.display_name,
        permissions: perms,
        branchId: activeMembership.branch_id ? Number(activeMembership.branch_id) : null,
        isOwner: activeMembership.role === 'owner',
        isManager: activeMembership.role === 'owner' || activeMembership.role === 'manager',
      };
      return next();
    } catch (err) {
      console.error('[TenantGuard Error]:', err.message);
      return res.status(500).json({ error: 'تعذر التحقق من صلاحية العيادة' });
    }
  };
}

// ── 6. Phase 0 Foundation Routes (/api/clinic/v2/*) ──────────────────────────
function registerClinicFoundationRoutes(app, { posDb, BASE = '', webCors }) {
  const clinicCache = new TenantCache(60_000);
  const guardAny = createTenantGuard(posDb);
  const guardOwnerOrMgr = createTenantGuard(posDb, { requiredRoles: ['owner', 'manager'] });

  // List active clinics & pending invites for the authenticated doctor
  app.get([`${BASE}/api/clinic/v2/my-clinics`, '/api/clinic/v2/my-clinics'], webCors, requireCustomerAuth, async (req, res) => {
    try {
      const { rows } = await posDb.query(
        `SELECT m.id AS membership_id, m.clinic_id, m.role, m.title, m.invite_status, m.commission_pct, m.commission_mode,
                c.name AS clinic_name, c.phone AS clinic_phone, c.plan_tier, c.is_verified, c.is_featured
         FROM clinic_memberships m
         JOIN clinics c ON c.id = m.clinic_id
         WHERE m.customer_id = $1 AND m.invite_status IN ('active', 'pending') AND c.is_active = TRUE
         ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.id ASC`,
        [req.authCustomerId]
      );
      return res.json({ ok: true, clinics: rows });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل قائمة العيادات' });
    }
  });

  // Create a new clinic (Owner + primary branch + default unit + audit entry)
  app.post([`${BASE}/api/clinic/v2/clinics`, '/api/clinic/v2/clinics'], webCors, requireCustomerAuth, async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const branchName = String(req.body?.branch_name || 'الفرع الرئيسي').trim();
    const address = String(req.body?.address || '').trim();
    const city = String(req.body?.city || '').trim();
    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'يرجى إدخال اسم العيادة أو المركز' });
    }

    const client = await posDb.connect();
    try {
      await client.query('BEGIN');
      const { rows: [cust] } = await client.query('SELECT id, name, phone FROM customers WHERE id = $1', [req.authCustomerId]);
      if (!cust) {
        await client.query('ROLLBACK');
        return res.status(401).json({ error: 'حساب الطبيب غير موجود' });
      }
      // Anti-spam cap: default 5 clinics per doctor account (free at launch; expandable from POS for chains)
      const { rows: [{ cnt }] } = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM clinics WHERE owner_customer_id = $1 AND is_active = TRUE',
        [req.authCustomerId]
      );
      const maxClinics = 5;
      if (cnt >= maxClinics) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `وصل حسابك للحد الأقصى الافتراضي (${maxClinics} عيادات). لفتح عيادات إضافية يرجى التواصل مع إدارة DenTrust.`,
        });
      }
      const slug = `clinic-${req.authCustomerId}-${Date.now().toString(36)}`;
      const { rows: [clinic] } = await client.query(
        `INSERT INTO clinics (owner_customer_id, name, slug, phone)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [req.authCustomerId, name, slug, phone || cust.phone || '']
      );
      const { rows: [branch] } = await client.query(
        `INSERT INTO clinic_branches (clinic_id, name, address, city, phone, is_primary)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         RETURNING *`,
        [clinic.id, branchName, address, city, phone || cust.phone || '']
      );
      const { rows: [unit] } = await client.query(
        `INSERT INTO clinic_units (clinic_id, branch_id, name)
         VALUES ($1, $2, 'Unit 1')
         RETURNING *`,
        [clinic.id, branch.id]
      );
      const { rows: [membership] } = await client.query(
        `INSERT INTO clinic_memberships (clinic_id, customer_id, display_name, phone, role, title, branch_id, invite_status)
         VALUES ($1, $2, $3, $4, 'owner', 'مالك العيادة', $5, 'active')
         RETURNING *`,
        [clinic.id, req.authCustomerId, cust.name || 'دكتور', cust.phone || '', branch.id]
      );
      await recordClinicAudit(client, {
        clinicId: clinic.id,
        actorMembershipId: membership.id,
        actorName: cust.name || 'دكتور',
        actorRole: 'owner',
        actionType: 'clinic_created',
        entityType: 'clinic',
        entityId: clinic.id,
        afterData: { name: clinic.name, branch_id: branch.id, unit_id: unit.id },
      });
      await client.query('COMMIT');
      return res.status(201).json({ ok: true, clinic, branch, unit, membership });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(500).json({ error: 'تعذر إنشاء العيادة' });
    } finally {
      client.release();
    }
  });

  // Get verified tenant context (branches + units + role) — tenant-cached
  app.get([`${BASE}/api/clinic/v2/context`, '/api/clinic/v2/context'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    try {
      let details = clinicCache.get(cid, 'details');
      if (!details) {
        const [{ rows: [clinic] }, { rows: branches }, { rows: units }, { rows: doctors }] = await Promise.all([
          posDb.query('SELECT id, name, slug, phone, plan_tier, is_verified, is_featured, deposit_amount, cancel_window_hours FROM clinics WHERE id = $1', [cid]),
          posDb.query('SELECT * FROM clinic_branches WHERE clinic_id = $1 AND is_active = TRUE ORDER BY is_primary DESC, id ASC', [cid]),
          posDb.query('SELECT * FROM clinic_units WHERE clinic_id = $1 AND is_active = TRUE ORDER BY branch_id ASC, id ASC', [cid]),
          posDb.query("SELECT id, role, display_name, title FROM clinic_memberships WHERE clinic_id = $1 AND role IN ('owner','associate') AND invite_status = 'active' ORDER BY id ASC", [cid]),
        ]);
        details = { clinic, branches, units, doctors };
        clinicCache.set(cid, 'details', details);
      }
      return res.json({
        ok: true,
        context: req.clinicContext,
        ...details,
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل بيانات العيادة' });
    }
  });

  // Secret Clinic Audit Log — strictly owner/manager of THIS clinic only
  app.get([`${BASE}/api/clinic/v2/audit-logs`, '/api/clinic/v2/audit-logs'], webCors, guardOwnerOrMgr, async (req, res) => {
    try {
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
      const { rows } = await posDb.query(
        `SELECT * FROM clinic_audit_logs WHERE clinic_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [req.clinicContext.clinicId, limit]
      );
      return res.json({ ok: true, clinic_id: req.clinicContext.clinicId, logs: rows });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل سجل الرقابة' });
    }
  });

  return { clinicCache };
}

module.exports = {
  ensureClinicFoundationSchema,
  TenantCache,
  signClinicFileToken,
  verifyClinicFileToken,
  signStaffToken,
  verifyStaffToken,
  recordClinicAudit,
  createTenantGuard,
  registerClinicFoundationRoutes,
};
