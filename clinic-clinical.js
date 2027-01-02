'use strict';
const {
  createTenantGuard,
  recordClinicAudit,
  signClinicFileToken,
  verifyClinicFileToken,
} = require('./clinic-tenant');

const LAB_STATUSES = new Set(['sent', 'in_lab', 'received', 'delivered', 'cancelled']);
const RESTOCK_STATUSES = new Set(['pending', 'approved', 'ordered', 'received', 'rejected']);
const DENTITION_MODES = new Set(['deciduous', 'mixed', 'permanent']);
const FILE_CATEGORIES = new Set(['opg', 'rvg', 'photo', 'pdf']);
const ALLOWED_FILE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

// Patient Confidentiality Guard: Associate Doctors can ONLY access patients assigned to them
// (via appointments, dental records, or patients they personally registered).
async function canAssociateAccessPatient(posDb, clinicId, membershipId, patientId) {
  const { rows } = await posDb.query(
    `SELECT 1
     FROM clinic_patients p
     WHERE p.id = $1 AND p.clinic_id = $2
       AND (
         p.created_by_membership_id = $3
         OR EXISTS (
           SELECT 1 FROM clinic_dental_records r
           WHERE r.clinic_id = p.clinic_id AND r.patient_id = p.id AND r.doctor_membership_id = $3
         )
         OR EXISTS (
           SELECT 1 FROM clinic_appointments a
           WHERE a.clinic_id = p.clinic_id
             AND a.doctor_membership_id = $3
             AND (LOWER(TRIM(a.patient_name)) = LOWER(TRIM(p.full_name))
                  OR (p.phone <> '' AND a.patient_phone = p.phone))
         )
       )
     LIMIT 1`,
    [patientId, clinicId, membershipId]
  );
  return rows.length > 0;
}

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
        where += ` AND (p.full_name ILIKE $${params.length} OR p.patient_code ILIKE $${params.length} OR p.phone ILIKE $${params.length})`;
      }
      // Strict Patient Confidentiality: Associate doctors ONLY see patients assigned to them!
      if (ctx.role === 'associate') {
        params.push(ctx.membershipId);
        const midIdx = params.length;
        where += ` AND (
          p.created_by_membership_id = $${midIdx}
          OR EXISTS (
            SELECT 1 FROM clinic_dental_records r
            WHERE r.clinic_id = p.clinic_id AND r.patient_id = p.id AND r.doctor_membership_id = $${midIdx}
          )
          OR EXISTS (
            SELECT 1 FROM clinic_appointments a
            WHERE a.clinic_id = p.clinic_id
              AND a.doctor_membership_id = $${midIdx}
              AND (LOWER(TRIM(a.patient_name)) = LOWER(TRIM(p.full_name))
                   OR (p.phone <> '' AND a.patient_phone = p.phone))
          )
        )`;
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
      if (ctx.role === 'associate') {
        const allowed = await canAssociateAccessPatient(posDb, cid, ctx.membershipId, pid);
        if (!allowed) return res.status(403).json({ error: 'حماية سرية المرضى: لا يمكنك الاطلاع على ملف مريض غير تابع لك' });
      }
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
      if (ctx.role === 'associate') {
        const allowed = await canAssociateAccessPatient(posDb, cid, ctx.membershipId, pid);
        if (!allowed) return res.status(403).json({ error: 'حماية سرية المرضى: لا يمكنك تعديل ملف مريض غير تابع لك' });
      }
      const { rows: [patient] } = await posDb.query('SELECT id, full_name FROM clinic_patients WHERE id = $1 AND clinic_id = $2', [pid, cid]);
      if (!patient) return res.status(404).json({ error: 'ملف المريض غير موجود في هذه العيادة' });

      // Medico-legal guard: ONLY Doctors (owner or associate) can write/edit Treatment Plan & E-Prescription.
      // Assistants (clinical staff) can chart diagnoses & notes, while preserving the doctor's existing plan & Rx.
      const isDoctor = ctx.role === 'owner' || ctx.role === 'associate';
      let finalPlan = treatmentPlan;
      let finalRx = prescriptions;
      if (!isDoctor) {
        const { rows: [existingRec] } = await posDb.query(
          'SELECT treatment_plan, prescriptions FROM clinic_dental_records WHERE clinic_id = $1 AND patient_id = $2',
          [cid, pid]
        );
        finalPlan = existingRec?.treatment_plan || [];
        finalRx = existingRec?.prescriptions || [];
      }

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
        [cid, pid, doctorId, dentitionMode, JSON.stringify(chartData), diagnosisNotes, JSON.stringify(finalPlan), JSON.stringify(finalRx), ctx.membershipId]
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
    const sentDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.sent_date || '')) ? String(req.body.sent_date) : null;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.due_date || '')) ? String(req.body.due_date) : null;
    const notes = String(req.body?.notes || '').trim();

    if (!patientName || !restorationType) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المريض ونوع التركيبة' });
    }
    try {
      const { rows: [order] } = await posDb.query(
        `INSERT INTO clinic_lab_orders
           (clinic_id, branch_id, patient_id, patient_name, doctor_membership_id, lab_name, restoration_type, shade, tooth_ref, lab_cost, sent_date, due_date, notes, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::date, CURRENT_DATE),$12,$13,$14)
         RETURNING *, TO_CHAR(sent_date, 'YYYY-MM-DD') AS sent_date_ymd, TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date_ymd`,
        [cid, branchId || null, patientId, patientName, doctorId || null, labName, restorationType, shade, toothRef, labCost, sentDate, dueDate, notes, ctx.membershipId]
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
  // 5. CLINIC SERVICES & FULL SPECIALTY PRICE LIST (Price > 0 = Active in Clinic)
  // ══════════════════════════════════════════════════════════════════════════
  const DEFAULT_CLINIC_SERVICES = [
    // Restorative & Operative (including Egyptian Amalgam!)
    { name: 'Amalgam Filling - Simple (Class I)', category: 'restorative', default_price: 500 },
    { name: 'Amalgam Filling - Compound (Class II)', category: 'restorative', default_price: 650 },
    { name: 'Amalgam Filling - Complex / Pin-Retained', category: 'restorative', default_price: 850 },
    { name: 'Composite Restoration - Mild', category: 'restorative', default_price: 800 },
    { name: 'Composite Restoration - Moderate', category: 'restorative', default_price: 1100 },
    { name: 'Composite Restoration - Severe / Deep', category: 'restorative', default_price: 1500 },
    { name: 'Glass Ionomer (GIC) Restoration', category: 'restorative', default_price: 600 },
    { name: 'Ceramic Inlay / Onlay', category: 'restorative', default_price: 2500 },
    { name: 'Direct Composite Veneer', category: 'restorative', default_price: 2000 },
    // Endodontics
    { name: 'Pulpotomy', category: 'endo', default_price: 900 },
    { name: 'Pulpectomy', category: 'endo', default_price: 1100 },
    { name: 'Root Canal Treatment (RCT) - Anterior', category: 'endo', default_price: 1800 },
    { name: 'Root Canal Treatment (RCT) - Premolar', category: 'endo', default_price: 2200 },
    { name: 'Root Canal Treatment (RCT) - Molar', category: 'endo', default_price: 2800 },
    { name: 'Re-Endo (Root Canal Retreatment)', category: 'endo', default_price: 3500 },
    { name: 'Apexification / MTA Plug', category: 'endo', default_price: 2500 },
    { name: 'Internal Bleaching (Non-Vital Tooth)', category: 'endo', default_price: 1200 },
    // Prosthodontics
    { name: 'Post & Core (Fiber Post)', category: 'prostho', default_price: 1200 },
    { name: 'Post & Core (Cast Post)', category: 'prostho', default_price: 1500 },
    { name: 'Endocrown (Zirconia / E-max)', category: 'prostho', default_price: 3800 },
    { name: 'PFM Crown', category: 'prostho', default_price: 2000 },
    { name: 'Zirconia Crown', category: 'prostho', default_price: 3500 },
    { name: 'E-max Crown / Veneer', category: 'prostho', default_price: 4500 },
    { name: 'Temporary Crown', category: 'prostho', default_price: 400 },
    { name: 'Fixed Bridge (Per Unit)', category: 'prostho', default_price: 3000 },
    { name: 'Removable Partial Denture (RPD)', category: 'prostho', default_price: 3500 },
    { name: 'Complete Denture (Per Arch)', category: 'prostho', default_price: 5000 },
    // Oral Surgery
    { name: 'Simple Extraction', category: 'surgery', default_price: 600 },
    { name: 'Remaining Root (RR) Extraction', category: 'surgery', default_price: 800 },
    { name: 'Surgical Extraction / Impaction', category: 'surgery', default_price: 2000 },
    { name: 'Incision & Drainage (Abscess)', category: 'surgery', default_price: 700 },
    // Periodontics
    { name: 'Scaling & Polishing', category: 'perio', default_price: 700 },
    { name: 'Deep Scaling & Root Planing (SRP)', category: 'perio', default_price: 1400 },
    { name: 'Gingivectomy / Crown Lengthening', category: 'perio', default_price: 1500 },
    { name: 'Periodontal Flap Surgery', category: 'perio', default_price: 0 },
    { name: 'Tooth Splinting', category: 'perio', default_price: 1000 },
    // Pedodontics
    { name: 'Pedo Pulpotomy', category: 'pedo', default_price: 850 },
    { name: 'Pedo Pulpectomy', category: 'pedo', default_price: 1000 },
    { name: 'Stainless Steel Crown (Pedo SSC)', category: 'pedo', default_price: 1000 },
    { name: 'Space Maintainer (Pedo)', category: 'pedo', default_price: 1200 },
    { name: 'Fissure Sealant / Fluoride Application', category: 'pedo', default_price: 400 },
    // Implantology (0 by default -> Owner activates by entering a price!)
    { name: 'Dental Implant (Fixture + Abutment)', category: 'implant', default_price: 0 },
    { name: 'Implant Crown (Zirconia)', category: 'implant', default_price: 0 },
    { name: 'Bone Graft / Ridge Augmentation', category: 'implant', default_price: 0 },
    { name: 'Sinus Lift Surgery', category: 'implant', default_price: 0 },
    // Orthodontics (0 by default -> Owner activates by entering a price!)
    { name: 'Metal Braces (Full Orthodontics)', category: 'ortho', default_price: 0 },
    { name: 'Ceramic Braces', category: 'ortho', default_price: 0 },
    { name: 'Clear Aligners', category: 'ortho', default_price: 0 },
    { name: 'Orthodontic Retainer', category: 'ortho', default_price: 0 },
    // Esthetics & Bleaching (0 by default -> Owner activates by entering a price!)
    { name: 'In-Office Teeth Whitening', category: 'esthetics', default_price: 0 },
    { name: 'Home Bleaching Kit', category: 'esthetics', default_price: 0 },
  ];

  app.get([`${BASE}/api/clinic/v2/services`, '/api/clinic/v2/services'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const includeUnpriced = String(req.query.all || '') === '1';
    try {
      let { rows } = await posDb.query(
        `SELECT * FROM clinic_services WHERE clinic_id = $1 AND is_active = TRUE ORDER BY category ASC, id ASC`,
        [cid]
      );
      // Ensure all standard specialty items exist for this clinic (non-destructive)
      const existingNames = new Set(rows.map((r) => String(r.name || '').toLowerCase()));
      let insertedAny = false;
      for (const s of DEFAULT_CLINIC_SERVICES) {
        if (!existingNames.has(s.name.toLowerCase())) {
          await posDb.query(
            `INSERT INTO clinic_services (clinic_id, name, category, default_price) VALUES ($1,$2,$3,$4)`,
            [cid, s.name, s.category, s.default_price]
          );
          insertedAny = true;
        }
      }
      if (insertedAny) {
        const refreshed = await posDb.query(
          `SELECT * FROM clinic_services WHERE clinic_id = $1 AND is_active = TRUE ORDER BY category ASC, id ASC`,
          [cid]
        );
        rows = refreshed.rows;
      }
      // Only procedures with price > 0 are active in the clinical chart picker; ?all=1 returns full catalog for Owner pricing setup
      const filtered = includeUnpriced ? rows : rows.filter((r) => Number(r.default_price || 0) > 0);
      return res.json({ ok: true, services: filtered });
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

  // ══════════════════════════════════════════════════════════════════════════
  // 6. PATIENT X-RAYS, CLINICAL PHOTOS & PDFs (Private Signed 5-Min URLs!)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/patients/:id/files`, '/api/clinic/v2/patients/:id/files'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.clinical && !ctx.permissions?.reception) {
      return res.status(403).json({ error: 'ليس لديك صلاحية عرض أشعة وملفات المرضى' });
    }
    const cid = ctx.clinicId;
    const pid = parseInt(req.params.id, 10);
    if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'معرف المريض غير صالح' });
    try {
      if (ctx.role === 'associate') {
        const allowed = await canAssociateAccessPatient(posDb, cid, ctx.membershipId, pid);
        if (!allowed) return res.status(403).json({ error: 'حماية سرية المرضى: لا يمكنك الاطلاع على ملفات مريض غير تابع لك' });
      }
      const { rows } = await posDb.query(
        `SELECT id, clinic_id, patient_id, category, title, file_name, mime_type, file_size,
                uploaded_by_name, created_at
         FROM clinic_patient_files
         WHERE clinic_id = $1 AND patient_id = $2
         ORDER BY created_at DESC
         LIMIT 60`,
        [cid, pid]
      );
      const files = rows.map((f) => {
        const tok = signClinicFileToken(cid, `patient-file:${f.id}`, 300); // 5-minute signed URL
        return {
          ...f,
          view_url: tok ? `/api/clinic/v2/files/${f.id}/view?token=${encodeURIComponent(tok)}` : '',
        };
      });
      return res.json({ ok: true, files });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل ملفات وأشعة المريض' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/patients/:id/files`, '/api/clinic/v2/patients/:id/files'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && ctx.role !== 'associate' && !ctx.permissions?.clinical && !ctx.permissions?.reception) {
      return res.status(403).json({ error: 'ليس لديك صلاحية رفع أشعة أو ملفات' });
    }
    const cid = ctx.clinicId;
    const pid = parseInt(req.params.id, 10);
    if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'معرف المريض غير صالح' });

    const category = FILE_CATEGORIES.has(String(req.body?.category || '')) ? String(req.body.category) : 'opg';
    const title = String(req.body?.title || '').trim().slice(0, 140);
    const fileName = String(req.body?.file_name || 'file').replace(/[^a-zA-Z0-9._\-\u0600-\u06FF ]/g, '_').slice(0, 120);
    const mimeType = String(req.body?.mime_type || '').toLowerCase().trim();
    const dataBase64 = String(req.body?.file_data_base64 || '').trim();

    if (!ALLOWED_FILE_MIMES.has(mimeType)) {
      return res.status(400).json({ error: 'نوع الملف غير مسموح — يُسمح فقط بصور JPG / PNG / WebP وملفات PDF' });
    }
    if (!dataBase64 || dataBase64.length < 20) {
      return res.status(400).json({ error: 'الملف فارغ أو تالف' });
    }
    const approxBytes = Math.floor((dataBase64.length * 3) / 4);
    if (approxBytes > 10 * 1024 * 1024) {
      return res.status(413).json({ error: 'حجم الملف أكبر من 10 ميجا — يرجى ضغط الصورة أو الـ PDF أولاً' });
    }

    try {
      const { rows: [pt] } = await posDb.query('SELECT id, full_name FROM clinic_patients WHERE id = $1 AND clinic_id = $2', [pid, cid]);
      if (!pt) return res.status(404).json({ error: 'ملف المريض غير موجود' });
      if (ctx.role === 'associate') {
        const allowed = await canAssociateAccessPatient(posDb, cid, ctx.membershipId, pid);
        if (!allowed) return res.status(403).json({ error: 'حماية سرية المرضى: لا يمكنك رفع ملف لمريض غير تابع لك' });
      }

      const { rows: [saved] } = await posDb.query(
        `INSERT INTO clinic_patient_files
           (clinic_id, patient_id, category, title, file_name, mime_type, file_size, storage_mode, file_data_base64, uploaded_by_membership_id, uploaded_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'db',$8,$9,$10)
         RETURNING id, clinic_id, patient_id, category, title, file_name, mime_type, file_size, uploaded_by_name, created_at`,
        [cid, pid, category, title || fileName, fileName, mimeType, approxBytes, dataBase64, ctx.membershipId, ctx.displayName || '']
      );

      const tok = signClinicFileToken(cid, `patient-file:${saved.id}`, 300);
      return res.status(201).json({
        ok: true,
        file: {
          ...saved,
          view_url: tok ? `/api/clinic/v2/files/${saved.id}/view?token=${encodeURIComponent(tok)}` : '',
        },
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حفظ الملف' });
    }
  });

  // Serve Private Patient File strictly via 5-minute HMAC Signed Token (bound to clinic_id + file_id!)
  app.get([`${BASE}/api/clinic/v2/files/:id/view`, '/api/clinic/v2/files/:id/view'], webCors, async (req, res) => {
    const fid = parseInt(req.params.id, 10);
    const token = String(req.query.token || '').trim();
    if (!Number.isInteger(fid) || fid <= 0 || !token) {
      return res.status(403).json({ error: 'رابط الملف غير صالح أو منتهي الصلاحية' });
    }
    try {
      const { rows: [file] } = await posDb.query(
        'SELECT id, clinic_id, file_name, mime_type, file_data_base64 FROM clinic_patient_files WHERE id = $1',
        [fid]
      );
      if (!file) return res.status(404).json({ error: 'الملف غير موجود' });

      const verified = verifyClinicFileToken(token, file.clinic_id, `patient-file:${file.id}`);
      if (!verified) {
        return res.status(403).json({ error: 'انتهت صلاحية رابط الملف (5 دقائق) — أعد فتحه من ملف المريض' });
      }

      const buf = Buffer.from(file.file_data_base64 || '', 'base64');
      res.setHeader('Content-Type', ALLOWED_FILE_MIMES.has(file.mime_type) ? file.mime_type : 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.file_name || 'file')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'none'; script-src 'none';");
      res.setHeader('Cache-Control', 'private, max-age=180');
      return res.send(buf);
    } catch (err) {
      return res.status(500).json({ error: 'تعذر فتح الملف' });
    }
  });

  // Delete Patient File (Owner / Manager ONLY + logged in Secret Audit Log!)
  app.delete([`${BASE}/api/clinic/v2/files/:id`, '/api/clinic/v2/files/:id'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager) {
      return res.status(403).json({ error: 'حذف الأشعة والملفات مسموح لمالك أو مدير العيادة فقط' });
    }
    const cid = ctx.clinicId;
    const fid = parseInt(req.params.id, 10);
    if (!Number.isInteger(fid) || fid <= 0) return res.status(400).json({ error: 'معرف الملف غير صالح' });
    try {
      const { rows: [deleted] } = await posDb.query(
        'DELETE FROM clinic_patient_files WHERE id = $1 AND clinic_id = $2 RETURNING id, patient_id, category, title, file_name',
        [fid, cid]
      );
      if (!deleted) return res.status(404).json({ error: 'الملف غير موجود' });
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: ctx.membershipId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        actionType: 'patient_file_deleted',
        entityType: 'patient_file',
        entityId: fid,
        beforeData: deleted,
      });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف الملف' });
    }
  });
}

module.exports = { registerClinicClinicalRoutes };
