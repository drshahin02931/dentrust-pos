'use strict';
const { createTenantGuard, recordClinicAudit } = require('./clinic-tenant');

const LAB_STATUSES = new Set(['sent', 'in_lab', 'received', 'delivered', 'cancelled']);
const RESTOCK_STATUSES = new Set(['pending', 'approved', 'ordered', 'received', 'rejected']);
const DENTITION_MODES = new Set(['deciduous', 'mixed', 'permanent']);

function registerClinicClinicalRoutes(app, { posDb, BASE = '', webCors }) {
  const guardAny = createTenantGuard(posDb);

  // ══════════════════════════════════════════════════════════════════════════
  // 1. PATIENTS DIRECTORY & WALK-IN REGISTRATION (With Anti-Poaching Masking)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/patients`, '/api/clinic/v2/patients'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.reception && !ctx.permissions?.clinical && !ctx.permissions?.billing && !ctx.permissions?.lab) {
      return res.status(403).json({ error: 'ليس لديك صلاحية عرض ملفات المرضى' });
    }
    const cid = ctx.clinicId;
    const q = String(req.query.q || '').trim();
    try {
      const params = [cid];
      let where = 'WHERE p.clinic_id = $1';
      if (q) {
        params.push(`%${q}%`);
        where += ` AND (p.full_name ILIKE $2 OR p.patient_code ILIKE $2 OR p.phone ILIKE $2)`;
      }
      const { rows } = await posDb.query(
        `SELECT p.*, TO_CHAR(p.dob, 'YYYY-MM-DD') AS dob_ymd,
                (SELECT updated_at FROM clinic_dental_records r WHERE r.clinic_id = p.clinic_id AND r.patient_id = p.id LIMIT 1) AS last_chart_update
         FROM clinic_patients p
         ${where}
         ORDER BY p.id DESC
         LIMIT 100`,
        params
      );
      const sanitized = ctx.role === 'associate'
        ? rows.map((r) => ({ ...r, phone: '', national_id: '' }))
        : rows;
      return res.json({ ok: true, patients: sanitized });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل قائمة المرضى' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/patients`, '/api/clinic/v2/patients'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.reception && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تسجيل مريض جديد' });
    }
    const cid = ctx.clinicId;
    const fullName = String(req.body?.full_name || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const nationalId = String(req.body?.national_id || '').trim();
    const dob = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.dob || '')) ? String(req.body.dob) : null;
    const gender = String(req.body?.gender || '').trim();
    const medicalHistory = req.body?.medical_history && typeof req.body.medical_history === 'object' ? req.body.medical_history : {};
    const redFlags = Array.isArray(req.body?.red_flags)
      ? req.body.red_flags.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const notes = String(req.body?.notes || '').trim();

    if (fullName.length < 2) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المريض بالكامل' });
    }

    try {
      const { rows: [cntRow] } = await posDb.query('SELECT COUNT(*)::int AS cnt FROM clinic_patients WHERE clinic_id = $1', [cid]);
      const patientCode = `PT-${String((cntRow?.cnt || 0) + 1).padStart(4, '0')}`;

      const { rows: [patient] } = await posDb.query(
        `INSERT INTO clinic_patients
           (clinic_id, patient_code, full_name, phone, national_id, dob, gender, medical_history, red_flags, notes, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::text[],$10,$11)
         RETURNING *, TO_CHAR(dob, 'YYYY-MM-DD') AS dob_ymd`,
        [cid, patientCode, fullName, phone, nationalId, dob, gender, JSON.stringify(medicalHistory), redFlags, notes, ctx.membershipId]
      );
      return res.status(201).json({ ok: true, patient });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل المريض' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. PATIENT PALMER DENTAL CHART, DIAGNOSIS, TREATMENT PLAN & E-PRESCRIPTION
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/patients/:id/chart`, '/api/clinic/v2/patients/:id/chart'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية فتح الشارت الطبي للمريض' });
    }
    const cid = ctx.clinicId;
    const pid = parseInt(req.params.id, 10);
    if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'معرف المريض غير صالح' });

    try {
      const { rows: [patient] } = await posDb.query(
        `SELECT *, TO_CHAR(dob, 'YYYY-MM-DD') AS dob_ymd FROM clinic_patients WHERE id = $1 AND clinic_id = $2`,
        [pid, cid]
      );
      if (!patient) return res.status(404).json({ error: 'ملف المريض غير موجود في هذه العيادة' });

      const { rows: [record] } = await posDb.query(
        `SELECT * FROM clinic_dental_records WHERE clinic_id = $1 AND patient_id = $2`,
        [cid, pid]
      );

      const safePatient = ctx.role === 'associate' ? { ...patient, phone: '', national_id: '' } : patient;
      return res.json({
        ok: true,
        patient: safePatient,
        record: record || {
          dentition_mode: 'permanent',
          chart_data: {},
          diagnosis_notes: '',
          treatment_plan: [],
          prescriptions: [],
        },
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل الشارت الطبي للمريض' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/patients/:id/chart`, '/api/clinic/v2/patients/:id/chart'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تعديل الشارت الطبي للمريض' });
    }
    const cid = ctx.clinicId;
    const pid = parseInt(req.params.id, 10);
    if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'معرف المريض غير صالح' });

    const dentitionMode = DENTITION_MODES.has(String(req.body?.dentition_mode || '')) ? String(req.body.dentition_mode) : 'permanent';
    const chartData = req.body?.chart_data && typeof req.body.chart_data === 'object' ? req.body.chart_data : {};
    const diagnosisNotes = String(req.body?.diagnosis_notes || '').trim();
    const treatmentPlan = Array.isArray(req.body?.treatment_plan) ? req.body.treatment_plan : [];
    const prescriptions = Array.isArray(req.body?.prescriptions) ? req.body.prescriptions : [];
    const doctorId = req.body?.doctor_membership_id ? parseInt(req.body.doctor_membership_id, 10) : ctx.membershipId;

    try {
      const { rows: [patient] } = await posDb.query('SELECT id, full_name FROM clinic_patients WHERE id = $1 AND clinic_id = $2', [pid, cid]);
      if (!patient) return res.status(404).json({ error: 'ملف المريض غير موجود في هذه العيادة' });

      const { rows: [saved] } = await posDb.query(
        `INSERT INTO clinic_dental_records
           (clinic_id, patient_id, doctor_membership_id, dentition_mode, chart_data, diagnosis_notes, treatment_plan, prescriptions, updated_by_membership_id, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8::jsonb,$9,NOW())
         ON CONFLICT (clinic_id, patient_id)
         DO UPDATE SET
           doctor_membership_id = EXCLUDED.doctor_membership_id,
           dentition_mode = EXCLUDED.dentition_mode,
           chart_data = EXCLUDED.chart_data,
           diagnosis_notes = EXCLUDED.diagnosis_notes,
           treatment_plan = EXCLUDED.treatment_plan,
           prescriptions = EXCLUDED.prescriptions,
           updated_by_membership_id = EXCLUDED.updated_by_membership_id,
           updated_at = NOW()
         RETURNING *`,
        [cid, pid, doctorId, dentitionMode, JSON.stringify(chartData), diagnosisNotes, JSON.stringify(treatmentPlan), JSON.stringify(prescriptions), ctx.membershipId]
      );

      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: ctx.membershipId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        actionType: 'dental_chart_updated',
        entityType: 'patient_chart',
        entityId: pid,
        afterData: { patient_name: patient.full_name, dentition_mode: dentitionMode, plan_count: treatmentPlan.length, rx_count: prescriptions.length },
      });

      return res.json({ ok: true, record: saved });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حفظ الشارت الطبي وخطة العلاج' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. DENTAL LAB TRACKER
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/lab-orders`, '/api/clinic/v2/lab-orders'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.lab && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية متابعة المعمل' });
    }
    const cid = ctx.clinicId;
    try {
      const { rows } = await posDb.query(
        `SELECT l.*, TO_CHAR(l.sent_date, 'YYYY-MM-DD') AS sent_date_ymd,
                TO_CHAR(l.due_date, 'YYYY-MM-DD') AS due_date_ymd,
                b.name AS branch_name, m.display_name AS doctor_name
         FROM clinic_lab_orders l
         LEFT JOIN clinic_branches b ON b.id = l.branch_id
         LEFT JOIN clinic_memberships m ON m.id = l.doctor_membership_id
         WHERE l.clinic_id = $1
         ORDER BY l.created_at DESC
         LIMIT 100`,
        [cid]
      );
      return res.json({ ok: true, lab_orders: rows });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل طلبات المعمل' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/lab-orders`, '/api/clinic/v2/lab-orders'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.lab && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية إضافة طلب معمل' });
    }
    const cid = ctx.clinicId;
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : ctx.branchId;
    const patientId = req.body?.patient_id ? parseInt(req.body.patient_id, 10) : null;
    const patientName = String(req.body?.patient_name || '').trim();
    const doctorId = req.body?.doctor_membership_id ? parseInt(req.body.doctor_membership_id, 10) : ctx.membershipId;
    const labName = String(req.body?.lab_name || '').trim();
    const restorationType = String(req.body?.restoration_type || '').trim();
    const shade = String(req.body?.shade || '').trim();
    const toothRef = String(req.body?.tooth_ref || '').trim();
    const labCost = Math.max(0, Number(req.body?.lab_cost || 0));
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.due_date || '')) ? String(req.body.due_date) : null;
    const notes = String(req.body?.notes || '').trim();

    if (!patientName || !restorationType) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المريض ونوع التركيبة' });
    }
    try {
      const { rows: [order] } = await posDb.query(
        `INSERT INTO clinic_lab_orders
           (clinic_id, branch_id, patient_id, patient_name, doctor_membership_id, lab_name, restoration_type, shade, tooth_ref, lab_cost, due_date, notes, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *, TO_CHAR(sent_date, 'YYYY-MM-DD') AS sent_date_ymd, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date_ymd`,
        [cid, branchId || null, patientId, patientName, doctorId || null, labName, restorationType, shade, toothRef, labCost, dueDate, notes, ctx.membershipId]
      );
      return res.status(201).json({ ok: true, lab_order: order });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل طلب المعمل' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/lab-orders/:id`, '/api/clinic/v2/lab-orders/:id'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.lab && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تحديث طلب المعمل' });
    }
    const cid = ctx.clinicId;
    const lid = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '').trim();
    if (!LAB_STATUSES.has(status)) return res.status(400).json({ error: 'حالة طلب المعمل غير صالحة' });
    try {
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_lab_orders SET status = $1, updated_at = NOW() WHERE id = $2 AND clinic_id = $3 RETURNING *`,
        [status, lid, cid]
      );
      if (!updated) return res.status(404).json({ error: 'طلب المعمل غير موجود' });
      return res.json({ ok: true, lab_order: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحديث طلب المعمل' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. BRANCH INVENTORY RESTOCK REQUESTS (Staff -> Clinic Owner)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/restock-requests`, '/api/clinic/v2/restock-requests'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && !ctx.permissions?.inventory) {
      return res.status(403).json({ error: 'ليس لديك صلاحية متابعة المخزون والخامات' });
    }
    const cid = ctx.clinicId;
    try {
      const { rows } = await posDb.query(
        `SELECT r.*, b.name AS branch_name, m.display_name AS requested_by_name
         FROM clinic_restock_requests r
         LEFT JOIN clinic_branches b ON b.id = r.branch_id
         LEFT JOIN clinic_memberships m ON m.id = r.requested_by_membership_id
         WHERE r.clinic_id = $1
         ORDER BY r.created_at DESC
         LIMIT 100`,
        [cid]
      );
      return res.json({ ok: true, requests: rows });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل طلبات إعادة التوريد' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/restock-requests`, '/api/clinic/v2/restock-requests'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && !ctx.permissions?.inventory) {
      return res.status(403).json({ error: 'ليس لديك صلاحية طلب خامات' });
    }
    const cid = ctx.clinicId;
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : ctx.branchId;
    const itemName = String(req.body?.item_name || '').trim();
    const quantity = Math.max(1, parseInt(req.body?.quantity, 10) || 1);
    const notes = String(req.body?.notes || '').trim();

    if (!itemName) return res.status(400).json({ error: 'يرجى إدخال اسم الصنف المطلوب' });
    try {
      const { rows: [created] } = await posDb.query(
        `INSERT INTO clinic_restock_requests (clinic_id, branch_id, item_name, quantity, notes, requested_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [cid, branchId || null, itemName, quantity, notes, ctx.membershipId]
      );
      return res.status(201).json({ ok: true, request: created });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر إرسال طلب التوريد' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/restock-requests/:id`, '/api/clinic/v2/restock-requests/:id'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager) return res.status(403).json({ error: 'هذه العملية لمالك أو مدير العيادة فقط' });
    const cid = ctx.clinicId;
    const rid = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '').trim();
    if (!RESTOCK_STATUSES.has(status)) return res.status(400).json({ error: 'حالة الطلب غير صالحة' });
    try {
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_restock_requests SET status = $1, updated_at = NOW() WHERE id = $2 AND clinic_id = $3 RETURNING *`,
        [status, rid, cid]
      );
      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود' });
      return res.json({ ok: true, request: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحديث حالة الطلب' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. CLINIC SERVICES & CUSTOM PRICE LIST (Auto-Seeded Standard Dental Menu)
  // ══════════════════════════════════════════════════════════════════════════
  const DEFAULT_CLINIC_SERVICES = [
    { name: 'Composite Restoration - Mild', category: 'restorative', default_price: 800 },
    { name: 'Composite Restoration - Moderate', category: 'restorative', default_price: 1100 },
    { name: 'Composite Restoration - Severe / Deep', category: 'restorative', default_price: 1500 },
    { name: 'Glass Ionomer Restoration', category: 'restorative', default_price: 600 },
    { name: 'Root Canal Treatment (RCT) - Anterior', category: 'endo', default_price: 1800 },
    { name: 'Root Canal Treatment (RCT) - Premolar', category: 'endo', default_price: 2200 },
    { name: 'Root Canal Treatment (RCT) - Molar', category: 'endo', default_price: 2800 },
    { name: 'Re-Endo (Root Canal Retreatment)', category: 'endo', default_price: 3500 },
    { name: 'Post & Core (Fiber Post)', category: 'prostho', default_price: 1200 },
    { name: 'Post & Core (Cast Post)', category: 'prostho', default_price: 1500 },
    { name: 'Zirconia Crown', category: 'prostho', default_price: 3500 },
    { name: 'E-max Crown / Veneer', category: 'prostho', default_price: 4500 },
    { name: 'PFM Crown', category: 'prostho', default_price: 2000 },
    { name: 'Temporary Crown', category: 'prostho', default_price: 400 },
    { name: 'Simple Extraction', category: 'surgery', default_price: 600 },
    { name: 'Remaining Root (RR) Extraction', category: 'surgery', default_price: 800 },
    { name: 'Surgical Extraction / Impaction', category: 'surgery', default_price: 2000 },
    { name: 'Dental Implant (Fixture + Abutment)', category: 'implant', default_price: 12000 },
    { name: 'Scaling & Polishing', category: 'perio', default_price: 700 },
    { name: 'Pulpotomy / Pulpectomy (Pedo)', category: 'pedo', default_price: 900 },
    { name: 'Stainless Steel Crown (Pedo)', category: 'pedo', default_price: 1000 },
    { name: 'Space Maintainer (Pedo)', category: 'pedo', default_price: 1200 },
  ];

  app.get([`${BASE}/api/clinic/v2/services`, '/api/clinic/v2/services'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    try {
      let { rows } = await posDb.query(
        `SELECT * FROM clinic_services WHERE clinic_id = $1 AND is_active = TRUE ORDER BY category ASC, id ASC`,
        [cid]
      );
      if (rows.length === 0) {
        for (const s of DEFAULT_CLINIC_SERVICES) {
          await posDb.query(
            `INSERT INTO clinic_services (clinic_id, name, category, default_price) VALUES ($1,$2,$3,$4)`,
            [cid, s.name, s.category, s.default_price]
          );
        }
        const seeded = await posDb.query(
          `SELECT * FROM clinic_services WHERE clinic_id = $1 AND is_active = TRUE ORDER BY category ASC, id ASC`,
          [cid]
        );
        rows = seeded.rows;
      }
      return res.json({ ok: true, services: rows });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل قائمة أسعار العيادة' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/services`, '/api/clinic/v2/services'], webCors, guardAny, async (req, res) => {
    if (!req.clinicContext.isManager) return res.status(403).json({ error: 'تعديل قائمة الأسعار لمالك أو مدير العيادة فقط' });
    const cid = req.clinicContext.clinicId;
    const name = String(req.body?.name || '').trim();
    const category = String(req.body?.category || 'general').trim();
    const defaultPrice = Math.max(0, Number(req.body?.default_price || 0));
    if (name.length < 2) return res.status(400).json({ error: 'يرجى إدخال اسم الإجراء' });
    try {
      const { rows: [svc] } = await posDb.query(
        `INSERT INTO clinic_services (clinic_id, name, category, default_price) VALUES ($1,$2,$3,$4) RETURNING *`,
        [cid, name, category, defaultPrice]
      );
      return res.status(201).json({ ok: true, service: svc });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر إضافة الإجراء لقائمة الأسعار' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/services/:id`, '/api/clinic/v2/services/:id'], webCors, guardAny, async (req, res) => {
    if (!req.clinicContext.isManager) return res.status(403).json({ error: 'تعديل قائمة الأسعار لمالك أو مدير العيادة فقط' });
    const cid = req.clinicContext.clinicId;
    const sid = parseInt(req.params.id, 10);
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : null;
    const defaultPrice = req.body?.default_price !== undefined ? Math.max(0, Number(req.body.default_price)) : null;
    try {
      const { rows: [cur] } = await posDb.query('SELECT * FROM clinic_services WHERE id = $1 AND clinic_id = $2', [sid, cid]);
      if (!cur) return res.status(404).json({ error: 'الإجراء غير موجود' });
      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_services SET name = $1, default_price = $2 WHERE id = $3 AND clinic_id = $4 RETURNING *`,
        [name || cur.name, defaultPrice !== null ? defaultPrice : cur.default_price, sid, cid]
      );
      return res.json({ ok: true, service: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تعديل السعر' });
    }
  });

  app.delete([`${BASE}/api/clinic/v2/services/:id`, '/api/clinic/v2/services/:id'], webCors, guardAny, async (req, res) => {
    if (!req.clinicContext.isManager) return res.status(403).json({ error: 'حذف الإجراء لمالك أو مدير العيادة فقط' });
    const cid = req.clinicContext.clinicId;
    const sid = parseInt(req.params.id, 10);
    try {
      await posDb.query('UPDATE clinic_services SET is_active = FALSE WHERE id = $1 AND clinic_id = $2', [sid, cid]);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف الإجراء' });
    }
  });
}

module.exports = { registerClinicClinicalRoutes };
