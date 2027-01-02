'use strict';
const crypto = require('crypto');
const { requireCustomerAuth } = require('./customer-auth');
const {
  createTenantGuard,
  recordClinicAudit,
  signStaffToken,
} = require('./clinic-tenant');
const { createSlidingWindowLimiter } = require('./sliding-window-limiter');

function hashPassword(plain) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(String(plain), salt, 64, (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt:${salt}:${derived.toString('hex')}`);
    });
  });
}

function verifyPassword(plain, stored) {
  return new Promise((resolve) => {
    if (!stored || typeof stored !== 'string' || !stored.startsWith('scrypt:')) return resolve(false);
    const parts = stored.split(':');
    if (parts.length !== 3) return resolve(false);
    const [, salt, hex] = parts;
    crypto.scrypt(String(plain), salt, 64, (err, derived) => {
      if (err) return resolve(false);
      const a = Buffer.from(hex, 'hex');
      if (a.length !== derived.length) return resolve(false);
      resolve(crypto.timingSafeEqual(a, derived));
    });
  });
}

const VALID_PERMS = ['reception', 'clinical', 'inventory', 'lab', 'billing'];

function sanitizePermissions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of VALID_PERMS) {
    out[k] = Boolean(raw[k]);
  }
  return out;
}

function registerClinicManagementRoutes(app, { posDb, BASE = '', webCors, clinicCache = null }) {
  const guardAny = createTenantGuard(posDb);
  const guardOwnerOrMgr = createTenantGuard(posDb, { requiredRoles: ['owner', 'manager'] });
  const staffLoginLimiter = createSlidingWindowLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'تم تجاوز عدد محاولات تسجيل الدخول، يرجى الانتظار 15 دقيقة والمحاولة مرة أخرى.',
  });

  const invalidate = (clinicId) => {
    if (clinicCache && typeof clinicCache.invalidateClinic === 'function') {
      clinicCache.invalidateClinic(clinicId);
    }
  };

  // Helper: sync a clinic/branch address into the doctor's saved delivery addresses (customers.addresses)
  async function syncAddressToCustomer(customerId, { label, address, city, lat, lng }) {
    if (!customerId || !address) return;
    try {
      const { rows: [c] } = await posDb.query('SELECT addresses, address FROM customers WHERE id = $1', [customerId]);
      if (!c) return;
      let list = [];
      try {
        list = Array.isArray(c.addresses) ? c.addresses : (typeof c.addresses === 'string' ? JSON.parse(c.addresses) : []);
      } catch (_) { list = []; }
      if (!Array.isArray(list)) list = [];
      const norm = (s) => String(s || '').trim().toLowerCase();
      const idx = list.findIndex((a) => norm(a?.address) === norm(address) || (label && norm(a?.label) === norm(label)));
      const entry = {
        id: idx >= 0 && list[idx]?.id ? list[idx].id : `clinic_${Date.now()}`,
        label: label || 'عيادة',
        address: String(address).trim(),
        city: String(city || '').trim(),
        lat: Number.isFinite(Number(lat)) ? Number(lat) : null,
        lng: Number.isFinite(Number(lng)) ? Number(lng) : null,
        type: 'workplace',
      };
      if (idx >= 0) list[idx] = { ...list[idx], ...entry };
      else list.push(entry);
      await posDb.query('UPDATE customers SET addresses = $1 WHERE id = $2', [JSON.stringify(list), customerId]).catch(() => {});
    } catch (_) {}
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 0. DOCTOR SAVED DELIVERY ADDRESSES & CLINIC EDIT / DELETE
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/my-addresses`, '/api/clinic/v2/my-addresses'], webCors, requireCustomerAuth, async (req, res) => {
    try {
      const { rows: [c] } = await posDb.query(
        'SELECT address, city, clinic_lat, clinic_lng, addresses FROM customers WHERE id = $1',
        [req.authCustomerId]
      );
      if (!c) return res.json({ ok: true, addresses: [] });
      let list = [];
      try {
        list = Array.isArray(c.addresses) ? c.addresses : (typeof c.addresses === 'string' ? JSON.parse(c.addresses) : []);
      } catch (_) { list = []; }
      if (!Array.isArray(list)) list = [];
      const normalized = list
        .filter((a) => a && (a.address || a.label))
        .map((a, i) => ({
          id: a.id || `addr_${i}`,
          label: String(a.label || a.name || `عنوان ${i + 1}`),
          address: String(a.address || ''),
          city: String(a.city || c.city || ''),
          lat: a.lat != null && a.lat !== '' ? Number(a.lat) : null,
          lng: a.lng != null && a.lng !== '' ? Number(a.lng) : null,
        }));
      if (c.address && !normalized.some((a) => a.address.trim().toLowerCase() === String(c.address).trim().toLowerCase())) {
        normalized.unshift({
          id: 'primary',
          label: 'العنوان الأساسي',
          address: String(c.address),
          city: String(c.city || ''),
          lat: c.clinic_lat != null ? Number(c.clinic_lat) : null,
          lng: c.clinic_lng != null ? Number(c.clinic_lng) : null,
        });
      }
      return res.json({ ok: true, addresses: normalized });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل العناوين المحفوظة' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/clinics/:id`, '/api/clinic/v2/clinics/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const paramId = parseInt(req.params.id, 10);
    if (paramId !== cid) return res.status(403).json({ error: 'غير مصرح بتعديل هذه العيادة' });
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const address = req.body?.address !== undefined ? String(req.body.address || '').trim() : undefined;
    const city = req.body?.city !== undefined ? String(req.body.city || '').trim() : undefined;
    const lat = req.body?.lat != null && req.body.lat !== '' ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null && req.body.lng !== '' ? Number(req.body.lng) : null;
    const syncToAddresses = req.body?.sync_to_addresses === true;

    if (!name || name.length < 2) return res.status(400).json({ error: 'يرجى إدخال اسم العيادة' });

    const client = await posDb.connect();
    try {
      await client.query('BEGIN');
      const { rows: [before] } = await client.query('SELECT * FROM clinics WHERE id = $1', [cid]);
      if (!before) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'العيادة غير موجودة' });
      }
      const { rows: [updated] } = await client.query(
        `UPDATE clinics SET name = $1, phone = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
        [name, phone, cid]
      );
      if (address !== undefined || city !== undefined || lat !== null || lng !== null) {
        await client.query(
          `UPDATE clinic_branches
           SET address = COALESCE($1, address),
               city = COALESCE($2, city),
               lat = COALESCE($3, lat),
               lng = COALESCE($4, lng),
               phone = COALESCE(NULLIF($5, ''), phone)
           WHERE clinic_id = $6 AND is_primary = TRUE`,
          [address ?? null, city ?? null, Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null, phone, cid]
        );
      }
      await recordClinicAudit(client, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'clinic_updated',
        entityType: 'clinic',
        entityId: cid,
        beforeData: { name: before.name, phone: before.phone },
        afterData: { name: updated.name, phone: updated.phone, address, city },
      });
      await client.query('COMMIT');
      invalidate(cid);
      if (syncToAddresses && req.clinicContext.customerId && address) {
        await syncAddressToCustomer(req.clinicContext.customerId, { label: name, address, city, lat, lng });
      }
      return res.json({ ok: true, clinic: updated });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(500).json({ error: 'تعذر تحديث بيانات العيادة' });
    } finally {
      client.release();
    }
  });

  app.delete([`${BASE}/api/clinic/v2/clinics/:id`, '/api/clinic/v2/clinics/:id'], webCors, createTenantGuard(posDb, { requiredRoles: ['owner'] }), async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const paramId = parseInt(req.params.id, 10);
    if (paramId !== cid) return res.status(403).json({ error: 'غير مصرح بحذف هذه العيادة' });
    try {
      await posDb.query('UPDATE clinics SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [cid]);
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'clinic_deactivated',
        entityType: 'clinic',
        entityId: cid,
      });
      invalidate(cid);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف العيادة' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 1. BRANCHES & UNITS (Owner / Manager only)
  // ══════════════════════════════════════════════════════════════════════════
  app.post([`${BASE}/api/clinic/v2/branches`, '/api/clinic/v2/branches'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const name = String(req.body?.name || '').trim();
    const address = String(req.body?.address || '').trim();
    const city = String(req.body?.city || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const lat = req.body?.lat != null && req.body.lat !== '' ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null && req.body.lng !== '' ? Number(req.body.lng) : null;
    if (!name || name.length < 2) return res.status(400).json({ error: 'يرجى إدخال اسم الفرع' });

    const client = await posDb.connect();
    try {
      await client.query('BEGIN');
      const { rows: [branch] } = await client.query(
        `INSERT INTO clinic_branches (clinic_id, name, address, city, phone, lat, lng, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE) RETURNING *`,
        [cid, name, address, city, phone, Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null]
      );
      const { rows: [unit] } = await client.query(
        `INSERT INTO clinic_units (clinic_id, branch_id, name) VALUES ($1,$2,'Unit 1') RETURNING *`,
        [cid, branch.id]
      );
      await recordClinicAudit(client, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'branch_created',
        entityType: 'branch',
        entityId: branch.id,
        afterData: { name: branch.name, city: branch.city },
      });
      await client.query('COMMIT');
      invalidate(cid);
      return res.status(201).json({ ok: true, branch, unit });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(500).json({ error: 'تعذر إضافة الفرع' });
    } finally {
      client.release();
    }
  });

  app.put([`${BASE}/api/clinic/v2/branches/:id`, '/api/clinic/v2/branches/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const bid = parseInt(req.params.id, 10);
    if (!Number.isInteger(bid) || bid <= 0) return res.status(400).json({ error: 'معرف الفرع غير صالح' });
    const name = String(req.body?.name || '').trim();
    const address = String(req.body?.address || '').trim();
    const city = String(req.body?.city || '').trim();
    const phone = String(req.body?.phone || '').trim();
    if (!name) return res.status(400).json({ error: 'يرجى إدخال اسم الفرع' });

    try {
      const { rows: [before] } = await posDb.query('SELECT * FROM clinic_branches WHERE id = $1 AND clinic_id = $2', [bid, cid]);
      if (!before) return res.status(404).json({ error: 'الفرع غير موجود في هذه العيادة' });
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_branches SET name=$1, address=$2, city=$3, phone=$4 WHERE id=$5 AND clinic_id=$6 RETURNING *`,
        [name, address, city, phone, bid, cid]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'branch_updated',
        entityType: 'branch',
        entityId: bid,
        beforeData: { name: before.name, address: before.address },
        afterData: { name: updated.name, address: updated.address },
      });
      invalidate(cid);
      return res.json({ ok: true, branch: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تعديل الفرع' });
    }
  });

  app.delete([`${BASE}/api/clinic/v2/branches/:id`, '/api/clinic/v2/branches/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const bid = parseInt(req.params.id, 10);
    if (!Number.isInteger(bid) || bid <= 0) return res.status(400).json({ error: 'معرف الفرع غير صالح' });
    try {
      const { rows: [branch] } = await posDb.query('SELECT * FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [bid, cid]);
      if (!branch) return res.status(404).json({ error: 'الفرع غير موجود' });
      if (branch.is_primary) return res.status(400).json({ error: 'لا يمكن حذف الفرع الرئيسي للعيادة' });
      await posDb.query('UPDATE clinic_branches SET is_active = FALSE WHERE id = $1 AND clinic_id = $2', [bid, cid]);
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'branch_deactivated',
        entityType: 'branch',
        entityId: bid,
        beforeData: { name: branch.name },
      });
      invalidate(cid);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف الفرع' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/branches/:branchId/units`, '/api/clinic/v2/branches/:branchId/units'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const bid = parseInt(req.params.branchId, 10);
    const name = String(req.body?.name || '').trim();
    if (!Number.isInteger(bid) || bid <= 0) return res.status(400).json({ error: 'معرف الفرع غير صالح' });
    if (!name) return res.status(400).json({ error: 'يرجى إدخال اسم الكرسي أو الوحدة' });

    try {
      const { rows: [br] } = await posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [bid, cid]);
      if (!br) return res.status(404).json({ error: 'الفرع غير موجود في هذه العيادة' });
      const { rows: [unit] } = await posDb.query(
        `INSERT INTO clinic_units (clinic_id, branch_id, name) VALUES ($1,$2,$3) RETURNING *`,
        [cid, bid, name]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'unit_created',
        entityType: 'unit',
        entityId: unit.id,
        afterData: { branch_id: bid, name: unit.name },
      });
      invalidate(cid);
      return res.status(201).json({ ok: true, unit });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر إضافة الوحدة' });
    }
  });

  app.delete([`${BASE}/api/clinic/v2/units/:id`, '/api/clinic/v2/units/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const uid = parseInt(req.params.id, 10);
    if (!Number.isInteger(uid) || uid <= 0) return res.status(400).json({ error: 'معرف الوحدة غير صالح' });
    try {
      const { rows: [unit] } = await posDb.query(
        `UPDATE clinic_units SET is_active = FALSE WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE RETURNING *`,
        [uid, cid]
      );
      if (!unit) return res.status(404).json({ error: 'الوحدة غير موجودة' });
      invalidate(cid);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف الوحدة' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. TEAM LIST (Staff + Associates + Adjustments + Temp Shifts)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/team`, '/api/clinic/v2/team'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    try {
      const [{ rows: members }, { rows: adjustments }, { rows: tempShifts }] = await Promise.all([
        posDb.query(
          `SELECT m.id, m.clinic_id, m.customer_id, m.staff_username, m.display_name, m.phone,
                  m.role, m.title, m.permissions, m.branch_id, m.commission_pct, m.commission_mode,
                  m.monthly_salary, m.work_schedule, m.invite_status, m.created_at,
                  b.name AS branch_name
           FROM clinic_memberships m
           LEFT JOIN clinic_branches b ON b.id = m.branch_id
           WHERE m.clinic_id = $1 AND m.invite_status <> 'terminated'
           ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'associate' THEN 2 ELSE 3 END, m.id ASC`,
          [cid]
        ),
        posDb.query(
          `SELECT * FROM clinic_payroll_adjustments WHERE clinic_id = $1 ORDER BY created_at DESC LIMIT 100`,
          [cid]
        ),
        posDb.query(
          `SELECT ts.*, b.name AS branch_name
           FROM clinic_temp_shifts ts
           JOIN clinic_branches b ON b.id = ts.branch_id
           WHERE ts.clinic_id = $1 AND ts.shift_date >= CURRENT_DATE
           ORDER BY ts.shift_date ASC`,
          [cid]
        ),
      ]);
      return res.json({ ok: true, members, adjustments, temp_shifts: tempShifts });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل بيانات فريق العمل' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. ASSOCIATE DOCTORS (Invite by Phone + Accept/Decline Invite)
  // ══════════════════════════════════════════════════════════════════════════
  app.post([`${BASE}/api/clinic/v2/associates/invite`, '/api/clinic/v2/associates/invite'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const rawPhone = String(req.body?.phone || '').replace(/\D/g, '');
    const commissionPct = Math.min(100, Math.max(0, Number(req.body?.commission_pct ?? 50)));
    const commissionMode = req.body?.commission_mode === 'after_lab' ? 'after_lab' : 'gross';
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : null;
    const workSchedule = req.body?.work_schedule && typeof req.body.work_schedule === 'object' ? req.body.work_schedule : {};
    const title = String(req.body?.title || 'طبيب مشارك').trim();

    if (!rawPhone || rawPhone.length < 10) {
      return res.status(400).json({ error: 'يرجى إدخال رقم موبايل صحيح للطبيب' });
    }

    try {
      const last10 = rawPhone.slice(-10);
      const { rows: [doc] } = await posDb.query(
        `SELECT id, name, phone FROM customers WHERE phone = $1 OR RIGHT(REGEXP_REPLACE(COALESCE(phone,''), '\\D', '', 'g'), 10) = $2 LIMIT 1`,
        [rawPhone, last10]
      );
      if (!doc) {
        return res.status(404).json({ error: 'لم يتم العثور على حساب طبيب مسجل بهذا الرقم على DenTrust' });
      }

      const { rows: [existing] } = await posDb.query(
        `SELECT id, invite_status FROM clinic_memberships WHERE clinic_id = $1 AND customer_id = $2 AND invite_status IN ('active','pending') LIMIT 1`,
        [cid, doc.id]
      );
      if (existing) {
        return res.status(409).json({ error: existing.invite_status === 'pending' ? 'تم إرسال دعوة لهذا الطبيب مسبقاً وبانتظار موافقته' : 'هذا الطبيب عضو بالفعل في العيادة' });
      }

      if (branchId) {
        const { rows: [br] } = await posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]);
        if (!br) return res.status(400).json({ error: 'الفرع المحدد غير تابع لهذه العيادة' });
      }

      const { rows: [invite] } = await posDb.query(
        `INSERT INTO clinic_memberships
           (clinic_id, customer_id, display_name, phone, role, title, branch_id, commission_pct, commission_mode, work_schedule, invite_status)
         VALUES ($1,$2,$3,$4,'associate',$5,$6,$7,$8,$9,'pending')
         RETURNING id, clinic_id, customer_id, display_name, phone, role, title, branch_id, commission_pct, commission_mode, invite_status`,
        [cid, doc.id, doc.name || 'دكتور', doc.phone || rawPhone, title, branchId, commissionPct, commissionMode, JSON.stringify(workSchedule)]
      );

      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'associate_invited',
        entityType: 'membership',
        entityId: invite.id,
        afterData: { doctor_name: doc.name, commission_pct: commissionPct, commission_mode: commissionMode },
      });

      return res.status(201).json({ ok: true, invite });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر إرسال الدعوة للطبيب' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/invites/:membershipId/respond`, '/api/clinic/v2/invites/:membershipId/respond'], webCors, requireCustomerAuth, async (req, res) => {
    const mid = parseInt(req.params.membershipId, 10);
    const accept = req.body?.accept === true || req.body?.action === 'accept';
    if (!Number.isInteger(mid) || mid <= 0) return res.status(400).json({ error: 'معرف الدعوة غير صالح' });

    try {
      const { rows: [inv] } = await posDb.query(
        `SELECT * FROM clinic_memberships WHERE id = $1 AND customer_id = $2 AND invite_status = 'pending' LIMIT 1`,
        [mid, req.authCustomerId]
      );
      if (!inv) return res.status(404).json({ error: 'الدعوة غير موجودة أو تم الرد عليها مسبقاً' });

      const nextStatus = accept ? 'active' : 'terminated';
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_memberships SET invite_status = $1, updated_at = NOW() WHERE id = $2 RETURNING id, clinic_id, role, invite_status`,
        [nextStatus, mid]
      );
      await recordClinicAudit(posDb, {
        clinicId: inv.clinic_id,
        actorMembershipId: inv.id,
        actorName: inv.display_name,
        actorRole: inv.role,
        actionType: accept ? 'associate_invite_accepted' : 'associate_invite_declined',
        entityType: 'membership',
        entityId: inv.id,
      });
      return res.json({ ok: true, membership: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تنفيذ الرد على الدعوة' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. STAFF MANAGEMENT (Create, Update/Transfer, Suspend/Terminate, Adjustments, Temp Shift)
  // ══════════════════════════════════════════════════════════════════════════
  app.post([`${BASE}/api/clinic/v2/staff`, '/api/clinic/v2/staff'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const displayName = String(req.body?.display_name || '').trim();
    const title = String(req.body?.title || 'موظف').trim();
    const phone = String(req.body?.phone || '').trim();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const role = req.body?.role === 'manager' && req.clinicContext.isOwner ? 'manager' : 'staff';
    const permissions = sanitizePermissions(req.body?.permissions);
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : null;
    const monthlySalary = Math.max(0, Number(req.body?.monthly_salary || 0));
    const workSchedule = req.body?.work_schedule && typeof req.body.work_schedule === 'object' ? req.body.work_schedule : {};

    if (!displayName) return res.status(400).json({ error: 'يرجى إدخال اسم الموظف' });
    if (!username || !/^[a-z0-9._-]{3,32}$/.test(username)) {
      return res.status(400).json({ error: 'اسم المستخدم يجب أن يكون 3-32 حرفاً إنجليزياً أو أرقاماً بدون مسافات' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
    }

    try {
      if (branchId) {
        const { rows: [br] } = await posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]);
        if (!br) return res.status(400).json({ error: 'الفرع المحدد غير تابع لهذه العيادة' });
      }
      const pwHash = await hashPassword(password);
      const { rows: [staff] } = await posDb.query(
        `INSERT INTO clinic_memberships
           (clinic_id, staff_username, staff_password_hash, display_name, phone, role, title, permissions, branch_id, monthly_salary, work_schedule, invite_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active')
         RETURNING id, clinic_id, staff_username, display_name, phone, role, title, permissions, branch_id, monthly_salary, work_schedule, invite_status`,
        [cid, username, pwHash, displayName, phone, role, title, JSON.stringify(permissions), branchId, monthlySalary, JSON.stringify(workSchedule)]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'staff_created',
        entityType: 'membership',
        entityId: staff.id,
        afterData: { display_name: displayName, title, username, role, monthly_salary: monthlySalary },
      });
      return res.status(201).json({ ok: true, staff });
    } catch (err) {
      if (err && err.code === '23505') {
        return res.status(409).json({ error: 'اسم المستخدم هذا مستخدم بالفعل، يرجى اختيار اسم آخر' });
      }
      return res.status(500).json({ error: 'تعذر إضافة الموظف' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/staff/:id`, '/api/clinic/v2/staff/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = parseInt(req.params.id, 10);
    if (!Number.isInteger(mid) || mid <= 0) return res.status(400).json({ error: 'معرف الموظف غير صالح' });

    try {
      const { rows: [before] } = await posDb.query(
        `SELECT * FROM clinic_memberships WHERE id = $1 AND clinic_id = $2 AND role <> 'owner' LIMIT 1`,
        [mid, cid]
      );
      if (!before) return res.status(404).json({ error: 'الموظف غير موجود في هذه العيادة' });
      if (before.role === 'manager' && !req.clinicContext.isOwner) {
        return res.status(403).json({ error: 'تعديل بيانات مدير العيادة متاح لصاحب العيادة فقط' });
      }

      const displayName = req.body?.display_name != null ? String(req.body.display_name).trim() : before.display_name;
      const title = req.body?.title != null ? String(req.body.title).trim() : before.title;
      const phone = req.body?.phone != null ? String(req.body.phone).trim() : before.phone;
      const permissions = req.body?.permissions != null ? sanitizePermissions(req.body.permissions) : before.permissions;
      const monthlySalary = req.body?.monthly_salary != null ? Math.max(0, Number(req.body.monthly_salary)) : before.monthly_salary;
      const workSchedule = req.body?.work_schedule != null ? req.body.work_schedule : before.work_schedule;
      const branchId = req.body?.branch_id !== undefined ? (req.body.branch_id ? parseInt(req.body.branch_id, 10) : null) : before.branch_id;

      if (branchId) {
        const { rows: [br] } = await posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]);
        if (!br) return res.status(400).json({ error: 'الفرع المحدد غير تابع لهذه العيادة' });
      }

      let pwHash = before.staff_password_hash;
      let nextTokenVersion = Number(before.token_version || 1);
      if (req.body?.new_password && String(req.body.new_password).length >= 6) {
        pwHash = await hashPassword(String(req.body.new_password));
        nextTokenVersion += 1;
      }

      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_memberships
         SET display_name=$1, title=$2, phone=$3, permissions=$4, monthly_salary=$5,
             work_schedule=$6, branch_id=$7, staff_password_hash=$8, token_version=$9, updated_at=NOW()
         WHERE id=$10 AND clinic_id=$11
         RETURNING id, clinic_id, staff_username, display_name, phone, role, title, permissions, branch_id, monthly_salary, work_schedule, invite_status`,
        [displayName, title, phone, JSON.stringify(permissions), monthlySalary, JSON.stringify(workSchedule), branchId, pwHash, nextTokenVersion, mid, cid]
      );

      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: branchId !== before.branch_id ? 'staff_transferred' : 'staff_updated',
        entityType: 'membership',
        entityId: mid,
        beforeData: { branch_id: before.branch_id, monthly_salary: before.monthly_salary, title: before.title },
        afterData: { branch_id: updated.branch_id, monthly_salary: updated.monthly_salary, title: updated.title },
      });

      return res.json({ ok: true, staff: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحديث بيانات الموظف' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/staff/:id/status`, '/api/clinic/v2/staff/:id/status'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '').trim();
    const reason = String(req.body?.reason || '').trim();
    if (!['active', 'suspended', 'terminated'].includes(status)) {
      return res.status(400).json({ error: 'الحالة يجب أن تكون active أو suspended أو terminated' });
    }
    try {
      const { rows: [before] } = await posDb.query(
        `SELECT id, display_name, role, invite_status, token_version FROM clinic_memberships WHERE id = $1 AND clinic_id = $2 AND role <> 'owner' LIMIT 1`,
        [mid, cid]
      );
      if (!before) return res.status(404).json({ error: 'العضو غير موجود' });
      if (before.role === 'manager' && !req.clinicContext.isOwner) {
        return res.status(403).json({ error: 'إيقاف أو إنهاء عمل مدير العيادة متاح لصاحب العيادة فقط' });
      }

      // Bump token_version immediately on suspend/terminate for instant Force Logout
      const bump = status !== 'active' ? 1 : 0;
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_memberships
         SET invite_status = $1, token_version = token_version + $2, updated_at = NOW()
         WHERE id = $3 AND clinic_id = $4
         RETURNING id, display_name, role, invite_status, token_version`,
        [status, bump, mid, cid]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: `member_${status}`,
        entityType: 'membership',
        entityId: mid,
        beforeData: { invite_status: before.invite_status },
        afterData: { invite_status: updated.invite_status },
        reason,
      });
      return res.json({ ok: true, member: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحديث حالة العضو' });
    }
  });

  // Bonus (reason optional) or Deduction (reason MANDATORY)
  app.post([`${BASE}/api/clinic/v2/team/:id/adjustment`, '/api/clinic/v2/team/:id/adjustment'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = parseInt(req.params.id, 10);
    const type = String(req.body?.type || '').trim();
    const amount = Number(req.body?.amount || 0);
    const reason = String(req.body?.reason || '').trim();

    if (!['bonus', 'deduction'].includes(type)) {
      return res.status(400).json({ error: 'النوع يجب أن يكون bonus (مكافأة) أو deduction (خصم)' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'يرجى إدخال مبلغ صحيح أكبر من صفر' });
    }
    if (type === 'deduction' && reason.length < 2) {
      return res.status(400).json({ error: 'كتابة سبب الخصم إجباري' });
    }

    try {
      const { rows: [member] } = await posDb.query('SELECT id, display_name FROM clinic_memberships WHERE id = $1 AND clinic_id = $2', [mid, cid]);
      if (!member) return res.status(404).json({ error: 'العضو غير موجود في هذه العيادة' });

      const { rows: [adj] } = await posDb.query(
        `INSERT INTO clinic_payroll_adjustments (clinic_id, membership_id, adjustment_type, amount, reason, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [cid, mid, type, amount, reason, req.clinicContext.membershipId]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: type === 'bonus' ? 'payroll_bonus' : 'payroll_deduction',
        entityType: 'membership',
        entityId: mid,
        afterData: { member_name: member.display_name, amount, type },
        reason,
      });
      return res.status(201).json({ ok: true, adjustment: adj });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل البونص أو الخصم' });
    }
  });

  // Temporary Shift Coverage in another branch without changing permanent schedule
  app.post([`${BASE}/api/clinic/v2/staff/:id/temp-shift`, '/api/clinic/v2/staff/:id/temp-shift'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = parseInt(req.params.id, 10);
    const branchId = parseInt(req.body?.branch_id, 10);
    const shiftDate = String(req.body?.shift_date || '').trim();
    const fromTime = String(req.body?.from_time || '').trim();
    const toTime = String(req.body?.to_time || '').trim();
    const notes = String(req.body?.notes || '').trim();

    if (!Number.isInteger(branchId) || branchId <= 0) return res.status(400).json({ error: 'يرجى اختيار الفرع' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) return res.status(400).json({ error: 'تاريخ الشيفت يجب أن يكون بصيغة YYYY-MM-DD' });

    try {
      const [{ rows: [m] }, { rows: [b] }] = await Promise.all([
        posDb.query('SELECT id, display_name FROM clinic_memberships WHERE id = $1 AND clinic_id = $2', [mid, cid]),
        posDb.query('SELECT id, name FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]),
      ]);
      if (!m) return res.status(404).json({ error: 'الموظف غير موجود في هذه العيادة' });
      if (!b) return res.status(404).json({ error: 'الفرع غير موجود في هذه العيادة' });

      const { rows: [shift] } = await posDb.query(
        `INSERT INTO clinic_temp_shifts (clinic_id, membership_id, branch_id, shift_date, from_time, to_time, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [cid, mid, branchId, shiftDate, fromTime, toTime, notes]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'temp_shift_assigned',
        entityType: 'membership',
        entityId: mid,
        afterData: { branch_name: b.name, shift_date: shiftDate, from_time: fromTime, to_time: toTime },
      });
      return res.status(201).json({ ok: true, shift });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل الشيفت المؤقت' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. STAFF PWA AUTH (Login + Self Change Password)
  // ══════════════════════════════════════════════════════════════════════════
  app.post([`${BASE}/api/clinic/v2/staff-login`, '/api/clinic/v2/staff-login'], webCors, staffLoginLimiter, async (req, res) => {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!username || !password) return res.status(400).json({ error: 'يرجى إدخال اسم المستخدم وكلمة المرور' });

    try {
      const { rows: [m] } = await posDb.query(
        `SELECT m.*, c.name AS clinic_name, c.is_active AS clinic_active
         FROM clinic_memberships m
         JOIN clinics c ON c.id = m.clinic_id
         WHERE LOWER(m.staff_username) = $1 LIMIT 1`,
        [username]
      );
      if (!m || !m.staff_password_hash) {
        return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      }
      if (m.invite_status !== 'active' || !m.clinic_active) {
        return res.status(403).json({ error: 'هذا الحساب موقوف حالياً، يرجى التواصل مع إدارة العيادة' });
      }
      const ok = await verifyPassword(password, m.staff_password_hash);
      if (!ok) {
        return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      }

      // Check if today has a temporary shift override in another branch
      const { rows: [todayShift] } = await posDb.query(
        `SELECT ts.branch_id, b.name AS branch_name, ts.from_time, ts.to_time
         FROM clinic_temp_shifts ts
         JOIN clinic_branches b ON b.id = ts.branch_id
         WHERE ts.clinic_id = $1 AND ts.membership_id = $2 AND ts.shift_date = CURRENT_DATE
         ORDER BY ts.id DESC LIMIT 1`,
        [m.clinic_id, m.id]
      );

      const staffToken = signStaffToken({
        membershipId: m.id,
        clinicId: m.clinic_id,
        tokenVersion: m.token_version || 1,
      });

      return res.json({
        ok: true,
        staff_token: staffToken,
        staff: {
          membership_id: m.id,
          clinic_id: m.clinic_id,
          clinic_name: m.clinic_name,
          display_name: m.display_name,
          title: m.title,
          role: m.role,
          permissions: m.permissions || {},
          permanent_branch_id: m.branch_id,
          active_branch_id: todayShift ? todayShift.branch_id : m.branch_id,
          active_branch_is_temp: Boolean(todayShift),
        },
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل دخول الموظف' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/staff-change-password`, '/api/clinic/v2/staff-change-password'], webCors, guardAny, async (req, res) => {
    if (!req.clinicContext.isStaffAccount) {
      return res.status(403).json({ error: 'هذا المسار مخصص لحسابات الموظفين فقط' });
    }
    const currentPassword = String(req.body?.current_password || '');
    const newPassword = String(req.body?.new_password || '');
    if (!currentPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل' });
    }
    try {
      const { rows: [m] } = await posDb.query(
        'SELECT id, clinic_id, staff_password_hash, token_version FROM clinic_memberships WHERE id = $1 AND clinic_id = $2',
        [req.clinicContext.membershipId, req.clinicContext.clinicId]
      );
      if (!m || !m.staff_password_hash) return res.status(404).json({ error: 'الحساب غير موجود' });
      const ok = await verifyPassword(currentPassword, m.staff_password_hash);
      if (!ok) return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' });

      const newHash = await hashPassword(newPassword);
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_memberships SET staff_password_hash = $1, token_version = token_version + 1, updated_at = NOW()
         WHERE id = $2 RETURNING id, clinic_id, token_version`,
        [newHash, m.id]
      );
      const freshToken = signStaffToken({
        membershipId: updated.id,
        clinicId: updated.clinic_id,
        tokenVersion: updated.token_version,
      });
      return res.json({ ok: true, staff_token: freshToken, message: 'تم تحديث كلمة المرور بنجاح' });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تغيير كلمة المرور' });
    }
  });
}

module.exports = { registerClinicManagementRoutes, hashStaffPassword: hashPassword };
