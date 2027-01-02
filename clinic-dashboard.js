'use strict';
const { createTenantGuard, recordClinicAudit } = require('./clinic-tenant');

const EXPENSE_CATEGORIES = new Set(['materials', 'utilities', 'rent', 'lab', 'maintenance', 'other']);
const APPOINTMENT_STATUSES = new Set(['pending_deposit', 'confirmed', 'in_chair', 'completed', 'cancelled', 'no_show']);
const PAYMENT_METHODS = new Set(['cash', 'instapay', 'visa', 'vodafone']);

function normalizeMonth(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  return null;
}

function registerClinicDashboardRoutes(app, { posDb, BASE = '', webCors }) {
  const guardAny = createTenantGuard(posDb);
  const guardOwnerOrMgr = createTenantGuard(posDb, { requiredRoles: ['owner', 'manager'] });

  // ══════════════════════════════════════════════════════════════════════════
  // 1. BRANCH / CLINIC EXECUTIVE DASHBOARD (Budget, Expenses, Net Profit, Live Attendance, Today Schedule)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/dashboard`, '/api/clinic/v2/dashboard'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const branchId = req.query.branch_id ? parseInt(req.query.branch_id, 10) : null;
    const requestedMonth = normalizeMonth(req.query.month);

    try {
      const { rows: [nowRow] } = await posDb.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS ym`);
      const month = requestedMonth || nowRow?.ym || new Date().toISOString().slice(0, 7);
      const monthStart = `${month}-01`;
      const branchCondExp = branchId ? 'AND branch_id = $3' : '';
      const branchCondAppt = branchId ? 'AND a.branch_id = $3' : '';
      const branchCondMem = branchId ? 'AND m.branch_id = $2' : '';

      const expParams = branchId ? [cid, monthStart, branchId] : [cid, monthStart];
      const apptParams = branchId ? [cid, monthStart, branchId] : [cid, monthStart];
      const memParams = branchId ? [cid, branchId] : [cid];

      const [
        { rows: expenses },
        { rows: monthAppts },
        { rows: members },
        { rows: monthAdjs },
        { rows: todayAtt },
        { rows: todayAppts },
      ] = await Promise.all([
        posDb.query(
          `SELECT e.*, b.name AS branch_name
           FROM clinic_expenses e
           LEFT JOIN clinic_branches b ON b.id = e.branch_id
           WHERE e.clinic_id = $1
             AND e.expense_date >= $2::date
             AND e.expense_date < ($2::date + INTERVAL '1 month')
             ${branchCondExp}
           ORDER BY e.expense_date DESC, e.id DESC`,
          expParams
        ),
        posDb.query(
          `SELECT a.id, a.fee_amount, a.deposit_paid, a.payment_method, a.status,
                  m.role AS doctor_role, m.commission_pct
           FROM clinic_appointments a
           LEFT JOIN clinic_memberships m ON m.id = a.doctor_membership_id
           WHERE a.clinic_id = $1
             AND a.appointment_date >= $2::date
             AND a.appointment_date < ($2::date + INTERVAL '1 month')
             AND a.status IN ('confirmed', 'in_chair', 'completed')
             ${branchCondAppt}`,
          apptParams
        ),
        posDb.query(
          `SELECT m.id, m.display_name, m.title, m.role, m.branch_id, m.monthly_salary,
                  m.commission_pct, m.invite_status, b.name AS branch_name
           FROM clinic_memberships m
           LEFT JOIN clinic_branches b ON b.id = m.branch_id
           WHERE m.clinic_id = $1 AND m.invite_status IN ('active', 'suspended') ${branchCondMem}
           ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'associate' THEN 2 ELSE 3 END, m.id ASC`,
          memParams
        ),
        posDb.query(
          `SELECT pa.membership_id, pa.adjustment_type, pa.amount
           FROM clinic_payroll_adjustments pa
           JOIN clinic_memberships m ON m.id = pa.membership_id
           WHERE pa.clinic_id = $1
             AND pa.created_at >= $2::date
             AND pa.created_at < ($2::date + INTERVAL '1 month')
             ${branchId ? 'AND m.branch_id = $3' : ''}`,
          expParams
        ),
        posDb.query(
          `SELECT a.*, b.name AS branch_name
           FROM clinic_attendance a
           LEFT JOIN clinic_branches b ON b.id = a.branch_id
           WHERE a.clinic_id = $1 AND a.work_date = CURRENT_DATE
           ORDER BY a.id DESC`,
          [cid]
        ),
        posDb.query(
          `SELECT status, COUNT(*)::int AS cnt
           FROM clinic_appointments
           WHERE clinic_id = $1 AND appointment_date = CURRENT_DATE ${branchId ? 'AND branch_id = $2' : ''}
           GROUP BY status`,
          branchId ? [cid, branchId] : [cid]
        ),
      ]);

      // Revenue & Payment Method Breakdown (Cash, InstaPay, Visa, Vodafone Cash + 1% Fee)
      let grossRevenue = 0;
      let vodafoneFeeTotal = 0;
      let associateCommissions = 0;
      const revenueByMethod = {
        cash: 0,
        instapay: 0,
        visa: 0,
        vodafone_gross: 0,
        vodafone_fee: 0,
        vodafone_net: 0,
      };
      for (const a of monthAppts) {
        const collected = a.status === 'completed' ? Number(a.fee_amount || 0) : Number(a.deposit_paid || 0);
        grossRevenue += collected;
        const pm = PAYMENT_METHODS.has(a.payment_method) ? a.payment_method : 'cash';
        if (pm === 'vodafone') {
          const vFee = collected > 0 ? Math.ceil(collected * 0.01) : 0;
          vodafoneFeeTotal += vFee;
          revenueByMethod.vodafone_gross += collected;
          revenueByMethod.vodafone_fee += vFee;
          revenueByMethod.vodafone_net += Math.max(0, collected - vFee);
        } else if (pm === 'instapay') {
          revenueByMethod.instapay += collected;
        } else if (pm === 'visa') {
          revenueByMethod.visa += collected;
        } else {
          revenueByMethod.cash += collected;
        }
        if (a.status === 'completed' && a.doctor_role === 'associate' && Number(a.commission_pct || 0) > 0) {
          associateCommissions += Math.round((collected * Number(a.commission_pct)) / 100);
        }
      }
      const netRevenue = Math.max(0, grossRevenue - vodafoneFeeTotal);

      // Expenses by category
      const byCategory = { materials: 0, utilities: 0, rent: 0, lab: 0, maintenance: 0, other: 0 };
      for (const e of expenses) {
        const cat = EXPENSE_CATEGORIES.has(e.category) ? e.category : 'other';
        byCategory[cat] += Number(e.amount || 0);
      }

      // Salaries + Bonuses - Deductions (count active & suspended non-terminated staff)
      let baseSalaries = 0;
      for (const m of members) {
        if (m.role === 'staff' || m.role === 'manager') {
          baseSalaries += Number(m.monthly_salary || 0);
        }
      }
      let totalBonuses = 0;
      let totalDeductions = 0;
      for (const adj of monthAdjs) {
        if (adj.adjustment_type === 'bonus') totalBonuses += Number(adj.amount || 0);
        else if (adj.adjustment_type === 'deduction') totalDeductions += Number(adj.amount || 0);
      }
      const netSalaries = Math.max(0, baseSalaries + totalBonuses - totalDeductions);

      const operatingExpenses =
        byCategory.materials + byCategory.utilities + byCategory.rent + byCategory.lab + byCategory.maintenance + byCategory.other;
      const totalCosts = operatingExpenses + netSalaries + associateCommissions;
      const netProfit = netRevenue - totalCosts;

      // Live Team Attendance Map for TODAY
      const attMap = new Map();
      for (const row of todayAtt) {
        if (!attMap.has(row.membership_id)) attMap.set(row.membership_id, row);
      }
      const teamStatus = members.map((m) => {
        const att = attMap.get(m.id);
        return {
          membership_id: m.id,
          display_name: m.display_name,
          title: m.title,
          role: m.role,
          invite_status: m.invite_status,
          branch_name: att?.branch_name || m.branch_name || '',
          status: m.invite_status === 'suspended' ? 'suspended' : (att ? att.status : 'off'),
          check_in_at: att?.check_in_at || null,
          check_out_at: att?.check_out_at || null,
        };
      });

      const todaySummary = { total: 0, pending_deposit: 0, confirmed: 0, in_chair: 0, completed: 0, cancelled: 0, no_show: 0 };
      for (const row of todayAppts) {
        todaySummary.total += row.cnt;
        if (row.status in todaySummary) todaySummary[row.status] = row.cnt;
      }

      return res.json({
        ok: true,
        month,
        branch_id: branchId,
        budget: {
          gross_revenue: grossRevenue,
          vodafone_fee: vodafoneFeeTotal,
          net_revenue: netRevenue,
          revenue_by_method: revenueByMethod,
          expenses_by_category: byCategory,
          operating_expenses: operatingExpenses,
          base_salaries: baseSalaries,
          total_bonuses: totalBonuses,
          total_deductions: totalDeductions,
          net_salaries: netSalaries,
          associate_commissions: associateCommissions,
          total_costs: totalCosts,
          net_profit: netProfit,
        },
        expenses,
        team_status: teamStatus,
        today_appointments: todaySummary,
      });
    } catch (err) {
      console.error('[Clinic Dashboard Error]:', err.message);
      return res.status(500).json({ error: 'تعذر تحميل لوحة المتابعة والميزانية' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. BRANCH EXPENSES (Materials, Utilities, Rent, Labs, Maintenance, Other)
  // ══════════════════════════════════════════════════════════════════════════
  app.post([`${BASE}/api/clinic/v2/expenses`, '/api/clinic/v2/expenses'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : null;
    const category = EXPENSE_CATEGORIES.has(String(req.body?.category || '')) ? String(req.body.category) : 'other';
    const amount = Number(req.body?.amount || 0);
    const description = String(req.body?.description || '').trim();
    const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.expense_date || ''))
      ? String(req.body.expense_date)
      : new Date().toISOString().slice(0, 10);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'يرجى إدخال مبلغ مصروف صحيح أكبر من صفر' });
    }

    try {
      if (branchId) {
        const { rows: [br] } = await posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]);
        if (!br) return res.status(400).json({ error: 'الفرع المحدد غير تابع لهذه العيادة' });
      }
      const { rows: [exp] } = await posDb.query(
        `INSERT INTO clinic_expenses (clinic_id, branch_id, category, amount, description, expense_date, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [cid, branchId, category, amount, description, expenseDate, req.clinicContext.membershipId]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'expense_recorded',
        entityType: 'expense',
        entityId: exp.id,
        afterData: { category, amount, branch_id: branchId, description },
      });
      return res.status(201).json({ ok: true, expense: exp });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل المصروف' });
    }
  });

  app.delete([`${BASE}/api/clinic/v2/expenses/:id`, '/api/clinic/v2/expenses/:id'], webCors, guardOwnerOrMgr, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const eid = parseInt(req.params.id, 10);
    if (!Number.isInteger(eid) || eid <= 0) return res.status(400).json({ error: 'معرف المصروف غير صالح' });
    try {
      const { rows: [deleted] } = await posDb.query('DELETE FROM clinic_expenses WHERE id = $1 AND clinic_id = $2 RETURNING *', [eid, cid]);
      if (!deleted) return res.status(404).json({ error: 'المصروف غير موجود' });
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: req.clinicContext.membershipId,
        actorName: req.clinicContext.displayName,
        actorRole: req.clinicContext.role,
        actionType: 'expense_deleted',
        entityType: 'expense',
        entityId: eid,
        beforeData: { category: deleted.category, amount: deleted.amount, description: deleted.description },
      });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حذف المصروف' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. LIVE STAFF & DOCTOR ATTENDANCE (Check-In -> Active / Check-Out -> Off)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/attendance/me`, '/api/clinic/v2/attendance/me'], webCors, guardAny, async (req, res) => {
    try {
      const { rows: [att] } = await posDb.query(
        `SELECT * FROM clinic_attendance
         WHERE clinic_id = $1 AND membership_id = $2 AND work_date = CURRENT_DATE
         ORDER BY id DESC LIMIT 1`,
        [req.clinicContext.clinicId, req.clinicContext.membershipId]
      );
      return res.json({ ok: true, attendance: att || null });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل حالة الحضور' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/attendance/check-in`, '/api/clinic/v2/attendance/check-in'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = req.clinicContext.membershipId;
    const branchId = req.body?.branch_id ? parseInt(req.body.branch_id, 10) : req.clinicContext.branchId;
    try {
      const { rows: [existing] } = await posDb.query(
        `SELECT * FROM clinic_attendance WHERE clinic_id = $1 AND membership_id = $2 AND work_date = CURRENT_DATE AND status = 'active' LIMIT 1`,
        [cid, mid]
      );
      if (existing) return res.json({ ok: true, attendance: existing });

      const { rows: [att] } = await posDb.query(
        `INSERT INTO clinic_attendance (clinic_id, membership_id, branch_id, work_date, check_in_at, status)
         VALUES ($1,$2,$3,CURRENT_DATE,NOW(),'active') RETURNING *`,
        [cid, mid, branchId || null]
      );
      return res.status(201).json({ ok: true, attendance: att });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل الحضور' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/attendance/check-out`, '/api/clinic/v2/attendance/check-out'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = req.clinicContext.membershipId;
    try {
      const { rows: [att] } = await posDb.query(
        `UPDATE clinic_attendance
         SET status = 'checked_out', check_out_at = NOW()
         WHERE id = (
           SELECT id FROM clinic_attendance
           WHERE clinic_id = $1 AND membership_id = $2 AND work_date = CURRENT_DATE AND status = 'active'
           ORDER BY id DESC LIMIT 1
         )
         RETURNING *`,
        [cid, mid]
      );
      if (!att) return res.status(400).json({ error: 'لم يتم تسجيل حضور نشط اليوم' });
      return res.json({ ok: true, attendance: att });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تسجيل الانصراف' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. DOCTOR SCHEDULE & APPOINTMENTS (With Cross-Branch Double-Booking Guard)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/appointments`, '/api/clinic/v2/appointments'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const branchId = req.query.branch_id ? parseInt(req.query.branch_id, 10) : null;
    const doctorId = req.query.doctor_id ? parseInt(req.query.doctor_id, 10) : null;
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.start_date || '')) ? String(req.query.start_date) : null;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.end_date || '')) ? String(req.query.end_date) : null;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || ''))
      ? String(req.query.date)
      : new Date().toISOString().slice(0, 10);

    try {
      const params = [cid];
      let where = 'WHERE a.clinic_id = $1';
      if (startDate && endDate) {
        params.push(startDate, endDate);
        where += ` AND a.appointment_date >= $2::date AND a.appointment_date <= $3::date`;
      } else {
        params.push(date);
        where += ` AND a.appointment_date = $2::date`;
      }
      if (branchId) {
        params.push(branchId);
        where += ` AND a.branch_id = $${params.length}`;
      }
      if (doctorId) {
        params.push(doctorId);
        where += ` AND a.doctor_membership_id = $${params.length}`;
      }
      // Associate doctors only see their own appointments (and without patient phones per Anti-Poaching!)
      if (req.clinicContext.role === 'associate') {
        params.push(req.clinicContext.membershipId);
        where += ` AND a.doctor_membership_id = $${params.length}`;
      }

      const { rows } = await posDb.query(
        `SELECT a.*, TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date_ymd,
                b.name AS branch_name, u.name AS unit_name, m.display_name AS doctor_name
         FROM clinic_appointments a
         JOIN clinic_branches b ON b.id = a.branch_id
         LEFT JOIN clinic_units u ON u.id = a.unit_id
         JOIN clinic_memberships m ON m.id = a.doctor_membership_id
         ${where}
         ORDER BY a.appointment_date ASC, a.start_time ASC, a.id ASC`,
        params
      );

      // Anti-Poaching: mask patient_phone for associate doctors
      const sanitized = req.clinicContext.role === 'associate'
        ? rows.map((r) => ({ ...r, patient_phone: '' }))
        : rows;

      return res.json({ ok: true, date, start_date: startDate, end_date: endDate, appointments: sanitized });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل جدول المواعيد' });
    }
  });

  app.post([`${BASE}/api/clinic/v2/appointments`, '/api/clinic/v2/appointments'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && !ctx.permissions?.reception && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية حجز المواعيد' });
    }
    const cid = ctx.clinicId;
    const branchId = parseInt(req.body?.branch_id, 10);
    const unitId = req.body?.unit_id ? parseInt(req.body.unit_id, 10) : null;
    const doctorId = parseInt(req.body?.doctor_membership_id, 10);
    const patientName = String(req.body?.patient_name || '').trim();
    const patientPhone = String(req.body?.patient_phone || '').trim();
    const apptDate = String(req.body?.appointment_date || '').trim();
    const startTime = String(req.body?.start_time || '').trim();
    const endTime = String(req.body?.end_time || '').trim();
    const serviceName = String(req.body?.service_name || '').trim();
    const feeAmount = Math.max(0, Number(req.body?.fee_amount || 0));
    const depositPaid = Math.max(0, Number(req.body?.deposit_paid || 0));
    const paymentMethod = PAYMENT_METHODS.has(String(req.body?.payment_method || '')) ? String(req.body.payment_method) : 'cash';
    const status = APPOINTMENT_STATUSES.has(String(req.body?.status || '')) ? String(req.body.status) : 'confirmed';
    const notes = String(req.body?.notes || '').trim();

    if (!Number.isInteger(branchId) || !Number.isInteger(doctorId) || !patientName) {
      return res.status(400).json({ error: 'يرجى إدخال الفرع والطبيب واسم المريض' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(apptDate) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) {
      return res.status(400).json({ error: 'يرجى إدخال تاريخ ووقت بداية ونهاية صحيحين' });
    }
    if (endTime <= startTime) {
      return res.status(400).json({ error: 'وقت النهاية يجب أن يكون بعد وقت البداية' });
    }

    try {
      // Verify branch & doctor belong to THIS clinic
      const [{ rows: [br] }, { rows: [doc] }] = await Promise.all([
        posDb.query('SELECT id FROM clinic_branches WHERE id = $1 AND clinic_id = $2 AND is_active = TRUE', [branchId, cid]),
        posDb.query("SELECT id FROM clinic_memberships WHERE id = $1 AND clinic_id = $2 AND role IN ('owner','associate') AND invite_status = 'active'", [doctorId, cid]),
      ]);
      if (!br) return res.status(400).json({ error: 'الفرع غير تابع لهذه العيادة' });
      if (!doc) return res.status(400).json({ error: 'الطبيب المحدد غير نشط في هذه العيادة' });

      // Prevent double-booking the SAME doctor at overlapping time (even across different branches!)
      const { rows: conflicts } = await posDb.query(
        `SELECT id, start_time, end_time FROM clinic_appointments
         WHERE clinic_id = $1
           AND doctor_membership_id = $2
           AND appointment_date = $3::date
           AND status NOT IN ('cancelled', 'no_show')
           AND start_time < $5
           AND end_time > $4
         LIMIT 1`,
        [cid, doctorId, apptDate, startTime, endTime]
      );
      if (conflicts.length > 0) {
        return res.status(409).json({
          error: `الطبيب لديه موعد آخر متعارض في نفس التوقيت (${conflicts[0].start_time} - ${conflicts[0].end_time})`,
        });
      }

      const { rows: [appt] } = await posDb.query(
        `INSERT INTO clinic_appointments
           (clinic_id, branch_id, unit_id, doctor_membership_id, patient_name, patient_phone,
            appointment_date, start_time, end_time, service_name, fee_amount, deposit_paid, payment_method, status, notes, created_by_membership_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [cid, branchId, unitId, doctorId, patientName, patientPhone, apptDate, startTime, endTime, serviceName, feeAmount, depositPaid, paymentMethod, status, notes, ctx.membershipId]
      );
      return res.status(201).json({ ok: true, appointment: appt });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر حفظ الموعد' });
    }
  });

  app.put([`${BASE}/api/clinic/v2/appointments/:id/status`, '/api/clinic/v2/appointments/:id/status'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && !ctx.permissions?.reception && !ctx.permissions?.billing && !ctx.permissions?.clinical) {
      return res.status(403).json({ error: 'ليس لديك صلاحية تحديث حالة الموعد' });
    }
    const cid = ctx.clinicId;
    const aid = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '').trim();
    if (!APPOINTMENT_STATUSES.has(status)) {
      return res.status(400).json({ error: 'حالة الموعد غير صالحة' });
    }
    try {
      const { rows: [before] } = await posDb.query('SELECT * FROM clinic_appointments WHERE id = $1 AND clinic_id = $2', [aid, cid]);
      if (!before) return res.status(404).json({ error: 'الموعد غير موجود' });

      const feeAmount = req.body?.fee_amount != null ? Math.max(0, Number(req.body.fee_amount)) : Number(before.fee_amount || 0);
      const depositPaid = req.body?.deposit_paid != null ? Math.max(0, Number(req.body.deposit_paid)) : Number(before.deposit_paid || 0);
      const paymentMethod = PAYMENT_METHODS.has(String(req.body?.payment_method || '')) ? String(req.body.payment_method) : before.payment_method;

      const { rows: [updated] } = await posDb.query(
        `UPDATE clinic_appointments
         SET status = $1, fee_amount = $2, deposit_paid = $3, payment_method = $4, updated_at = NOW()
         WHERE id = $5 AND clinic_id = $6
         RETURNING *`,
        [status, feeAmount, depositPaid, paymentMethod, aid, cid]
      );
      await recordClinicAudit(posDb, {
        clinicId: cid,
        actorMembershipId: ctx.membershipId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        actionType: 'appointment_status_updated',
        entityType: 'appointment',
        entityId: aid,
        beforeData: { status: before.status, fee_amount: before.fee_amount },
        afterData: { status: updated.status, fee_amount: updated.fee_amount },
      });
      return res.json({ ok: true, appointment: updated });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحديث حالة الموعد' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. BILLING & TREASURY SUMMARY (Cash / InstaPay / Visa / Vodafone Cash 1%)
  //    Accessible to Owner, Manager, or Staff with `billing` permission
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/billing/summary`, '/api/clinic/v2/billing/summary'], webCors, guardAny, async (req, res) => {
    const ctx = req.clinicContext;
    if (!ctx.isManager && !ctx.permissions?.billing) {
      return res.status(403).json({ error: 'ليس لديك صلاحية الاطلاع على الخزنة وتحصيل الدفعات' });
    }
    const cid = ctx.clinicId;
    const branchId = req.query.branch_id ? parseInt(req.query.branch_id, 10) : null;
    const requestedMonth = normalizeMonth(req.query.month);

    try {
      const { rows: [nowRow] } = await posDb.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS ym`);
      const month = requestedMonth || nowRow?.ym || new Date().toISOString().slice(0, 7);
      const monthStart = `${month}-01`;
      const params = branchId ? [cid, monthStart, branchId] : [cid, monthStart];

      const { rows: appts } = await posDb.query(
        `SELECT a.id, a.patient_name, a.patient_phone, a.service_name,
                TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date_ymd,
                a.start_time, a.end_time, a.fee_amount, a.deposit_paid, a.payment_method, a.status,
                b.name AS branch_name, m.display_name AS doctor_name
         FROM clinic_appointments a
         JOIN clinic_branches b ON b.id = a.branch_id
         JOIN clinic_memberships m ON m.id = a.doctor_membership_id
         WHERE a.clinic_id = $1
           AND a.appointment_date >= $2::date
           AND a.appointment_date < ($2::date + INTERVAL '1 month')
           AND a.status NOT IN ('cancelled', 'no_show')
           ${branchId ? 'AND a.branch_id = $3' : ''}
         ORDER BY a.appointment_date DESC, a.start_time DESC, a.id DESC`,
        params
      );

      const revenueByMethod = { cash: 0, instapay: 0, visa: 0, vodafone_gross: 0, vodafone_fee: 0, vodafone_net: 0 };
      let totalBilled = 0;
      let grossCollected = 0;
      let totalRemaining = 0;

      const items = appts.map((a) => {
        const fee = Number(a.fee_amount || 0);
        const collected = a.status === 'completed' ? fee : Number(a.deposit_paid || 0);
        const remaining = Math.max(0, fee - collected);
        totalBilled += fee;
        grossCollected += collected;
        totalRemaining += remaining;

        const pm = PAYMENT_METHODS.has(a.payment_method) ? a.payment_method : 'cash';
        if (pm === 'vodafone') {
          const vFee = collected > 0 ? Math.ceil(collected * 0.01) : 0;
          revenueByMethod.vodafone_gross += collected;
          revenueByMethod.vodafone_fee += vFee;
          revenueByMethod.vodafone_net += Math.max(0, collected - vFee);
        } else if (pm === 'instapay') {
          revenueByMethod.instapay += collected;
        } else if (pm === 'visa') {
          revenueByMethod.visa += collected;
        } else {
          revenueByMethod.cash += collected;
        }

        return {
          ...a,
          fee_amount: fee,
          deposit_paid: Number(a.deposit_paid || 0),
          collected_amount: collected,
          remaining_amount: remaining,
          payment_method: pm,
        };
      });

      return res.json({
        ok: true,
        month,
        branch_id: branchId,
        revenue_by_method: revenueByMethod,
        totals: {
          total_billed: totalBilled,
          gross_collected: grossCollected,
          vodafone_fee: revenueByMethod.vodafone_fee,
          net_collected: Math.max(0, grossCollected - revenueByMethod.vodafone_fee),
          total_remaining: totalRemaining,
        },
        items,
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل ملخص الخزنة والتحصيلات' });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 6. STAFF SELF-ACCOUNT (My Account: Salary, Bonuses, Deductions, Active Branch, Shift)
  // ══════════════════════════════════════════════════════════════════════════
  app.get([`${BASE}/api/clinic/v2/staff-me`, '/api/clinic/v2/staff-me'], webCors, guardAny, async (req, res) => {
    const cid = req.clinicContext.clinicId;
    const mid = req.clinicContext.membershipId;
    try {
      const { rows: [nowRow] } = await posDb.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS ym`);
      const month = nowRow?.ym || new Date().toISOString().slice(0, 7);
      const monthStart = `${month}-01`;

      const [
        { rows: [me] },
        { rows: adjustments },
        { rows: [todayShift] },
        { rows: [todayAtt] },
      ] = await Promise.all([
        posDb.query(
          `SELECT m.id, m.clinic_id, m.staff_username, m.display_name, m.phone, m.role, m.title,
                  m.permissions, m.branch_id, m.monthly_salary, m.work_schedule,
                  c.name AS clinic_name, c.slug AS clinic_slug,
                  b.name AS branch_name
           FROM clinic_memberships m
           JOIN clinics c ON c.id = m.clinic_id
           LEFT JOIN clinic_branches b ON b.id = m.branch_id
           WHERE m.id = $1 AND m.clinic_id = $2`,
          [mid, cid]
        ),
        posDb.query(
          `SELECT id, adjustment_type, amount, reason, created_at
           FROM clinic_payroll_adjustments
           WHERE clinic_id = $1 AND membership_id = $2
             AND created_at >= $3::date AND created_at < ($3::date + INTERVAL '1 month')
           ORDER BY created_at DESC`,
          [cid, mid, monthStart]
        ),
        posDb.query(
          `SELECT ts.*, b.name AS branch_name
           FROM clinic_temp_shifts ts
           JOIN clinic_branches b ON b.id = ts.branch_id
           WHERE ts.clinic_id = $1 AND ts.membership_id = $2 AND ts.shift_date = CURRENT_DATE
           ORDER BY ts.id DESC LIMIT 1`,
          [cid, mid]
        ),
        posDb.query(
          `SELECT * FROM clinic_attendance
           WHERE clinic_id = $1 AND membership_id = $2 AND work_date = CURRENT_DATE
           ORDER BY id DESC LIMIT 1`,
          [cid, mid]
        ),
      ]);

      if (!me) return res.status(404).json({ error: 'تعذر العثور على بيانات الموظف' });

      let bonuses = 0;
      let deductions = 0;
      for (const a of adjustments) {
        if (a.adjustment_type === 'bonus') bonuses += Number(a.amount || 0);
        else if (a.adjustment_type === 'deduction') deductions += Number(a.amount || 0);
      }
      const baseSalary = Number(me.monthly_salary || 0);
      const netSalary = Math.max(0, baseSalary + bonuses - deductions);

      return res.json({
        ok: true,
        month,
        profile: me,
        payroll: {
          base_salary: baseSalary,
          bonuses,
          deductions,
          net_salary: netSalary,
          adjustments,
        },
        today_shift: todayShift || null,
        attendance: todayAtt || null,
      });
    } catch (err) {
      return res.status(500).json({ error: 'تعذر تحميل بيانات حساب الموظف' });
    }
  });
}

module.exports = { registerClinicDashboardRoutes };
