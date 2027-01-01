'use strict';
const https = require('https');
const { signCustomerToken } = require('./customer-auth');
const { hashPassword } = require('./db');
const { grantCustomerPoints } = require('./loyalty-ledger');

const DEFAULT_GOOGLE_CLIENT_ID =
  '462015245317-i6slqmmagbqr9olmmp9kpumen72p4bqe.apps.googleusercontent.com';

function getGoogleClientId() {
  return (process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID).trim();
}

function fetchJsonHttps(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (_) {
          resolve({ status: res.statusCode, json: null });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Google tokeninfo timeout'));
    });
  });
}

async function verifyGoogleIdToken(credential) {
  if (!credential || typeof credential !== 'string' || credential.length < 20) return null;
  const expectedAud = getGoogleClientId();
  if (!expectedAud) return null;

  try {
    const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`;
    const { status, json } = await fetchJsonHttps(url);
    if (status !== 200 || !json) return null;

    if (String(json.aud || '').trim() !== expectedAud) return null;
    const emailVerified = json.email_verified === true || json.email_verified === 'true';
    if (!emailVerified) return null;

    const exp = parseInt(json.exp, 10);
    if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return null;

    const sub = String(json.sub || '').trim();
    const email = String(json.email || '').trim().toLowerCase();
    const name = String(json.name || json.given_name || email.split('@')[0] || 'دكتور').trim();
    if (!sub || !email) return null;

    return { sub, email, name, picture: json.picture || null };
  } catch (err) {
    console.error('[verifyGoogleIdToken error]:', err.message);
    return null;
  }
}

function cleanEgyptianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('20') && digits.length === 12) return '0' + digits.slice(2);
  if (digits.length === 10 && /^1[0125]/.test(digits)) return '0' + digits;
  return digits;
}

function parseCoord(val) {
  if (val == null || val === '') return null;
  const n = parseFloat(val);
  return Number.isFinite(n) ? n : null;
}

function registerGoogleAuthRoutes(app, deps) {
  const {
    BASE,
    posDb,
    webCors,
    normalizeEgyptianAddresses,
    enforceCustomerPointsExpiry,
    verifyTokenFn,
  } = deps;

  const verifyFn = typeof verifyTokenFn === 'function' ? verifyTokenFn : verifyGoogleIdToken;

  app.options(`${BASE}/api/customer/google-auth`, webCors);

  app.post(`${BASE}/api/customer/google-auth`, webCors, async (req, res) => {
    const body = req.body || {};
    const credential = String(body.credential || '').trim();
    if (!credential) {
      return res.status(400).json({ error: 'بيانات الدخول من Google مطلوبة' });
    }

    const googleProfile = await verifyFn(credential);
    if (!googleProfile) {
      return res.status(401).json({ error: 'تعذر التحقق من حساب Google، حاول مرة أخرى' });
    }

    const phoneClean = cleanEgyptianPhone(body.phone || '');
    const hasValidPhone = /^01[0125][0-9]{8}$/.test(phoneClean);
    const customName = String(body.name || '').trim();
    const city = String(body.city || '').trim();
    const region = String(body.region || '').trim();
    const street = String(body.street || '').trim();
    const clinicLat = parseCoord(body.clinicLat ?? body.clinic_lat);
    const clinicLng = parseCoord(body.clinicLng ?? body.clinic_lng);

    try {
      // 1. Try existing customer by google_sub or verified email
      let customer = null;
      const bySub = await posDb.query(
        'SELECT * FROM customers WHERE google_sub = $1 LIMIT 1',
        [googleProfile.sub]
      );
      customer = bySub.rows[0] || null;

      if (!customer) {
        const byEmail = await posDb.query(
          'SELECT * FROM customers WHERE LOWER(email) = LOWER($1) LIMIT 1',
          [googleProfile.email]
        );
        customer = byEmail.rows[0] || null;
      }

      // 2. If found by google_sub or email -> enforce strict 1-to-1 phone rule!
      if (customer) {
        const existingPhoneClean = cleanEgyptianPhone(customer.phone || '');
        if (hasValidPhone && existingPhoneClean && existingPhoneClean !== phoneClean) {
          return res.status(409).json({
            error: 'حساب Google هذا مرتبط بالفعل برقم هاتف آخر — لا يمكن تسجيل أكثر من رقم بنفس حساب Google',
          });
        }
        const updates = [];
        const vals = [];
        let idx = 1;
        if (!customer.google_sub) {
          updates.push(`google_sub = $${idx++}`);
          vals.push(googleProfile.sub);
        }
        if (!customer.email) {
          updates.push(`email = $${idx++}`);
          vals.push(googleProfile.email);
        }
        if (!customer.avatar_url && googleProfile.picture) {
          updates.push(`avatar_url = $${idx++}`);
          vals.push(googleProfile.picture);
        }
        if (clinicLat != null && clinicLng != null) {
          updates.push(`clinic_lat = $${idx++}`, `clinic_lng = $${idx++}`);
          vals.push(clinicLat, clinicLng);
        }
        if (updates.length > 0) {
          vals.push(customer.id);
          await posDb.query(`UPDATE customers SET ${updates.join(', ')} WHERE id = $${idx}`, vals);
        }

        const ptsState = enforceCustomerPointsExpiry
          ? await enforceCustomerPointsExpiry(posDb, customer.id)
          : { points_balance: parseInt(customer.points_balance || 0, 10), points_expires_at: customer.points_expires_at || null, days_left: 30 };
        const addrs = normalizeEgyptianAddresses
          ? normalizeEgyptianAddresses(customer.addresses, customer.address)
          : [];
        const custCode = customer.customer_code || customer.barcode || String(100000 + customer.id);
        const token = signCustomerToken(customer.id);

        return res.json({
          ok: true,
          is_new: false,
          ...(token ? { token } : {}),
          customer: {
            id: customer.id,
            ...(token ? { token } : {}),
            customer_code: custCode,
            barcode: customer.barcode || '',
            is_vip: !!(customer.is_vip || (customer.customer_code && customer.customer_code.toLowerCase().startsWith('vip'))),
            name: customer.name,
            email: googleProfile.email,
            avatar_url: customer.avatar_url || googleProfile.picture || null,
            phone: customer.phone,
            extra_phones: customer.extra_phones || '',
            addresses: addrs,
            points_balance: ptsState.points_balance,
            points_expires_at: ptsState.points_expires_at,
            points_days_left: ptsState.days_left,
            total_debt: parseFloat(customer.total_debt || 0),
            clinic_lat: clinicLat ?? customer.clinic_lat ?? null,
            clinic_lng: clinicLng ?? customer.clinic_lng ?? null,
          },
        });
      }

      // 3. Not found by google_sub/email yet -> require valid Egyptian phone
      if (!hasValidPhone) {
        return res.json({
          ok: false,
          needs_phone: true,
          google_profile: {
            name: googleProfile.name,
            email: googleProfile.email,
          },
        });
      }

      // 4. Check if phone already belongs to an existing POS/website customer -> enforce strict 1-to-1 Google link
      const byPhone = await posDb.query(
        'SELECT * FROM customers WHERE phone = $1 LIMIT 1',
        [phoneClean]
      );
      if (byPhone.rows[0]) {
        const existing = byPhone.rows[0];
        if (existing.google_sub && existing.google_sub !== googleProfile.sub) {
          return res.status(409).json({
            error: 'رقم الهاتف هذا مرتبط بالفعل بحساب Google آخر',
          });
        }
        const updates = ['google_sub = $1', 'email = $2'];
        const vals = [googleProfile.sub, googleProfile.email];
        let idx = 3;
        if (!existing.avatar_url && googleProfile.picture) {
          updates.push(`avatar_url = $${idx++}`);
          vals.push(googleProfile.picture);
        }
        if (clinicLat != null && clinicLng != null) {
          updates.push(`clinic_lat = $${idx++}`, `clinic_lng = $${idx++}`);
          vals.push(clinicLat, clinicLng);
        }
        vals.push(existing.id);
        await posDb.query(`UPDATE customers SET ${updates.join(', ')} WHERE id = $${idx}`, vals);

        const ptsState = enforceCustomerPointsExpiry
          ? await enforceCustomerPointsExpiry(posDb, existing.id)
          : { points_balance: parseInt(existing.points_balance || 0, 10), points_expires_at: existing.points_expires_at || null, days_left: 30 };
        const addrs = normalizeEgyptianAddresses
          ? normalizeEgyptianAddresses(existing.addresses, existing.address)
          : [];
        const custCode = existing.customer_code || existing.barcode || String(100000 + existing.id);
        const token = signCustomerToken(existing.id);

        return res.json({
          ok: true,
          is_new: false,
          linked_existing: true,
          ...(token ? { token } : {}),
          customer: {
            id: existing.id,
            ...(token ? { token } : {}),
            customer_code: custCode,
            barcode: existing.barcode || '',
            is_vip: !!(existing.is_vip || (existing.customer_code && existing.customer_code.toLowerCase().startsWith('vip'))),
            name: existing.name,
            email: googleProfile.email,
            avatar_url: existing.avatar_url || googleProfile.picture || null,
            phone: existing.phone,
            extra_phones: existing.extra_phones || '',
            addresses: addrs,
            points_balance: ptsState.points_balance,
            points_expires_at: ptsState.points_expires_at,
            points_days_left: ptsState.days_left,
            total_debt: parseFloat(existing.total_debt || 0),
            clinic_lat: clinicLat ?? existing.clinic_lat ?? null,
            clinic_lng: clinicLng ?? existing.clinic_lng ?? null,
          },
        });
      }

      // 5. Brand-new doctor -> create customer with 50 welcome points (30-day TTL) + optional password + GPS coords
      const finalName = customName || googleProfile.name;
      const barcode = String(Math.floor(100000 + Math.random() * 900000));
      const initialAddresses = street
        ? [{
            label: 'العيادة الرئيسية',
            city: city || 'الإسكندرية',
            region,
            details: street,
            lat: clinicLat,
            lng: clinicLng,
            is_default: true,
          }]
        : [];
      const fullAddressText = [city, region, street].filter(Boolean).join(' - ');
      const rawPassword = String(body.password || '').trim();
      const passwordHash = rawPassword.length >= 6 ? await hashPassword(rawPassword) : null;

      const { rows: [ins] } = await posDb.query(
        `INSERT INTO customers
           (name, phone, email, google_sub, avatar_url, password_hash, customer_code, barcode, city, region, address, addresses,
            clinic_lat, clinic_lng, points_balance)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,0)
         RETURNING id`,
        [
          finalName,
          phoneClean,
          googleProfile.email,
          googleProfile.sub,
          googleProfile.picture || null,
          passwordHash,
          barcode,
          barcode,
          city || '',
          region || '',
          fullAddressText,
          JSON.stringify(initialAddresses),
          clinicLat,
          clinicLng,
        ]
      );

      const gPtsState = await grantCustomerPoints(posDb, {
        customerId: ins.id,
        points: 50,
        source: 'google_registration',
        reason: 'نقاط ترحيبية للتسجيل عبر Google',
      });

      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, $2, $3, 'google_registration', 'تسجيل حساب جديد عبر Google + 50 نقطة ترحيبية (صالحة 30 يوم)', $4, 'الموقع')`,
        [ins.id, barcode, finalName, phoneClean]
      ).catch(() => {});

      const token = signCustomerToken(ins.id);
      return res.status(201).json({
        ok: true,
        is_new: true,
        points_awarded: 50,
        ...(token ? { token } : {}),
        customer: {
          id: ins.id,
          ...(token ? { token } : {}),
          customer_code: barcode,
          barcode,
          is_vip: false,
          name: finalName,
          email: googleProfile.email,
          avatar_url: googleProfile.picture || null,
          phone: phoneClean,
          extra_phones: '',
          addresses: initialAddresses,
          points_balance: gPtsState.points_balance,
          points_expires_at: gPtsState.points_expires_at || null,
          points_days_left: gPtsState.days_left ?? 180,
          total_debt: 0,
          clinic_lat: clinicLat,
          clinic_lng: clinicLng,
        },
      });
    } catch (err) {
      console.error('[POST /api/customer/google-auth Error]:', err);
      return res.status(500).json({ error: 'حدث خطأ أثناء تسجيل الدخول عبر Google' });
    }
  });
}

module.exports = {
  DEFAULT_GOOGLE_CLIENT_ID,
  getGoogleClientId,
  verifyGoogleIdToken,
  registerGoogleAuthRoutes,
};
