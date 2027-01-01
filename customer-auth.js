'use strict';
const crypto = require('crypto');

const DEFAULT_TOKEN_TTL_HOURS = 168; // 7 days safe default (override via CUSTOMER_TOKEN_TTL_HOURS)
const MIN_SECRET_LENGTH = 32;
const RATE_LIMIT_WINDOW_MINUTES = 15;
const IP_GLOBAL_MAX_FAILS = 25; // High global IP cap against credential stuffing across many accounts
// Progressive backoff seconds for consecutive failures on the same (IP + account) pair:
// 1-2 fails: 0s | 3 fails: 30s | 4 fails: 120s (2m) | 5 fails: 300s (5m) | 6+ fails: 900s (15m)
const BACKOFF_SCHEDULE_SECONDS = [0, 0, 0, 30, 120, 300, 900];
const RESET_CODE_TTL_MINUTES = 30;
const RESET_CODE_MAX_ATTEMPTS = 5;

function getTokenTtlSeconds() {
  const raw = parseFloat(process.env.CUSTOMER_TOKEN_TTL_HOURS || '');
  const hours = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TOKEN_TTL_HOURS;
  return Math.round(hours * 3600);
}

function getTokenSecret() {
  const secret = (process.env.CUSTOMER_TOKEN_SECRET || '').trim();
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

function assertProductionTokenSecret() {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = getTokenSecret();
  if (isProd && !secret) {
    throw new Error(
      `[FATAL] CUSTOMER_TOKEN_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters in production. ` +
      `Set a strong random CUSTOMER_TOKEN_SECRET in Render Environment Variables before starting the server.`
    );
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(input) {
  const pad = '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

function signCustomerToken(customerId, ttlSecondsOverride = null) {
  const secret = getTokenSecret();
  if (!secret || !customerId) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = ttlSecondsOverride !== null ? Number(ttlSecondsOverride) : getTokenTtlSeconds();
  const payload = {
    cid: Number(customerId),
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encoded}.${sig}`;
}

function verifyCustomerToken(token) {
  const secret = getTokenSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.cid || !payload.exp || payload.exp <= nowSec) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function requireCustomerAuth(req, res, next) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const payload = verifyCustomerToken(token);
  if (!payload) {
    return res.status(401).json({ error: 'يرجى تسجيل الدخول أولاً' });
  }
  req.authCustomerId = payload.cid;
  next();
}

const COURIER_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days for driver PWA

function signCourierToken(courierId, ttlSecondsOverride = null) {
  const secret = getTokenSecret();
  if (!secret || !courierId) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = ttlSecondsOverride !== null ? Number(ttlSecondsOverride) : COURIER_TOKEN_TTL_SECONDS;
  const payload = {
    courier_id: Number(courierId),
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`courier:${encoded}`).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encoded}.${sig}`;
}

function verifyCourierToken(token) {
  const secret = getTokenSecret();
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`courier:${encoded}`).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.courier_id || !payload.exp || payload.exp <= nowSec) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function requireCourierAuth(req, res, next) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const payload = verifyCourierToken(token);
  if (payload) {
    req.authCourierId = payload.courier_id;
    return next();
  }
  // Allow authenticated POS staff sessions (e.g. admin Drivers dashboard)
  if (req.session?.user_id) {
    const adminCid = parseInt(req.query?.courier_id ?? req.body?.courier_id, 10);
    if (Number.isInteger(adminCid) && adminCid > 0) {
      req.authCourierId = adminCid;
      req.isPosStaffForCourier = true;
      return next();
    }
  }
  return res.status(401).json({ error: 'يرجى تسجيل دخول الطيار أولاً' });
}

// Read real client IP from X-Forwarded-For (leftmost entry behind Render proxy), falling back to req.ip
function getClientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  let raw = '';
  if (typeof xff === 'string' && xff.trim()) {
    raw = xff.split(',')[0].trim();
  } else if (Array.isArray(xff) && xff.length > 0) {
    raw = String(xff[0]).split(',')[0].trim();
  } else {
    raw = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
  }
  return String(raw).replace(/^::ffff:/, '').trim().slice(0, 80) || 'unknown';
}

function normalizeIdentifierKey(identifier) {
  return String(identifier || '').trim().toLowerCase().slice(0, 120);
}

function getBackoffSecondsForFailCount(failCount) {
  if (failCount <= 0) return 0;
  const idx = Math.min(failCount, BACKOFF_SCHEDULE_SECONDS.length - 1);
  return BACKOFF_SCHEDULE_SECONDS[idx];
}

// Lockout is scoped to (IP + account) pair with progressive backoff so nobody can lock out
// a doctor's account from a different IP just by knowing their phone number.
async function checkLoginRateLimit(posDb, ip, identifierKey) {
  const windowSql = `NOW() - INTERVAL '${RATE_LIMIT_WINDOW_MINUTES} minutes'`;
  const [pairRes, ipGlobalRes] = await Promise.all([
    posDb.query(
      `SELECT COUNT(*)::int AS fails,
              MAX(attempted_at) AS last_fail
       FROM pos_data.customer_login_attempts
       WHERE ip_address = $1
         AND identifier_key = $2
         AND success = FALSE
         AND attempted_at > ${windowSql}
         AND attempted_at > COALESCE(
           (SELECT MAX(attempted_at) FROM pos_data.customer_login_attempts
            WHERE ip_address = $1 AND identifier_key = $2 AND success = TRUE),
           '1970-01-01'::timestamptz
         )`,
      [ip, identifierKey]
    ),
    posDb.query(
      `SELECT COUNT(*)::int AS fails,
              MAX(attempted_at) AS last_fail
       FROM pos_data.customer_login_attempts
       WHERE ip_address = $1
         AND success = FALSE
         AND attempted_at > ${windowSql}`,
      [ip]
    ),
  ]);

  const pairFails = pairRes.rows[0]?.fails || 0;
  const pairLastFail = pairRes.rows[0]?.last_fail;
  const backoffSec = getBackoffSecondsForFailCount(pairFails);
  if (backoffSec > 0 && pairLastFail) {
    const unlockMs = new Date(pairLastFail).getTime() + backoffSec * 1000;
    const remainingSec = Math.ceil((unlockMs - Date.now()) / 1000);
    if (remainingSec > 0) {
      return { blocked: true, retryAfterSeconds: remainingSec, fails: pairFails, reason: 'ip_account' };
    }
  }

  const ipFails = ipGlobalRes.rows[0]?.fails || 0;
  const ipLastFail = ipGlobalRes.rows[0]?.last_fail;
  if (ipFails >= IP_GLOBAL_MAX_FAILS && ipLastFail) {
    const unlockMs = new Date(ipLastFail).getTime() + RATE_LIMIT_WINDOW_MINUTES * 60 * 1000;
    const remainingSec = Math.ceil((unlockMs - Date.now()) / 1000);
    if (remainingSec > 0) {
      return { blocked: true, retryAfterSeconds: remainingSec, fails: ipFails, reason: 'ip_global' };
    }
  }

  return { blocked: false, retryAfterSeconds: 0, fails: pairFails };
}

async function recordLoginAttempt(posDb, ip, identifierKey, success) {
  await posDb.query(
    `INSERT INTO pos_data.customer_login_attempts (ip_address, identifier_key, success) VALUES ($1, $2, $3)`,
    [ip, identifierKey, Boolean(success)]
  ).catch(() => {});
}

async function pruneOldLoginAttempts(posDb) {
  try {
    const r = await posDb.query(
      `DELETE FROM pos_data.customer_login_attempts WHERE attempted_at < NOW() - INTERVAL '24 hours'`
    );
    return r.rowCount || 0;
  } catch (_) {
    return 0;
  }
}

function startLoginAttemptsCleanupJob(posDb) {
  pruneOldLoginAttempts(posDb).catch(() => {});
  const timer = setInterval(() => {
    pruneOldLoginAttempts(posDb).catch(() => {});
  }, 60 * 60 * 1000); // every 1 hour
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function hashResetCode(customerId, code) {
  return crypto.createHash('sha256').update(`${Number(customerId)}:${String(code).trim()}`).digest('hex');
}

async function issueRecoveryCode(posDb, customerId, issuedByUserId = null) {
  const cid = Number(customerId);
  await posDb.query(
    `UPDATE pos_data.customer_password_resets SET used_at = NOW() WHERE customer_id = $1 AND used_at IS NULL`,
    [cid]
  );
  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = hashResetCode(cid, code);
  const { rows: [row] } = await posDb.query(
    `INSERT INTO pos_data.customer_password_resets (customer_id, code_hash, expires_at, issued_by)
     VALUES ($1, $2, NOW() + INTERVAL '${RESET_CODE_TTL_MINUTES} minutes', $3)
     RETURNING id, expires_at`,
    [cid, codeHash, issuedByUserId ? Number(issuedByUserId) : null]
  );
  // Never log the plaintext recovery code anywhere
  return { code, reset_id: row.id, expires_at: row.expires_at, ttl_minutes: RESET_CODE_TTL_MINUTES };
}

async function consumeRecoveryCode(posDb, customerId, code) {
  const cid = Number(customerId);
  const { rows: [active] } = await posDb.query(
    `SELECT id, code_hash, attempts, expires_at
     FROM pos_data.customer_password_resets
     WHERE customer_id = $1
       AND used_at IS NULL
       AND expires_at > NOW()
     ORDER BY created_at DESC
     LIMIT 1`,
    [cid]
  );
  if (!active) return { ok: false, error: 'كود الاستعادة غير صالح أو منتهي الصلاحية' };
  if (active.attempts >= RESET_CODE_MAX_ATTEMPTS) {
    await posDb.query(`UPDATE pos_data.customer_password_resets SET used_at = NOW() WHERE id = $1`, [active.id]);
    return { ok: false, error: 'تم تجاوز الحد الأقصى لمحاولات الكود. اطلب كوداً جديداً.' };
  }

  const providedHash = Buffer.from(hashResetCode(cid, code), 'hex');
  const storedHash = Buffer.from(active.code_hash, 'hex');
  const match = providedHash.length === storedHash.length && crypto.timingSafeEqual(providedHash, storedHash);
  if (!match) {
    const nextAttempts = active.attempts + 1;
    await posDb.query(
      `UPDATE pos_data.customer_password_resets
       SET attempts = $1, used_at = CASE WHEN $1 >= $2 THEN NOW() ELSE used_at END
       WHERE id = $3`,
      [nextAttempts, RESET_CODE_MAX_ATTEMPTS, active.id]
    );
    return { ok: false, error: 'كود الاستعادة غير صحيح' };
  }

  const { rows: [consumed] } = await posDb.query(
    `UPDATE pos_data.customer_password_resets
     SET used_at = NOW()
     WHERE id = $1 AND used_at IS NULL
     RETURNING id`,
    [active.id]
  );
  if (!consumed) return { ok: false, error: 'تم استخدام هذا الكود مسبقاً' };
  return { ok: true };
}

module.exports = {
  DEFAULT_TOKEN_TTL_HOURS,
  MIN_SECRET_LENGTH,
  RATE_LIMIT_WINDOW_MINUTES,
  BACKOFF_SCHEDULE_SECONDS,
  RESET_CODE_TTL_MINUTES,
  RESET_CODE_MAX_ATTEMPTS,
  getTokenTtlSeconds,
  getTokenSecret,
  assertProductionTokenSecret,
  signCustomerToken,
  verifyCustomerToken,
  requireCustomerAuth,
  signCourierToken,
  verifyCourierToken,
  requireCourierAuth,
  getClientIp,
  normalizeIdentifierKey,
  getBackoffSecondsForFailCount,
  checkLoginRateLimit,
  recordLoginAttempt,
  pruneOldLoginAttempts,
  startLoginAttemptsCleanupJob,
  issueRecoveryCode,
  consumeRecoveryCode,
};
