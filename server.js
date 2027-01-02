'use strict';
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const cron = require('node-cron');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bwip = require('bwip-js');
const webpush = require('web-push');
const ExcelJS = require('exceljs');
const { posDb, dentrustDb, sessionDb, initDb, seedManager, verifyPassword, hashPassword, getSettings, invalidateSettingsCache, ALL_PERMS, EMPLOYEE_DEFAULT_PERMS } = require('./db');
const { EGYPT_GOVERNORATES, normalizeArabicText, parseEgyptianAddress, normalizeEgyptianAddresses } = require('./address-parser');
const { processAndUploadProductImage } = require('./image-uploader');
const { registerCourierRoutes, sendCourierPush, resolveCoordsFromAddressText } = require('./courier-routes');
const {
  normalizeWalletCode,
  ensureTreasuryTables,
  recordTreasuryTx,
  recordSaleToTreasury,
  recordReturnToTreasury,
  reverseSaleInTreasury,
  reverseSaleConvertToCreditInTreasury,
  recordCustomerPaymentToTreasury,
  registerTreasuryRoutes,
} = require('./treasury-routes');
const {
  ensureInstallmentTables,
  createInstallmentPlanTx,
  computeDeferredProfitSummary,
  computeScheduledDebtSummary,
  allocateFifoOpenSales,
  syncInstallmentsOnReturn,
  syncInstallmentsOnDebtPayment,
  syncInstallmentsOnSaleDelete,
  registerInstallmentRoutes,
} = require('./installment-routes');
const { registerResearchRoutes } = require('./research-routes');
const {
  assertProductionTokenSecret,
  signCustomerToken,
  verifyCustomerToken,
  requireCustomerAuth,
  getClientIp,
  normalizeIdentifierKey,
  checkLoginRateLimit,
  recordLoginAttempt,
  startLoginAttemptsCleanupJob,
  issueRecoveryCode,
  consumeRecoveryCode,
} = require('./customer-auth');
const { registerWebsiteCheckoutRoutes } = require('./website-checkout');
const { createSlidingWindowLimiter } = require('./sliding-window-limiter');
const { ensureClinicFoundationSchema, registerClinicFoundationRoutes } = require('./clinic-tenant');
const { registerClinicManagementRoutes } = require('./clinic-management');
const { registerClinicDashboardRoutes } = require('./clinic-dashboard');
const { registerClinicClinicalRoutes } = require('./clinic-clinical');
const { registerGoogleAuthRoutes } = require('./google-auth');
const {
  getPointsExpiryDays,
  reconcileCustomerPoints,
  grantCustomerPoints,
  deductCustomerPointsFifo,
} = require('./loyalty-ledger');

const BASE = (process.env.BASE_PATH || '').replace(/\/$/, '');
const PORT = parseInt(process.env.PORT || '5000', 10);
const DATABASE_URL = process.env.DATABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();

// ── VAPID / Web Push (loaded strictly from Render Environment Variables) ───────
const VAPID_PUBLIC_KEY  = (process.env.VAPID_PUBLIC_KEY  || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_EMAIL       = process.env.VAPID_EMAIL || 'mailto:admin@dentrust.site';
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  console.log('[Push] VAPID configured ✓');
} else {
  console.warn('[Push] VAPID keys not set — push notifications disabled');
}
// قاعدة بيانات موحدة — الموقع والـ POS على نفس الـ database
const HAS_WEBSITE_DB = true;
const UPLOAD_FOLDER = path.join(__dirname, 'static', 'uploads');
const ALLOWED_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

const app = express();
app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
const POS_ORIGINS = (process.env.TRUSTED_ORIGINS || 'https://dentrust-pos.onrender.com,http://localhost:5000,https://dentrust.site,https://www.dentrust.site').split(',').map(s => s.trim());
const WEBSITE_ORIGINS = (process.env.WEBSITE_ORIGIN || 'https://dentrust.site,https://www.dentrust.site')
  .split(',').map(s => s.trim());
const LAN_OR_LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/;

const webCors = cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (WEBSITE_ORIGINS.some(o => origin === o) || LAN_OR_LOCAL_ORIGIN_RE.test(origin)) return cb(null, true);
    cb(null, false);
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Order-Token', 'x-clinic-id'],
});
app.options('/api/*', webCors);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || POS_ORIGINS.includes(origin) || LAN_OR_LOCAL_ORIGIN_RE.test(origin)) return cb(null, true);
    cb(null, false);
  },
  credentials: true,
}));
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(`${BASE}/static`, express.static(path.join(__dirname, 'static')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'static', 'apple-touch-icon.png')));

const sessionStore = new PgSession({
  pool: sessionDb,
  schemaName: 'pos_data',
  tableName: 'session',
  createTableIfMissing: true,
});

app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || require('crypto').randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  // secure: 'auto' (بدل ما يكون ثابت على NODE_ENV==='production') يخلي express-session
  // يقرر لكل طلب لوحده بالاعتماد على req.secure (اللي بيتحدد صح لو trust proxy مضبوط،
  // وهو مضبوط تحت). القيمة الثابتة (true دايمًا في production) كانت بتخلي الكوكي "Secure"
  // حتى لو الطلب الحقيقي اتقرا كـ http من جوه التطبيق — والمتصفح ساعتها يرفض يخزّن أو
  // يبعت الكوكي خالص، فالجلسة تضيع فورًا.
  //
  // maxAge (30 يوم): قبل كذا مكنش فيه maxAge، يعني الكوكي كانت "session cookie" —
  // بتتمسح لما "الجلسة" تتقفل. على الموبايل والتطبيق المثبت كـ PWA، كل مرة تفتح
  // التطبيق أو تعمل رفرش، المتصفح/النظام غالبًا بيتعامل معاها كجلسة جديدة ويمسح
  // الكوكي ده — فتحتاج تسجيل دخول من جديد كل مرة. دلوقتي الكوكي بتفضل محفوظة
  // فعليًا لمدة 30 يوم حتى لو قفلت المتصفح أو التطبيق.
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 30 * 24 * 60 * 60 * 1000 },
}));

// ── Rate Limiters ─────────────────────────────────────────────────────────────
const loginLimiter = rateLimit({ windowMs: 15*60*1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many login attempts — try again in 15 minutes.' } });
const apiLimiter = rateLimit({ windowMs: 60*1000, max: 200, standardHeaders: true, legacyHeaders: false, skip: (req) => !!req.session?.user_id, message: { error: 'Too many requests.' } });
const aiSlidingLimiter = createSlidingWindowLimiter({
  windowMs: 60 * 1000,
  max: 18,
  skip: (req) => !!req.session?.user_id,
  message: 'تم تجاوز عدد رسائل الشات المسموح به في الدقيقة، يرجى الانتظار قليلاً.',
});
const reviewNotifyLimiter = createSlidingWindowLimiter({
  windowMs: 5 * 60 * 1000,
  max: 5,
  skip: (req) => !!req.session?.user_id,
  message: 'تم إرسال عدة تقييمات خلال فترة قصيرة، يرجى الانتظار قليلاً.',
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function isMgr(req) {
  if (!req.session?.user_id) return false;
  const r = req.session?.role;
  return r === 'manager' || r === 'admin' || req.session?.is_manager === true;
}
function hasPerm(req, perm) {
  if (isMgr(req)) return true;
  return !!(req.session?.permissions?.[perm]);
}

const OPEN_PATHS = new Set([`${BASE}/login`, `${BASE}/logout`, `${BASE}/sw.js`, `${BASE}/track-order`, '/track-order']);
const OPEN_API_EXACT = new Set([
  '/api/ai/fashion-chat',
  '/api/ai/fashion-chat-stream',
  '/api/ai/fashion-tryon',
  '/api/ai/stylebot',
  '/api/push/vapid-public-key',
  '/api/push/subscribe',
  '/api/push/logout',
  '/api/push/unsubscribe',
  '/api/customer/register',
  '/api/customer/login',
  '/api/customer/google-auth',
  '/api/customer/confirm-reset',
  '/api/customer/profile',
  '/api/customer/orders',
  '/api/customer/change-password',
  '/api/customer/update-profile',
  '/api/customer/redeem',
  '/api/loyalty-rewards',
  '/api/loyalty/claim-info',
  '/api/loyalty/claim',
  '/api/promo/validate',
  '/api/promo/customer-active',
  '/api/website-config',
  '/api/settings/social',
  '/api/reviews/notify',
  '/api/cart/validate-stock',
  '/api/website/checkout',
  '/api/website/my-orders',
]);
const OPEN_API_PREFIXES = [
  '/api/research',
  '/api/clinical-hub',
  '/api/qr/claim/',
  '/api/courier/',
  '/api/delivery/',
  '/api/website/orders/',
  '/api/clinic/',
];

function isOpenApiPath(rawPath) {
  const norm = (BASE && rawPath.startsWith(BASE)) ? (rawPath.slice(BASE.length) || '/') : rawPath;
  if (OPEN_API_EXACT.has(norm)) return true;
  if (norm === '/api/clinic') return true;
  return OPEN_API_PREFIXES.some(prefix => norm.startsWith(prefix));
}

function authGuard(req, res, next) {
  if (req.session?.user_id) return next();
  const p = req.path;
  if (OPEN_PATHS.has(req.originalUrl.split('?')[0])) return next();
  // Isolated Driver Portal & Native APK Entry (own login, never requires POS login)
  if (p === '/driver' || p.startsWith('/driver/') || p === '/driver-app' || p.startsWith('/driver-app/') || p === `${BASE}/driver` || p.startsWith(`${BASE}/driver/`) || p === `${BASE}/driver-app`) return next();
  if (isOpenApiPath(p)) return next();
  if (p.startsWith(`${BASE}/static/`) || p.includes('/static/')) return next();
  if (p.startsWith(`${BASE}/invoice/`) || p.startsWith('/invoice/')) return next();
  // أي طلب لمسار /api يعتبر طلب بيانات (fetch) مش صفحة — لازم يرجع JSON 401
  // وليس ريدايركت لصفحة الـ HTML بتاعة /login. قبل كذا كان بيعتمد على
  // req.xhr / Accept header اللي fetch() العادي مبيبعتهاش، فكان أي انقطاع
  // بسيط في الجلسة يرجّع صفحة /login (HTML) كرد على fetch، والكود اللي في
  // الواجهة كان بيحاول يعمل res.json() عليها فيكسر الصفحة بالكامل (مثال:
  // صفحة العملاء).
  const isApiPath = p.startsWith(`${BASE}/api`) || p.startsWith('/api');
  if (isApiPath || req.xhr || req.headers.accept?.includes('application/json')) {
    return res.status(401).json({ error: 'غير مصرح' });
  }
  // احفظ الصفحة المطلوبة عشان بعد الـ login نرجع ليها
  const dest = req.originalUrl;
  if (!dest.includes("/login") && !dest.includes("/logout")) { req.session.returnTo = dest; }
  return res.redirect(`${BASE}/login`);
}
app.post(`${BASE}/login`, loginLimiter);
app.use(`${BASE}/api`, apiLimiter);
app.use(authGuard);

function periodFilter(period, col) {
  if (period === 'today') return `${col}::date = CURRENT_DATE`;
  if (period === 'week')  return `${col}::date >= CURRENT_DATE - INTERVAL '7 days'`;
  if (period === 'month') return `TO_CHAR(${col}::date,'YYYY-MM') = TO_CHAR(CURRENT_DATE,'YYYY-MM')`;
  return '1=1';
}

async function renderPage(req, res, view, extra = {}) {
  const settings = await getSettings().catch(() => ({}));
  const perms = req.session?.permissions || {};
  res.render(view, {
    base: BASE,
    reqPath: req.path,
    currentUser: req.session?.user_id ? { id: req.session.user_id, username: req.session.username } : null,
    isMgr: isMgr(req),
    canEditPrices: hasPerm(req, 'edit_prices'),
    canReturn: hasPerm(req, 'process_returns'),
    canInstallments: isMgr(req) || hasPerm(req, 'installments') || hasPerm(req, 'installments_manage') || hasPerm(req, 'customers'),
    canManageInstallments: isMgr(req) || hasPerm(req, 'installments_manage'),
    canEditCreditLimit: isMgr(req) || hasPerm(req, 'credit_limit_edit'),
    userPerms: perms,
    settings,
    ...extra,
  });
}

// ── Upload ───────────────────────────────────────────────────────────────────
fs.mkdirSync(UPLOAD_FOLDER, { recursive: true });
// Images are stored as base64 data-URLs directly in the DB (image_url field).
// This avoids the Render ephemeral-filesystem problem: files in static/uploads/
// are wiped on every restart/redeploy, so product images would show 404 errors.
// Base64 in PostgreSQL survives restarts because the DB itself is persistent.
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ext = file.originalname.split('.').pop().toLowerCase();
    const ALLOWED_MIME = new Set(['image/png','image/jpeg','image/gif','image/webp']);
    cb(null, ALLOWED_EXT.has(ext) && ALLOWED_MIME.has(file.mimetype));
  },
  limits: { fileSize: 3 * 1024 * 1024 }, // 3 MB — keeps base64 strings manageable
});

// ── Page Routes ──────────────────────────────────────────────────────────────

app.get([`${BASE}`, `${BASE}/`, `${BASE}/pos`, '/pos', '/'], (req, res) => {
  if (!hasPerm(req, 'pos')) {
    const fallbacks = [
      ['inventory',  `${BASE}/inventory`],
      ['customers',  `${BASE}/customers`],
      ['accounting', `${BASE}/accounting`],
      ['invoices',   `${BASE}/invoices`],
      ['expiry',     `${BASE}/expiry`],
    ];
    for (const [perm, url] of fallbacks) {
      if (hasPerm(req, perm)) return res.redirect(url);
    }
    return res.redirect(`${BASE}/logout`);
  }
  return renderPage(req, res, 'pos');
});
app.get([`${BASE}/inventory`, '/inventory'], (req, res) => {
  if (!hasPerm(req, 'inventory')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'inventory');
});
app.get([`${BASE}/customers`, '/customers'], (req, res) => {
  if (!hasPerm(req, 'customers')) return res.redirect(`${BASE}/`);
  res.set('Cache-Control', 'no-store');
  return renderPage(req, res, 'customers');
});
app.get([`${BASE}/accounting`, '/accounting'], (req, res) => {
  if (!hasPerm(req, 'accounting')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'accounting');
});
app.get([`${BASE}/reports`, '/reports'], (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'reports')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'reports');
});
app.get([`${BASE}/invoices`, '/invoices'], (req, res) => {
  if (!hasPerm(req, 'invoices') && !hasPerm(req, 'process_returns')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'invoices');
});
app.get(`${BASE}/settings`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'settings');
});
app.get([`${BASE}/website-settings`, '/website-settings'], (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'website_settings', { pageTitle: 'إعدادات الموقع' });
});
app.get([`${BASE}/promo-codes`, '/promo-codes'], (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'promo_codes', { pageTitle: 'أكواد الخصم' });
});
app.get([`${BASE}/reviews-admin`, '/reviews-admin'], (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'reviews')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'reviews_admin', { pageTitle: 'تقييمات العملاء' });
});
app.get([`${BASE}/clinical-hub`, '/clinical-hub'], (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'clinical_hub', { pageTitle: 'Clinical Hub - المركز العلمي' });
});
app.get(`${BASE}/barcodes`, (req, res) => {
  if (!hasPerm(req, 'inventory')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'barcodes');
});
app.get(`${BASE}/expiry`, (req, res) => {
  if (!hasPerm(req, 'expiry')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'expiry');
});
app.get([`${BASE}/notifications`, `${BASE}/shortages`, '/notifications', '/shortages'], (req, res) => {
  if (!req.session?.user_id) return res.redirect(`${BASE}/login`);
  return renderPage(req, res, 'notifications', { pageTitle: 'النواقص' });
});
app.get(`${BASE}/warehouse`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'warehouse');
});
app.get(`${BASE}/product-movements`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'product_movements');
});
app.get(`${BASE}/top-selling`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'top_selling');
});
app.get(`${BASE}/admin/price-tracker`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'price_tracker');
});
app.get([`${BASE}/push-notifications`, `${BASE}/admin/push-notifications`], (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'push_notifications', { pageTitle: 'إشعارات الويب الذكية' });
});
app.get(`${BASE}/admin/users`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'admin_users');
});
app.get(`${BASE}/admin/attendance`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'attendance');
});
app.get(`${BASE}/sync`, async (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/`);
  const settings = await getSettings().catch(() => ({}));
  const viewData = {
    base: BASE,
    reqPath: req.path,
    currentUser: req.session?.user_id ? { id: req.session.user_id, username: req.session.username } : null,
    isMgr: true,
    canEditPrices: hasPerm(req, 'edit_prices'),
    canReturn: hasPerm(req, 'process_returns'),
    userPerms: req.session?.permissions || {},
    settings,
  };
  res.render('sync', viewData, (err, html) => {
    if (err) return res.status(500).send(String(err));
    const cleanupBtn = `<div id=\"pos-cleanup-bar\" style=\"position:fixed;bottom:24px;left:24px;z-index:9999;direction:rtl;\">
  <button onclick=\"posCleanupCats()\" id=\"pos-cleanup-btn\" style=\"background:#1a56db;color:#fff;border:none;border-radius:12px;padding:12px 22px;font-size:14px;font-family:inherit;cursor:pointer;box-shadow:0 4px 16px rgba(26,86,219,.35);\">
    🧹 تنظيف Categories المكررة
  </button>
  <div id=\"pos-cleanup-res\" style=\"margin-top:8px;padding:10px 14px;border-radius:10px;font-size:13px;font-weight:600;display:none;\"></div>
</div>
<script>
async function posCleanupCats(){
  const btn=document.getElementById('pos-cleanup-btn'),r=document.getElementById('pos-cleanup-res');
  btn.disabled=true; btn.textContent='⏳ جاري التنظيف...'; r.style.display='none';
  try{
    const resp=await fetch('${BASE}/api/sync/cleanup-website-categories',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'}});
    const d=await resp.json();
    r.style.display='block';
    if(resp.ok&&d.ok){
      r.style.background='#ecfdf5'; r.style.color='#065f46'; r.style.border='1px solid #6ee7b7';
      r.textContent=d.removed===0?'✅ مفيش categories مكررة!':'✅ تم حذف '+d.removed+' category مكررة!';
    }else{
      r.style.background='#fef2f2'; r.style.color='#991b1b'; r.style.border='1px solid #fca5a5';
      r.textContent='❌ '+(d.error||'خطأ غير متوقع');
    }
  }catch(e){ r.style.display='block'; r.textContent='❌ تعذّر الاتصال'; }
  finally{ btn.disabled=false; btn.textContent='🧹 تنظيف Categories المكررة'; }
}
</script>`;
    // inject before </body> or </html> or at the end
    if (html.includes('</body>')) {
      html = html.replace('</body>', cleanupBtn + '\n</body>');
    } else if (html.includes('</html>')) {
      html = html.replace('</html>', cleanupBtn + '\n</html>');
    } else {
      html = html + cleanupBtn;
    }
    res.send(html);
  });
});
app.get(`${BASE}/suppliers`, (req, res) => {
  if (!req.session?.user_id) return res.redirect(`${BASE}/login`);
  return renderPage(req, res, 'suppliers');
});
app.get(`${BASE}/cash-register`, (req, res) => { if (!req.session?.user_id) return res.redirect(`${BASE}/login`); return renderPage(req, res, 'cash_register'); });

app.get(`${BASE}/invoice/:sale_id`, async (req, res) => {
  try {
    const sid = parseInt(req.params.sale_id, 10);
    const { rows: [sale] } = await posDb.query(
      `SELECT s.*, 
              COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), woa.customer_name) AS customer_name,
              COALESCE(NULLIF(c.phone,''), woa.customer_phone) AS customer_phone,
              COALESCE(NULLIF(c.address,''), woa.customer_address) AS customer_address,
              woa.customer_city,
              COALESCE(NULLIF(s.delivery_amount, 0), woa.delivery_amount, 0) AS delivery_amount,
              COALESCE(NULLIF(s.discount_amount, 0), woa.discount_amount, 0) AS discount_amount,
              woa.promo_code,
              u.username AS cashier_name,
              cr.name AS courier_name,
              cr.phone AS courier_phone
       FROM sales s
       LEFT JOIN customers c ON s.customer_id=c.id
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       LEFT JOIN users u ON u.id=s.cashier_id
       LEFT JOIN couriers cr ON cr.id=s.courier_id
       WHERE s.id=$1`, [sid]
    );
    if (!sale) return res.status(404).send('الفاتورة غير موجودة');
    // Fetch items with returned quantities per item
    const { rows: items } = await posDb.query(`
      SELECT si.*,
        COALESCE(ri_sum.returned_qty, 0) AS returned_qty,
        GREATEST(0, si.quantity - COALESCE(ri_sum.returned_qty, 0)) AS net_qty
      FROM sale_items si
      LEFT JOIN (
        SELECT ri.sale_item_id, SUM(ri.quantity) AS returned_qty
        FROM return_items ri
        JOIN returns r ON r.id = ri.return_id
        WHERE r.sale_id = $1
        GROUP BY ri.sale_item_id
      ) ri_sum ON ri_sum.sale_item_id = si.id
      WHERE si.sale_id = $1
      ORDER BY si.id ASC
    `, [sid]);
    // Total returned amount for this sale
    const { rows: [retRow] } = await posDb.query(
      `SELECT COALESCE(SUM(total_refund),0) AS total_returned FROM returns WHERE sale_id=$1`, [sid]
    );
    const totalReturned = Math.round(parseFloat(retRow.total_returned || 0) * 100) / 100;
    const netTotal = Math.max(0, Math.round((parseFloat(sale.total_amount || 0) - totalReturned) * 100) / 100);
    
    // Auto-detect delivery fee if missing on online orders
    const itemsTotal = items.reduce((s, i) => s + (parseFloat(i.unit_price || 0) * parseInt(i.net_qty != null ? i.net_qty : (i.quantity || 0))), 0);
    if ((!sale.delivery_amount || parseFloat(sale.delivery_amount) === 0) && (sale.source === 'online' || sale.dentrust_order_id) && netTotal > itemsTotal) {
      sale.delivery_amount = Math.max(0, Math.round((netTotal + parseFloat(sale.discount_amount || 0) - itemsTotal) * 100) / 100);
    }

    let customer = null;
    if (sale.customer_name || sale.customer_phone || sale.customer_address || sale.customer_city) {
      let fullAddr = (sale.customer_address || '').trim();
      if (sale.customer_city && !fullAddr.includes(sale.customer_city)) {
        fullAddr = (sale.customer_city + (fullAddr ? ' - ' + fullAddr : '')).trim();
      }
      customer = {
        name: sale.customer_name || 'عميل',
        phone: sale.customer_phone || '',
        address: fullAddr,
        city: sale.customer_city || '',
      };
    }

    let previousBalance = 0;
    if (['credit','split'].includes(sale.payment_method) && sale.customer_id) {
      // previousBalance = current debt minus this sale's remaining unpaid credit portion (after upfront, payments & returns)
      const { rows: [pb] } = await posDb.query('SELECT total_debt FROM customers WHERE id=$1', [sale.customer_id]);
      let saleDebtPortion = Math.max(0, netTotal - parseFloat(sale.amount_received || 0) - parseFloat(sale.paid_amount || 0));
      if (sale.payment_method === 'split') {
        try {
          const spCredit = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0);
          saleDebtPortion = Math.max(0, spCredit - parseFloat(sale.paid_amount || 0));
        } catch (_) {}
      }
      previousBalance = pb ? Math.max(0, parseFloat(pb.total_debt || 0) - saleDebtPortion) : 0;
    }
    let qrDataUrl = null;
    let claimUrl = null;
    let isSplitWithCredit = false;
    if (sale.payment_method === 'split') {
      try {
        isSplitWithCredit = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0) > 0;
      } catch (_) {}
    }
    const isOnlineSale = (sale.source === 'online' || sale.source === 'website' || !!sale.dentrust_order_id);
    const isEligibleForQr = !isOnlineSale
      && sale.payment_method !== 'credit'
      && !isSplitWithCredit
      && parseInt(sale.points_earned || 0, 10) > 0
      && netTotal > 0;

    if (isEligibleForQr && !sale.points_claimed) {
      if (!sale.qr_claim_token) {
        sale.qr_claim_token = uuidv4().replace(/-/g, '');
        await posDb.query(
          `UPDATE sales SET qr_claim_token=$1, points_expires_at=COALESCE(points_expires_at, NOW() + INTERVAL '30 days') WHERE id=$2`,
          [sale.qr_claim_token, sid]
        ).catch(() => {});
      }
      if (sale.qr_claim_token) {
        claimUrl = `https://dentrust.site/claim-points?token=${encodeURIComponent(sale.qr_claim_token)}`;
        try {
          const qrPng = await bwip.toBuffer({
            bcid: 'qrcode',
            text: claimUrl,
            scale: 4,
            paddingwidth: 2,
            paddingheight: 2,
          });
          qrDataUrl = `data:image/png;base64,${qrPng.toString('base64')}`;
        } catch (qrErr) {
          console.error('[Invoice QR render error]:', qrErr.message);
        }
      }
    }

    const st = await getSettings();
    res.render('invoice', { sale, items, customer, previousBalance, totalReturned, netTotal, st, base: BASE,
      qrDataUrl, claimUrl,
      canEditPrices: hasPerm(req, 'edit_prices'), isMgr: isMgr(req), isStaff: !!req.session?.user_id, cashierName: sale.cashier_name || req.session?.username || null });
  } catch (err) {
    console.error(err);
    res.status(500).send('خطأ داخلي');
  }
});

// Route to print/view invoice by website order number
app.get(`${BASE}/invoice/order/:order_id`, async (req, res) => {
  try {
    const orderId = String(req.params.order_id).trim();
    // 1. Check if linked sale exists
    const { rows: sales } = await posDb.query(
      `SELECT id FROM sales WHERE dentrust_order_id::text = $1 ORDER BY id DESC LIMIT 1`,
      [orderId]
    );
    if (sales.length > 0) {
      return res.redirect(`${BASE}/invoice/${sales[0].id}`);
    }
    // 2. If not yet in sales, render from website_order_alerts + items
    const { rows: [alert] } = await posDb.query(
      `SELECT * FROM website_order_alerts WHERE dentrust_order_id::text = $1 ORDER BY id DESC LIMIT 1`,
      [orderId]
    );
    if (!alert) return res.status(404).send('الطلب غير موجود');
    
    let items = [];
    try {
      const dtClient = await dentrustDb.connect();
      try {
        const { rows } = await dtClient.query(
          `SELECT oi.product_name, oi.quantity, oi.unit_price, oi.selected_option, oi.total_price
           FROM order_items oi WHERE oi.order_id=$1`, [parseInt(orderId, 10)]
        );
        items = rows.map(r => ({ ...r, net_qty: r.quantity }));
      } finally { dtClient.release(); }
    } catch (_) {}
    
    if (!items.length) {
      (alert.items_summary || '').split(/[،,]/).forEach(part => {
        const m = part.trim().match(/^(.+?)\s+[xX×](\d+)\s*$/);
        if (m) items.push({ product_name: m[1].trim(), quantity: parseInt(m[2], 10), net_qty: parseInt(m[2], 10), unit_price: 0 });
      });
    }

    const isAlertPickup = alert.customer_address && (alert.customer_address.includes('استلام من مقر الشركة') || alert.customer_address.includes('الفرع الرئيسي'));
    const sale = {
      id: alert.dentrust_order_id || alert.id,
      date: alert.created_at ? new Date(alert.created_at).toISOString() : new Date().toISOString(),
      payment_method: isAlertPickup ? 'pickup' : (alert.payment_method || 'cash'),
      delivery_type: isAlertPickup ? 'pickup' : 'delivery',
      source: 'online',
      dentrust_order_id: alert.dentrust_order_id,
      total_amount: parseFloat(alert.total_amount || 0),
      discount_amount: parseFloat(alert.discount_amount || 0),
      delivery_amount: isAlertPickup ? 0 : parseFloat(alert.delivery_amount || 0),
      promo_code: alert.promo_code || null,
      customer_name: alert.customer_name || '',
    };

    let fullAddr = (alert.customer_address || '').trim();
    if (alert.customer_city && !fullAddr.includes(alert.customer_city)) {
      fullAddr = (alert.customer_city + (fullAddr ? ' - ' + fullAddr : '')).trim();
    }
    const customer = {
      name: alert.customer_name || 'عميل',
      phone: alert.customer_phone || '',
      address: fullAddr,
      city: alert.customer_city || '',
    };

    const totalReturned = 0;
    const netTotal = parseFloat(sale.total_amount || 0);
    const previousBalance = 0;
    const st = await getSettings();

    res.render('invoice', {
      sale, items, customer, previousBalance, totalReturned, netTotal, st, base: BASE,
      canEditPrices: false, isMgr: isMgr(req), isStaff: !!req.session?.user_id, cashierName: 'طلب أونلاين'
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('خطأ داخلي');
  }
});

// Route to print/view invoice by website_order_alerts id
app.get(`${BASE}/invoice/alert/:alert_id`, async (req, res) => {
  try {
    const aid = parseInt(req.params.alert_id, 10);
    const { rows: [alert] } = await posDb.query(
      `SELECT * FROM website_order_alerts WHERE id = $1`, [aid]
    );
    if (!alert) return res.status(404).send('الطلب غير موجود');
    if (alert.dentrust_order_id) {
      return res.redirect(`${BASE}/invoice/order/${alert.dentrust_order_id}`);
    }
    return res.redirect(`${BASE}/invoice/order/${alert.id}`);
  } catch (err) {
    console.error(err);
    res.status(500).send('خطأ داخلي');
  }
});

// ── Auth ─────────────────────────────────────────────────────────────────────

app.get(`${BASE}/login`, (req, res) => {
  if (req.session?.user_id) return res.redirect(`${BASE}/`);
  res.render('login', { base: BASE, error: null });
});

app.post(`${BASE}/login`, async (req, res) => {
  const wantsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));
  const fail = (msg, status = 401) => wantsJson ? res.status(status).json({ ok: false, error: msg }) : res.render('login', { base: BASE, error: msg });
  const { username, password } = req.body;
  if (!username || !password) return fail('يرجى إدخال اسم المستخدم وكلمة المرور', 400);
  try {
    const { rows } = await posDb.query('SELECT * FROM users WHERE username=$1 AND is_active=1', [username.trim()]);
    const user = rows[0];
    if (!user) return fail('اسم المستخدم أو كلمة المرور غير صحيحة');
    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) return fail('اسم المستخدم أو كلمة المرور غير صحيحة');
    let perms = {};
    try { perms = typeof user.permissions === 'string' ? JSON.parse(user.permissions) : (user.permissions || {}); } catch (_) {}
    if (user.role === 'manager') perms = { ...ALL_PERMS };
    const returnTo = req.session.returnTo || null;
    req.session.user_id = user.id;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.permissions = perms;
    // لازم نستنى الجلسة تتحفظ في قاعدة البيانات الأول، وبعدين نعمل redirect —
    // لو عملنا redirect على طول، الصفحة الجديدة بتفتح قبل ما الجلسة تتسجل،
    // فبتلاقي "مفيش جلسة" وبتحوّل المستخدم لصفحة تسجيل الدخول تاني.
    req.session.save(async (saveErr) => {
      if (saveErr) {
        console.error('[login] session save error:', saveErr);
        return fail('خطأ في حفظ الجلسة، حاول مرة أخرى', 500);
      }
      await posDb.query(
        'INSERT INTO user_sessions (user_id, ip_address) VALUES ($1, $2)',
        [user.id, req.ip]
      ).catch(() => {});
      if (user.role !== 'manager') {
        sendPushToManagers('🔓 دخول موظف', `${user.username} سجّل دخول للتطبيق`, `${BASE}/`, 'employee-login').catch(() => {});
      }
      const dest = returnTo || `${BASE}/`;
      if (wantsJson) return res.json({ ok: true, redirect: dest });
      res.redirect(dest);
    });
  } catch (err) {
    console.error(err);
    return fail('خطأ في الخادم', 500);
  }
});

app.get(`${BASE}/logout`, async (req, res) => {
  if (req.session?.user_id) {
    const wasManager = req.session.role === 'manager';
    const uname = req.session.username;
    await posDb.query(
      "UPDATE user_sessions SET logout_at=NOW()::text WHERE user_id=$1 AND logout_at IS NULL",
      [req.session.user_id]
    ).catch(() => {});
    if (!wasManager) {
      sendPushToManagers('🔒 خروج موظف', `${uname} سجّل خروج من التطبيق`, `${BASE}/`, 'employee-logout').catch(() => {});
    }
  }
  req.session.destroy(() => res.redirect(`${BASE}/login`));
});

// POST — بيتبعت تلقائيًا من المتصفح لما الموظف يقفل التاب أو التطبيق (حتى لو مضغطش زر خروج)
// بيقفل الجلسة فورًا من السيرفر، وبيبلّغ المدير لو اللي قفل مش مدير
app.post(`${BASE}/api/session/close`, async (req, res) => {
  try {
    if (req.session?.user_id) {
      const wasManager = req.session.role === 'manager';
      const uname = req.session.username;
      await posDb.query(
        "UPDATE user_sessions SET logout_at=NOW()::text WHERE user_id=$1 AND logout_at IS NULL",
        [req.session.user_id]
      ).catch(() => {});
      if (!wasManager) {
        sendPushToManagers('🔒 خروج موظف', `${uname} قفل التطبيق`, `${BASE}/`, 'employee-close').catch(() => {});
      }
      req.session.destroy(() => {});
    }
  } catch (_) {}
  res.status(204).end();
});

// طرد وإنهاء جميع الجلسات النشطة لجميع الأجهزة والمستخدمين فوراً (Kill All Sessions)
app.all(`${BASE}/api/session/kill-all`, async (req, res) => {
  const key = req.query.key || req.body?.key || req.headers['x-admin-key'];
  const isAuthorized = isMgr(req) || (process.env.KILL_SESSIONS_SECRET && key === process.env.KILL_SESSIONS_SECRET) || (process.env.ADMIN_KEY && key === process.env.ADMIN_KEY);
  if (!isAuthorized) {
    return res.status(403).json({ ok: false, error: 'غير مصرح لك بتنفيذ هذا الإجراء' });
  }

  // فحص وتشخيص مديونية د. سمر عمارة والفواتير الأخيرة
  if (req.query.action === 'inspect-samar' || req.body?.action === 'inspect-samar') {
    try {
      const { rows: samarCusts } = await posDb.query("SELECT id, name, phone, total_debt, customer_code FROM customers WHERE name ILIKE '%عمارة%' OR name ILIKE '%سمر%' OR id = 22");
      const cid = samarCusts.find(c => c.name.includes('عمارة'))?.id || 22;
      const { rows: [customer] } = await posDb.query("SELECT * FROM customers WHERE id = $1", [cid]);
      const { rows: sales } = await posDb.query("SELECT id, date, total_amount, amount_received, payment_method, payment_split, paid_amount, source, dentrust_order_id FROM sales WHERE customer_id = $1 ORDER BY id DESC LIMIT 25", [cid]);
      const { rows: payments } = await posDb.query("SELECT * FROM customer_payments WHERE customer_id = $1 ORDER BY id DESC LIMIT 15", [cid]);
      const { rows: recentSales } = await posDb.query("SELECT s.id, s.date, s.customer_id, COALESCE(c.name, s.customer_name) as cust_name, s.total_amount, s.payment_method, s.source, s.dentrust_order_id FROM sales s LEFT JOIN customers c ON c.id = s.customer_id ORDER BY s.id DESC LIMIT 15");
      const { rows: adsealItems } = await posDb.query(
        `SELECT si.*, s.customer_name, s.date, s.total_amount, s.discount_amount, s.delivery_amount, s.payment_method
         FROM sale_items si 
         JOIN sales s ON s.id = si.sale_id
         WHERE si.product_name ILIKE '%adseal%'
         ORDER BY si.id DESC LIMIT 10`
      );
      const { rows: adsealProducts } = await posDb.query(
        "SELECT * FROM products WHERE product_name ILIKE '%adseal%'"
      );
      const { rows: adsealBatches } = await posDb.query(
        "SELECT * FROM product_cost_batches WHERE product_id IN (SELECT id FROM products WHERE product_name ILIKE '%adseal%') ORDER BY id DESC LIMIT 10"
      ).catch(e => ({ rows: [{ error: e.message }] }));
      return res.json({ ok: true, adsealItems, adsealProducts, adsealBatches, recentSales });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // إذا كان المطلوب تصحيح تكلفة Adseal في فاتورة 383
  if (req.query.action === 'fix-adseal-invoice' || req.body?.action === 'fix-adseal-invoice') {
    try {
      await posDb.query("UPDATE sale_items SET snapshot_purchase_price = 720 WHERE product_id = 200 AND sale_id = 383");
      await posDb.query("UPDATE product_cost_batches SET cost_price = 720 WHERE product_id = 200 AND cost_price = 825");
      return res.json({ ok: true, message: 'تم تعديل تكلفة الـ Adseal في فاتورة 383 بنجاح إلى 720 ج، ليصبح الربح +40 ج بدلاً من خسارة 65 ج' });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // إذا كان المطلوب تسوية مديونية دكتور سمر عمارة
  if (req.query.action === 'fix-samar' || req.body?.action === 'fix-samar') {
    try {
      await posDb.query("UPDATE customer_payments SET amount=30000, cash_amount=30000, note='تصحيح سداد 30,000 ج بدلا من 38,421 ج' WHERE id=102").catch(() => {});
      
      // الفواتير الجديدة (363, 365, 370) غير مدفوعة نهائياً
      await posDb.query("UPDATE sales SET paid_amount=0, credit_paid=0 WHERE id IN (363, 365, 370) AND customer_id=22");
      
      // إجمالي المديونية الحقيقية: 32,755 (رصيد سابق) + 2,375 (فاتورة 363) + 7,800 (فاتورة 365) + 40,063 (فاتورة 370) - 2,090 (مرتجع فاتورة 370) = 80,903 ج
      const finalTrueDebt = 80903;
      await posDb.query("UPDATE customers SET total_debt=$1 WHERE id=22", [finalTrueDebt]);

      // توزيع الرصيد السابق 32,755 ج على الفواتير القديمة السابقة لفاتورة 363
      const { rows: oldSales } = await posDb.query(
        "SELECT id, total_amount, amount_received, payment_method, payment_split, paid_amount FROM sales WHERE customer_id = 22 AND id < 363 ORDER BY date DESC, id DESC"
      );
      let remOldDebt = 32755;
      for (const s of oldSales) {
        let origDebt = 0;
        if (s.payment_method === 'split') {
          try { origDebt = parseFloat(JSON.parse(s.payment_split || '{}').credit || 0); } catch (_) {}
        } else if (s.payment_method === 'credit') {
          origDebt = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(s.amount_received || 0));
        }
        if (s.payment_method !== 'credit' && s.payment_method !== 'split') continue;
        if (remOldDebt > 0) {
          const debtOnThis = Math.min(origDebt, remOldDebt);
          const paidOnThis = Math.max(0, origDebt - debtOnThis);
          const isFullyPaid = (debtOnThis <= 0.001);
          await safeUpdateSaleCreditStatus(posDb, s.id, paidOnThis, isFullyPaid);
          remOldDebt -= debtOnThis;
        } else {
          await safeUpdateSaleCreditStatus(posDb, s.id, origDebt, true);
        }
      }

      return res.json({ 
        ok: true, 
        message: 'تم تصحيح وتثبيت مديونية د. سمر عمارة الحقيقية بنجاح إلى 80,903 ج (بعد خصم مرتجع 2,090 ج من فاتورة 370)', 
        total_debt: finalTrueDebt 
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  // تسوية أي عميل آخر برقم المديونية المطلوب
  if (req.query.set_debt && req.query.cid) {
    try {
      const cid = parseInt(req.query.cid, 10);
      const newDebt = parseFloat(req.query.set_debt);
      await posDb.query("UPDATE customers SET total_debt=$1 WHERE id=$2", [newDebt, cid]);
      return res.json({ ok: true, cid, total_debt: newDebt });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  try {
    const delRes = await sessionDb.query('DELETE FROM pos_data.session');
    const userRes = await posDb.query("UPDATE user_sessions SET logout_at=NOW()::text WHERE logout_at IS NULL").catch(() => ({ rowCount: 0 }));
    console.log(`[SECURITY] Killed all sessions: deleted ${delRes.rowCount} rows from pos_data.session`);
    return res.json({
      ok: true,
      message: 'تم إنهاء وطرد جميع الجلسات والأجهزة بنجاح',
      deleted_sessions_count: delRes.rowCount,
      closed_user_sessions: userRes.rowCount
    });
  } catch (err) {
    console.error('[SECURITY] kill-all error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// كان هنا سيرفر بيرجّع ملف Service Worker فاضي (بدون أي محتوى حقيقي) من مسار الجذر،
// في حين إن الـ Service Worker الحقيقي (اللي فيه كاش وإشعارات) متسجّل من مسار
// /static/sw.js في footer.ejs بـ scope='/'. الملفات الثابتة (static) متسجّلة
// بحد أقصى نطاق (scope) هو المجلد بتاعها ('/static/')، فمحاولة تسجيله بنطاق '/'
// كانت بترفض من المتصفح (SecurityError). الحل: نخدم نفس ملف sw.js الحقيقي من مسار
// الجذر مع الهيدر الصحيح، ونغيّر مسار التسجيل في footer.ejs يشاور على هنا.
app.get(`${BASE}/sw.js`, (req, res) => {
  res.setHeader('Service-Worker-Allowed', BASE || '/');
  res.sendFile(path.join(__dirname, 'static', 'sw.js'));
});

// ── API: Me / Password ───────────────────────────────────────────────────────

app.post(`${BASE}/api/users/me/password`, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: 'الحقول مطلوبة' });
  if (new_password.length < 4) return res.status(400).json({ error: 'كلمة المرور الجديدة قصيرة جداً' });
  try {
    const { rows } = await posDb.query('SELECT * FROM users WHERE id=$1', [req.session.user_id]);
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
    const ok = await verifyPassword(current_password, user.password_hash);
    if (!ok) return res.status(400).json({ error: 'كلمة المرور الحالية غير صحيحة' });
    const hash = await hashPassword(new_password);
    await posDb.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, user.id]);
    res.json({ ok: true });
  } catch (err) { console.error(err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Users ───────────────────────────────────────────────────────────────

app.get(`${BASE}/api/users`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    const { rows } = await posDb.query('SELECT id, username, role, permissions, is_active, created_at FROM users ORDER BY id');
    res.json(rows.map(u => ({ ...u, permissions: typeof u.permissions === 'string' ? JSON.parse(u.permissions || '{}') : u.permissions })));
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/users`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const d = req.body;
  try {
    const hash = await hashPassword(d.password || '1234');
    const role = d.role || 'employee';
    const perms = role === 'manager' ? { ...ALL_PERMS } : (d.permissions || { ...EMPLOYEE_DEFAULT_PERMS });
    await posDb.query(
      'INSERT INTO users (username, password_hash, role, permissions) VALUES ($1,$2,$3,$4)',
      [d.username, hash, role, JSON.stringify(perms)]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'اسم المستخدم مسجل مسبقاً' });
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

app.put(`${BASE}/api/users/:uid`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const uid = parseInt(req.params.uid, 10);
  const d = req.body;
  try {
    if (d.password) {
      const hash = await hashPassword(d.password);
      await posDb.query('UPDATE users SET password_hash=$1 WHERE id=$2', [hash, uid]);
    }
    if (d.role !== undefined) await posDb.query('UPDATE users SET role=$1 WHERE id=$2', [d.role, uid]);
    if (d.permissions !== undefined) await posDb.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify(d.permissions), uid]);
    if (d.is_active !== undefined) await posDb.query('UPDATE users SET is_active=$1 WHERE id=$2', [d.is_active ? 1 : 0, uid]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Attendance ──────────────────────────────────────────────────────────

app.get(`${BASE}/api/attendance`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    // Support both param names: date_from/date_to (legacy) and from/to (UI sends these)
    const user_id  = req.query.user_id;
    const date_from = req.query.date_from || req.query.from;
    const date_to   = req.query.date_to   || req.query.to;
    let sql = `SELECT us.*, u.username FROM user_sessions us JOIN users u ON u.id=us.user_id WHERE 1=1`;
    const params = [];
    if (user_id) { params.push(user_id); sql += ` AND us.user_id=$${params.length}`; }
    if (date_from) { params.push(date_from); sql += ` AND us.login_at::date >= $${params.length}::date`; }
    if (date_to) { params.push(date_to); sql += ` AND us.login_at::date <= $${params.length}::date`; }
    sql += ' ORDER BY us.login_at DESC LIMIT 500';
    const { rows } = await posDb.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Upload Image ─────────────────────────────────────────────────────────

app.post(`${BASE}/api/upload-image`, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'نوع الملف غير مدعوم أو لم يتم إرسال ملف' });
  // Upload directly to Supabase Storage if key is available — only the URL is stored in DB
  if (SUPABASE_SERVICE_KEY) {
    try {
      let uploadBuf = req.file.buffer;
      let uploadMime = req.file.mimetype;
      let ext = req.file.mimetype.split('/')[1]?.replace('jpeg','jpg') || 'jpg';

      // Automatic WebP conversion and resizing for lightning-fast loads
      try {
        const sharp = require('sharp');
        uploadBuf = await sharp(req.file.buffer)
          .resize({ width: 700, height: 700, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
          .toBuffer();
        uploadMime = 'image/webp';
        ext = 'webp';
      } catch (sharpErr) {
        console.warn('[Upload Image] sharp optimization skipped, using original:', sharpErr.message);
      }

      const filename = `uploads/${uuidv4()}.${ext}`;
      const uploadUrl = `${SUPABASE_BASE}/storage/v1/object/products/${filename}`;
      const resp = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': uploadMime,
          'x-upsert': 'true',
        },
        body: uploadBuf,
      });
      if (resp.ok) {
        const publicUrl = `${SUPABASE_BASE}/storage/v1/object/public/products/${filename}`;
        return res.json({ ok: true, url: publicUrl });
      }
    } catch (_) {}
  }
  // No Supabase key → refuse (no base64 fallback)
  res.status(500).json({ ok: false, error: 'رفع الصور غير متاح — تحقق من إعداد Supabase' });
});

// ── API: Products ─────────────────────────────────────────────────────────────

app.get(`${BASE}/api/stock-snapshot`, async (req, res) => {
  try {
    const { rows } = await posDb.query('SELECT id, quantity FROM products');
    res.json(rows);
  } catch(err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/products/generate-barcode`, async (req, res) => {
  try {
    const { randomInt } = require('crypto');
    for (let i = 0; i < 50; i++) {
      const code = String(randomInt(10000, 99999));
      const { rows } = await posDb.query(
        'SELECT barcode FROM products WHERE barcode=$1 UNION SELECT barcode FROM warehouse_items WHERE barcode=$1',
        [code]
      ).catch(async () => {
        return posDb.query('SELECT barcode FROM products WHERE barcode=$1', [code]);
      });
      if (!rows.length) return res.json({ barcode: code });
    }
    res.json({ barcode: String(randomInt(100000, 999999)) });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/products/categories`, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      `SELECT DISTINCT category FROM products WHERE category IS NOT NULL AND TRIM(category) != ''
       UNION
       SELECT DISTINCT category FROM warehouse_items WHERE category IS NOT NULL AND TRIM(category) != ''
       ORDER BY category`
    ).catch(async () => {
      return posDb.query("SELECT DISTINCT category FROM products WHERE category IS NOT NULL AND category != '' ORDER BY category");
    });
    res.json(rows.map(r => r.category).filter(Boolean));
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/products/categories/:name`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    const name = decodeURIComponent(req.params.name).trim();
    await posDb.query(
      "UPDATE products SET category=NULL WHERE LOWER(TRIM(category))=LOWER($1)",
      [name]
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Brands per Category + Automatic Category Deduplication & Typo Cleanup ──
async function ensureBrandsAndCleanCategories() {
  try {
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS product_brands (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(name, category)
      )
    `);
    await posDb.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS brand_name TEXT`).catch(() => {});
    await dentrustDb.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS brand_name TEXT`).catch(() => {});

    // 1. Fix known category typos & trim whitespace in POS products
    const typoFixes = [
      ['Scurbs', 'Scrubs'],
      ['scurbs', 'Scrubs'],
      ['Dentist coat', 'Lab Coat'],
      ['dentist coat', 'Lab Coat'],
      ['over head', 'Overhead'],
      ['Over head', 'Overhead'],
      ['Over Head', 'Overhead'],
      ['overhead', 'Overhead'],
      ['general', 'General'],
    ];
    for (const [bad, good] of typoFixes) {
      await posDb.query(`UPDATE products SET category=$1 WHERE LOWER(TRIM(category))=LOWER($2)`, [good, bad]).catch(() => {});
      await posDb.query(`UPDATE warehouse_items SET category=$1 WHERE LOWER(TRIM(category))=LOWER($2)`, [good, bad]).catch(() => {});
    }
    await posDb.query(`UPDATE products SET category=TRIM(category) WHERE category IS NOT NULL AND category != TRIM(category)`).catch(() => {});

    // 2. Fix typos & merge duplicate categories in Website Supabase DB (dentrustDb)
    try {
      for (const [bad, good] of typoFixes) {
        await dentrustDb.query(`UPDATE categories SET name=$1 WHERE LOWER(TRIM(name))=LOWER($2)`, [good, bad]).catch(() => {});
      }
      await dentrustDb.query(`UPDATE categories SET name=TRIM(name) WHERE name IS NOT NULL AND name != TRIM(name)`).catch(() => {});

      const { rows: cats } = await dentrustDb.query(`SELECT id, name FROM categories ORDER BY id ASC`);
      const canonicalByLower = new Map();
      for (const c of cats) {
        const key = String(c.name || '').trim().toLowerCase();
        if (!key) continue;
        if (!canonicalByLower.has(key)) {
          canonicalByLower.set(key, c.id);
        } else {
          const keepId = canonicalByLower.get(key);
          await dentrustDb.query(`UPDATE products SET category_id=$1 WHERE category_id=$2`, [keepId, c.id]).catch(() => {});
          await dentrustDb.query(`DELETE FROM categories WHERE id=$1`, [c.id]).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('[Category Cleanup webDb warning]:', e.message);
    }
  } catch (err) {
    console.warn('[ensureBrandsAndCleanCategories warning]:', err.message);
  }
}
setTimeout(() => { void ensureBrandsAndCleanCategories(); }, 5000);

app.get([`${BASE}/api/brands`, '/api/brands'], async (req, res) => {
  try {
    const category = String(req.query.category || '').trim();
    const { rows } = category
      ? await posDb.query(
          `SELECT id, name, category FROM product_brands WHERE LOWER(TRIM(category))=LOWER($1) OR category='' ORDER BY name ASC`,
          [category]
        )
      : await posDb.query(`SELECT id, name, category FROM product_brands ORDER BY category ASC, name ASC`);
    res.json({ ok: true, brands: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر تحميل الماركات' });
  }
});

app.post(`${BASE}/api/brands`, async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  try {
    const name = String(req.body?.name || '').trim();
    const category = String(req.body?.category || '').trim();
    if (!name) return res.status(400).json({ error: 'اسم الماركة مطلوب' });
    const { rows } = await posDb.query(
      `INSERT INTO product_brands (name, category) VALUES ($1, $2)
       ON CONFLICT (name, category) DO UPDATE SET name=EXCLUDED.name
       RETURNING id, name, category`,
      [name, category]
    );
    res.json({ ok: true, brand: rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حفظ الماركة' });
  }
});

app.delete(`${BASE}/api/brands/:id`, async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  try {
    const id = parseInt(req.params.id, 10);
    await posDb.query(`DELETE FROM product_brands WHERE id=$1`, [id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'تعذر حذف الماركة' });
  }
});

function parseCbvSafe(cbv) {
  if (!cbv) return null;
  try {
    const parsed = typeof cbv === 'string' ? JSON.parse(cbv) : cbv;
    return (parsed && typeof parsed === 'object') ? JSON.parse(JSON.stringify(parsed)) : null;
  } catch (_) { return null; }
}

function flattenCbvOptions(cbvRaw) {
  const cbv = parseCbvSafe(cbvRaw);
  if (!cbv) return [];
  const list = [];
  for (const [k, val] of Object.entries(cbv)) {
    if (val && typeof val === 'object' && !('stock' in val) && !('checked' in val) && !('min_stock' in val) && !('cost_price' in val)) {
      for (const [subK, subV] of Object.entries(val)) {
        if (!subV || typeof subV !== 'object') continue;
        list.push({
          key: subK,
          groupName: k,
          rawKey: subK,
          normKey: String(subK).trim().toLowerCase(),
          stock: subV.stock != null ? Math.max(0, parseInt(subV.stock || 0, 10)) : 0,
          min_stock: subV.min_stock != null ? Math.max(0, parseInt(subV.min_stock || 0, 10)) : 0,
          cost_price: subV.cost_price != null ? parseFloat(subV.cost_price || 0) : null,
          sale_price: subV.sale_price != null ? parseFloat(subV.sale_price || 0) : null,
          wholesale_price: (subV.wholesale_price != null && parseFloat(subV.wholesale_price) > 0) ? parseFloat(subV.wholesale_price) : null,
          exclude_from_bulk: !!subV.exclude_from_bulk,
          disabled: !!subV.disabled,
        });
      }
    } else if (val && typeof val === 'object') {
      const sep = k.indexOf('::');
      const grp = sep !== -1 ? k.slice(0, sep) : 'عام';
      const rawK = sep !== -1 ? k.slice(sep + 2) : k;
      list.push({
        key: k,
        groupName: grp,
        rawKey: rawK,
        normKey: String(rawK).trim().toLowerCase(),
        stock: val.stock != null ? Math.max(0, parseInt(val.stock || 0, 10)) : 0,
        min_stock: val.min_stock != null ? Math.max(0, parseInt(val.min_stock || 0, 10)) : 0,
        cost_price: val.cost_price != null ? parseFloat(val.cost_price || 0) : null,
        sale_price: val.sale_price != null ? parseFloat(val.sale_price || 0) : null,
        wholesale_price: (val.wholesale_price != null && parseFloat(val.wholesale_price) > 0) ? parseFloat(val.wholesale_price) : null,
        exclude_from_bulk: !!val.exclude_from_bulk,
        disabled: !!val.disabled,
      });
    }
  }
  return list;
}

function extractCbvMetaMap(cbvRaw) {
  const map = {};
  for (const opt of flattenCbvOptions(cbvRaw)) {
    const existing = map[opt.normKey] || {};
    map[opt.normKey] = {
      groupName: opt.groupName || existing.groupName || 'عام',
      rawKey: opt.rawKey || existing.rawKey,
      min_stock: opt.min_stock > 0 ? opt.min_stock : (existing.min_stock || 0),
      cost_price: opt.cost_price != null && opt.cost_price > 0 ? opt.cost_price : (existing.cost_price || null),
      sale_price: opt.sale_price != null && opt.sale_price > 0 ? opt.sale_price : (existing.sale_price || null),
      wholesale_price: opt.wholesale_price != null && opt.wholesale_price > 0 ? opt.wholesale_price : (existing.wholesale_price || null),
      exclude_from_bulk: !!(opt.exclude_from_bulk || existing.exclude_from_bulk),
    };
  }
  return map;
}

function applyMetaToCbv(cbvRaw, metaMap = {}, overwriteMin = false) {
  const cbv = parseCbvSafe(cbvRaw);
  if (!cbv) return null;
  for (const [k, val] of Object.entries(cbv)) {
    if (val && typeof val === 'object' && !('stock' in val) && !('checked' in val) && !('min_stock' in val) && !('cost_price' in val)) {
      for (const [subK, subV] of Object.entries(val)) {
        if (!subV || typeof subV !== 'object') continue;
        const m = metaMap[String(subK).trim().toLowerCase()];
        if (!m) continue;
        if (m.min_stock > 0 && (overwriteMin || !subV.min_stock || parseInt(subV.min_stock, 10) === 0)) subV.min_stock = m.min_stock;
        if (m.cost_price != null && m.cost_price > 0 && (!subV.cost_price || parseFloat(subV.cost_price) === 0)) subV.cost_price = m.cost_price;
        if (m.sale_price != null && m.sale_price > 0 && (!subV.sale_price || parseFloat(subV.sale_price) === 0)) subV.sale_price = m.sale_price;
        if (m.wholesale_price != null && m.wholesale_price > 0 && (!subV.wholesale_price || parseFloat(subV.wholesale_price) === 0)) subV.wholesale_price = m.wholesale_price;
        if (m.exclude_from_bulk === true && !subV.exclude_from_bulk) subV.exclude_from_bulk = true;
      }
    } else if (val && typeof val === 'object') {
      const sep = k.indexOf('::');
      const rawK = sep !== -1 ? k.slice(sep + 2) : k;
      const m = metaMap[String(rawK).trim().toLowerCase()];
      if (!m) continue;
      if (m.min_stock > 0 && (overwriteMin || !val.min_stock || parseInt(val.min_stock, 10) === 0)) val.min_stock = m.min_stock;
      if (m.cost_price != null && m.cost_price > 0 && (!val.cost_price || parseFloat(val.cost_price) === 0)) val.cost_price = m.cost_price;
      if (m.sale_price != null && m.sale_price > 0 && (!val.sale_price || parseFloat(val.sale_price) === 0)) val.sale_price = m.sale_price;
      if (m.wholesale_price != null && m.wholesale_price > 0 && (!val.wholesale_price || parseFloat(val.wholesale_price) === 0)) val.wholesale_price = m.wholesale_price;
      if (m.exclude_from_bulk === true && !val.exclude_from_bulk) val.exclude_from_bulk = true;
    }
  }
  return cbv;
}

function mergeWhBatchCbv(batches, fallbackCbvRaw) {
  const baseCbv = parseCbvSafe(fallbackCbvRaw);
  const metaMap = extractCbvMetaMap(baseCbv);
  let merged = null;
  const hasAnyBatchCbv = (batches || []).some(b => !!parseCbvSafe(b.checkbox_values));

  if (hasAnyBatchCbv) {
    for (const b of batches) {
      const bObj = parseCbvSafe(b.checkbox_values);
      if (bObj) {
        const bMeta = extractCbvMetaMap(bObj);
        for (const [nk, bm] of Object.entries(bMeta)) {
          if (!metaMap[nk] || bm.min_stock > 0) metaMap[nk] = { ...(metaMap[nk] || {}), ...bm, min_stock: bm.min_stock > 0 ? bm.min_stock : (metaMap[nk]?.min_stock || 0) };
        }
        if (!merged) {
          merged = bObj;
        } else {
          for (const [k, v] of Object.entries(bObj)) {
            if (v && typeof v === 'object' && !('stock' in v) && !('checked' in v) && !('min_stock' in v) && !('cost_price' in v)) {
              if (!merged[k] || typeof merged[k] !== 'object') merged[k] = {};
              for (const [subK, subV] of Object.entries(v)) {
                if (!subV || typeof subV !== 'object') continue;
                if (!merged[k][subK]) merged[k][subK] = { ...subV, stock: 0 };
                merged[k][subK].stock = Math.max(0, parseInt(merged[k][subK].stock || 0, 10)) + Math.max(0, parseInt(subV.stock || 0, 10));
                if (subV.min_stock > 0) merged[k][subK].min_stock = parseInt(subV.min_stock, 10);
                if (subV.wholesale_price > 0) merged[k][subK].wholesale_price = parseFloat(subV.wholesale_price);
                if (subV.exclude_from_bulk) merged[k][subK].exclude_from_bulk = true;
              }
            } else if (v && typeof v === 'object') {
              if (!merged[k]) merged[k] = { ...v, stock: 0 };
              merged[k].stock = Math.max(0, parseInt(merged[k].stock || 0, 10)) + Math.max(0, parseInt(v.stock || 0, 10));
              if (v.min_stock > 0) merged[k].min_stock = parseInt(v.min_stock, 10);
              if (v.wholesale_price > 0) merged[k].wholesale_price = parseFloat(v.wholesale_price);
              if (v.exclude_from_bulk) merged[k].exclude_from_bulk = true;
            }
          }
        }
      } else if (baseCbv) {
        const keys = Object.keys(baseCbv);
        if (keys.length > 0) {
          if (!merged) merged = JSON.parse(JSON.stringify(baseCbv));
          const fk = keys[0];
          if (merged[fk] && typeof merged[fk] === 'object' && 'stock' in merged[fk]) {
            merged[fk].stock = Math.max(0, parseInt(merged[fk].stock || 0, 10)) + Math.max(0, parseInt(b.quantity || 0, 10));
          }
        }
      }
    }
    return applyMetaToCbv(merged, metaMap, false);
  }
  return baseCbv;
}

async function handleGetShortages(req, res) {
  try {
    const [prodRes, whRes, whBatchAllRes, prodBatchRes] = await Promise.all([
      posDb.query(`
        SELECT id, barcode, product_name, quantity, COALESCE(min_stock, 0) AS min_stock,
               COALESCE(category, 'عام') AS category, purchase_price, sale_price,
               expiry_date, checkbox_values, variants
        FROM products
        ORDER BY product_name ASC
      `),
      posDb.query('SELECT * FROM warehouse_items ORDER BY id ASC').catch(() => ({ rows: [] })),
      posDb.query('SELECT * FROM warehouse_batches ORDER BY id ASC').catch(() => ({ rows: [] })),
      posDb.query('SELECT product_id, cost_price, expiry_date FROM product_cost_batches ORDER BY id DESC').catch(() => ({ rows: [] }))
    ]);

    const products = prodRes.rows || [];
    const whItems = whRes.rows || [];
    const allWhBatches = whBatchAllRes.rows || [];
    const prodBatches = prodBatchRes.rows || [];

    const whBatchesByItem = {};
    for (const b of allWhBatches) {
      if (!whBatchesByItem[b.warehouse_item_id]) whBatchesByItem[b.warehouse_item_id] = [];
      whBatchesByItem[b.warehouse_item_id].push(b);
    }
    const latestProdBatchCost = {};
    const latestProdBatchExp = {};
    for (const pb of prodBatches) {
      if (!latestProdBatchCost[pb.product_id] && parseFloat(pb.cost_price || 0) > 0) {
        latestProdBatchCost[pb.product_id] = parseFloat(pb.cost_price);
      }
      const exp = pb.expiry_date ? String(pb.expiry_date).trim() : '';
      if (!latestProdBatchExp[pb.product_id] && exp) {
        latestProdBatchExp[pb.product_id] = exp;
      }
    }

    const whByProdId = {};
    const whByBarcode = {};
    const whByName = {};
    const matchedWhIds = new Set();

    for (const w of whItems) {
      const batchesForW = whBatchesByItem[w.id] || [];
      const activeBatches = batchesForW.filter(b => parseInt(b.quantity || 0, 10) > 0);
      w._allBatches = batchesForW;
      w._activeBatches = activeBatches;
      if (batchesForW.length > 0) {
        w._effQty = activeBatches.reduce((s, b) => s + parseInt(b.quantity || 0, 10), 0);
        const latestWithCost = [...batchesForW].reverse().find(b => parseFloat(b.cost_price || 0) > 0);
        w._effCost = latestWithCost ? parseFloat(latestWithCost.cost_price) : parseFloat(w.cost_price || 0);
        w._effCbv = activeBatches.length > 0 ? mergeWhBatchCbv(activeBatches, w.checkbox_values) : applyMetaToCbv(parseCbvSafe(w.checkbox_values), extractCbvMetaMap(w.checkbox_values), false);
      } else {
        w._effQty = Math.max(0, parseInt(w.quantity || 0, 10));
        w._effCost = parseFloat(w.cost_price || 0);
        w._effCbv = parseCbvSafe(w.checkbox_values);
      }
      if (w.product_id) whByProdId[w.product_id] = w;
      if (w.barcode && String(w.barcode).trim()) whByBarcode[String(w.barcode).trim()] = w;
      if (w.product_name) whByName[String(w.product_name).trim().toLowerCase()] = w;
    }

    const buildEntry = (p, w) => {
      if (w) matchedWhIds.add(w.id);

      const shopQty = p ? Math.max(0, parseInt(p.quantity || 0, 10)) : 0;
      const shopMin = p ? Math.max(0, parseInt(p.min_stock || 0, 10)) : 0;
      const whQty = w ? Math.max(0, parseInt(w._effQty || 0, 10)) : 0;
      const whMin = w ? Math.max(0, parseInt(w.min_stock || 0, 10)) : 0;

      // Last expiry date ONLY if present on product or batches
      const pExp = (p && p.expiry_date && String(p.expiry_date).trim()) ? String(p.expiry_date).trim() : null;
      const pbExp = p ? (latestProdBatchExp[p.id] || null) : null;
      const whBatchExp = w ? ([...(w._allBatches || [])].reverse().find(b => b.expiry_date && String(b.expiry_date).trim())?.expiry_date || null) : null;
      const wExp = (w && w.expiry_date && String(w.expiry_date).trim()) ? String(w.expiry_date).trim() : null;
      const lastExpiryDate = pExp || pbExp || whBatchExp || wExp || null;

      // Last purchase price priority: latest warehouse batch cost -> warehouse item cost -> latest shop batch cost -> product purchase_price
      const lastPurchasePrice =
        (w && parseFloat(w._effCost || 0) > 0 ? parseFloat(w._effCost) : 0) ||
        (w && parseFloat(w.cost_price || 0) > 0 ? parseFloat(w.cost_price) : 0) ||
        (p && latestProdBatchCost[p.id] ? latestProdBatchCost[p.id] : 0) ||
        (p && parseFloat(p.purchase_price || 0) > 0 ? parseFloat(p.purchase_price) : 0) || 0;

      // Per-variant analysis
      const shopOpts = p ? flattenCbvOptions(p.checkbox_values) : [];
      const whOpts = w ? flattenCbvOptions(w._effCbv) : [];
      const hasVariants = shopOpts.length > 0 || whOpts.length > 0;

      const variantsMap = new Map();
      for (const sOpt of shopOpts) {
        variantsMap.set(sOpt.normKey, {
          key: sOpt.key,
          raw_key: sOpt.rawKey,
          group_name: sOpt.groupName,
          shop_qty: sOpt.stock,
          shop_min: sOpt.min_stock,
          wh_qty: 0,
          wh_min: 0,
          cost_price: sOpt.cost_price || null,
        });
      }
      for (const wOpt of whOpts) {
        const cur = variantsMap.get(wOpt.normKey) || {
          key: wOpt.key,
          raw_key: wOpt.rawKey,
          group_name: wOpt.groupName,
          shop_qty: 0,
          shop_min: 0,
          wh_qty: 0,
          wh_min: 0,
          cost_price: null,
        };
        cur.wh_qty += wOpt.stock;
        if (wOpt.min_stock > 0) cur.wh_min = wOpt.min_stock;
        if (!cur.raw_key) cur.raw_key = wOpt.rawKey;
        if (cur.group_name === 'عام' && wOpt.groupName !== 'عام') cur.group_name = wOpt.groupName;
        if (!cur.cost_price && wOpt.cost_price) cur.cost_price = wOpt.cost_price;
        variantsMap.set(wOpt.normKey, cur);
      }

      const variantsDetail = Array.from(variantsMap.values()).map(v => {
        const effectiveMin = v.shop_min > 0 ? v.shop_min : (v.wh_min > 0 ? v.wh_min : 0);
        const isVShopShort = p ? ((v.shop_qty <= 0) || (effectiveMin > 0 && v.shop_qty <= effectiveMin)) : false;
        const isVWhShort = w ? ((v.wh_min > 0 && v.wh_qty <= v.wh_min) || (isVShopShort && v.wh_qty <= 0)) : false;
        return {
          ...v,
          min_stock: effectiveMin,
          is_shop_short: isVShopShort,
          is_wh_short: isVWhShort,
          is_short: isVShopShort || isVWhShort,
          can_transfer: w ? (v.wh_qty > 0) : false,
        };
      });

      const shortVariants = variantsDetail.filter(v => v.is_short);
      const isShopShort = p
        ? (hasVariants
            ? (shortVariants.some(v => v.is_shop_short) || shopQty <= 0 || (shopMin > 0 && shopQty <= shopMin))
            : ((shopQty <= 0) || (shopMin > 0 && shopQty <= shopMin)))
        : false;
      const isWhShort = w
        ? (hasVariants
            ? (shortVariants.some(v => v.is_wh_short) || (whMin > 0 && whQty <= whMin))
            : ((whMin > 0 && whQty <= whMin) || (isShopShort && whQty <= 0)))
        : false;

      if (!isShopShort && !isWhShort) return null;

      return {
        id: p ? p.id : null,
        product_id: p ? p.id : null,
        warehouse_item_id: w ? w.id : null,
        product_name: p ? p.product_name : w.product_name,
        barcode: (p && p.barcode) || (w && w.barcode) || '',
        category: (p && p.category) || (w && w.category) || 'عام',
        quantity: shopQty,
        shop_qty: shopQty,
        min_stock: shopMin > 0 ? shopMin : whMin,
        shop_min_stock: shopMin,
        warehouse_qty: whQty,
        warehouse_min_stock: whMin,
        has_warehouse_record: !!w,
        is_shop_short: isShopShort,
        is_wh_short: isWhShort,
        needs_purchase: (!w || whQty <= 0 || (whMin > 0 && whQty <= whMin) || shortVariants.some(v => v.is_shop_short && v.wh_qty <= 0)),
        can_transfer: !!(w && whQty > 0),
        last_expiry_date: lastExpiryDate,
        last_purchase_price: lastPurchasePrice,
        sale_price: parseFloat((p && p.sale_price) || (w && w.sale_price) || 0),
        has_variants: hasVariants,
        variants_detail: variantsDetail,
        short_variants: shortVariants,
        wh_batches: (w ? w._activeBatches : []).map(b => ({
          id: b.id,
          batch_number: b.batch_number || `شحنة #${b.id}`,
          quantity: parseInt(b.quantity || 0, 10),
          cost_price: parseFloat(b.cost_price || 0),
          expiry_date: (b.expiry_date && String(b.expiry_date).trim()) ? String(b.expiry_date).trim() : null,
          notes: b.notes || '',
          checkbox_values: parseCbvSafe(b.checkbox_values)
        })),
        wh_checkbox_values: w ? w._effCbv : null,
      };
    };

    const shortages = [];
    for (const p of products) {
      const w = whByProdId[p.id]
        || (p.barcode && whByBarcode[String(p.barcode).trim()])
        || (p.product_name && whByName[String(p.product_name).trim().toLowerCase()])
        || null;
      const row = buildEntry(p, w);
      if (row) shortages.push(row);
    }

    // Also include warehouse-only items whose stock reached warehouse min_stock or 0
    for (const w of whItems) {
      if (matchedWhIds.has(w.id)) continue;
      const row = buildEntry(null, w);
      if (row) shortages.push(row);
    }

    // Priority sort: Shop 0 & no warehouse (urgent purchase) -> Shop 0 & warehouse available -> Shop low -> Warehouse low
    shortages.sort((a, b) => {
      const score = x => (x.shop_qty === 0 && !x.can_transfer ? 0 : x.shop_qty === 0 ? 1 : x.is_shop_short ? 2 : 3);
      const d = score(a) - score(b);
      return d !== 0 ? d : String(a.product_name || '').localeCompare(String(b.product_name || ''), 'ar');
    });

    res.json(shortages);
  } catch (err) {
    console.error('[GET /api/products/low-stock Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
}

app.get([`${BASE}/api/products/low-stock`, `${BASE}/api/shortages`], handleGetShortages);

app.get(`${BASE}/api/products/financial-summary`, async (req, res) => {
  try {
    const { rows: [r] } = await posDb.query(
      `WITH batch_sums AS (
         SELECT product_id, 
                SUM(remaining_quantity * cost_price) as batch_cost,
                SUM(remaining_quantity) as batch_qty
         FROM pos_data.product_cost_batches
         WHERE remaining_quantity > 0
         GROUP BY product_id
       )
       SELECT 
         COALESCE(SUM(
           CASE 
             WHEN b.product_id IS NOT NULL AND b.batch_qty > 0 
               THEN b.batch_cost + (GREATEST(0, p.quantity - b.batch_qty) * p.purchase_price)
             ELSE p.purchase_price * p.quantity 
           END
         ), 0) AS total_cost,
         COALESCE(SUM(p.sale_price * p.quantity), 0) AS total_revenue,
         COALESCE(SUM(
           (p.sale_price * p.quantity) - 
           CASE 
             WHEN b.product_id IS NOT NULL AND b.batch_qty > 0 
               THEN b.batch_cost + (GREATEST(0, p.quantity - b.batch_qty) * p.purchase_price)
             ELSE p.purchase_price * p.quantity 
           END
         ), 0) AS total_profit
       FROM products p
       LEFT JOIN batch_sums b ON b.product_id = p.id`
    );
    res.json(r);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/products/search`, async (req, res) => {
  // Note: uses PRODUCT_LIST_COLS defined above (no base64)
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    const isPosRequest = !!(req.session && (req.session.user || req.session.user_id)) || req.headers['x-pos-app'] === '1' || req.query.manage === 'true';
    const hideCond = isPosRequest ? '' : `AND (COALESCE(is_hidden_from_website, false) = false) AND (section != 'hidden' OR section IS NULL)`;

    const q = (req.query.q || '').trim();
    const cat = req.query.category;
    let sql = `SELECT ${PRODUCT_LIST_COLS} FROM products WHERE 1=1 ${hideCond}`;
    const params = [];
    if (q) { params.push(q, `%${q}%`); sql += ` AND (barcode=$${params.length-1} OR product_name ILIKE $${params.length})`; }
    if (cat) { params.push(cat); sql += ` AND category=$${params.length}`; }
    sql += ' ORDER BY product_name LIMIT 100';
    const { rows } = await posDb.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// Columns for list endpoints — excludes heavy base64 image_url, adds has_image flag
const PRODUCT_LIST_COLS = `id, barcode, product_name, quantity, purchase_price, sale_price,
  COALESCE(wholesale_min_qty, 0) AS wholesale_min_qty, wholesale_price,
  expiry_date, category, min_stock, description, variants, section, checkbox_values, gender,
  is_offer, original_price, offer_expires_at, is_best_seller,
  COALESCE(is_hidden_from_website, false) AS is_hidden_from_website,
  dentrust_id, (image_url IS NOT NULL AND (image_url LIKE 'http%' OR image_url LIKE 'data:%' OR image_url LIKE '/objects/%' OR image_url LIKE 'objects/%')) AS has_image,
  CASE
    WHEN image_url IS NOT NULL AND image_url != '' THEN 'https://dentrust.site/products_opt/' || id || '.webp'
    ELSE NULL
  END AS image_url`;

app.get(`${BASE}/api/products`, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    // POS requests have an authenticated manager/cashier session or x-pos-app header
    const isPosRequest = !!(req.session && (req.session.user || req.session.user_id)) || req.headers['x-pos-app'] === '1' || req.query.manage === 'true';

    const q = (req.query.q || '').trim();

    if (isPosRequest && req.query.for_website !== 'true') {
      // POS callers: ALWAYS return ALL products so inventory dashboard can display and manage them
      const { rows } = await posDb.query(
        q
          ? `SELECT ${PRODUCT_LIST_COLS} FROM products WHERE barcode=$1 OR product_name ILIKE $2 ORDER BY product_name`
          : `SELECT ${PRODUCT_LIST_COLS} FROM products ORDER BY product_name`,
        q ? [q, `%${q}%`] : []
      ).catch(async err => {
        console.error('[GET /api/products query error]:', err.message);
        return posDb.query(
          q
            ? `SELECT id, barcode, product_name, quantity, purchase_price, sale_price, expiry_date, category, min_stock, description, variants, section, checkbox_values, is_offer, original_price, offer_expires_at, is_best_seller, COALESCE(is_hidden_from_website, false) AS is_hidden_from_website, dentrust_id, (image_url IS NOT NULL AND (image_url LIKE 'http%' OR image_url LIKE 'data:%' OR image_url LIKE '/objects/%' OR image_url LIKE 'objects/%')) AS has_image, CASE WHEN image_url IS NOT NULL AND image_url != '' THEN 'https://dentrust.site/products_opt/' || id || '.webp' ELSE NULL END AS image_url FROM products WHERE barcode=$1 OR product_name ILIKE $2 ORDER BY product_name`
            : `SELECT id, barcode, product_name, quantity, purchase_price, sale_price, expiry_date, category, min_stock, description, variants, section, checkbox_values, is_offer, original_price, offer_expires_at, is_best_seller, COALESCE(is_hidden_from_website, false) AS is_hidden_from_website, dentrust_id, (image_url IS NOT NULL AND (image_url LIKE 'http%' OR image_url LIKE 'data:%' OR image_url LIKE '/objects/%' OR image_url LIKE 'objects/%')) AS has_image, CASE WHEN image_url IS NOT NULL AND image_url != '' THEN 'https://dentrust.site/products_opt/' || id || '.webp' ELSE NULL END AS image_url FROM products ORDER BY product_name`,
          q ? [q, `%${q}%`] : []
        ).catch(() => ({ rows: [] }));
      });
      return res.json(rows || []);
    }

    // Public website callers (dentrust.site and all customers): ALWAYS FILTER OUT HIDDEN PRODUCTS
    const hideCond = `(COALESCE(is_hidden_from_website, false) = false) AND (section != 'hidden' OR section IS NULL)`;
    const { rows } = await posDb.query(
      q
        ? `SELECT ${PRODUCT_LIST_COLS} FROM products WHERE (barcode=$1 OR product_name ILIKE $2) AND ${hideCond} ORDER BY product_name`
        : `SELECT ${PRODUCT_LIST_COLS} FROM products WHERE ${hideCond} ORDER BY product_name`,
      q ? [q, `%${q}%`] : []
    ).catch(async err => {
      console.error('[GET /api/products public query error]:', err.message);
      return posDb.query(
        q
          ? `SELECT id, barcode, product_name, quantity, purchase_price, sale_price, expiry_date, category, min_stock, description, variants, section, checkbox_values, is_offer, original_price, offer_expires_at, is_best_seller, COALESCE(is_hidden_from_website, false) AS is_hidden_from_website, dentrust_id, (image_url IS NOT NULL AND (image_url LIKE 'http%' OR image_url LIKE 'data:%' OR image_url LIKE '/objects/%' OR image_url LIKE 'objects/%')) AS has_image, CASE WHEN image_url IS NOT NULL AND image_url != '' THEN 'https://dentrust.site/products_opt/' || id || '.webp' ELSE NULL END AS image_url FROM products WHERE (barcode=$1 OR product_name ILIKE $2) AND ${hideCond} ORDER BY product_name`
          : `SELECT id, barcode, product_name, quantity, purchase_price, sale_price, expiry_date, category, min_stock, description, variants, section, checkbox_values, is_offer, original_price, offer_expires_at, is_best_seller, COALESCE(is_hidden_from_website, false) AS is_hidden_from_website, dentrust_id, (image_url IS NOT NULL AND (image_url LIKE 'http%' OR image_url LIKE 'data:%' OR image_url LIKE '/objects/%' OR image_url LIKE 'objects/%')) AS has_image, CASE WHEN image_url IS NOT NULL AND image_url != '' THEN 'https://dentrust.site/products_opt/' || id || '.webp' ELSE NULL END AS image_url FROM products WHERE ${hideCond} ORDER BY product_name`,
        q ? [q, `%${q}%`] : []
      ).catch(() => ({ rows: [] }));
    });

    return res.json(rows || []);
  } catch (err) {
    console.error('GET /api/products error:', err);
    res.json([]);
  }
});

// Serves just the image for a product (base64 → raw image response, cached)
app.get(`${BASE}/api/products/:pid/image`, async (req, res) => {
  try {
    const { rows: [p] } = await posDb.query('SELECT image_url FROM products WHERE id=$1', [req.params.pid]);
    if (!p?.image_url) return res.status(404).end();
    if (p.image_url.startsWith('http')) return res.redirect(p.image_url);
    // Convert relative Supabase storage paths to full public URLs
    if (p.image_url.startsWith('/objects/')) {
      return res.redirect('https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public' + p.image_url);
    }
    if (p.image_url.startsWith('objects/')) {
      return res.redirect('https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public/' + p.image_url);
    }
    // Parse base64 data URL: data:<mime>;base64,<data>
    const m = p.image_url.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) return res.status(404).end();
    const buf = Buffer.from(m[2], 'base64');
    res.set('Content-Type', m[1]);
    res.set('Cache-Control', 'public, max-age=86400'); // cache 24h
    res.send(buf);
  } catch (err) { res.status(500).end(); }
});

app.post(`${BASE}/api/products`, async (req, res) => {
  const d = req.body;
  try {
    const variantsJson = d.variants ? (typeof d.variants === 'string' ? d.variants : JSON.stringify(d.variants)) : null;
    const cbJson = d.checkbox_values ? (typeof d.checkbox_values === 'string' ? d.checkbox_values : JSON.stringify(d.checkbox_values)) : null;
    const mainPhoto = (d.photos && d.photos[0]) || d.image_url || null;
    const pPrice = (d.purchase_price !== undefined && d.purchase_price !== null && d.purchase_price !== '' && !isNaN(parseFloat(d.purchase_price)))
      ? parseFloat(d.purchase_price)
      : 0;
    const sPrice = (d.sale_price !== undefined && d.sale_price !== null && d.sale_price !== '' && !isNaN(parseFloat(d.sale_price)))
      ? parseFloat(d.sale_price)
      : 0;
    const qty = !isNaN(parseInt(d.quantity, 10)) ? parseInt(d.quantity, 10) : 0;
    const minStock = !isNaN(parseInt(d.min_stock, 10)) ? parseInt(d.min_stock, 10) : 0;
    const genderVal = d.gender || (d.section === 'medical' ? 'unisex' : null);
    const isHidden = d.is_hidden_from_website === true || d.is_hidden_from_website === 'true' || d.is_hidden_from_website === 1;
    const effectiveSec = isHidden ? 'hidden' : (d.section || 'dental');
    const origSec = d.section || 'dental';
    const isOffer = d.is_offer === true || d.is_offer === 'true' || d.is_offer === 1 || d.is_offer === '1';
    const origPrice = (d.original_price !== undefined && d.original_price !== null && d.original_price !== '' && !isNaN(parseFloat(d.original_price)))
      ? parseFloat(d.original_price)
      : null;
    const offerExpiresAt = (d.offer_expires_at && typeof d.offer_expires_at === 'string' && d.offer_expires_at.trim() !== '')
      ? new Date(d.offer_expires_at).toISOString()
      : null;
    const wholesaleMinQty = !isNaN(parseInt(d.wholesale_min_qty, 10)) ? Math.max(0, parseInt(d.wholesale_min_qty, 10)) : 0;
    const wholesalePrice = (d.wholesale_price !== undefined && d.wholesale_price !== null && d.wholesale_price !== '' && !isNaN(parseFloat(d.wholesale_price)) && parseFloat(d.wholesale_price) > 0)
      ? parseFloat(d.wholesale_price)
      : null;

    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC').catch(() => {});

    const prodDesc = (d.description || '').trim() || (d.product_name || '');
    let ins = null;
    try {
      const res = await posDb.query(
        `INSERT INTO products (barcode, product_name, quantity, purchase_price, sale_price, expiry_date, image_url, category, min_stock, description, variants, section, checkbox_values, gender, is_hidden_from_website, is_offer, original_price, offer_expires_at, wholesale_min_qty, wholesale_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [d.barcode || null, d.product_name, qty,
         pPrice, sPrice,
         d.expiry_date || null, mainPhoto,
         d.category || null, minStock,
         prodDesc, variantsJson, effectiveSec, cbJson, genderVal,
         isHidden,
         isOffer, origPrice, offerExpiresAt,
         wholesaleMinQty, wholesalePrice]
      );
      ins = res.rows[0];
    } catch (insertErr) {
      console.warn('[POST /api/products] View insert failed, attempting fallback directly into public.products:', insertErr.message);
      let v_cat_id = null;
      if (d.category && String(d.category).trim()) {
        const { rows: cRows } = await posDb.query('SELECT id FROM public.categories WHERE LOWER(TRIM(name))=LOWER(TRIM($1)) LIMIT 1', [String(d.category).trim()]).catch(() => ({ rows: [] }));
        if (cRows && cRows[0]) {
          v_cat_id = cRows[0].id;
        } else {
          const { rows: nRows } = await posDb.query('INSERT INTO public.categories (name, section) VALUES ($1, $2) RETURNING id', [String(d.category).trim(), effectiveSec]).catch(() => ({ rows: [] }));
          if (nRows && nRows[0]) v_cat_id = nRows[0].id;
        }
      }
      const pRes = await posDb.query(
        `INSERT INTO public.products (barcode, name, stock, purchase_price, price, expiry_date, photos, category_id, min_stock, details, variants, section, checkbox_values, gender, is_hidden_from_website, is_hidden, hidden, orig_section, is_offer, original_price, offer_expires_at, is_sold_out, wholesale_min_qty, wholesale_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`,
        [d.barcode || null, d.product_name, qty,
         pPrice, sPrice,
         d.expiry_date || null, mainPhoto ? [mainPhoto] : [],
         v_cat_id, minStock,
         prodDesc, variantsJson, effectiveSec, cbJson, genderVal,
         isHidden, isHidden, isHidden, origSec,
         isOffer, origPrice, offerExpiresAt, qty <= 0,
         wholesaleMinQty, wholesalePrice]
      );
      ins = pRes.rows[0];
    }

    if (!ins || !ins.id) {
      throw new Error('فشل إنشاء وحفظ المنتج في قاعدة البيانات');
    }

    // Explicitly ensure offer and wholesale fields in public.products
    posDb.query(
      'UPDATE public.products SET is_offer=$1, original_price=$2, offer_expires_at=$3, wholesale_min_qty=$4, wholesale_price=$5 WHERE id=$6',
      [isOffer, origPrice, offerExpiresAt, wholesaleMinQty, wholesalePrice, ins.id]
    ).catch(() => {});
    // حفظ كل الصور (حتى 5) مباشرة في public.products.photos
    if (d.photos && d.photos.length > 0) {
      posDb.query('UPDATE public.products SET photos=$1 WHERE id=$2',
        [d.photos.slice(0, 5), ins.id]).catch(() => {});
    }
    // معالجة وضغط الصورة ورفعها تلقائياً بالـ FTP لـ Hostinger
    if (mainPhoto) {
      processAndUploadProductImage(ins.id, mainPhoto, posDb, dentrustDb)
        .catch(err => console.error('[AutoUpload Product Image error]:', err.message));
    }
    // بيرفع صورة المنتج الجديد (لو موجودة) وبينشئه على الموقع تلقائيًا
    if (HAS_WEBSITE_DB) {
      syncNewProductToDentrust(ins.id, { ...d, image_url: mainPhoto, purchase_price: pPrice, sale_price: sPrice, is_hidden_from_website: isHidden, section: effectiveSec, orig_section: origSec })
        .catch(err => console.error('[sync new product]', err.message));
    }
    invalidateBotProductsCache();
    res.status(201).json({ ok: true, id: ins.id });
  } catch (err) {
    console.error('[POST /api/products]', err.message, err.stack);
    if (err.code === '23505') return res.status(400).json({ error: 'الباركود مسجل مسبقاً' });
    res.status(500).json({ error: 'خطأ داخلي: ' + (err.message || 'تعذر حفظ المنتج') });
  }
});

// رفع وتحديث صورة صنف ومعالجتها WebP ورفعها لـ Hostinger تلقائياً
app.post(`${BASE}/api/products/:pid/upload-image`, upload.single('image'), async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  if (isNaN(pid)) return res.status(400).json({ error: 'معرف المنتج غير صحيح' });
  try {
    let input = null;
    if (req.file && req.file.buffer) {
      input = req.file.buffer;
    } else if (req.body.image_url) {
      input = req.body.image_url;
    } else {
      return res.status(400).json({ error: 'لم يتم إرسال أي ملف صورة' });
    }

    const fastUrl = `https://dentrust.site/products_opt/${pid}.webp?v=${Date.now()}`;
    // Respond immediately so cashier/admin never waits on FTP upload; process & upload in background
    res.json({ ok: true, url: fastUrl, background: true });
    processAndUploadProductImage(pid, input, posDb, dentrustDb)
      .catch(err => console.error('[BG upload-image error] pid:', pid, err.message));
  } catch (err) {
    console.error('[POST /api/products/:pid/upload-image error]:', err.message);
    res.status(500).json({ error: 'خطأ أثناء رفع الصورة: ' + err.message });
  }
});

app.get(`${BASE}/api/products/:pid`, async (req, res, next) => {
  const pid = parseInt(req.params.pid, 10);
  if (isNaN(pid)) return next();
  try {
    const { rows: [p] } = await posDb.query('SELECT * FROM products WHERE id=$1', [pid]);
    if (!p) return res.status(404).json({ error: 'المنتج غير موجود' });
    // Convert relative Supabase storage paths to full public URLs
    if (p.image_url && p.image_url.startsWith('/objects/')) {
      p.image_url = 'https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public' + p.image_url;
    } else if (p.image_url && p.image_url.startsWith('objects/')) {
      p.image_url = 'https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public/' + p.image_url;
    }
    res.json(p);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── صور المنتج (حتى 5) ────────────────────────────────────────────────────────
app.get(`${BASE}/api/products/:pid/photos`, async (req, res) => {
  try {
    const { rows: [p] } = await posDb.query(
      'SELECT photos, image_url FROM public.products WHERE id=$1', [req.params.pid]
    );
    let photos = (p?.photos || []).map(url => {
      if (!url) return url;
      if (url.startsWith('/objects/')) return 'https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public' + url;
      if (url.startsWith('objects/'))  return 'https://ywfunodybcqakhweuxwn.supabase.co/storage/v1/object/public/' + url;
      return url;
    });
    if (!photos.length && p?.image_url) {
      const fallback = p.image_url.startsWith('http') ? p.image_url : `https://dentrust.site/products_opt/${req.params.pid}.webp`;
      photos = [fallback];
    } else if (!photos.length) {
      photos = [`https://dentrust.site/products_opt/${req.params.pid}.webp`];
    }
    res.json({ photos });
  } catch (err) { res.json({ photos: [] }); }
});

app.put(`${BASE}/api/products/:pid/photos`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  const photos = (req.body.photos || []).filter(Boolean).slice(0, 5);
  const primaryImg = photos[0] || '';
  try {
    await posDb.query('UPDATE public.products SET photos=$1, image_url=$2 WHERE id=$3', [photos, primaryImg, pid]);
    await posDb.query('UPDATE products SET image_url=$1 WHERE id=$2', [primaryImg, pid]).catch(() => {});
    // زامن مع الموقع لو مرتبط
    if (HAS_WEBSITE_DB) {
      posDb.query('SELECT dentrust_id FROM products WHERE id=$1', [pid])
        .then(({ rows: [r] }) => {
          if (r?.dentrust_id) {
            dentrustDb.query('UPDATE products SET photos=$1 WHERE id=$2', [JSON.stringify(photos), r.dentrust_id])
              .catch(() => dentrustDb.query('UPDATE products SET photos=$1 WHERE id=$2', [photos, r.dentrust_id]).catch(() => {}));
          }
        }).catch(() => {});
    }
    res.json({ ok: true, photos, image_url: primaryImg });
  } catch (err) {
    console.error('[PUT /api/products/:pid/photos]', err.message);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

app.put(`${BASE}/api/products/:pid`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  const d = req.body;
  try {
    await posDb.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC').catch(() => {});

    const variantsJson = d.variants ? (typeof d.variants === 'string' ? d.variants : JSON.stringify(d.variants)) : null;
    const cbJson = d.checkbox_values ? (typeof d.checkbox_values === 'string' ? d.checkbox_values : JSON.stringify(d.checkbox_values)) : null;
    const isHidden = d.is_hidden_from_website === true || d.is_hidden_from_website === 'true';
    const pPrice = (d.purchase_price !== undefined && d.purchase_price !== null && d.purchase_price !== '' && !isNaN(parseFloat(d.purchase_price)))
      ? parseFloat(d.purchase_price)
      : 0;
    const sPrice = (d.sale_price !== undefined && d.sale_price !== null && d.sale_price !== '' && !isNaN(parseFloat(d.sale_price)))
      ? parseFloat(d.sale_price)
      : 0;
    const qty = !isNaN(parseInt(d.quantity, 10)) ? parseInt(d.quantity, 10) : 0;
    const minStock = !isNaN(parseInt(d.min_stock, 10)) ? parseInt(d.min_stock, 10) : 0;

    const genderVal = d.gender || (d.section === 'medical' ? 'unisex' : null);
    const effectiveSec = isHidden ? 'hidden' : (d.section || 'dental');
    const origSec = d.section || 'dental';
    const isOffer = d.is_offer === true || d.is_offer === 'true' || d.is_offer === 1 || d.is_offer === '1';
    const origPrice = (d.original_price !== undefined && d.original_price !== null && d.original_price !== '' && !isNaN(parseFloat(d.original_price)))
      ? parseFloat(d.original_price)
      : null;
    const offerExpiresAt = (d.offer_expires_at && typeof d.offer_expires_at === 'string' && d.offer_expires_at.trim() !== '')
      ? new Date(d.offer_expires_at).toISOString()
      : null;
    const wholesaleMinQty = !isNaN(parseInt(d.wholesale_min_qty, 10)) ? Math.max(0, parseInt(d.wholesale_min_qty, 10)) : 0;
    const wholesalePrice = (d.wholesale_price !== undefined && d.wholesale_price !== null && d.wholesale_price !== '' && !isNaN(parseFloat(d.wholesale_price)) && parseFloat(d.wholesale_price) > 0)
      ? parseFloat(d.wholesale_price)
      : null;

    const params = [
      d.barcode || null,
      d.product_name || 'بدون اسم',
      qty,
      pPrice,
      sPrice,
      d.expiry_date || null,
      d.category || null,
      minStock,
      d.description || null,
      variantsJson,
      effectiveSec,
      cbJson,
      isHidden,
      genderVal,
      isOffer,
      origPrice,
      offerExpiresAt,
      pid,
      origSec,
      wholesaleMinQty,
      wholesalePrice
    ];

    const updateQuery = `UPDATE products SET barcode=$1, product_name=$2, quantity=$3,
      purchase_price=$4, sale_price=$5,
      expiry_date=$6, category=$7, min_stock=$8, description=$9, variants=$10,
      section=$11, checkbox_values=$12, is_hidden_from_website=$13, gender=$14,
      is_offer=$15, original_price=$16, offer_expires_at=$17,
      wholesale_min_qty=$19, wholesale_price=$20 WHERE id=$18`;

    try {
      await posDb.query(updateQuery, [...params.slice(0, 18), wholesaleMinQty, wholesalePrice]);
      await posDb.query(
        `UPDATE public.products SET 
          is_hidden=$1, hidden=$1, is_hidden_from_website=$1, is_active=NOT $1,
          section=$2,
          orig_section=CASE WHEN $1 THEN COALESCE(NULLIF(orig_section, 'hidden'), NULLIF(section, 'hidden'), $3) ELSE COALESCE(orig_section, $3) END,
          is_offer=$4, original_price=$5, offer_expires_at=$6,
          wholesale_min_qty=$8, wholesale_price=$9
         WHERE id=$7`,
        [isHidden, effectiveSec, origSec, isOffer, origPrice, offerExpiresAt, pid, wholesaleMinQty, wholesalePrice]
      ).catch(() => {});
    } catch (viewErr) {
      // Fallback: update on public.products directly if view trigger has issue
      await posDb.query(
        `UPDATE public.products SET barcode=$1, product_name=$2, quantity=$3,
         purchase_price=$4, price=$5,
         expiry_date=$6, category_id=$7, min_stock=$8, details=$9, variants=$10,
         section=$11, checkbox_values=$12, is_hidden_from_website=$13, gender=$14,
         is_offer=$15, original_price=$16, offer_expires_at=$17,
         wholesale_min_qty=$20, wholesale_price=$21,
         is_hidden=$13, hidden=$13, is_active=NOT $13,
         orig_section=CASE WHEN $13 THEN COALESCE(NULLIF(orig_section, 'hidden'), NULLIF(section, 'hidden'), $19) ELSE COALESCE(orig_section, $19) END
         WHERE id=$18`,
        params
      ).catch(async () => {
        await posDb.query(
          `UPDATE public.products SET barcode=$1, name=$2, stock=$3,
           purchase_price=$4, price=$5,
           expiry_date=$6, details=$7, min_stock=$8, variants=$9,
           section=$10, checkbox_values=$11, is_offer=$12, original_price=$13, offer_expires_at=$14,
           wholesale_min_qty=$16, wholesale_price=$17 WHERE id=$15`,
          [d.barcode || null, d.product_name, qty, pPrice, sPrice, d.expiry_date || null, d.description || null, minStock, variantsJson, effectiveSec, cbJson, isOffer, origPrice, offerExpiresAt, pid, wholesaleMinQty, wholesalePrice]
        );
      });
    }

    // Auto-sync product_cost_batches with current stock and variant levels
    if (qty <= 0) {
      await posDb.query('UPDATE product_cost_batches SET remaining_quantity = 0 WHERE product_id = $1', [pid]).catch(() => {});
    } else if (d.checkbox_values) {
      try {
        const cbv = typeof d.checkbox_values === 'string' ? JSON.parse(d.checkbox_values) : d.checkbox_values;
        for (const [key, val] of Object.entries(cbv)) {
          const vStock = (typeof val === 'object' && val !== null && val.stock != null) ? parseInt(val.stock, 10) : (typeof val === 'number' ? val : 0);
          const vCost = (typeof val === 'object' && val !== null && val.cost_price != null && parseFloat(val.cost_price) > 0) ? parseFloat(val.cost_price) : null;
          const shortKey = key.includes('::') ? key.split('::').pop() : key;

          if (vStock <= 0) {
            await posDb.query(
              `UPDATE product_cost_batches SET remaining_quantity = 0 WHERE product_id = $1 AND (selected_option = $2 OR selected_option = $3)`,
              [pid, key, shortKey]
            ).catch(() => {});
          } else if (vCost !== null) {
            const { rows: existB } = await posDb.query(
              `SELECT id FROM product_cost_batches WHERE product_id = $1 AND (selected_option = $2 OR selected_option = $3) AND remaining_quantity > 0 ORDER BY id DESC LIMIT 1`,
              [pid, key, shortKey]
            ).catch(() => ({ rows: [] }));

            if (existB && existB.length > 0) {
              await posDb.query('UPDATE product_cost_batches SET cost_price = $1 WHERE id = $2', [vCost, existB[0].id]).catch(() => {});
            } else {
              await posDb.query(
                `INSERT INTO product_cost_batches (product_id, selected_option, quantity, remaining_quantity, cost_price, source)
                 VALUES ($1, $2, $3, $4, $5, 'manual_variant_price')`,
                [pid, key, vStock, vStock, vCost]
              ).catch(() => {});
            }
          }
        }
      } catch (_) {}
    }

    // Run DenTrust website DB sync & FTP image optimization in background so Save responds instantly!
    syncUpdateProductToDentrust(pid, d)
      .catch(syncErr => console.error('[SYNC ERROR] syncUpdateProductToDentrust failed for pid', pid, ':', syncErr.message));

    if (d.image_url) {
      processAndUploadProductImage(pid, d.image_url, posDb, dentrustDb)
        .catch(err => console.error('[AutoUpload Product Image error]:', err.message));
    }

    invalidateBotProductsCache();
    res.json({ ok: true, is_hidden_from_website: isHidden });
  } catch (err) {
    console.error('[PRODUCT UPDATE ERROR] pid:', pid, 'error:', err.message);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

app.delete(`${BASE}/api/products/:pid`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    const { rows: [row] } = await posDb.query('SELECT dentrust_id FROM products WHERE id=$1', [pid]);
    await posDb.query('DELETE FROM products WHERE id=$1', [pid]);
    let syncError = null;
    if (row?.dentrust_id && DATABASE_URL) {
      try {
        const client = await dentrustDb.connect();
        try { await client.query('DELETE FROM products WHERE id=$1', [row.dentrust_id]); }
        finally { client.release(); }
      } catch (e) { syncError = e.message; }
    }
    invalidateBotProductsCache();
    const resp = { ok: true };
    if (syncError) resp.sync_warning = `حُذف من POS لكن فشل الحذف من DenTrust: ${syncError}`;
    res.json(resp);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/products/:pid/apply-discount`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    await posDb.query('UPDATE products SET sale_price=$1 WHERE id=$2', [parseFloat(req.body.new_price || 0), pid]);
    invalidateBotProductsCache();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// Direct server-side update via authenticated postgres connection (dentrustDb) —
// never uses the public anon REST key so anon UPDATE on public.products can be safely revoked.
const ALLOWED_PRODUCT_SYNC_COLS = new Set([
  'orig_section', 'section', 'is_hidden', 'hidden', 'is_hidden_from_website', 'is_best_seller',
]);

async function updateSupabaseProductRest(targetId, updateData) {
  try {
    const id = parseInt(targetId, 10);
    if (!id || !updateData || typeof updateData !== 'object') return;
    const entries = Object.entries(updateData).filter(([k]) => ALLOWED_PRODUCT_SYNC_COLS.has(k));
    if (!entries.length) return;
    const sets = entries.map(([k], i) => `${k} = $${i + 1}`);
    const vals = entries.map(([, v]) => v);
    vals.push(id);
    await dentrustDb.query(`UPDATE public.products SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  } catch (err) {
    console.error('[Supabase product DB update error]', err.message);
  }
}

app.post(`${BASE}/api/products/:pid/toggle-website-visibility`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await posDb.query('ALTER TABLE public.products ADD COLUMN IF NOT EXISTS orig_section TEXT').catch(() => {});
    await posDb.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});

    // Fetch product details
    let { rows: [p] } = await posDb.query('SELECT * FROM public.products WHERE id=$1', [pid]).catch(() => ({ rows: [] }));
    if (!p) {
      const resFallback = await posDb.query('SELECT * FROM products WHERE id=$1', [pid]).catch(() => ({ rows: [] }));
      p = resFallback?.rows?.[0];
    }
    if (!p) return res.status(404).json({ error: 'المنتج غير موجود' });

    const isCurrentHidden = p.is_hidden_from_website === true || p.is_hidden_from_website === 'true' || p.is_hidden_from_website === 1 || p.is_hidden === true || p.hidden === true || p.section === 'hidden';
    const newState = !isCurrentHidden;

    if (newState) {
      // HIDE PRODUCT: save original section, set section='hidden', is_hidden=true
      const origSec = (p.section && p.section !== 'hidden') ? p.section : ((p.orig_section && p.orig_section !== 'hidden') ? p.orig_section : 'dental');

      await posDb.query(
        `UPDATE public.products SET 
          orig_section = $1,
          section = 'hidden',
          is_hidden = true,
          hidden = true,
          is_hidden_from_website = true
         WHERE id = $2`,
        [origSec, pid]
      ).catch(() => {});

      await dentrustDb.query(
        `UPDATE products SET 
          orig_section = $1,
          section = 'hidden',
          is_hidden = true,
          hidden = true,
          is_hidden_from_website = true
         WHERE id = $2 OR LOWER(TRIM(name)) = LOWER(TRIM($3))`,
        [origSec, p.dentrust_id || pid, p.product_name || p.name || '']
      ).catch(() => {});

      await updateSupabaseProductRest(p.dentrust_id || pid, {
        orig_section: origSec,
        section: 'hidden',
        is_hidden: true,
        hidden: true,
        is_hidden_from_website: true
      });
    } else {
      // UNHIDE PRODUCT: restore section from orig_section, is_hidden=false
      const restoredSec = (p.orig_section && p.orig_section !== 'hidden')
        ? p.orig_section
        : ((p.section && p.section !== 'hidden') ? p.section : 'dental');

      await posDb.query(
        `UPDATE public.products SET 
          section = $1,
          orig_section = $1,
          is_hidden = false,
          hidden = false,
          is_hidden_from_website = false
         WHERE id = $2`,
        [restoredSec, pid]
      ).catch(() => {});

      await dentrustDb.query(
        `UPDATE products SET 
          section = $1,
          orig_section = $1,
          is_hidden = false,
          hidden = false,
          is_hidden_from_website = false
         WHERE id = $2 OR LOWER(TRIM(name)) = LOWER(TRIM($3))`,
        [restoredSec, p.dentrust_id || pid, p.product_name || p.name || '']
      ).catch(() => {});

      await updateSupabaseProductRest(p.dentrust_id || pid, {
        section: restoredSec,
        orig_section: restoredSec,
        is_hidden: false,
        hidden: false,
        is_hidden_from_website: false
      });
    }

    cacheDel('site_products');
    res.json({ ok: true, is_hidden_from_website: newState });
  } catch (err) {
    console.error('Toggle visibility error:', err);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

app.post(`${BASE}/api/products/:pid/toggle-recommended`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    const { rows: [prod] } = await posDb.query(
      'SELECT id, is_best_seller, dentrust_id FROM products WHERE id=$1',
      [pid]
    );
    if (!prod) return res.status(404).json({ error: 'المنتج غير موجود' });
    const nextState = !prod.is_best_seller;
    await posDb.query('UPDATE public.products SET is_best_seller=$1 WHERE id=$2', [nextState, pid]);
    if (HAS_WEBSITE_DB && prod.dentrust_id) {
      await dentrustDb.query('UPDATE products SET is_best_seller=$1 WHERE id=$2', [nextState, prod.dentrust_id]).catch(() => {});
    }
    await updateSupabaseProductRest(prod.dentrust_id || pid, { is_best_seller: nextState });
    cacheDel('site_products');
    res.json({ ok: true, is_best_seller: nextState });
  } catch (err) {
    console.error('Toggle recommended error:', err);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

app.get(`${BASE}/api/categories/images`, async (req, res) => {
  try {
    await posDb.query('ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS image_url TEXT').catch(() => {});
    const { rows } = await posDb.query('SELECT id, name, section, image_url FROM public.categories ORDER BY name ASC');
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/categories/:cid/image`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  const imageUrl = (req.body?.image_url || '').trim() || null;
  try {
    await posDb.query('ALTER TABLE public.categories ADD COLUMN IF NOT EXISTS image_url TEXT').catch(() => {});
    await posDb.query('UPDATE public.categories SET image_url=$1 WHERE id=$2', [imageUrl, cid]);
    res.json({ ok: true, id: cid, image_url: imageUrl });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

app.post(`${BASE}/api/products/:pid/toggle-offer`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    const { rows: [prod] } = await posDb.query(
      'SELECT id, is_offer, price, original_price, offer_expires_at FROM public.products WHERE id=$1',
      [pid]
    );
    if (!prod) return res.status(404).json({ error: 'المنتج غير موجود' });

    const newOfferState = !prod.is_offer;
    let origPrice = prod.original_price;
    let expiresAt = prod.offer_expires_at;

    if (newOfferState) {
      if (!origPrice || parseFloat(origPrice) <= parseFloat(prod.price)) {
        origPrice = Math.round((parseFloat(prod.price) || 0) * 1.25);
      }
      if (!expiresAt) {
        expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      }
    } else {
      if (req.body && req.body.restore_price && origPrice) {
        await posDb.query('UPDATE public.products SET price=$1 WHERE id=$2', [origPrice, pid]);
      }
      origPrice = null;
      expiresAt = null;
    }

    await posDb.query(
      `UPDATE public.products SET is_offer=$1, original_price=$2, offer_expires_at=$3 WHERE id=$4`,
      [newOfferState, origPrice, expiresAt, pid]
    );

    invalidateBotProductsCache();
    cacheDel('site_products');
    res.json({
      ok: true,
      is_offer: newOfferState,
      original_price: origPrice,
      offer_expires_at: expiresAt
    });
  } catch (err) {
    console.error('Toggle offer error:', err);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

app.post(`${BASE}/api/products/:pid/mark-damaged`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    const { rows: [prod] } = await posDb.query('SELECT * FROM products WHERE id=$1', [pid]);
    if (prod) {
      const loss = parseFloat(prod.quantity || 0) * parseFloat(prod.purchase_price || 0);
      await posDb.query('UPDATE products SET quantity=0 WHERE id=$1', [pid]);
      await posDb.query(
        "INSERT INTO expenses (title, amount, date) VALUES ($1,$2,CURRENT_DATE::text)",
        [`خسارة/تلف: ${prod.product_name}`, loss]
      );
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.put(`${BASE}/api/products/:pid/supplier`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  try {
    await posDb.query('UPDATE products SET supplier_id=$1 WHERE id=$2', [req.body.supplier_id || null, pid]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Barcode image ────────────────────────────────────────────────────────

app.get(`${BASE}/api/barcode/:text`, async (req, res) => {
  try {
    const png = await bwip.toBuffer({
      bcid: 'code128', text: req.params.text,
      scale: 3, height: 12, includetext: true, textxalign: 'center',
    });
    res.set('Content-Type', 'image/png').send(png);
  } catch (err) { res.status(400).send('Invalid barcode'); }
});

// ── API: Cash Sessions ────────────────────────────────────────────────────────

app.get(`${BASE}/api/cash-sessions`, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      'SELECT cs.*, u.username as cashier_name FROM cash_sessions cs LEFT JOIN users u ON u.id=cs.cashier_id ORDER BY cs.id DESC LIMIT 30'
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/cash-sessions`, async (req, res) => {
  const d = req.body;
  if (d.opening_balance == null || d.opening_instapay == null) {
    return res.status(400).json({ error: 'يرجى إدخال رصيد الخزينة النقدي ورصيد انستا باي' });
  }
  try {
    const { rows: [open] } = await posDb.query(
      "SELECT id FROM cash_sessions WHERE status='open' AND cashier_id=$1", [req.session.user_id]
    );
    if (open) return res.status(400).json({ error: 'يوجد جلسة مفتوحة بالفعل', session_id: open.id });
    const now = new Date().toISOString();
    const today = now.substring(0, 10);
    const { rows: [ins] } = await posDb.query(
      "INSERT INTO cash_sessions (cashier_id, date, opening_balance, opening_instapay, status, opened_at) VALUES ($1,$2,$3,$4,'open',$5) RETURNING id",
      [req.session.user_id, today, parseFloat(d.opening_balance), parseFloat(d.opening_instapay), now]
    );
    res.status(201).json({ ok: true, session_id: ins.id });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.put(`${BASE}/api/cash-sessions/:sid`, async (req, res) => {
  const sid = parseInt(req.params.sid, 10);
  const d = req.body;
  try {
    const { rows: [sess] } = await posDb.query('SELECT * FROM cash_sessions WHERE id=$1', [sid]);
    if (!sess) return res.status(404).json({ error: 'جلسة غير موجودة' });
    const closing = parseFloat(d.closing_balance || 0);
    const instapayCl = parseFloat(d.instapay_closing || 0);
    const notes = d.notes || '';
    const sessDate = sess.date || new Date().toISOString().substring(0, 10);

    const { rows: [cashRow] } = await posDb.query(
      "SELECT COALESCE(SUM(total_amount),0) as total FROM sales WHERE (payment_method='cash' OR payment_method='naqdi') AND date::date=$1::date",
      [sessDate]
    );
    let cashSales = parseFloat(cashRow?.total || 0);
    let instapaySales = 0;

    const { rows: [instRow] } = await posDb.query(
      "SELECT COALESCE(SUM(total_amount),0) as total FROM sales WHERE payment_method='instapay' AND date::date=$1::date",
      [sessDate]
    );
    instapaySales = parseFloat(instRow?.total || 0);

    const { rows: splitRows } = await posDb.query(
      "SELECT payment_split FROM sales WHERE payment_method='split' AND date::date=$1::date", [sessDate]
    );
    let splitCash = 0, splitInsta = 0;
    for (const row of splitRows) {
      try { const sp = JSON.parse(row.payment_split || '{}'); splitCash += parseFloat(sp.cash || 0); splitInsta += parseFloat(sp.instapay || 0); } catch (_) {}
    }
    cashSales += splitCash; instapaySales += splitInsta;

    const { rows: creditRows } = await posDb.query(
      "SELECT payment_split FROM sales WHERE payment_method='credit' AND payment_split IS NOT NULL AND date::date=$1::date", [sessDate]
    );
    for (const row of creditRows) {
      try { const ps = JSON.parse(row.payment_split || '{}'); cashSales += parseFloat(ps.cash || 0); instapaySales += parseFloat(ps.instapay || 0); } catch (_) {}
    }
    const { rows: creditFallbackRows } = await posDb.query(
      "SELECT amount_received FROM sales WHERE payment_method='credit' AND payment_split IS NULL AND amount_received IS NOT NULL AND date::date=$1::date", [sessDate]
    ).catch(() => ({ rows: [] }));
    for (const row of creditFallbackRows) {
      cashSales += parseFloat(row.amount_received || 0);
    }

    const { rows: [dcRow] } = await posDb.query("SELECT COALESCE(SUM(cash_amount),0) as t FROM customer_payments WHERE date::date=$1::date", [sessDate]);
    const { rows: [diRow] } = await posDb.query("SELECT COALESCE(SUM(instapay_amount),0) as t FROM customer_payments WHERE date::date=$1::date", [sessDate]);
    cashSales += parseFloat(dcRow?.t || 0); instapaySales += parseFloat(diRow?.t || 0);

    const expectedCash = parseFloat(sess.opening_balance || 0) + cashSales;
    const expectedInsta = parseFloat(sess.opening_instapay || 0) + instapaySales;
    const discCash = closing - expectedCash;
    const discInsta = instapayCl - expectedInsta;

    await posDb.query(
      `UPDATE cash_sessions SET closing_balance=$1, expected_cash=$2, discrepancy=$3,
       instapay_sales=$4, instapay_closing=$5, instapay_discrepancy=$6,
       cash_sales=$7, status='closed', notes=$8, closed_at=$9 WHERE id=$10`,
      [closing, expectedCash, discCash, instapaySales, instapayCl, discInsta, cashSales, notes, new Date().toISOString(), sid]
    );
    res.json({ ok: true, expected_cash: expectedCash, discrepancy_cash: discCash, instapay_sales: instapaySales, expected_instapay: expectedInsta, discrepancy_instapay: discInsta });
  } catch (err) { console.error(err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Sales ────────────────────────────────────────────────────────────────

app.post(`${BASE}/api/sales`, async (req, res) => {
  const d = req.body;
  const items = d.items || [];
  const total = parseFloat(d.total_amount || 0);
  const method = d.payment_method || 'cash';
  let customerId = d.customer_id || null;
  const customerNameFree = (d.customer_name || '').trim() || null;
  const splitJson = d.payment_split ? JSON.stringify(d.payment_split) : null;

  if (!customerId && !customerNameFree) {
    return res.status(400).json({ error: 'لازم تدخل اسم العميل قبل إتمام الفاتورة' });
  }

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');

    // Auto-resolve customerId from customerNameFree if customerId was not passed
    if (!customerId && customerNameFree) {
      try {
        const { rows: [matched] } = await client.query(
          `SELECT id FROM customers 
           WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) 
              OR LOWER(TRIM(REGEXP_REPLACE(name, '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i'))) = LOWER(TRIM(REGEXP_REPLACE($1, '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i')))
           LIMIT 1`,
          [customerNameFree]
        );
        if (matched) customerId = matched.id;
      } catch (_) {}
    }
    for (const item of items) {
      let prod = null;
      if (item.product_id) {
        const { rows: [p] } = await client.query('SELECT quantity, product_name, sale_price, variants, checkbox_values FROM products WHERE id=$1', [item.product_id]);
        prod = p;
        if (!prod) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `المنتج "${item.product_name || '#' + item.product_id}" غير موجود في قاعدة البيانات` });
        }
        if (prod.quantity <= 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `المنتج "${prod.product_name}" غير متوفر في المخزون (الكمية: 0)` });
        }
        if (prod.quantity < item.quantity) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `الكمية المطلوبة (${item.quantity}) تتجاوز المخزون المتاح (${prod.quantity}) للمنتج: ${prod.product_name}` });
        }
        // ── Variant-level stock validation ──────────────────────────────────
        const _selSzChk = item._size || item.selected_size;
        if (_selSzChk && prod.variants) {
          try {
            const _vObj2 = typeof prod.variants === 'string' ? JSON.parse(prod.variants) : prod.variants;
            const _vSz   = (_vObj2?.sizes || []).find(s => s.label === _selSzChk);
            if (_vSz !== undefined && _vSz.qty < item.quantity) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                error: `الكمية المطلوبة (${item.quantity}) تتجاوز مخزون المقاس "${_selSzChk}" المتاح (${_vSz.qty}) للمنتج: ${prod.product_name}`
              });
            }
          } catch (_e) {}
        }
        // ── Checkbox-option stock validation ─────────────────────────────────
        const _selCbChk = item.selected_option || item.selectedOption || item._checkbox;
        if (_selCbChk && prod.checkbox_values) {
          try {
            const _cbv2 = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : prod.checkbox_values;
            const _cbOpt = _cbv2?.[_selCbChk];
            if (_cbOpt && typeof _cbOpt === 'object' && _cbOpt.stock != null && _cbOpt.stock < item.quantity) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                error: `الكمية المطلوبة (${item.quantity}) تتجاوز المخزون المتاح (${_cbOpt.stock}) للخيار "${_selCbChk.split('::').pop()}" من المنتج: ${prod.product_name}`
              });
            }
          } catch (_e2) {}
        }
      }
      if (prod && !hasPerm(req, 'edit_prices')) {
        const dbPrice = parseFloat(prod.sale_price || 0);
        const reqPrice = parseFloat(item.unit_price || dbPrice);
        if (Math.abs(reqPrice - dbPrice) > 0.005) {
          await client.query('ROLLBACK');
          return res.status(403).json({ error: 'ليس لديك صلاحية تعديل الأسعار' });
        }
      }
    }
    const amtReceived    = d.amount_received != null ? parseFloat(d.amount_received) : null;
    const changeDue      = d.change_due != null ? parseFloat(d.change_due) : null;
    const discountAmount = d.discount_amount != null ? parseFloat(d.discount_amount) : 0;
    const deliveryAmount = d.delivery_amount != null ? parseFloat(d.delivery_amount) : 0;
    const deliveryType   = d.delivery_type || (deliveryAmount > 0 ? 'delivery' : 'pickup');
    const clinicAddress  = (d.clinic_address || '').trim() || null;
    const promoCode      = (d.promo_code || '').trim() || null;
    const reqCourierId   = (deliveryType === 'delivery' && d.courier_id) ? parseInt(d.courier_id, 10) : null;
    const trackingToken  = (deliveryType === 'delivery') ? uuidv4().replace(/-/g, '').slice(0, 20) : null;
    const deliveryStatus = reqCourierId ? 'assigned' : 'none';
    const { rows: [sale] } = await client.query(
      `INSERT INTO sales (total_amount, payment_method, customer_id, cashier_id, customer_name, amount_received, change_due, payment_split, discount_amount, delivery_amount, delivery_type, clinic_address, promo_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [total, method, customerId, req.session?.user_id || null, customerNameFree, amtReceived, changeDue, splitJson, discountAmount, deliveryAmount, deliveryType, clinicAddress, promoCode]
    );
    const saleId = sale.id;
    let assignedCourierInfo = null;
    if (reqCourierId) {
      await client.query('SAVEPOINT sp_sale_courier');
      try {
        let cLat = d.clinic_lat != null ? parseFloat(d.clinic_lat) : null;
        let cLng = d.clinic_lng != null ? parseFloat(d.clinic_lng) : null;
        if ((cLat == null || Number.isNaN(cLat)) && customerId) {
          const { rows: [cl] } = await client.query('SELECT clinic_lat, clinic_lng, city FROM customers WHERE id=$1', [customerId]).catch(() => ({ rows: [] }));
          if (cl?.clinic_lat != null && cl?.clinic_lng != null) {
            cLat = parseFloat(cl.clinic_lat);
            cLng = parseFloat(cl.clinic_lng);
          } else {
            const rc = resolveCoordsFromAddressText(clinicAddress || '', cl?.city || '', saleId);
            cLat = rc.lat;
            cLng = rc.lng;
          }
        } else if (cLat == null || Number.isNaN(cLat)) {
          const rc = resolveCoordsFromAddressText(clinicAddress || '', '', saleId);
          cLat = rc.lat;
          cLng = rc.lng;
        }
        await client.query(
          `UPDATE sales SET courier_id=$1, delivery_status=$2, tracking_token=$3, clinic_lat=$4, clinic_lng=$5, assigned_at=NOW() WHERE id=$6`,
          [reqCourierId, deliveryStatus, trackingToken, cLat, cLng, saleId]
        );
        const { rows: [cInfo] } = await client.query('SELECT id, name, phone, username FROM couriers WHERE id=$1', [reqCourierId]).catch(() => ({ rows: [] }));
        if (cInfo) assignedCourierInfo = cInfo;
        await client.query('RELEASE SAVEPOINT sp_sale_courier');
      } catch (_scErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_sale_courier');
      }
    } else if (trackingToken) {
      await client.query('SAVEPOINT sp_sale_track_only');
      try {
        await client.query(`UPDATE sales SET tracking_token=$1 WHERE id=$2`, [trackingToken, saleId]);
        await client.query('RELEASE SAVEPOINT sp_sale_track_only');
      } catch (_stErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_sale_track_only');
      }
    }
    const vodafoneFee = parseFloat(d.vodafone_fee ?? d.payment_split?.vodafone_fee ?? 0) || 0;
    if (vodafoneFee > 0) {
      await client.query('SAVEPOINT sp_voda_fee');
      try {
        await client.query('UPDATE sales SET vodafone_fee=$1 WHERE id=$2', [r2(vodafoneFee), saleId]);
        await client.query('RELEASE SAVEPOINT sp_voda_fee');
      } catch (_vfErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_voda_fee');
      }
    }
    const lowStockItemIds = [];
    for (const item of items) {
      const selOptSaved = item.selected_option || item.selectedOption || item._checkbox || item._size || item.selected_size || null;
      let effectiveCostPrice = 0;
      const needQty = Math.max(1, parseInt(item.quantity || 1, 10));

      // Deduct from product_cost_batches using true FIFO
      try {
        let batchQuery = 'SELECT * FROM product_cost_batches WHERE product_id=$1 AND remaining_quantity > 0 ';
        let batchParams = [item.product_id];
        if (selOptSaved) {
          const optRaw = selOptSaved.includes('::') ? selOptSaved.split('::').pop() : selOptSaved;
          batchQuery += 'AND (selected_option=$2 OR selected_option=$3 OR selected_option IS NULL) ';
          batchParams.push(selOptSaved, optRaw);
        }
        batchQuery += 'ORDER BY id ASC FOR UPDATE';
        const { rows: cBatches } = await client.query(batchQuery, batchParams);

        if (cBatches && cBatches.length > 0) {
          let remToDeduct = needQty;
          let totalCostForSold = 0;
          for (const b of cBatches) {
            if (remToDeduct <= 0) break;
            const take = Math.min(parseInt(b.remaining_quantity || 0, 10), remToDeduct);
            totalCostForSold += (take * parseFloat(b.cost_price || 0));
            remToDeduct -= take;
            await client.query('UPDATE product_cost_batches SET remaining_quantity = remaining_quantity - $1 WHERE id=$2', [take, b.id]);
          }
          if (needQty > 0) {
            effectiveCostPrice = totalCostForSold / needQty;
          }
        }
      } catch (e) {
        console.error('[FIFO Sale Deduction Error]', e.message);
      }

      if (!effectiveCostPrice || effectiveCostPrice <= 0) {
        if (item.purchase_price != null && parseFloat(item.purchase_price) > 0) {
          effectiveCostPrice = parseFloat(item.purchase_price);
        } else if (selOptSaved) {
          try {
            const { rows: [pCbv] } = await client.query('SELECT checkbox_values FROM products WHERE id=$1', [item.product_id]);
            if (pCbv?.checkbox_values) {
              const cbv = typeof pCbv.checkbox_values === 'string' ? JSON.parse(pCbv.checkbox_values) : pCbv.checkbox_values;
              const optVal = cbv[selOptSaved] || (selOptSaved.includes('::') ? null : Object.values(cbv).find(v => v && typeof v === 'object' && v[selOptSaved]));
              if (optVal && optVal.cost_price) {
                effectiveCostPrice = parseFloat(optVal.cost_price);
              }
            }
          } catch (_) {}
        }
        if (!effectiveCostPrice || effectiveCostPrice <= 0) {
          const { rows: [snap] } = await client.query('SELECT purchase_price FROM products WHERE id=$1', [item.product_id]);
          effectiveCostPrice = snap ? parseFloat(snap.purchase_price || 0) : 0;
        }
      }

      // Check if all remaining batches now share the same price or if old price finished: auto-unify
      try {
        const { rows: remBatches } = await client.query(
          'SELECT DISTINCT cost_price FROM product_cost_batches WHERE product_id=$1 AND remaining_quantity > 0',
          [item.product_id]
        );
        if (remBatches && remBatches.length === 1) {
          await client.query('UPDATE products SET purchase_price = $1 WHERE id=$2', [parseFloat(remBatches[0].cost_price), item.product_id]);
        }
      } catch (_) {}

      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, snapshot_purchase_price, snapshot_unit_price, selected_option)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [saleId, item.product_id, item.product_name, item.quantity, item.unit_price, effectiveCostPrice, parseFloat(item.unit_price), selOptSaved]
      );
      const stockUpdate = await client.query(
        'UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2 AND quantity >= $1 RETURNING id, quantity',
        [item.quantity, item.product_id]
      );
      if (!stockUpdate.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `المنتج "${item.product_name}" نفد من المخزن أو الكمية غير كافية` });
      }
      const newQty = parseInt(stockUpdate.rows[0].quantity || 0, 10);
      const prevQty = newQty + parseInt(item.quantity || 0, 10);

      // Deduct per-variant qty from variants JSON if a specific size was sold
      const selSize = item._size || item.selected_size;
      if (selSize) {
        try {
          const { rows: [pv] } = await client.query('SELECT variants FROM products WHERE id=$1', [item.product_id]);
          if (pv?.variants) {
            const vObj = typeof pv.variants === 'string' ? JSON.parse(pv.variants) : { ...pv.variants };
            const sIdx = (vObj.sizes || []).findIndex(s => s.label === selSize);
            if (sIdx >= 0) {
              vObj.sizes[sIdx].qty = Math.max(0, (vObj.sizes[sIdx].qty || 0) - item.quantity);
              await client.query('UPDATE products SET variants=$1 WHERE id=$2', [JSON.stringify(vObj), item.product_id]);
            }
          }
        } catch(_) {}
      }
      // Deduct checkbox_values stock if a checkbox option was sold
      const selCheckbox = item.selected_option || item.selectedOption || item._checkbox;
      if (selCheckbox) {
        try {
          const { rows: [pc] } = await client.query('SELECT checkbox_values FROM products WHERE id=$1', [item.product_id]);
          if (pc?.checkbox_values) {
            const cbv = typeof pc.checkbox_values === 'string' ? JSON.parse(pc.checkbox_values) : { ...pc.checkbox_values };
            if (cbv[selCheckbox] && typeof cbv[selCheckbox] === 'object' && cbv[selCheckbox].stock != null) {
              cbv[selCheckbox].stock = Math.max(0, cbv[selCheckbox].stock - item.quantity);
              // Recalculate main quantity as the sum of all remaining checkbox stocks.
              const totalCbQty = Object.values(cbv).reduce((sum, v) =>
                sum + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0);
              await client.query(
                'UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
                [totalCbQty, JSON.stringify(cbv), item.product_id]
              );
            }
          }
        } catch(_) {}
      }

      // Log movement to audit log
      try {
        await logProductMovement({
          productId: item.product_id,
          productName: item.product_name,
          movementType: 'sale',
          referenceId: saleId,
          referenceTitle: `فاتورة مبيعات #${saleId}`,
          selectedOption: selOptSaved,
          quantityChange: -Math.abs(parseInt(item.quantity || 0, 10)),
          quantityBefore: prevQty,
          quantityAfter: newQty,
          unitPrice: parseFloat(item.unit_price || 0),
          unitCost: effectiveCostPrice || 0,
          userName: req.session?.username || 'كاشير',
          notes: `مبيعات للعميل: ${customerNameFree || 'نقدي'}`
        }, client);
      } catch (logErr) {
        console.error('[logProductMovement error in sale]:', logErr.message);
      }
      lowStockItemIds.push(item.product_id);
    }
    const effCustId = customerId ? parseInt(customerId, 10) : null;
    let createdInstallmentPlan = null;
    if (method === 'installment') {
      if (!effCustId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'البيع بالتقسيط يتطلب اختيار دكتور مسجل في النظام' });
      }
      const debtAmount = r2(Math.max(0, total - (amtReceived || 0)));
      if (debtAmount > 0) {
        await client.query('UPDATE customers SET total_debt = COALESCE(total_debt, 0) + $1 WHERE id=$2', [debtAmount, effCustId]);
        await ensureInstallmentTables(posDb);
        const ipCfg = d.installment_plan || {};
        createdInstallmentPlan = await createInstallmentPlanTx(client, {
          customerId: effCustId,
          saleId,
          planType: 'sale',
          principalAmount: r2(total - parseFloat(ipCfg.fee_amount || 0)),
          downPayment: r2(amtReceived || 0),
          feeAmount: r2(ipCfg.fee_amount || 0),
          frequency: ipCfg.frequency || 'monthly',
          count: parseInt(ipCfg.count || 3, 10),
          firstDueDate: ipCfg.first_due_date || null,
          customItems: Array.isArray(ipCfg.custom_items) ? ipCfg.custom_items : null,
          notes: ipCfg.notes || `فاتورة تقسيط #${saleId}`,
          createdBy: req.session?.username || 'الكاشير',
        });
      }
    } else if (method === 'credit' && effCustId) {
      const debtAmount = total - (amtReceived || 0);
      if (debtAmount > 0) await client.query('UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2', [debtAmount, effCustId]);
    } else if (method === 'split' && effCustId && d.payment_split) {
      const creditPortion = parseFloat(d.payment_split.credit || 0);
      if (creditPortion > 0) await client.query('UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2', [creditPortion, effCustId]);
    }

    // Deduct redeemed loyalty points if cashier redeemed gifts on this sale
    const redeemedPts = parseInt(d.redeemed_points || 0, 10);

    // 💎 Loyalty Points: awarded ONLY on 100% paid sales (credit/installment or split with debt = 0 points)
    // Calculated ONLY on non-wholesale items net of discount, excluding delivery fees.
    // Promo code or gift redemption => 0 new points.
    // In-store POS sales do NOT credit points automatically: a 30-day QR claim token is saved on the invoice!
    const isCreditSale = method === 'credit' || method === 'installment' || (method === 'split' && parseFloat(d.payment_split?.credit || 0) > 0);
    let earnedPoints = 0;
    let qrClaimToken = null;
    if (!isCreditSale) {
      try {
        let isVip = false;
        if (customerId) {
          const { rows: [custRow] } = await client.query('SELECT is_vip FROM customers WHERE id=$1', [customerId]);
          isVip = !!custRow?.is_vip;
        }
        const loyaltyCalc = await calculateEligibleLoyaltyPoints(client, {
          items,
          discountAmount,
          promoCode,
          redeemedPoints: redeemedPts,
          isVip,
        });
        earnedPoints = loyaltyCalc.pointsEarned || 0;
        if (earnedPoints > 0) {
          qrClaimToken = uuidv4().replace(/-/g, '');
          await client.query('SAVEPOINT sp_sale_pts');
          try {
            await client.query(
              `UPDATE sales
               SET points_earned=$1,
                   qr_claim_token=$2,
                   points_claimed=FALSE,
                   points_expires_at=NOW() + INTERVAL '30 days'
               WHERE id=$3`,
              [earnedPoints, qrClaimToken, saleId]
            );
            await client.query('RELEASE SAVEPOINT sp_sale_pts');
          } catch (_spErr) {
            await client.query('ROLLBACK TO SAVEPOINT sp_sale_pts');
          }
        }
      } catch (ptsErr) {
        console.error('[Error calculating POS loyalty QR points]:', ptsErr.message);
      }
    }

    if (customerId && redeemedPts > 0) {
      try {
        await deductCustomerPointsFifo(client, {
          customerId,
          points: redeemedPts,
          dentrustDb,
          allowPartial: true,
        });
        await client.query(
          `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
           VALUES ($1, $2, $3, 'redeem_gift', $4, $5, $6)`,
          [customerId, '', customerNameFree || '', `استبدال هدية بالفاتورة #${saleId} بخصم ${redeemedPts} نقطة`, '', req.session?.username || 'الكاشير']
        ).catch(() => {});
      } catch (rErr) {
        console.error('[Error deducting redeemed points]:', rErr.message);
      }
    }
    if (promoCode) {
      let custPhoneForPromo = '';
      if (customerId) {
        const { rows: [cph] } = await client.query('SELECT phone FROM customers WHERE id=$1', [customerId]).catch(() => ({ rows: [] }));
        custPhoneForPromo = cph?.phone || '';
      }
      await client.query('SAVEPOINT sp_promo_use');
      try {
        await recordPromoCodeUsage(client, {
          code: promoCode,
          customerPhone: custPhoneForPromo,
          saleId,
          discountAmount,
        });
        await client.query('RELEASE SAVEPOINT sp_promo_use');
      } catch (_puErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_promo_use');
      }
    }
    await client.query('SAVEPOINT sp_treasury_sale');
    try {
      await ensureTreasuryTables(posDb);
      await recordSaleToTreasury(client, {
        saleId,
        totalAmount: total,
        paymentMethod: method,
        paymentSplit: splitJson,
        amountReceived: amtReceived,
        deliveryAmount,
        customerName: customerNameFree || '',
        userName: req.session?.username || 'الكاشير',
        hasCourier: Boolean(reqCourierId),
      });
      await client.query('RELEASE SAVEPOINT sp_treasury_sale');
    } catch (trErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_treasury_sale');
      console.warn('[Treasury Sale Hook Error]:', trErr.message);
    }
    await client.query('COMMIT');
    if (assignedCourierInfo && assignedCourierInfo.id) {
      sendCourierPush(
        posDb,
        webpush,
        assignedCourierInfo.id,
        `🛵 طلبية توصيل جديدة #${saleId}`,
        `د. ${customerNameFree || 'عميل'} — ${clinicAddress || 'توصيل للعيادة'} (${total} ج)`,
        `/driver/${assignedCourierInfo.username || 'takey'}`
      ).catch(() => {});
    }

    let lowStock = [];
    if (lowStockItemIds.length > 0) {
      const placeholders = lowStockItemIds.map((_, i) => `$${i + 1}`).join(',');
      const { rows: lsRows } = await posDb.query(
        `SELECT id, product_name, quantity, min_stock FROM products WHERE min_stock > 0 AND quantity <= min_stock AND id IN (${placeholders})`,
        lowStockItemIds
      );
      lowStock = lsRows.map(r => ({ id: r.id, name: r.product_name, qty: r.quantity, min: r.min_stock }));
    }
    if (lowStock.length > 0) sendLowStockPush(lowStock).catch(() => {});
    syncProductsNow(items.map(i => i.product_id).filter(Boolean)).catch(() => {});
    if (customerId) {
      const splitParsed = splitJson ? JSON.parse(splitJson) : null;
      syncSaleToSupabase(customerId, customerNameFree, saleId, total, method, splitParsed, items).catch(async (err) => {
        // لو Supabase كان offline، نحفظ في sync_queue ونحاول تاني
        await posDb.query(
          `INSERT INTO sync_queue (type, payload, attempts) VALUES ('sale_to_supabase', $1, 0)`,
          [JSON.stringify({ posCustomerId: customerId, posCustomerName: customerNameFree, saleId, totalAmount: total, paymentMethod: method, splitData: splitParsed, items })]
        ).catch(() => {});
      });
      // 🦷 Auto-Route POS walk-in sale to Doctor's Main Clinic Warehouse immediately
      try { if (typeof autoRoutePosSaleToClinicInventory === 'function') { autoRoutePosSaleToClinicInventory(saleId, customerId, items).catch(e => console.error('[AutoRoute POS sale error]:', e.message)); } } catch (routeErr) { console.error('[AutoRoute POS sync error]:', routeErr.message); }
    }
    res.status(201).json({
      ok: true,
      sale_id: saleId,
      low_stock: lowStock,
      points_earned: earnedPoints,
      qr_claim_token: qrClaimToken,
      tracking_token: trackingToken || null,
      courier_id: assignedCourierInfo?.id || null,
      courier_name: assignedCourierInfo?.name || null,
      courier_phone: assignedCourierInfo?.phone || null,
      installment_plan: createdInstallmentPlan ? createdInstallmentPlan.plan : null,
      installment_items: createdInstallmentPlan ? createdInstallmentPlan.items : [],
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[API /sales Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  } finally { client.release(); }
});

app.get(`${BASE}/api/sales`, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      `SELECT s.*, c.name as customer_name FROM sales s LEFT JOIN customers c ON s.customer_id=c.id ORDER BY s.date DESC LIMIT 100`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sales/:sid/mark-credit-paid`, async (req, res) => {
  const sid = parseInt(req.params.sid, 10);
  const d = req.body;
  let cashAmount = parseFloat(d.cash_amount || 0);
  let instapayAmount = parseFloat(d.instapay_amount || 0);
  let vodafoneAmount = parseFloat(d.vodafone_amount || 0);
  const vodafoneFee = parseFloat(d.vodafone_fee || 0);
  let payAmount = parseFloat(d.amount || (cashAmount + instapayAmount + vodafoneAmount) || 0);
  try {
    const { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE id=$1', [sid]);
    if (!sale) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
    if (!['credit', 'split', 'installment'].includes(sale.payment_method)) return res.status(400).json({ error: 'الفاتورة ليست آجل' });

    let origDebt = 0;
    if (sale.payment_method === 'split') {
      const splitData = JSON.parse(sale.payment_split || '{}');
      origDebt = parseFloat(splitData.credit || 0);
    } else {
      origDebt = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(sale.amount_received || 0));
    }

    const { rows: [retSumRow] } = await posDb.query(
      'SELECT COALESCE(SUM(total_refund), 0) AS t FROM returns WHERE sale_id=$1',
      [sid]
    ).catch(() => ({ rows: [{ t: 0 }] }));
    const netOrigDebt = Math.max(0, origDebt - parseFloat(retSumRow?.t || 0));

    const currentPaid = parseFloat(sale.paid_amount || 0);
    const remDebt = Math.max(0, netOrigDebt - currentPaid);

    if (remDebt <= 0 || sale.credit_paid) {
      return res.json({ ok: true, already_paid: true, remaining: 0 });
    }

    // Default to the full remaining debt on this invoice if not specified
    if (payAmount <= 0) {
      payAmount = remDebt;
    }
    const actualPay = Math.min(payAmount, remDebt);
    const newPaid = currentPaid + actualPay;
    const isFullyPaid = (newPaid >= netOrigDebt - 0.001);

    if (cashAmount + instapayAmount + vodafoneAmount === 0) {
      cashAmount = actualPay;
    }

    await safeUpdateSaleCreditStatus(posDb, sid, newPaid, isFullyPaid);
    if (actualPay > 0 && sale.customer_id) {
      const ratio = await computeSaleProfitRatio(posDb, sid);
      const realizedProfit = r2(actualPay * ratio);
      await posDb.query('UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id=$2', [actualPay, sale.customer_id]);
      await safeInsertCustomerPayment(
        posDb,
        sale.customer_id,
        actualPay,
        cashAmount,
        instapayAmount,
        `سداد فاتورة آجل #${sid} ${isFullyPaid ? '(سداد كامل)' : '(سداد جزئي)'}`,
        vodafoneAmount,
        vodafoneFee,
        realizedProfit
      );
      await clearManualDebtsIfZero(posDb, sale.customer_id, req.session?.username || 'الكاشير');
    }
    try {
      await ensureTreasuryTables(posDb);
      await recordCustomerPaymentToTreasury(posDb, {
        customerId: sale.customer_id || sid,
        customerName: sale.customer_name || `فاتورة #${sid}`,
        cashAmount,
        instapayAmount,
        vodafoneAmount,
        vodafoneFee,
        discountAmount: 0,
        notes: `سداد فاتورة آجل #${sid}`,
        userName: req.session?.username || 'الكاشير',
      });
    } catch (_trErr) {}
    res.json({
      ok: true,
      debt_reduced: Math.round(actualPay * 100) / 100,
      is_fully_paid: isFullyPaid,
      paid_now: actualPay,
      total_paid: newPaid,
      remaining: Math.max(0, netOrigDebt - newPaid)
    });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── تحويل فاتورة من كاش/إنستاباي إلى آجل (كامل أو جزئي) ─────────────────────
app.post(`${BASE}/api/sales/:sid/convert-to-credit`, async (req, res) => {
  if (!hasPerm(req, 'convert_to_credit')) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const sid = parseInt(req.params.sid, 10);
  const d = req.body || {};
  const dryRun = d.dry_run === true || d.dry_run === 'true';
  const round2 = n => Math.round(n * 100) / 100;
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [sale] } = await client.query('SELECT * FROM sales WHERE id=$1 FOR UPDATE', [sid]);
    if (!sale) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الفاتورة غير موجودة' }); }

    const method = String(sale.payment_method || '').toLowerCase();
    if (!['cash', 'naqdi', 'instapay', 'vodafone'].includes(method)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'التحويل لآجل متاح للفواتير الكاش أو الإنستاباي أو فودافون كاش فقط' });
    }
    if (!sale.customer_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'الفاتورة غير مربوطة بعميل. اربطها بالدكتور الأول من زرار "تعديل العميل" وبعدين حوّلها لآجل' });
    }
    const { rows: [rr] } = await client.query('SELECT COALESCE(SUM(total_refund),0) AS t FROM returns WHERE sale_id=$1', [sid]);
    if (parseFloat(rr?.t || 0) > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'الفاتورة عليها مردود، مينفعش تتحول لآجل. اعمل التسوية على حساب العميل يدوي' });
    }

    const total = parseFloat(sale.total_amount || 0);
    let paid = parseFloat(d.paid_amount || 0);
    if (isNaN(paid) || paid < 0) paid = 0;
    if (paid >= total - 0.001) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'المبلغ المدفوع يساوي إجمالي الفاتورة أو أكبر منه، مفيش حاجة تتحول لآجل' });
    }
    paid = round2(paid);
    const debt = round2(total - paid);

    const { rows: [cust] } = await client.query('SELECT id, name, is_vip, points_balance, total_debt FROM customers WHERE id=$1 FOR UPDATE', [sale.customer_id]);
    if (!cust) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'العميل غير موجود' }); }

    // النقط اللي الدكتور خدها على الفاتورة دي (فقط لو كان عمل Scan أو فاتورة قديمة بدون QR)
    const wasClaimed = (sale.points_claimed === true) || (parseInt(sale.points_earned || 0, 10) > 0 && !sale.qr_claim_token);
    let pts = sale.points_earned;
    if (pts === null || pts === undefined) {
      pts = Math.floor(Math.max(0, total - parseFloat(sale.delivery_amount || 0)) / 100) * (cust.is_vip ? 2 : 1);
    }
    pts = Math.max(0, parseInt(pts, 10) || 0);
    const curPts = Math.max(0, parseInt(cust.points_balance || 0, 10));
    const ptsToRemove = wasClaimed ? Math.min(pts, curPts) : 0; // لو لسه معملش Scan للـ QR ميتخصمش من رصيده حاجة والـ QR بيتلغي فوراً

    if (dryRun) {
      await client.query('ROLLBACK');
      return res.json({
        ok: true, dry_run: true, total, customer_name: cust.name,
        current_debt: parseFloat(cust.total_debt || 0),
        points_earned: pts, points_claimed: wasClaimed, points_to_remove: ptsToRemove, points_balance: curPts
      });
    }

    const paidKey = ['instapay', 'vodafone', 'cash'].includes(String(d.paid_method || '').toLowerCase())
      ? String(d.paid_method).toLowerCase()
      : (method === 'instapay' ? 'instapay' : (method === 'vodafone' ? 'vodafone' : 'cash'));
    const paidVodaFee = paidKey === 'vodafone' && paid > 0 ? Math.ceil(paid * 0.01) : 0;
    const splitJson = paid > 0
      ? JSON.stringify({
          cash: paidKey === 'cash' ? paid : 0,
          instapay: paidKey === 'instapay' ? paid : 0,
          vodafone: paidKey === 'vodafone' ? paid : 0,
          vodafone_fee: paidVodaFee,
          vodafone_gross: paidKey === 'vodafone' ? (paid + paidVodaFee) : 0,
          credit: debt
        })
      : null;

    await client.query(
      `UPDATE sales SET payment_method='credit', amount_received=$1, change_due=0, payment_split=$2 WHERE id=$3`,
      [paid, splitJson, sid]
    );
    await safeUpdateSaleCreditStatus(client, sid, 0, false);
    await client.query('UPDATE customers SET total_debt = COALESCE(total_debt,0) + $1 WHERE id=$2', [debt, cust.id]);

    if (ptsToRemove > 0) {
      await client.query(
        `UPDATE customers
         SET points_balance = GREATEST(0, COALESCE(points_balance,0) - $1),
             points_expires_at = CASE WHEN GREATEST(0, COALESCE(points_balance,0) - $1) <= 0 THEN NULL ELSE points_expires_at END
         WHERE id=$2`,
        [ptsToRemove, cust.id]
      );
      if (cust.phone) {
        dentrustDb.query('UPDATE public.customers SET points_balance = GREATEST(0, COALESCE(points_balance,0) - $1) WHERE phone=$2', [ptsToRemove, cust.phone.trim()]).catch(() => {});
      }
    }
    await client.query('SAVEPOINT sp_conv_pts');
    try {
      // نحتفظ بـ qr_claim_token على الفاتورة لكن نصفر النقط بحيث لو عمل Scan بعدها يظهرله: «هذه الفاتورة مسجلة آجل ولا تستحق نقاط»
      await client.query('UPDATE sales SET points_earned=0, points_claimed=FALSE WHERE id=$1', [sid]);
      await client.query('RELEASE SAVEPOINT sp_conv_pts');
    } catch (_e) { await client.query('ROLLBACK TO SAVEPOINT sp_conv_pts'); }

    const who = req.session?.username || 'المدير';
    const details = `تحويل فاتورة #${sid} من ${method === 'instapay' ? 'إنستاباي' : 'كاش'} إلى آجل — إجمالي ${total} ج، مدفوع ${paid} ج، آجل ${debt} ج، نقط اتشالت ${ptsToRemove}`;
    await client.query('SAVEPOINT sp_conv_audit');
    try {
      await client.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, $2, $3, 'convert_to_credit', $4, $5, $6)`,
        [cust.id, '', cust.name || '', details, '', who]
      );
      await client.query('RELEASE SAVEPOINT sp_conv_audit');
    } catch (_e) { await client.query('ROLLBACK TO SAVEPOINT sp_conv_audit'); }

    await client.query('SAVEPOINT sp_conv_treasury');
    try {
      await ensureTreasuryTables(posDb);
      await reverseSaleConvertToCreditInTreasury(client, {
        sale,
        paidAmount: paid,
        paidMethod: paidKey,
        paidVodaFee,
        debtAmount: debt,
        customerName: cust.name || '',
        userName: who,
      });
      await client.query('RELEASE SAVEPOINT sp_conv_treasury');
    } catch (trConvErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_conv_treasury');
      console.warn('[Treasury Convert-to-Credit Hook Error]:', trConvErr.message);
    }

    await client.query('COMMIT');
    console.log(`[convert-to-credit] ${details} (by ${who})`);
    res.json({ ok: true, debt_added: debt, paid_now: paid, points_removed: ptsToRemove });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[convert-to-credit Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي أثناء التحويل: ' + (err.message || '') });
  } finally { client.release(); }
});

app.delete(`${BASE}/api/sales/:sid`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const sid = parseInt(req.params.sid, 10);
  const deleteReason = String(req.body?.reason || req.query?.reason || '').trim();
  if (!deleteReason) {
    return res.status(400).json({ error: 'سبب حذف الفاتورة إجباري — يرجى كتابة سبب الحذف أولاً' });
  }
  try {
    const { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE id=$1', [sid]);
    if (!sale) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
    const { rows: items } = await posDb.query(
      `SELECT si.product_id, si.product_name, si.quantity, si.selected_option, COALESCE(ri_sum.returned,0) AS returned
       FROM sale_items si
       LEFT JOIN (SELECT ri.sale_item_id, SUM(ri.quantity) AS returned FROM return_items ri
                  JOIN returns r ON r.id=ri.return_id WHERE r.sale_id=$1 GROUP BY ri.sale_item_id) ri_sum
         ON ri_sum.sale_item_id=si.id WHERE si.sale_id=$1`, [sid]
    );
    for (const item of items) {
      const netRestore = parseInt(item.quantity || 0, 10) - parseInt(item.returned || 0, 10);
      if (netRestore <= 0) continue;

      let pid = item.product_id;
      if (!pid && item.product_name) {
        const { rows: [pn] } = await posDb.query('SELECT id FROM products WHERE LOWER(product_name)=LOWER($1) LIMIT 1', [item.product_name]);
        if (pn) pid = pn.id;
      }
      if (!pid) continue;

      const { rows: [prod] } = await posDb.query('SELECT quantity, checkbox_values, variants FROM products WHERE id=$1', [pid]);
      if (!prod) continue;

      let hasOptionRestored = false;

      // 1. Restore checkbox_values stock if variant option tracked
      if (item.selected_option && prod.checkbox_values) {
        try {
          const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : { ...prod.checkbox_values };
          const optClean = item.selected_option.trim().toLowerCase();
          const cbKey = Object.keys(cbv).find(k => {
            const kClean = k.trim().toLowerCase();
            return kClean === optClean || kClean.endsWith('::' + optClean) || kClean.split('::').pop().trim() === optClean;
          });

          if (cbKey && typeof cbv[cbKey] === 'object' && cbv[cbKey].stock != null) {
            cbv[cbKey].stock = (parseInt(cbv[cbKey].stock, 10) || 0) + netRestore;
            cbv[cbKey].disabled = false;
            const totalCbQty = Object.values(cbv).reduce((sum, v) =>
              sum + (typeof v === 'object' && v.stock != null ? Math.max(0, parseInt(v.stock, 10)) : 0), 0);
            await posDb.query(
              'UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
              [totalCbQty, JSON.stringify(cbv), pid]
            );
            hasOptionRestored = true;
          }
        } catch (_e) {}
      }

      // 2. Restore variants JSON sizes if tracked
      if (!hasOptionRestored && item.selected_option && prod.variants) {
        try {
          const vObj = typeof prod.variants === 'string' ? JSON.parse(prod.variants) : { ...prod.variants };
          const optClean = item.selected_option.trim().toLowerCase();
          const sIdx = (vObj.sizes || []).findIndex(s => {
            const lClean = (s.label || '').trim().toLowerCase();
            return lClean === optClean || lClean.endsWith('::' + optClean) || lClean.split('::').pop().trim() === optClean;
          });
          if (sIdx >= 0) {
            vObj.sizes[sIdx].qty = (parseInt(vObj.sizes[sIdx].qty, 10) || 0) + netRestore;
            await posDb.query('UPDATE products SET quantity = quantity + $1, variants=$2 WHERE id=$3', [netRestore, JSON.stringify(vObj), pid]);
            hasOptionRestored = true;
          }
        } catch (_e) {}
      }

      // 3. Simple Product stock restoration
      if (!hasOptionRestored) {
        await posDb.query('UPDATE products SET quantity = quantity + $1 WHERE id=$2', [netRestore, pid]);
      }

      // Log movement to audit log
      await logProductMovement({
        productId: pid,
        productName: item.product_name || 'صنف',
        movementType: 'adjustment',
        referenceId: sid,
        referenceTitle: `إلغاء وحذف فاتورة #${sid}`,
        selectedOption: item.selected_option || null,
        quantityChange: netRestore,
        quantityBefore: parseInt(prod.quantity || 0, 10),
        quantityAfter: parseInt(prod.quantity || 0, 10) + netRestore,
        userName: req.session?.username || 'المدير',
        notes: `استرجاع رصيد تلقائي عند حذف الفاتورة`
      }).catch(() => {});
    }
    if (sale.customer_id && ['credit','split','installment'].includes(sale.payment_method) && !sale.credit_paid) {
      const { rows: [rr] } = await posDb.query("SELECT COALESCE(SUM(total_refund),0) AS t FROM returns WHERE sale_id=$1", [sid]);
      let netDebt;
      if (sale.payment_method === 'split') {
        const sp = JSON.parse(sale.payment_split || '{}');
        netDebt = Math.max(0, parseFloat(sp.credit || 0) - parseFloat(rr?.t || 0));
      } else {
        netDebt = Math.max(0, parseFloat(sale.total_amount) - parseFloat(sale.amount_received || 0) - parseFloat(sale.paid_amount || 0) - parseFloat(rr?.t || 0));
      }
      if (netDebt > 0) await posDb.query('UPDATE customers SET total_debt = GREATEST(0, total_debt - $1) WHERE id=$2', [netDebt, sale.customer_id]);
    }
    await syncInstallmentsOnSaleDelete(posDb, { saleId: sid });
    // Delete expenses associated with returns of this sale
    try {
      const { rows: saleReturns } = await posDb.query('SELECT id, total_refund FROM returns WHERE sale_id=$1', [sid]);
      for (const ret of saleReturns) {
        await posDb.query(
          `DELETE FROM expenses WHERE id = (
             SELECT id FROM expenses WHERE (title LIKE $1 OR title LIKE $2) AND amount=$3 ORDER BY id DESC LIMIT 1
           )`,
          [`مردود #${ret.id} %`, `مردود فاتورة #${sid}%`, ret.total_refund]
        );
      }
    } catch (_) {}
    await posDb.query('DELETE FROM return_items WHERE return_id IN (SELECT id FROM returns WHERE sale_id=$1)', [sid]);
    await posDb.query('DELETE FROM returns WHERE sale_id=$1', [sid]);
    // Revoke any loyalty points already credited from this deleted invoice
    if (sale.customer_id && parseInt(sale.points_earned || 0, 10) > 0 && (sale.points_claimed === true || !sale.qr_claim_token)) {
      const ptsToDeduct = parseInt(sale.points_earned || 0, 10);
      await posDb.query(
        `UPDATE customers
         SET points_balance = GREATEST(0, COALESCE(points_balance, 0) - $1),
             points_expires_at = CASE WHEN GREATEST(0, COALESCE(points_balance, 0) - $1) <= 0 THEN NULL ELSE points_expires_at END
         WHERE id=$2`,
        [ptsToDeduct, sale.customer_id]
      ).catch(() => {});
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'points_revoked_delete', $3, '', $4)`,
        [sale.customer_id, sale.customer_name || '', `خصم ${ptsToDeduct} نقطة تلقائياً بسبب حذف الفاتورة #${sid}`, req.session?.username || 'المدير']
      ).catch(() => {});
    }
    await posDb.query('DELETE FROM sale_items WHERE sale_id=$1', [sid]);
    await posDb.query('DELETE FROM sales WHERE id=$1', [sid]);
    try {
      await ensureTreasuryTables(posDb);
      await reverseSaleInTreasury(posDb, {
        sale,
        deleteReason,
        userName: req.session?.username || 'المدير',
      });
    } catch (trDelErr) {
      console.warn('[Treasury Delete Sale Hook Error]:', trDelErr.message);
    }
    // Also delete linked online order from website DB and POS alerts
    if (sale.dentrust_order_id) {
      try {
        const dtClient = await dentrustDb.connect();
        try {
          await dtClient.query('DELETE FROM order_items WHERE order_id=$1', [sale.dentrust_order_id]);
          await dtClient.query('DELETE FROM orders WHERE id=$1', [sale.dentrust_order_id]);
        }
        finally { dtClient.release(); }
      } catch (_) {}
      try { await posDb.query('DELETE FROM website_order_alerts WHERE dentrust_order_id=$1', [String(sale.dentrust_order_id)]); } catch (_) {}
    }
    const restoredPids = items.map(i => i.product_id).filter(Boolean);
    if (restoredPids.length) syncProductsNow(restoredPids).catch(() => {});
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Customers ────────────────────────────────────────────────────────────

app.get(`${BASE}/api/customers`, async (req, res) => {
  try {
    await ensureInstallmentTables(posDb);
    const { rows } = await posDb.query(`
      SELECT c.*,
        COALESCE(SUM(CASE WHEN s.payment_method != 'refund' THEN s.total_amount ELSE 0 END), 0) AS total_purchases
      FROM customers c
      LEFT JOIN sales s ON s.customer_id = c.id
      GROUP BY c.id
      ORDER BY total_purchases DESC, c.name ASC
    `);
    const [schedSum, defSum] = await Promise.all([
      computeScheduledDebtSummary(posDb),
      computeDeferredProfitSummary(posDb),
    ]);
    const enriched = rows.map(c => {
      const totalDebt = r2(c.total_debt || 0);
      const sInfo = schedSum.byCustomer[c.id] || { scheduled_debt: 0, active_count: 0, overdue_count: 0, overdue_amount: 0, reschedule_total: 0, next_due_date: null };
      const scheduledDebt = r2(Math.min(totalDebt, sInfo.scheduled_debt));
      const openDebt = r2(Math.max(0, totalDebt - scheduledDebt));
      return {
        ...c,
        credit_limit: r2(c.credit_limit || 0),
        scheduled_debt: scheduledDebt,
        open_debt: openDebt,
        deferred_profit: r2(defSum.byCustomer[c.id] || 0),
        installment_active_count: sInfo.active_count,
        installment_overdue_count: sInfo.overdue_count,
        installment_overdue_amount: sInfo.overdue_amount,
        installment_reschedule_total: sInfo.reschedule_total,
        next_installment_due: sInfo.next_due_date,
      };
    });
    res.json(enriched);
  } catch (err) { console.error('[GET /api/customers Error]:', err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

async function generateUniqueBarcode(clientOrDb) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const { rows } = await clientOrDb.query('SELECT id FROM customers WHERE barcode=$1 OR customer_code=$1 OR customer_code=$2', [code, `vip${code}`]);
    if (!rows.length) return code;
  }
  return (Date.now() % 900000 + 100000).toString();
}

// Automatic one-time migration: Convert all legacy DT-XXXX codes to 6-digit random codes/barcodes
async function migrateLegacyCustomerCodes() {
  try {
    const { rows } = await posDb.query(
      `SELECT id, name, is_vip, barcode, customer_code FROM customers 
       WHERE customer_code IS NULL 
          OR customer_code LIKE 'DT-%' 
          OR customer_code LIKE 'dt%' 
          OR (is_vip = false AND customer_code !~ '^\\d{6}$') 
          OR (is_vip = true AND customer_code !~ '^vip\\d{6}$')
          OR barcode IS NULL 
          OR barcode !~ '^\\d{6}$'`
    );
    if (rows && rows.length > 0) {
      console.log(`[Customer Migration] Found ${rows.length} customers to migrate to 6-digit unique codes.`);
      for (const cust of rows) {
        let code = cust.barcode;
        if (!code || !/^\d{6}$/.test(code)) {
          code = await generateUniqueBarcode(posDb);
        }
        const isVip = !!cust.is_vip;
        const newCustCode = isVip ? `vip${code}` : code;
        await posDb.query(
          `UPDATE customers SET barcode=$1, customer_code=$2 WHERE id=$3`,
          [code, newCustCode, cust.id]
        );
        console.log(`[Customer Migration] Customer #${cust.id} (${cust.name}): barcode=${code}, customer_code=${newCustCode}`);
      }
      console.log(`[Customer Migration] Successfully migrated ${rows.length} customers.`);
    }
  } catch (err) {
    console.error('[Customer Migration] Error migrating legacy customer codes:', err.message);
  }
}
setTimeout(migrateLegacyCustomerCodes, 3000);




app.post([`${BASE}/api/customers`, '/api/customers'], async (req, res) => {
  const d = req.body;
  if (!d.name || !d.name.trim()) return res.status(400).json({ error: 'الاسم مطلوب' });
  try {
    // Check duplicate phone before inserting
    if (d.phone && d.phone.trim()) {
      const { rows: [existing] } = await posDb.query(
        'SELECT id, name FROM customers WHERE phone=$1', [d.phone.trim()]
      );
      if (existing) {
        return res.status(409).json({
          error: `رقم الهاتف موجود بالفعل باسم "${existing.name}"`,
          existing: { id: existing.id, name: existing.name }
        });
      }
    }

    let barcode = (d.barcode || '').toString().trim();
    if (barcode) {
      if (!/^\d{6}$/.test(barcode)) {
        return res.status(400).json({ error: 'الباركود يجب أن يتكون من 6 أرقام فقط' });
      }
      const { rows: [dup] } = await posDb.query('SELECT id, name FROM customers WHERE barcode=$1 OR customer_code=$1', [barcode]);
      if (dup) {
        return res.status(409).json({ error: `عفواً، هذا الباركود مسجل لعميل آخر مسبقاً (${dup.name})` });
      }
    } else {
      barcode = await generateUniqueBarcode(posDb);
    }

    const isVip = !!d.is_vip;
    const custCode = isVip ? `vip${barcode}` : barcode;
    const extraPhonesStr = Array.isArray(d.extra_phones) ? d.extra_phones.filter(Boolean).join(',') : (d.extra_phones || '');
    
    const normAddrs = normalizeEgyptianAddresses(d.addresses, d.address || (d.city ? `${d.city} ${d.region||''} ${d.details||''}` : ''));
    const addrsJson = JSON.stringify(normAddrs);
    const defAddr = normAddrs.find(a => a.is_default) || normAddrs[0] || {};
    const effectiveCity = d.city || defAddr.city || 'القاهرة';
    const effectiveRegion = d.region || defAddr.region || '';
    const effectiveAddress = d.address || defAddr.address || `${effectiveCity} - ${effectiveRegion}`.trim();

    const { rows: [newCust] } = await posDb.query(
      `INSERT INTO customers (name, phone, address, city, region, installment_plan, source, password_hash, points_balance, barcode, is_vip, customer_code, extra_phones, addresses)
       VALUES ($1,$2,$3,$4,$5,$6,'pos','1234567',0,$7,$8,$9,$10,$11) RETURNING *`,
      [d.name.trim(), d.phone?.trim() || '', effectiveAddress, effectiveCity, effectiveRegion, d.installment_plan || '', barcode, isVip, custCode, extraPhonesStr, addrsJson]
    );

    // Sync new customer to website (Supabase)
    try {
      syncCustomerToSupabase(newCust).catch(() => {});
    } catch (syncErr) {
      console.error('[sync] POS→Supabase customer sync failed:', syncErr.message);
    }

    // Audit log
    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'registration', 'إضافة عميل جديد من الكاشير/POS', $4, $5)`,
      [newCust.id, custCode, newCust.name, newCust.phone || '—', req.session?.username || 'الكاشير']
    ).catch(() => {});

    res.status(201).json({ ok: true, customer: newCust, customer_id: newCust.id, customer_code: custCode, barcode });
  } catch (err) {
    console.error('Error creating customer:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// GET /api/customer/generate-barcode
app.get([`${BASE}/api/customer/generate-barcode`, '/api/customer/generate-barcode'], async (req, res) => {
  try {
    const barcode = await generateUniqueBarcode(posDb);
    res.json({ ok: true, barcode });
  } catch (err) {
    res.status(500).json({ error: 'تعذر توليد الباركود' });
  }
});

// POST /api/customer/update-barcode
app.post([`${BASE}/api/customer/update-barcode`, '/api/customer/update-barcode'], async (req, res) => {
  const { customer_id, barcode } = req.body;
  if (!customer_id) return res.status(400).json({ error: 'معرف العميل مطلوب' });
  const cleanCode = (barcode || '').toString().trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    return res.status(400).json({ error: 'الباركود يجب أن يتكون من 6 أرقام فقط بدون حروف أو رموز' });
  }
  try {
    const { rows: [dup] } = await posDb.query(
      'SELECT id, name FROM customers WHERE (barcode=$1 OR customer_code=$1 OR customer_code=$2) AND id!=$3',
      [cleanCode, `vip${cleanCode}`, customer_id]
    );
    if (dup) {
      return res.status(409).json({ error: `عفواً، هذا الباركود مسجل لعميل آخر مسبقاً (${dup.name})` });
    }
    const { rows: [cust] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [customer_id]);
    if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });

    const newCustCode = cust.is_vip ? `vip${cleanCode}` : cleanCode;
    await posDb.query('UPDATE customers SET barcode=$1, customer_code=$2 WHERE id=$3', [cleanCode, newCustCode, customer_id]);

    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'update_barcode', $4, $5, $6)`,
      [customer_id, newCustCode, cust.name, `تعديل الباركود إلى: ${cleanCode}`, cust.phone || '—', req.session?.username || 'الإدارة']
    ).catch(() => {});

    res.json({ ok: true, barcode: cleanCode, customer_code: newCustCode });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// POST /api/customer/toggle-vip
app.post([`${BASE}/api/customer/toggle-vip`, '/api/customer/toggle-vip'], async (req, res) => {
  const { customer_id } = req.body;
  if (!customer_id) return res.status(400).json({ error: 'معرف العميل مطلوب' });
  try {
    const { rows: [cust] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [customer_id]);
    if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });

    let barcode = cust.barcode;
    if (!barcode || !/^\d{6}$/.test(barcode)) {
      barcode = await generateUniqueBarcode(posDb);
      await posDb.query('UPDATE customers SET barcode=$1 WHERE id=$2', [barcode, customer_id]);
    }

    const nextVip = !cust.is_vip;
    const newCode = nextVip ? `vip${barcode}` : barcode;
    await posDb.query('UPDATE customers SET is_vip=$1, customer_code=$2 WHERE id=$3', [nextVip, newCode, customer_id]);

    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'toggle_vip', $4, $5, $6)`,
      [customer_id, newCode, cust.name, nextVip ? 'ترقية العميل إلى عضوية 👑 VIP' : 'إلغاء عضوية VIP والعودة للكود العادي', cust.phone || '—', req.session?.username || 'الإدارة']
    ).catch(() => {});

    res.json({ ok: true, is_vip: nextVip, customer_code: newCode, barcode });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// POST /api/customer/add-address
app.post([`${BASE}/api/customer/add-address`, '/api/customer/add-address'], async (req, res) => {
    const { customer_id, title, city, region, details, phone, is_default, lat, lng } = req.body;
    if (!customer_id) return res.status(400).json({ error: 'معرف العميل مطلوب' });
    if (!title || !city) return res.status(400).json({ error: 'اسم العيادة والمحافظة مطلوبان' });
    try {
      const { rows: [cust] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [customer_id]);
      if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });

      let addrs = [];
      try {
        addrs = typeof cust.addresses === 'string' ? JSON.parse(cust.addresses) : (cust.addresses || []);
      } catch (_) { addrs = []; }

      const makeDefault = is_default !== undefined ? !!is_default : (addrs.length === 0);

      if (makeDefault) {
        addrs = addrs.map(a => ({ ...a, is_default: false }));
      }

      const parsedLat = lat != null && lat !== '' && !Number.isNaN(parseFloat(lat)) ? parseFloat(lat) : null;
      const parsedLng = lng != null && lng !== '' && !Number.isNaN(parseFloat(lng)) ? parseFloat(lng) : null;

      const newAddr = {
        id: 'addr_' + Date.now(),
        title: title.trim(),
        city: city.trim(),
        region: (region || '').trim(),
        details: (details || '').trim(),
        phone: (phone || '').trim(),
        address: `${city.trim()} - ${(region||'').trim()} - ${(details||'').trim()}`.replace(/\s*-\s*-\s*/g, ' - ').trim(),
        ...(parsedLat != null && parsedLng != null ? { lat: parsedLat, lng: parsedLng } : {}),
        is_default: makeDefault
      };
      addrs.push(newAddr);

      if (makeDefault) {
        await posDb.query(
          'UPDATE customers SET addresses=$1, city=$2, region=$3, address=$4, clinic_lat=COALESCE($5, clinic_lat), clinic_lng=COALESCE($6, clinic_lng) WHERE id=$7',
          [JSON.stringify(addrs), newAddr.city, newAddr.region, newAddr.address, parsedLat, parsedLng, customer_id]
        );
      } else {
        await posDb.query('UPDATE customers SET addresses=$1 WHERE id=$2', [JSON.stringify(addrs), customer_id]);
      }

    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'add_address', $4, $5, $6)`,
      [customer_id, cust.customer_code, cust.name, `إضافة عيادة جديدة: ${newAddr.title} (${newAddr.address})`, cust.phone || '—', req.session?.username || 'الكاشير']
    ).catch(() => {});

    res.json({ ok: true, addresses: addrs, new_address: newAddr });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── Customer Auth & Profile Routes ──────────────────────────────────────────

app.post(`${BASE}/api/customer/register`, webCors, async (req, res) => {
  return res.status(403).json({
    error: 'التسجيل الجديد متاح فقط بعد التحقق عبر حساب Google',
    require_google_auth: true,
  });
});

app.post(`${BASE}/api/customer/register-legacy-disabled`, async (req, res) => {
  const { name, phone, password, extra_phones, address, city, region } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'اسم الطبيب مطلوب' });
  if (!phone || !phone.trim()) return res.status(400).json({ error: 'رقم الهاتف مطلوب' });
  const cleanPhone = phone.trim().replace(/\s+/g, '');
  if (!/^01[0125][0-9]{8}$/.test(cleanPhone)) {
    return res.status(400).json({ error: 'يرجى إدخال رقم هاتف مصري صحيح مكون من 11 رقماً (يبدأ بـ 010 أو 011 أو 012 أو 015)' });
  }
  if (!password || password.length < 6) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف أو أرقام على الأقل' });
  }

  try {
    const { rows: [existing] } = await posDb.query(
      'SELECT id, name, customer_code, password_hash FROM customers WHERE phone=$1 OR extra_phones LIKE $2',
      [cleanPhone, `%${cleanPhone}%`]
    );
    if (existing) {
      return res.status(409).json({
        error: `رقم الهاتف مسجل بالفعل باسم "${existing.name}". يمكنك تسجيل الدخول مباشرة أو طلب استعادة كلمة المرور.`
      });
    }

    const passHash = await hashPassword(password);
    const initialAddresses = [];
    if (address && address.trim()) {
      initialAddresses.push({
        id: 'addr_' + Date.now(),
        title: 'العيادة الرئيسية',
        address: address.trim(),
        city: city || 'القاهرة',
        region: region || ''
      });
    }

    const extraStr = Array.isArray(extra_phones) ? extra_phones.filter(Boolean).join(',') : (extra_phones || '');
    const barcode = await generateUniqueBarcode(posDb);

    const { rows: [ins] } = await posDb.query(
      `INSERT INTO customers (name, phone, password_hash, extra_phones, addresses, source, points_balance, is_verified, barcode, customer_code)
       VALUES ($1, $2, $3, $4, $5, 'website', 0, false, $6, $6)
       RETURNING id`,
      [name.trim(), cleanPhone, passHash, extraStr, JSON.stringify(initialAddresses), barcode]
    );

    const regPtsState = await grantCustomerPoints(posDb, {
      customerId: ins.id,
      points: 50,
      source: 'registration',
      reason: 'نقاط ترحيبية للتسجيل في الموقع',
      dentrustDb,
    });
    const customerCode = barcode;

    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'registration', 'تسجيل حساب جديد من المتجر الإلكتروني + 50 نقطة ترحيبية هدية', $4, 'الموقع')`,
      [ins.id, customerCode, name.trim(), cleanPhone + (extraStr ? `, ${extraStr}` : '')]
    ).catch(() => {});

    // Registration is recorded in customers & customer_audit_logs; NOT in website_order_alerts (which is strictly for actual store purchases!)


    const token = signCustomerToken(ins.id);
    res.status(201).json({
      ok: true,
      ...(token ? { token } : {}),
      must_change_password: false,
      customer: {
        id: ins.id,
        ...(token ? { token } : {}),
        customer_code: customerCode,
        name: name.trim(),
        phone: cleanPhone,
        extra_phones: extraStr,
        addresses: initialAddresses,
        points_balance: regPtsState.points_balance,
        points_expires_at: regPtsState.points_expires_at || null,
        points_days_left: regPtsState.days_left ?? 180,
        total_debt: 0
      }
    });
  } catch (err) {
    console.error('[Customer Register Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي في الخادم' });
  }
});

app.post(`${BASE}/api/customer/login`, async (req, res) => {
  const { identifier, password } = req.body;
  if (!identifier || !identifier.trim()) return res.status(400).json({ error: 'يرجى إدخال رقم الهاتف أو كود العميل' });
  if (!password) return res.status(400).json({ error: 'يرجى إدخال كلمة المرور' });

  const idTrimmed = identifier.trim();
  const clientIp = getClientIp(req);
  const identKey = normalizeIdentifierKey(idTrimmed);
  try {
    const rate = await checkLoginRateLimit(posDb, clientIp, identKey);
    if (rate.blocked) {
      res.set('Retry-After', String(rate.retryAfterSeconds));
      const waitMsg = rate.retryAfterSeconds < 60
        ? `${rate.retryAfterSeconds} ثانية`
        : `${Math.max(1, Math.ceil(rate.retryAfterSeconds / 60))} دقيقة`;
      return res.status(429).json({
        error: `تم تجاوز عدد محاولات تسجيل الدخول الفاشلة. يرجى المحاولة مرة أخرى بعد ${waitMsg}.`,
        retry_after_seconds: rate.retryAfterSeconds,
      });
    }

    const { rows: [customer] } = await posDb.query(
      `SELECT * FROM customers 
       WHERE LOWER(customer_code) = LOWER($1) 
          OR phone = $1 
          OR extra_phones LIKE $2 
       LIMIT 1`,
      [idTrimmed, `%${idTrimmed}%`]
    );

    if (!customer) {
      await recordLoginAttempt(posDb, clientIp, identKey, false);
      return res.status(404).json({ error: 'لم يتم العثور على حساب بهذا الرقم أو الكود' });
    }

    let isValid = false;
    const stored = customer.password_hash;
    if (!stored || stored === '1234567') {
      isValid = (password === '1234567');
    } else if (stored === password) {
      isValid = true;
    } else {
      isValid = await verifyPassword(password, stored);
    }

    if (!isValid) {
      await recordLoginAttempt(posDb, clientIp, identKey, false);
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة. يمكنك استعادة كلمة المرور عبر واتساب خدمة العملاء.' });
    }

    await recordLoginAttempt(posDb, clientIp, identKey, true);
    const addrs = normalizeEgyptianAddresses(customer.addresses, customer.address);
    const ptsState = await enforceCustomerPointsExpiry(posDb, customer.id);

    const custCode = customer.customer_code || customer.barcode || String(100000 + customer.id);
    const token = signCustomerToken(customer.id);
    const mustChangePassword = (!stored || stored === '1234567');

    res.json({
      ok: true,
      ...(token ? { token } : {}),
      must_change_password: mustChangePassword,
      customer: {
        id: customer.id,
        ...(token ? { token } : {}),
        customer_code: custCode,
        barcode: customer.barcode || '',
        is_vip: !!(customer.is_vip || (customer.customer_code && customer.customer_code.toLowerCase().startsWith('vip'))),
        name: customer.name,
        phone: customer.phone,
        extra_phones: customer.extra_phones || '',
        addresses: addrs,
        points_balance: ptsState.points_balance,
        points_expires_at: ptsState.points_expires_at,
        points_days_left: ptsState.days_left,
        total_debt: parseFloat(customer.total_debt || 0)
      }
    });
  } catch (err) {
    console.error('[Customer Login Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي في الخادم' });
  }
});

// Admin-only: issue a single-use, 30-min TTL recovery code (shown once to manager, never logged)
app.post(`${BASE}/api/admin/customer/:cid/issue-reset-code`, async (req, res) => {
  if (!req.session?.user_id || !isMgr(req)) {
    return res.status(403).json({ error: 'غير مصرح — للمدير فقط' });
  }
  const cid = parseInt(req.params.cid, 10);
  if (!cid) return res.status(400).json({ error: 'معرف العميل غير صالح' });
  try {
    const { rows: [customer] } = await posDb.query('SELECT id, name, phone FROM customers WHERE id = $1', [cid]);
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });
    const issued = await issueRecoveryCode(posDb, customer.id, req.session.user_id);
    res.set('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      customer_id: customer.id,
      customer_name: customer.name,
      recovery_code: issued.code,
      expires_at: issued.expires_at,
      ttl_minutes: issued.ttl_minutes,
      single_use: true,
    });
  } catch (err) {
    console.error('[Issue Reset Code Error]:', err.message);
    return res.status(500).json({ error: 'خطأ داخلي في الخادم' });
  }
});

// Customer-facing: confirm single-use recovery code & set a new password (code never echoed in response or logs)
app.post(`${BASE}/api/customer/confirm-reset`, async (req, res) => {
  const { identifier, code, new_password } = req.body || {};
  if (!identifier || !String(identifier).trim()) return res.status(400).json({ error: 'يرجى إدخال رقم الهاتف أو كود العميل' });
  if (!code || !String(code).trim()) return res.status(400).json({ error: 'يرجى إدخال كود الاستعادة' });
  if (!new_password || String(new_password).length < 6) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف أو أرقام على الأقل' });
  }
  const idTrimmed = String(identifier).trim();
  const clientIp = getClientIp(req);
  const identKey = `reset:${normalizeIdentifierKey(idTrimmed)}`;
  try {
    const rate = await checkLoginRateLimit(posDb, clientIp, identKey);
    if (rate.blocked) {
      res.set('Retry-After', String(rate.retryAfterSeconds));
      const waitMsg = rate.retryAfterSeconds < 60
        ? `${rate.retryAfterSeconds} ثانية`
        : `${Math.max(1, Math.ceil(rate.retryAfterSeconds / 60))} دقيقة`;
      return res.status(429).json({
        error: `تم تجاوز عدد محاولات الاستعادة الفاشلة. يرجى المحاولة مرة أخرى بعد ${waitMsg}.`,
        retry_after_seconds: rate.retryAfterSeconds,
      });
    }
    const { rows: [customer] } = await posDb.query(
      `SELECT id FROM customers WHERE LOWER(customer_code) = LOWER($1) OR phone = $1 OR extra_phones LIKE $2 LIMIT 1`,
      [idTrimmed, `%${idTrimmed}%`]
    );
    if (!customer) {
      await recordLoginAttempt(posDb, clientIp, identKey, false);
      return res.status(400).json({ error: 'كود الاستعادة غير صالح أو منتهي الصلاحية' });
    }
    const check = await consumeRecoveryCode(posDb, customer.id, String(code).trim());
    if (!check.ok) {
      await recordLoginAttempt(posDb, clientIp, identKey, false);
      return res.status(400).json({ error: check.error });
    }
    const newHash = await hashPassword(String(new_password));
    await posDb.query('UPDATE customers SET password_hash = $1 WHERE id = $2', [newHash, customer.id]);
    await recordLoginAttempt(posDb, clientIp, identKey, true);
    return res.json({ ok: true, message: 'تم تحديث كلمة المرور بنجاح. يمكنك تسجيل الدخول الآن.' });
  } catch (err) {
    console.error('[Confirm Reset Error]:', err.message);
    return res.status(500).json({ error: 'خطأ داخلي في الخادم' });
  }
});

app.post(`${BASE}/api/customer/change-password`, webCors, requireCustomerAuth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف أو أرقام على الأقل' });
  }
  try {
    const { rows } = await posDb.query('SELECT * FROM customers WHERE id=$1', [req.authCustomerId]);
    const customer = rows[0];
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    let isValid = false;
    const stored = customer.password_hash;
    if (!stored || stored === '1234567') {
      isValid = (current_password === '1234567');
    } else if (stored === current_password) {
      isValid = true;
    } else {
      isValid = await verifyPassword(current_password, stored);
    }
    if (!isValid) return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة' });

    const newHash = await hashPassword(new_password);
    await posDb.query('UPDATE customers SET password_hash=$1 WHERE id=$2', [newHash, customer.id]);

    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'change_password', 'تغيير كلمة المرور من حساب الطبيب بالموقع', $4, 'الموقع')`,
      [customer.id, customer.customer_code || customer.barcode || String(100000 + customer.id), customer.name, customer.phone]
    ).catch(() => {});

    res.json({ ok: true, message: 'تم تغيير كلمة المرور بنجاح' });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/customer/reset-password-admin`, async (req, res) => {
  const { customer_id } = req.body;
  if (!customer_id) return res.status(400).json({ error: 'معرف العميل مطلوب' });
  try {
    const { rows: [customer] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [customer_id]);
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    await posDb.query("UPDATE customers SET password_hash='1234567' WHERE id=$1", [customer_id]);

    const adminName = req.session?.username || 'مدير النظام';
    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'reset_password_admin', 'تم تصفير كلمة المرور إلى 1234567 بواسطة الإدارة', $4, $5)`,
      [customer.id, customer.customer_code || customer.barcode || String(100000 + customer.id), customer.name, customer.phone, adminName]
    ).catch(() => {});

    res.json({ ok: true, message: 'تم تصفير كلمة المرور إلى 1234567 بنجاح' });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/customer/update-profile`, webCors, requireCustomerAuth, async (req, res) => {
  const { new_primary_phone, extra_phones, addresses, avatar_url } = req.body;
  try {
    const { rows } = await posDb.query('SELECT * FROM customers WHERE id=$1', [req.authCustomerId]);
    const customer = rows[0];
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    const changes = [];
    let updatedPrimary = customer.phone;
    if (new_primary_phone && new_primary_phone.trim() !== customer.phone) {
      const cleanNew = new_primary_phone.trim().replace(/\s+/g, '');
      if (!/^01[0125][0-9]{8}$/.test(cleanNew)) {
        return res.status(400).json({ error: 'رقم الهاتف الأساسي الجديد غير صحيح (يجب أن يكون 11 رقماً يبدأ بـ 010/011/012/015)' });
      }
      changes.push(`تعديل الرقم الأساسي من ${customer.phone} إلى ${cleanNew}`);
      updatedPrimary = cleanNew;
    }

    let updatedExtra = customer.extra_phones || '';
    if (extra_phones !== undefined) {
      const extraList = Array.isArray(extra_phones) ? extra_phones.filter(Boolean) : extra_phones.split(',').map(s => s.trim()).filter(Boolean);
      if (extraList.length > 3) {
        return res.status(400).json({ error: 'الحد الأقصى للأرقام الإضافية هو 3 أرقام فقط (إجمالي 4 أرقام مع الأساسي)' });
      }
      const newExtraStr = extraList.join(',');
      if (newExtraStr !== (customer.extra_phones || '')) {
        changes.push(`تعديل قائمة الأرقام الإضافية إلى: ${newExtraStr || 'لا توجد أرقام إضافية'}`);
        updatedExtra = newExtraStr;
      }
    }

    let updatedAddresses = customer.addresses;
    let defCity = customer.city || 'القاهرة';
    let defRegion = customer.region || '';
    let defAddress = customer.address || '';
    let defLat = customer.clinic_lat ?? null;
    let defLng = customer.clinic_lng ?? null;

    if (addresses !== undefined) {
      updatedAddresses = typeof addresses === 'string' ? addresses : JSON.stringify(addresses);
      changes.push('تحديث قائمة عناوين العيادات');
      try {
        const addrList = typeof addresses === 'string' ? JSON.parse(addresses) : addresses;
        if (Array.isArray(addrList) && addrList.length > 0) {
          const def = addrList.find(a => a.is_default) || addrList[0];
          if (def) {
            defCity = def.city || defCity;
            defRegion = def.region || defRegion;
            defAddress = def.address || [def.city, def.region, def.details].filter(Boolean).join(' - ') || defAddress;
            if (def.lat != null && def.lng != null && Number.isFinite(parseFloat(def.lat)) && Number.isFinite(parseFloat(def.lng))) {
              defLat = parseFloat(def.lat);
              defLng = parseFloat(def.lng);
            }
          }
        }
      } catch (_) {}
    }

    let updatedAvatar = customer.avatar_url || null;
    if (avatar_url !== undefined) {
      const av = String(avatar_url || '').trim();
      if (!av) {
        updatedAvatar = null;
      } else if (av.length <= 450000 && (av.startsWith('https://') || av.startsWith('data:image/'))) {
        updatedAvatar = av;
        changes.push('تحديث صورة البروفايل');
      }
    }

    await posDb.query(
      'UPDATE customers SET phone=$1, extra_phones=$2, addresses=$3, city=$4, region=$5, address=$6, clinic_lat=$7, clinic_lng=$8, avatar_url=$9 WHERE id=$10',
      [updatedPrimary, updatedExtra, updatedAddresses, defCity, defRegion, defAddress, defLat, defLng, updatedAvatar, customer.id]
    );

    const allPhonesStr = [updatedPrimary, updatedExtra].filter(Boolean).join(', ');
    if (changes.length > 0) {
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, $2, $3, 'update_profile', $4, $5, 'الموقع')`,
        [customer.id, customer.customer_code || customer.barcode || String(100000 + customer.id), customer.name, changes.join(' | '), allPhonesStr]
      ).catch(() => {});
    }

    let parsedAddrs = [];
    try { parsedAddrs = JSON.parse(updatedAddresses || '[]'); } catch (_) { parsedAddrs = []; }

    res.json({
      ok: true,
      customer: {
        id: customer.id,
        customer_code: customer.customer_code || customer.barcode || String(100000 + customer.id),
        name: customer.name,
        avatar_url: updatedAvatar,
        phone: updatedPrimary,
        extra_phones: updatedExtra,
        addresses: parsedAddrs,
        points_balance: parseInt(customer.points_balance || 0, 10),
        total_debt: parseFloat(customer.total_debt || 0)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// POST /api/customer/redeem — Authoritative server-side gift redemption (DB points_cost + stock deduction + movement log in 1 TX)
app.post([`${BASE}/api/customer/redeem`, '/api/customer/redeem'], webCors, requireCustomerAuth, async (req, res) => {
  const rewardId = parseInt(req.body?.reward_id, 10);
  if (!Number.isInteger(rewardId) || rewardId <= 0) {
    return res.status(400).json({ error: 'معرّف الهدية غير صالح' });
  }

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');

    // 1. Read authoritative reward & cost strictly from loyalty_rewards (NEVER trust client points_cost!)
    const { rows: [reward] } = await client.query(
      `SELECT lr.id, lr.product_id, lr.points_cost, lr.active,
              p.product_name, p.quantity, p.sale_price, p.purchase_price
       FROM loyalty_rewards lr
       JOIN products p ON p.id = lr.product_id
       WHERE lr.id = $1`,
      [rewardId]
    );
    if (!reward || reward.active !== true) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'الهدية غير متاحة' });
    }

    const cost = parseInt(reward.points_cost, 10);
    if (!Number.isFinite(cost) || cost <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'تكلفة الهدية غير مضبوطة في النظام' });
    }

    // 2. Lock product stock row & verify at least 1 unit is available in shop inventory
    const { rows: [lockedProd] } = await client.query(
      'SELECT stock FROM public.products WHERE id = $1 FOR UPDATE',
      [reward.product_id]
    );
    const qtyBefore = parseInt(lockedProd?.stock ?? reward.quantity ?? 0, 10);
    if (qtyBefore < 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'عذراً، هذا المنتج غير متوفر حالياً في المخزون' });
    }

    const { rows: [customer] } = await client.query(
      'SELECT id, name, phone, customer_code, barcode FROM customers WHERE id = $1 FOR UPDATE',
      [req.authCustomerId]
    );
    if (!customer) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'حساب الطبيب غير موجود' });
    }

    // 3. Deduct points FIFO from unexpired ledger lots
    const deductResult = await deductCustomerPointsFifo(client, {
      customerId: customer.id,
      points: cost,
      dentrustDb,
    });
    if (!deductResult.ok) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: deductResult.expired
          ? 'انتهت صلاحية نقاطك. اجمع نقاطاً جديدة مع طلباتك القادمة!'
          : `رصيد نقاطك (${deductResult.points_balance}) لا يكفي لاستبدال هذه الهدية (${cost} نقطة)`
      });
    }

    // 4. Deduct 1 unit from shop stock & log inventory movement ("هدية استبدال")
    const qtyAfter = qtyBefore - 1;
    await client.query(
      'UPDATE products SET quantity = $1 WHERE id = $2',
      [qtyAfter, reward.product_id]
    );

    const giftTitle = reward.product_name || 'هدية عيادة مجانية';
    const code = customer.customer_code || customer.barcode || String(100000 + customer.id);

    await client.query(
      `INSERT INTO product_movement_logs
         (product_id, product_name, movement_type, reference_id, reference_title,
          quantity_change, quantity_before, quantity_after, unit_price, unit_cost, user_name, notes)
       VALUES ($1, $2, 'هدية استبدال', $3, $4, -1, $5, $6, 0, $7, 'الموقع', $8)`,
      [
        reward.product_id,
        giftTitle,
        reward.id,
        `استبدال هدية — ${customer.name}`,
        qtyBefore,
        qtyAfter,
        parseFloat(reward.purchase_price || 0),
        `هدية استبدال للعميل ${customer.name} (${customer.phone || code}) مقابل ${cost} نقطة`,
      ]
    );

    // 5. Audit log & POS staff alert
    await client.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'redeem_gift', $4, $5, 'الموقع')`,
      [customer.id, code, customer.name, `استبدال هدية نقاط: ${giftTitle} بـ ${cost} نقطة (خصم 1 من المخزون)`, customer.phone]
    ).catch(() => {});

    await client.query(
      `INSERT INTO website_order_alerts
         (customer_name, customer_phone, customer_city, customer_address, dentrust_order_id, total_amount, items_count, items_summary, seen)
       VALUES ($1, $2, '', '', 'gift_redeem', 0, 1, $3, false)`,
      [customer.name, customer.phone, `طلب استبدال هدية: ${giftTitle} (${cost} نقطة)`]
    ).catch(() => {});

    await client.query('COMMIT');
    syncProductsNow([reward.product_id]).catch(() => {});

    res.json({
      ok: true,
      success: true,
      message: `تم استبدال ${giftTitle} بنجاح!`,
      new_points_balance: deductResult.points_balance,
      points_expires_at: deductResult.points_expires_at,
      points_days_left: deductResult.days_left ?? 0,
      reward: { id: reward.id, product_id: reward.product_id, name: giftTitle, cost }
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Redeem Gift Error]:', err);
    res.status(500).json({ error: 'حدث خطأ أثناء استبدال الهدية' });
  } finally {
    client.release();
  }
});

// ── Loyalty Rewards API Endpoints (إدارة كتالوج هدايا النقاط) ───────────────
app.get([`${BASE}/api/loyalty-rewards`, '/api/loyalty-rewards'], async (req, res) => {
  try {
    const { rows } = await posDb.query(`
      SELECT lr.id, lr.product_id, lr.points_cost, lr.active, lr.created_at,
             p.product_name, p.sale_price, p.purchase_price, p.quantity, p.category, p.barcode,
             COALESCE(p.image_url, '') as image_url,
             COALESCE(p.description, '') as description
      FROM loyalty_rewards lr
      JOIN products p ON lr.product_id = p.id
      WHERE lr.active = true
      ORDER BY lr.points_cost ASC, lr.id ASC
    `);
    res.json({ ok: true, rewards: rows });
  } catch (err) {
    console.error('[GET /api/loyalty-rewards Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي في جلب الهدايا' });
  }
});

app.post([`${BASE}/api/loyalty-rewards`, '/api/loyalty-rewards'], async (req, res) => {
  if (!req.session?.user_id || (!isMgr(req) && !hasPerm(req, 'customers'))) {
    return res.status(403).json({ error: 'غير مصرح — للإدارة فقط' });
  }
  const { product_id, points_cost } = req.body;
  const pid = parseInt(product_id, 10);
  const cost = parseInt(points_cost, 10);
  if (!pid || isNaN(pid)) return res.status(400).json({ error: 'يرجى اختيار المنتج المراد إضافته كهدية' });
  if (!cost || cost <= 0) return res.status(400).json({ error: 'يرجى تحديد عدد النقاط المطلوبة للاستبدال' });

  try {
    const { rows: [prod] } = await posDb.query('SELECT id, product_name FROM products WHERE id=$1', [pid]);
    if (!prod) return res.status(404).json({ error: 'المنتج غير موجود في المخزن' });

    const { rows: [reward] } = await posDb.query(`
      INSERT INTO loyalty_rewards (product_id, points_cost, active)
      VALUES ($1, $2, true)
      ON CONFLICT (product_id) DO UPDATE SET points_cost=$2, active=true
      RETURNING *
    `, [pid, cost]);

    res.json({ ok: true, reward, message: `تم إضافة "${prod.product_name}" كهدية بـ ${cost} نقطة بنجاح` });
  } catch (err) {
    console.error('[POST /api/loyalty-rewards Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي في حفظ الهدية' });
  }
});

app.delete([`${BASE}/api/loyalty-rewards/:id`, '/api/loyalty-rewards/:id'], async (req, res) => {
  if (!req.session?.user_id || (!isMgr(req) && !hasPerm(req, 'customers'))) {
    return res.status(403).json({ error: 'غير مصرح — للإدارة فقط' });
  }
  const rid = parseInt(req.params.id, 10);
  try {
    await posDb.query('DELETE FROM loyalty_rewards WHERE id=$1', [rid]);
    res.json({ ok: true, message: 'تم إزالة الهدية بنجاح' });
  } catch (err) {
    res.status(500).json({ error: 'خطأ في حذف الهدية' });
  }
});

// ── Customer Profile & Invoices Link Endpoint ──────────────────────────────
app.get([`${BASE}/api/customer/profile`, '/api/customer/profile', `${BASE}/api/customer/orders`, '/api/customer/orders'], webCors, requireCustomerAuth, async (req, res) => {
  try {
    const { rows: [customer] } = await posDb.query(
      'SELECT * FROM customers WHERE id=$1 LIMIT 1',
      [req.authCustomerId]
    );
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    const addrs = normalizeEgyptianAddresses(customer.addresses, customer.address);

    // Query all sales matching customer ID, exact customer name, or normalized doctor name
    const { rows: sales } = await posDb.query(
      `SELECT s.*
       FROM sales s
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       WHERE s.customer_id = $1
          OR ($2 != '' AND (
               LOWER(TRIM(COALESCE(s.customer_name, ''))) = LOWER(TRIM($2))
            OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(s.customer_name, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i'))) = LOWER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i')))
          ))
          OR ($3 != '' AND woa.customer_phone = $3)
       ORDER BY s.date DESC, s.id DESC
       LIMIT 100`,
      [customer.id, (customer.name || '').trim(), (customer.phone || '').trim()]
    );

    // Fetch sale items safely
    const lookupSaleIds = sales.map(s => s.id);
    const lookupItemsMap = {};
    if (lookupSaleIds.length > 0) {
      try {
        const { rows: items } = await posDb.query(
          'SELECT id, sale_id, product_id, product_name, quantity, unit_price, selected_option FROM sale_items WHERE sale_id = ANY($1::int[])',
          [lookupSaleIds]
        );
        for (const it of items) {
          if (!lookupItemsMap[it.sale_id]) lookupItemsMap[it.sale_id] = [];
          lookupItemsMap[it.sale_id].push(it);
        }
      } catch (err) {
        console.warn('[Lookup sale items warning]:', err);
      }
    }
    for (const s of sales) {
      s.items = lookupItemsMap[s.id] || [];
    }

    // Auto-link any matching unlinked sales to this customer permanently in DB
    const unlinkedIds = sales.filter(s => !s.customer_id).map(s => s.id);
    if (unlinkedIds.length > 0) {
      posDb.query('UPDATE sales SET customer_id=$1 WHERE id=ANY($2::int[])', [customer.id, unlinkedIds]).catch(() => {});
    }

    // Intelligent Reverse-Debt Distribution (من الأحدث إلى الأقدم) — مطابقة تامة مع شاشة الكاشير
    let remainingDebtToCover = Math.max(0, parseFloat(customer.total_debt || 0));

    for (const s of sales) {
      let origDebt = 0;
      if (s.payment_method === 'split') {
        try { origDebt = parseFloat(JSON.parse(s.payment_split || '{}').credit || 0); } catch (_) {}
      } else if (s.payment_method === 'credit') {
        origDebt = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(s.amount_received || 0));
      }
      s._origDebt = origDebt;
    }

    for (const s of sales) {
      const isCreditType = (s.payment_method === 'credit' || s.payment_method === 'split');
      if (!isCreditType || s._origDebt <= 0) {
        s._computedRemainingDebt = 0;
        s._computedPaidAmount = parseFloat(s.total_amount || 0);
        s._computedIsPaid = true;
        continue;
      }

      if (remainingDebtToCover > 0) {
        const debtOnThis = Math.min(s._origDebt, remainingDebtToCover);
        const paidOnThis = Math.max(0, s._origDebt - debtOnThis);
        s._computedRemainingDebt = debtOnThis;
        s._computedPaidAmount = paidOnThis;
        s._computedIsPaid = (debtOnThis <= 0.001);
        remainingDebtToCover -= debtOnThis;
      } else {
        s._computedRemainingDebt = 0;
        s._computedPaidAmount = s._origDebt;
        s._computedIsPaid = true;
      }
    }

    const formattedOrders = sales.map(s => {
      const totalAmt = parseFloat(s.total_amount || 0);
      const isCredit = (s.payment_method === 'credit') || (s.payment_method === 'split');
      const isPaid = s._computedIsPaid;
      const isPartial = !isPaid && (s._computedPaidAmount > 0);

      return {
        id: s.id,
        invoice_number: `INV-${s.id}`,
        source: s.source || (s.dentrust_order_id ? 'online' : 'pos'),
        points_earned: parseInt(s.points_earned || 0, 10),
        points_claimed: !!(s.points_claimed || (parseInt(s.points_earned || 0, 10) > 0 && !s.qr_claim_token)),
        total_amount: totalAmt,
        total_price: totalAmt,
        totalPrice: totalAmt,
        orig_debt: s._origDebt,
        paid_amount: s._computedPaidAmount,
        remaining_debt: s._computedRemainingDebt,
        is_partial: isPartial,
        payment_method: s.payment_method || 'cash',
        payment_label: s.payment_method === 'credit' ? 'آجل' : (s.payment_method === 'split' ? 'دفع مقسم' : 'نقدي (كاش)'),
        date: s.date,
        created_at: s.date,
        createdAt: s.date,
        delivery_type: s.delivery_type || 'store_pickup',
        delivery_status: s.delivery_status || 'none',
        tracking_token: s.tracking_token || null,
        clinic_address: s.clinic_address || '',
        is_credit: isCredit,
        is_paid: isPaid,
        credit_paid: isPaid,
        status: isPaid ? 'completed' : (isPartial ? 'partial_credit' : 'credit_unpaid'),
        items: (s.items || []).map(it => ({
          product_name: it.product_name,
          quantity: parseInt(it.quantity || 1, 10),
          unit_price: parseFloat(it.unit_price || 0),
          total: parseFloat(it.unit_price || 0) * parseInt(it.quantity || 1, 10),
          selected_option: it.selected_option
        }))
      };
    });

    formattedOrders.sort((a, b) => {
      const aPaid = (a.is_paid || a.credit_paid) ? 1 : 0;
      const bPaid = (b.is_paid || b.credit_paid) ? 1 : 0;
      if (aPaid !== bPaid) return aPaid - bPaid;
      return new Date(b.date || 0) - new Date(a.date || 0);
    });

    const trueCustomerDebt = parseFloat(customer.total_debt || 0);
    const ptsState = await enforceCustomerPointsExpiry(posDb, customer.id);

    res.json({
      ok: true,
      customer: {
        id: customer.id,
        customer_code: customer.customer_code || customer.barcode || String(100000 + customer.id),
        barcode: customer.barcode || '',
        is_vip: !!(customer.is_vip || (customer.customer_code && customer.customer_code.toLowerCase().startsWith('vip'))),
        name: customer.name,
        phone: customer.phone,
        extra_phones: customer.extra_phones || '',
        addresses: addrs,
        points_balance: ptsState.points_balance,
        points_expires_at: ptsState.points_expires_at,
        points_days_left: ptsState.days_left,
        total_debt: trueCustomerDebt,
        orders: formattedOrders
      }
    });
  } catch (err) {
    console.error('[Customer Profile API Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── Loyalty Helpers & Configurable Per-Lot Points Ledger ──────────────────────
async function enforceCustomerPointsExpiry(dbClient, customerId) {
  if (!customerId) return { points_balance: 0, points_expires_at: null, days_left: null, expired: false };
  try {
    return await reconcileCustomerPoints(dbClient, customerId, dentrustDb);
  } catch (err) {
    console.warn('[enforceCustomerPointsExpiry warning]:', err.message);
    return { points_balance: 0, points_expires_at: null, days_left: null, expired: false };
  }
}

async function calculateEligibleLoyaltyPoints(dbClient, { items = [], discountAmount = 0, promoCode = null, redeemedPoints = 0, isVip = false }) {
  const itemList = Array.isArray(items) ? items : [];
  if ((promoCode && String(promoCode).trim() !== '') || parseInt(redeemedPoints || 0, 10) > 0 || itemList.some(it => it.is_gift)) {
    return { eligibleNetSubtotal: 0, pointsEarned: 0, multiplier: isVip ? 2 : 1 };
  }

  // Group quantities by product_id (excluding gifts) so we detect wholesale tier accurately
  const qtyByPid = {};
  const pids = new Set();
  const names = new Set();
  for (const it of itemList) {
    if (it.is_gift) continue;
    const pid = parseInt(it.product_id || it.productId || 0, 10) || 0;
    const qty = Math.max(1, parseInt(it.quantity || 1, 10));
    if (pid > 0) {
      pids.add(pid);
      qtyByPid[pid] = (qtyByPid[pid] || 0) + qty;
    } else if (it.product_name || it.name) {
      names.add(String(it.product_name || it.name).trim().toLowerCase());
    }
  }

  const prodMetaById = {};
  const prodMetaByName = {};
  try {
    if (pids.size > 0) {
      const { rows } = await dbClient.query(
        'SELECT id, product_name, wholesale_min_qty, wholesale_price, checkbox_values FROM products WHERE id = ANY($1::int[])',
        [Array.from(pids)]
      );
      for (const r of rows) {
        prodMetaById[r.id] = r;
        if (r.product_name) prodMetaByName[String(r.product_name).trim().toLowerCase()] = r;
      }
    }
    if (names.size > 0) {
      const { rows } = await dbClient.query(
        'SELECT id, product_name, wholesale_min_qty, wholesale_price, checkbox_values FROM products WHERE LOWER(TRIM(product_name)) = ANY($1::text[])',
        [Array.from(names)]
      );
      for (const r of rows) {
        prodMetaById[r.id] = r;
        if (r.product_name) prodMetaByName[String(r.product_name).trim().toLowerCase()] = r;
      }
    }
  } catch (_) {}

  let nonWholesaleSubtotal = 0;
  for (const it of itemList) {
    if (it.is_gift || it._wholesaleApplied || it.is_wholesale || it.isBulk) continue;
    const pid = parseInt(it.product_id || it.productId || 0, 10) || 0;
    const pname = String(it.product_name || it.name || '').trim().toLowerCase();
    const prod = (pid && prodMetaById[pid]) || (pname && prodMetaByName[pname]) || null;
    const unitPrice = parseFloat(it.unit_price || it.price || 0) || 0;
    const qty = Math.max(1, parseInt(it.quantity || 1, 10));

    let isBulkItem = false;
    if (prod && parseInt(prod.wholesale_min_qty || 0, 10) > 0) {
      const totalProdQty = (pid && qtyByPid[pid]) ? qtyByPid[pid] : qty;
      if (totalProdQty >= parseInt(prod.wholesale_min_qty, 10)) {
        const selOpt = it.selected_option || it.selectedOption || it._checkbox || null;
        let optExcluded = false;
        let optWhPrice = null;
        if (selOpt && prod.checkbox_values) {
          try {
            const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : prod.checkbox_values;
            const shortKey = selOpt.includes('::') ? selOpt.split('::').pop() : selOpt;
            const optObj = cbv[selOpt] || cbv[shortKey] || null;
            if (optObj && typeof optObj === 'object') {
              optExcluded = !!optObj.exclude_from_bulk;
              if (optObj.wholesale_price != null && parseFloat(optObj.wholesale_price) > 0) {
                optWhPrice = parseFloat(optObj.wholesale_price);
              }
            }
          } catch (_) {}
        }
        const effectiveWhPrice = optExcluded ? null : (optWhPrice || (prod.wholesale_price != null && parseFloat(prod.wholesale_price) > 0 ? parseFloat(prod.wholesale_price) : null));
        if (!optExcluded && effectiveWhPrice != null && unitPrice <= effectiveWhPrice + 0.01) {
          isBulkItem = true;
        }
      }
    }

    if (!isBulkItem) {
      nonWholesaleSubtotal += unitPrice * qty;
    }
  }

  const eligibleNetSubtotal = Math.max(0, nonWholesaleSubtotal - Math.max(0, parseFloat(discountAmount || 0) || 0));
  const multiplier = isVip ? 2 : 1;
  const pointsEarned = Math.floor(eligibleNetSubtotal / 100) * multiplier;
  return { eligibleNetSubtotal: r2(eligibleNetSubtotal), pointsEarned, multiplier };
}

async function revokeLinkedOnlineOrderPoints(dentrustOrderId, reasonLabel = 'إلغاء الطلب') {
  if (!dentrustOrderId) return 0;
  try {
    const { rows: [sale] } = await posDb.query(
      'SELECT id, customer_id, customer_name, points_earned, points_claimed FROM sales WHERE dentrust_order_id::text=$1 ORDER BY id DESC LIMIT 1',
      [String(dentrustOrderId)]
    );
    if (!sale) return 0;
    const pts = parseInt(sale.points_earned || 0, 10);
    if (pts > 0 && sale.customer_id && sale.points_claimed !== false) {
      await posDb.query(
        `UPDATE customers
         SET points_balance = GREATEST(0, COALESCE(points_balance, 0) - $1),
             points_expires_at = CASE WHEN GREATEST(0, COALESCE(points_balance, 0) - $1) <= 0 THEN NULL ELSE points_expires_at END
         WHERE id=$2`,
        [pts, sale.customer_id]
      );
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'points_revoked_cancel', $3, '', 'النظام')`,
        [sale.customer_id, sale.customer_name || '', `خصم ${pts} نقطة تلقائياً بسبب ${reasonLabel} (طلب #${dentrustOrderId})`]
      ).catch(() => {});
    }
    await posDb.query('UPDATE sales SET points_earned=0, points_claimed=FALSE WHERE id=$1', [sale.id]).catch(() => {});
    return pts;
  } catch (err) {
    console.warn('[revokeLinkedOnlineOrderPoints warning]:', err.message);
    return 0;
  }
}

app.get(`${BASE}/api/qr/claim/:token.png`, async (req, res) => {
  const token = String(req.params.token || '').trim();
  if (!token) return res.status(400).send('Invalid token');
  try {
    const claimUrl = `https://dentrust.site/claim-points?token=${encodeURIComponent(token)}`;
    const png = await bwip.toBuffer({ bcid: 'qrcode', text: claimUrl, scale: 4, paddingwidth: 2, paddingheight: 2 });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(png);
  } catch (_) {
    res.status(400).send('Invalid QR');
  }
});

app.get([`${BASE}/api/loyalty/claim-info`, '/api/loyalty/claim-info'], webCors, async (req, res) => {
  const token = String(req.query.token || '').trim();
  if (!token) return res.status(400).json({ ok: false, status: 'invalid', error: 'كود الـ QR غير مكتمل أو غير صالح.' });
  try {
    const { rows: [sale] } = await posDb.query(
      `SELECT id, total_amount, delivery_amount, discount_amount, payment_method, payment_split,
              customer_id, customer_name, points_earned, points_claimed, points_expires_at, date
       FROM sales WHERE qr_claim_token=$1 LIMIT 1`,
      [token]
    );
    if (!sale) {
      return res.status(404).json({ ok: false, status: 'invalid', error: 'كود الـ QR غير صالح أو تم حذف الفاتورة.' });
    }
    let splitCredit = 0;
    if (sale.payment_method === 'split') {
      try { splitCredit = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0); } catch (_) {}
    }
    if (sale.payment_method === 'credit' || splitCredit > 0) {
      return res.status(400).json({ ok: false, status: 'credit_ineligible', error: 'هذه الفاتورة مسجلة آجل ولا تستحق نقاط', sale_id: sale.id });
    }
    if (sale.points_claimed === true) {
      return res.status(400).json({
        ok: false,
        status: 'already_claimed',
        error: 'تم استلام نقاط هذه الفاتورة مسبقاً في حساب الطبيب.',
        sale_id: sale.id,
        points_earned: parseInt(sale.points_earned || 0, 10),
      });
    }
    const { rows: [ret] } = await posDb.query('SELECT COALESCE(SUM(total_refund), 0) AS t FROM returns WHERE sale_id=$1', [sale.id]);
    const netAmt = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(ret?.t || 0));
    if (netAmt <= 0 || parseInt(sale.points_earned || 0, 10) <= 0) {
      return res.status(400).json({ ok: false, status: 'ineligible', error: 'هذه الفاتورة لا تستحق نقاط مكافآت أو تم إرجاعها.', sale_id: sale.id });
    }
    if (sale.points_expires_at && new Date(sale.points_expires_at).getTime() < Date.now()) {
      return res.status(400).json({ ok: false, status: 'expired', error: 'انتهت صلاحية هذا الـ QR (مر أكثر من 30 يوماً على إصدار الفاتورة).', sale_id: sale.id });
    }
    return res.json({
      ok: true,
      status: 'ready',
      sale: {
        id: sale.id,
        date: sale.date,
        total_amount: parseFloat(sale.total_amount || 0),
        points_earned: parseInt(sale.points_earned || 0, 10),
        customer_id: sale.customer_id || null,
        customer_name: sale.customer_name || null,
        expires_at: sale.points_expires_at || null,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'خطأ داخلي' });
  }
});

app.post([`${BASE}/api/loyalty/claim`, '/api/loyalty/claim'], webCors, requireCustomerAuth, async (req, res) => {
  const d = req.body || {};
  const token = String(d.token || '').trim();
  if (!token) return res.status(400).json({ ok: false, status: 'invalid', error: 'كود الـ QR مفقود.' });

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [customer] } = await client.query(
      `SELECT id, name, phone, customer_code, barcode, is_vip, points_balance, points_expires_at
       FROM customers
       WHERE id = $1
       LIMIT 1`,
      [req.authCustomerId]
    );
    if (!customer) {
      await client.query('ROLLBACK');
      return res.status(401).json({ ok: false, require_auth: true, error: 'يرجى تسجيل الدخول بحساب طبيب مسجل لاستلام النقاط.' });
    }

    const { rows: [sale] } = await client.query('SELECT * FROM sales WHERE qr_claim_token=$1 FOR UPDATE', [token]);
    if (!sale) {
      await client.query('ROLLBACK');
      return res.status(404).json({ ok: false, status: 'invalid', error: 'كود الـ QR غير صالح أو تم حذف الفاتورة.' });
    }
    let splitCredit = 0;
    if (sale.payment_method === 'split') {
      try { splitCredit = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0); } catch (_) {}
    }
    if (sale.payment_method === 'credit' || splitCredit > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, status: 'credit_ineligible', error: 'هذه الفاتورة مسجلة آجل ولا تستحق نقاط' });
    }
    if (sale.points_claimed === true) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, status: 'already_claimed', error: 'تم استلام نقاط هذه الفاتورة مسبقاً.' });
    }
    if (sale.points_expires_at && new Date(sale.points_expires_at).getTime() < Date.now()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, status: 'expired', error: 'انتهت صلاحية هذا الـ QR (مر أكثر من 30 يوماً).' });
    }
    if (sale.customer_id && parseInt(sale.customer_id, 10) !== parseInt(customer.id, 10)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ ok: false, status: 'wrong_customer', error: 'هذه الفاتورة مسجلة باسم طبيب آخر ولا يمكن إضافة نقاطها لحساب مختلف.' });
    }

    const { rows: [ret] } = await client.query('SELECT COALESCE(SUM(total_refund), 0) AS t FROM returns WHERE sale_id=$1', [sale.id]);
    const totalRefund = parseFloat(ret?.t || 0);
    let pointsToAdd = parseInt(sale.points_earned || 0, 10);

    // If sale was printed without selecting customer first and claiming doctor is VIP, upgrade calculation cleanly (non-wholesale only)
    if (!sale.customer_id && customer.is_vip) {
      const { rows: sItems } = await client.query('SELECT product_id, product_name, quantity, unit_price, selected_option FROM sale_items WHERE sale_id=$1', [sale.id]);
      const recalc = await calculateEligibleLoyaltyPoints(client, {
        items: sItems,
        discountAmount: parseFloat(sale.discount_amount || 0) + totalRefund,
        promoCode: sale.promo_code,
        redeemedPoints: 0,
        isVip: true,
      });
      if (recalc.pointsEarned > 0) pointsToAdd = recalc.pointsEarned;
    }

    if (pointsToAdd <= 0 || parseFloat(sale.total_amount || 0) - totalRefund <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ ok: false, status: 'ineligible', error: 'هذه الفاتورة لا تستحق نقاط مكافآت.' });
    }

    const qrPtsState = await grantCustomerPoints(client, {
      customerId: customer.id,
      points: pointsToAdd,
      source: 'qr_claim',
      referenceId: sale.id,
      reason: `نقاط فاتورة المحل #${sale.id}`,
      dentrustDb,
    });
    const expiryDays = await getPointsExpiryDays(client);

    await client.query(
      `UPDATE sales
       SET customer_id = COALESCE(customer_id, $1),
           customer_name = COALESCE(NULLIF(customer_name, ''), $2),
           points_earned = $3,
           points_claimed = TRUE,
           points_claimed_at = NOW(),
           points_expires_at = NOW() + make_interval(days => $4)
       WHERE id=$5`,
      [customer.id, customer.name || '', pointsToAdd, expiryDays, sale.id]
    );

    await client.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'qr_points_claimed', $4, $5, 'الموقع (QR)')`,
      [customer.id, customer.customer_code || customer.barcode || '', customer.name || '', `استلام ${pointsToAdd} نقطة من فاتورة المحل #${sale.id} عبر مسح QR (صالحة ${expiryDays} يوم)`, customer.phone || '']
    ).catch(() => {});

    await client.query('COMMIT');

    return res.json({
      ok: true,
      sale_id: sale.id,
      points_added: pointsToAdd,
      new_points_balance: qrPtsState.points_balance,
      points_expires_at: qrPtsState.points_expires_at || null,
      points_days_left: qrPtsState.days_left ?? expiryDays,
      points_days_left: 30,
      message: `🎉 مبروك دكتور ${customer.name}! تم إضافة ${pointsToAdd} نقطة لحسابك (صالحة لمدة 30 يوماً).`,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[POST /api/loyalty/claim Error]:', err);
    res.status(500).json({ ok: false, error: err.message || 'خطأ داخلي أثناء استلام النقاط' });
  } finally {
    client.release();
  }
});

function normalizePromoPhone(p) {
  return String(p || '').replace(/\D/g, '').replace(/^2(?=(01\d{9}|1\d{9}))/, '').replace(/^0?1/, '01').trim();
}

async function recordPromoCodeUsage(dbClient, { code, customerPhone = '', saleId = null, orderId = null, discountAmount = 0 }) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return;
  const normPhone = normalizePromoPhone(customerPhone);
  const { rows: [promo] } = await dbClient.query(
    'SELECT id, usage_count, max_uses, customer_phone, once_per_customer FROM promo_codes WHERE UPPER(code)=$1 LIMIT 1',
    [cleanCode]
  );
  if (!promo) return;
  const nextCount = Number(promo.usage_count || 0) + 1;
  const maxUses = Number(promo.max_uses || 0);
  const isPersonalSingle = Boolean(promo.customer_phone) && promo.once_per_customer !== false;
  const exhaustsCode = (maxUses > 0 && nextCount >= maxUses) || isPersonalSingle;
  await dbClient.query(
    'UPDATE promo_codes SET usage_count = $1, is_active = CASE WHEN $2 THEN FALSE ELSE is_active END WHERE id = $3',
    [nextCount, exhaustsCode, promo.id]
  );
  await dbClient.query(
    `INSERT INTO promo_code_usages (promo_id, code, customer_phone, sale_id, order_id, discount_amount)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [promo.id, cleanCode, normPhone || null, saleId || null, orderId ? String(orderId) : null, r2(discountAmount)]
  );
}

app.post(`${BASE}/api/promo/validate`, webCors, async (req, res) => {
  const cleanCode = String(req.body.code || '').trim().toUpperCase();
  if (!cleanCode) return res.status(400).json({ error: 'كود الخصم مطلوب' });
  const orderTotal = parseFloat(req.body.total_amount ?? req.body.order_total ?? req.body.cartTotal ?? 0) || 0;
  const eligibleSubtotal = req.body.eligible_subtotal != null
    ? (parseFloat(req.body.eligible_subtotal) || 0)
    : orderTotal;
  const customerPhone = normalizePromoPhone(req.body.customer_phone ?? req.body.phone ?? '');

  try {
    const { rows: [promo] } = await posDb.query(
      'SELECT * FROM promo_codes WHERE UPPER(code)=$1 LIMIT 1',
      [cleanCode]
    );
    if (!promo || promo.is_active === false) {
      return res.status(404).json({ error: 'كود الخصم غير صالح أو غير مفعّل' });
    }
    if (promo.expires_at && new Date(promo.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: 'انتهت صلاحية كود الخصم' });
    }
    const maxUses = Number(promo.max_uses || 0);
    if (maxUses > 0 && Number(promo.usage_count || 0) >= maxUses) {
      return res.status(400).json({ error: 'تم استنفاد عدد مرات استخدام هذا الكود' });
    }
    const assignedPhone = normalizePromoPhone(promo.customer_phone || '');
    if (assignedPhone) {
      if (!customerPhone) {
        return res.status(400).json({ error: 'هذا الكود مخصص لعميل محدد — أدخل رقم هاتفك المسجل أولاً' });
      }
      if (assignedPhone !== customerPhone) {
        return res.status(403).json({ error: 'هذا الكود مخصص لحساب عميل آخر' });
      }
    }
    if (promo.once_per_customer !== false && customerPhone) {
      const { rows: usedRows } = await posDb.query(
        'SELECT id FROM promo_code_usages WHERE UPPER(code)=$1 AND customer_phone=$2 LIMIT 1',
        [cleanCode, customerPhone]
      );
      if (usedRows.length > 0) {
        return res.status(400).json({ error: 'لقد قمت باستخدام هذا الكود من قبل' });
      }
      const { rows: legacyUsed } = await posDb.query(
        `SELECT s.id FROM sales s
         JOIN customers c ON c.id = s.customer_id
         WHERE UPPER(s.promo_code)=$1 AND regexp_replace(COALESCE(c.phone,''), '\\D', '', 'g') LIKE '%' || $2 LIMIT 1`,
        [cleanCode, customerPhone.slice(-10)]
      ).catch(() => ({ rows: [] }));
      if (legacyUsed.length > 0) {
        return res.status(400).json({ error: 'لقد قمت باستخدام هذا الكود من قبل' });
      }
    }

    const excludeBulk = promo.exclude_bulk !== false;
    const baseAmount = excludeBulk ? Math.max(0, eligibleSubtotal) : Math.max(0, orderTotal);
    if (excludeBulk && baseAmount <= 0 && orderTotal > 0) {
      return res.status(400).json({ error: 'كود الخصم لا يسري على منتجات الجملة (Buy in Bulk) والشحن' });
    }

    const minOrder = parseFloat(promo.min_order || 0);
    if (minOrder > 0 && baseAmount < minOrder) {
      return res.status(400).json({ error: `هذا الكوبون يتطلب حداً أدنى للطلب بقيمة ${minOrder} ج.م` });
    }

    let discount = 0;
    if (promo.discount_type === 'percentage') {
      discount = (baseAmount * parseFloat(promo.discount_value || 0)) / 100;
    } else {
      discount = Math.min(baseAmount, parseFloat(promo.discount_value || 0));
    }
    discount = r2(discount);

    res.json({
      ok: true,
      promo: {
        id: promo.id,
        code: promo.code,
        discount_type: promo.discount_type,
        discount_value: parseFloat(promo.discount_value || 0),
        discount_amount: discount,
        exclude_bulk: excludeBulk,
        expires_at: promo.expires_at || null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.get(`${BASE}/api/promo/customer-active`, webCors, requireCustomerAuth, async (req, res) => {
  try {
    const { rows: [cust] } = await posDb.query('SELECT phone FROM customers WHERE id=$1 LIMIT 1', [req.authCustomerId]);
    const phone = normalizePromoPhone(cust?.phone || '');
    if (phone.length < 10) return res.json({ promos: [] });
    const { rows } = await posDb.query(
      `SELECT p.id, p.code, p.discount_type, p.discount_value, p.min_order, p.expires_at, p.exclude_bulk
       FROM promo_codes p
       WHERE p.is_active = TRUE
         AND COALESCE(p.customer_phone, '') <> ''
         AND regexp_replace(p.customer_phone, '\\D', '', 'g') LIKE '%' || $1
         AND (p.expires_at IS NULL OR p.expires_at > NOW())
         AND (COALESCE(p.max_uses, 0) = 0 OR COALESCE(p.usage_count, 0) < p.max_uses)
         AND NOT EXISTS (
           SELECT 1 FROM promo_code_usages u
           WHERE UPPER(u.code) = UPPER(p.code) AND u.customer_phone = $2
         )
       ORDER BY p.created_at DESC
       LIMIT 5`,
      [phone.slice(-10), phone]
    );
    res.json({ promos: rows });
  } catch (err) {
    res.json({ promos: [] });
  }
});

// ── Admin Promo Codes CRUD (Manager Only) ─────────────────────────────────────
app.get(`${BASE}/api/admin/promo-codes`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    const { rows } = await posDb.query('SELECT * FROM promo_codes ORDER BY id DESC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/admin/promo-codes`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const d = req.body || {};
  const code = String(d.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'كود الخصم مطلوب' });
  const discountType = d.discount_type === 'fixed' ? 'fixed' : 'percentage';
  const discountValue = parseFloat(d.discount_value || 0);
  if (discountValue <= 0) return res.status(400).json({ error: 'قيمة الخصم يجب أن تكون أكبر من صفر' });
  const minOrder = parseFloat(d.min_order || 0) || 0;
  const maxUses = Math.max(0, parseInt(d.max_uses || 0, 10) || 0);
  const oncePerCust = d.once_per_customer !== false;
  const excludeBulk = d.exclude_bulk !== false;
  const isActive = d.is_active !== false;
  const expiresAt = d.expires_at ? new Date(d.expires_at).toISOString() : null;
  const customerPhone = normalizePromoPhone(d.customer_phone || '') || null;
  const customerName = String(d.customer_name || '').trim() || null;
  const notes = String(d.notes || '').trim() || null;

  try {
    const { rows: [created] } = await posDb.query(
      `INSERT INTO promo_codes
         (code, discount_type, discount_value, min_order, is_active, expires_at, max_uses, once_per_customer, customer_phone, customer_name, exclude_bulk, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [code, discountType, discountValue, minOrder, isActive, expiresAt, maxUses, oncePerCust, customerPhone, customerName, excludeBulk, notes]
    );
    res.status(201).json({ ok: true, promo: created });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'هذا الكود مسجل بالفعل' });
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.put(`${BASE}/api/admin/promo-codes/:id`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const d = req.body || {};
  const pid = parseInt(req.params.id, 10);
  if (!pid) return res.status(400).json({ error: 'معرف غير صالح' });
  try {
    const { rows: [existing] } = await posDb.query('SELECT * FROM promo_codes WHERE id=$1', [pid]);
    if (!existing) return res.status(404).json({ error: 'الكود غير موجود' });
    const code = d.code != null ? String(d.code).trim().toUpperCase() : existing.code;
    const discountType = d.discount_type != null ? (d.discount_type === 'fixed' ? 'fixed' : 'percentage') : existing.discount_type;
    const discountValue = d.discount_value != null ? parseFloat(d.discount_value) : existing.discount_value;
    const minOrder = d.min_order != null ? (parseFloat(d.min_order) || 0) : existing.min_order;
    const isActive = d.is_active != null ? Boolean(d.is_active) : existing.is_active;
    const expiresAt = d.expires_at !== undefined ? (d.expires_at ? new Date(d.expires_at).toISOString() : null) : existing.expires_at;
    const maxUses = d.max_uses != null ? Math.max(0, parseInt(d.max_uses, 10) || 0) : existing.max_uses;
    const oncePerCust = d.once_per_customer != null ? Boolean(d.once_per_customer) : existing.once_per_customer;
    const excludeBulk = d.exclude_bulk != null ? Boolean(d.exclude_bulk) : existing.exclude_bulk;
    const customerPhone = d.customer_phone !== undefined ? (normalizePromoPhone(d.customer_phone) || null) : existing.customer_phone;
    const customerName = d.customer_name !== undefined ? (String(d.customer_name || '').trim() || null) : existing.customer_name;
    const notes = d.notes !== undefined ? (String(d.notes || '').trim() || null) : existing.notes;

    const { rows: [updated] } = await posDb.query(
      `UPDATE promo_codes
       SET code=$1, discount_type=$2, discount_value=$3, min_order=$4, is_active=$5,
           expires_at=$6, max_uses=$7, once_per_customer=$8, customer_phone=$9,
           customer_name=$10, exclude_bulk=$11, notes=$12
       WHERE id=$13 RETURNING *`,
      [code, discountType, discountValue, minOrder, isActive, expiresAt, maxUses, oncePerCust, customerPhone, customerName, excludeBulk, notes, pid]
    );
    res.json({ ok: true, promo: updated });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'هذا الكود مسجل بالفعل' });
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.delete(`${BASE}/api/admin/promo-codes/:id`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    await posDb.query('DELETE FROM promo_codes WHERE id=$1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.get([`${BASE}/api/customer-audit-logs`, '/api/customer-audit-logs'], async (req, res) => {
  try {
    await posDb.query(`CREATE TABLE IF NOT EXISTS customer_audit_logs (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER,
      customer_code TEXT,
      customer_name TEXT,
      action_type TEXT NOT NULL,
      details TEXT,
      current_phones TEXT,
      user_name TEXT DEFAULT 'الموقع',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
    const { rows } = await posDb.query('SELECT * FROM customer_audit_logs ORDER BY id DESC LIMIT 300');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message || 'خطأ داخلي' }); }
});

app.get([`${BASE}/customer-audit-logs`, '/customer-audit-logs'], (req, res) => {
  if (!hasPerm(req, 'customers')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'customer_audit_logs');
});

app.get([`${BASE}/rewards`, '/rewards'], (req, res) => {
  return renderPage(req, res, 'rewards');
});

app.get([`${BASE}/api/website-registrations`, '/api/website-registrations'], async (req, res) => {
  try {
    const { rows } = await posDb.query(
      `SELECT c.*, 
        COALESCE((SELECT COUNT(*) FROM sales WHERE customer_id=c.id), 0) AS orders_count
       FROM customers c 
       WHERE c.source='website' 
       ORDER BY c.id DESC LIMIT 300`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message || 'خطأ داخلي' }); }
});

app.get([`${BASE}/api/website-registrations/count`, '/api/website-registrations/count'], async (req, res) => {
  try {
    const { rows: [row] } = await posDb.query("SELECT COUNT(*) as count FROM customers WHERE source='website'");
    res.json({ count: parseInt(row?.count || 0, 10) });
  } catch (err) { res.status(500).json({ error: err.message || 'خطأ داخلي' }); }
});

app.get([`${BASE}/website-registrations`, '/website-registrations'], (req, res) => {
  if (!hasPerm(req, 'customers')) return res.redirect(`${BASE}/`);
  return renderPage(req, res, 'website_registrations');
});

app.get([`${BASE}/api/customers/:cid`, '/api/customers/:cid'], async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows: [customer] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [cid]);
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });
    res.json({ customer });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

app.get(`${BASE}/api/customers/:cid/orders`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows: [customer] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [cid]);
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    // 1. Fetch all sales by customer_id, customer_name, or website alert phone, with returns joined
    const { rows: sales } = await posDb.query(
      `SELECT s.*,
              COALESCE(ret.total_refunded, 0) AS total_refunded,
              COALESCE(ret.return_count, 0) AS return_count
       FROM sales s
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       LEFT JOIN (
         SELECT sale_id, SUM(total_refund) AS total_refunded, COUNT(*) AS return_count
         FROM returns
         GROUP BY sale_id
       ) ret ON ret.sale_id = s.id
       WHERE s.customer_id = $1
          OR ($2 != '' AND (
               LOWER(TRIM(COALESCE(s.customer_name, ''))) = LOWER(TRIM($2))
            OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(s.customer_name, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i'))) = LOWER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i')))
          ))
          OR ($3 != '' AND woa.customer_phone = $3)
       ORDER BY s.date DESC, s.id DESC`,
      [customer.id, (customer.name || '').trim(), (customer.phone || '').trim()]
    );

    // Fetch sale items safely in one query
    const orderSaleIds = sales.map(s => s.id);
    const orderItemsMap = {};
    if (orderSaleIds.length > 0) {
      try {
        const { rows: items } = await posDb.query(
          'SELECT id, sale_id, product_name, quantity, unit_price, selected_option FROM sale_items WHERE sale_id = ANY($1::int[])',
          [orderSaleIds]
        );
        for (const it of items) {
          if (!orderItemsMap[it.sale_id]) orderItemsMap[it.sale_id] = [];
          orderItemsMap[it.sale_id].push(it);
        }
      } catch (itemErr) {
        console.warn('[Fetch order items warning]:', itemErr);
      }
    }
    for (const s of sales) {
      s.items = orderItemsMap[s.id] || [];
    }

    // Auto-link any matching unlinked sales to this customer permanently
    const unlinkedIds = sales.filter(s => !s.customer_id).map(s => s.id);
    if (unlinkedIds.length > 0) {
      posDb.query('UPDATE sales SET customer_id=$1 WHERE id=ANY($2::int[])', [customer.id, unlinkedIds]).catch(() => {});
    }

    // 2. Intelligent Reverse-Debt Distribution (من الأحدث إلى الأقدم) مع مراعاة المرتجعات
    // The current customer.total_debt represents the outstanding balance on the most recent invoices.
    let remainingDebtToCover = Math.max(0, parseFloat(customer.total_debt || 0));

    // Calculate orig_debt for every invoice first after deducting any returns on it
    for (const s of sales) {
      const totalRefunded = parseFloat(s.total_refunded || 0);
      const netTotal = Math.max(0, parseFloat(s.total_amount || 0) - totalRefunded);
      let origDebt = 0;
      if (s.payment_method === 'split') {
        try {
          const sp = JSON.parse(s.payment_split || '{}');
          origDebt = Math.max(0, parseFloat(sp.credit || 0) - totalRefunded);
        } catch (_) {}
      } else if (s.payment_method === 'credit') {
        origDebt = Math.max(0, netTotal - parseFloat(s.amount_received || 0));
      }
      s._origDebt = origDebt;
      s._netTotal = netTotal;
      s._totalRefunded = totalRefunded;
    }

    // Sales are sorted NEWEST first (s.date DESC, s.id DESC).
    // Allocate remaining customer debt to credit invoices starting from newest to oldest.
    for (const s of sales) {
      const isCreditType = (s.payment_method === 'credit' || s.payment_method === 'split');
      if (!isCreditType || s._origDebt <= 0) {
        s._computedRemainingDebt = 0;
        s._computedPaidAmount = s._netTotal;
        s._computedIsPaid = true;
        continue;
      }

      if (remainingDebtToCover > 0) {
        const debtOnThis = Math.min(s._origDebt, remainingDebtToCover);
        const paidOnThis = Math.max(0, s._origDebt - debtOnThis);
        s._computedRemainingDebt = debtOnThis;
        s._computedPaidAmount = paidOnThis;
        s._computedIsPaid = (debtOnThis <= 0.001);
        remainingDebtToCover -= debtOnThis;
      } else {
        // All active debt is covered by newer invoices -> this older invoice is fully paid!
        s._computedRemainingDebt = 0;
        s._computedPaidAmount = s._origDebt;
        s._computedIsPaid = true;
      }
    }

    // 3. Format final result with unpaid/partial invoices first, then paid ones
    const result = sales.map(s => {
      const isPaid = s._computedIsPaid;
      const isPartial = !isPaid && (s._computedPaidAmount > 0);
      return {
        ...s,
        total_refunded: s._totalRefunded || 0,
        net_total: s._netTotal != null ? s._netTotal : parseFloat(s.total_amount || 0),
        orig_debt: s._origDebt,
        paid_amount: s._computedPaidAmount,
        remaining_debt: s._computedRemainingDebt,
        is_partial: isPartial,
        credit_paid: isPaid,
        sort_key: isPaid ? 1 : 0
      };
    });

    result.sort((a, b) => {
      if (a.sort_key !== b.sort_key) return a.sort_key - b.sort_key;
      return new Date(b.date || 0) - new Date(a.date || 0);
    });

    res.json(result);
  } catch (err) {
    console.error('[GET /api/customers/:cid/orders Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// ── Safe Helpers for Sales Payment Updates & Customer Payments ──────────────
async function safeUpdateSaleCreditStatus(db, saleId, paidAmount, isFullyPaid) {
  const intVal = isFullyPaid ? 1 : 0;
  const boolVal = Boolean(isFullyPaid);
  try {
    await db.query(
      'UPDATE sales SET paid_amount = $1, credit_paid = $2 WHERE id = $3',
      [paidAmount, intVal, saleId]
    );
  } catch (err) {
    if (err.message && (err.message.includes('boolean') || err.message.includes('type'))) {
      await db.query(
        'UPDATE sales SET paid_amount = $1, credit_paid = $2 WHERE id = $3',
        [paidAmount, boolVal, saleId]
      );
    } else if (err.message && err.message.includes('paid_amount')) {
      await db.query('ALTER TABLE sales ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0').catch(() => {});
      try {
        await db.query('UPDATE sales SET paid_amount = $1, credit_paid = $2 WHERE id = $3', [paidAmount, intVal, saleId]);
      } catch (_) {
        await db.query('UPDATE sales SET paid_amount = $1, credit_paid = $2 WHERE id = $3', [paidAmount, boolVal, saleId]);
      }
    } else {
      throw err;
    }
  }
}

async function computeSaleProfitRatio(db, saleId) {
  try {
    const { rows: [s] } = await db.query(
      'SELECT id, total_amount, delivery_amount, discount_amount FROM sales WHERE id=$1',
      [saleId]
    );
    if (!s) return 0;
    const { rows: [profRow] } = await db.query(
      `SELECT COALESCE(SUM(
         GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0))
         * (si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0))
       ), 0) AS items_profit
       FROM sale_items si
       LEFT JOIN (SELECT sale_item_id, SUM(quantity) AS ret_qty FROM return_items GROUP BY sale_item_id) ri ON ri.sale_item_id = si.id
       LEFT JOIN products p ON p.id = si.product_id
       WHERE si.sale_id=$1`,
      [saleId]
    );
    const { rows: [retRow] } = await db.query(
      'SELECT COALESCE(SUM(total_refund), 0) AS refunded FROM returns WHERE sale_id=$1',
      [saleId]
    );
    const netProfit = parseFloat(profRow?.items_profit || 0) - parseFloat(s.discount_amount || 0);
    // Include delivery_amount in denominator because collected payments include delivery fees (delivery has 0 profit)
    const netTotal = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(retRow?.refunded || 0));
    if (netTotal <= 0) return 0;
    return Math.max(-1, Math.min(1, netProfit / netTotal));
  } catch (err) {
    console.error('[computeSaleProfitRatio Error]:', err.message);
    return 0;
  }
}

async function clearManualDebtsIfZero(db, customerId, userName = 'الكاشير') {
  if (!customerId) return 0;
  try {
    const { rows: [cust] } = await db.query('SELECT id, name, COALESCE(total_debt, 0) AS total_debt FROM customers WHERE id=$1', [customerId]);
    if (!cust || parseFloat(cust.total_debt || 0) > 0.01) return 0;
    const { rows: debts } = await db.query('SELECT id, amount, reason FROM customer_manual_debts WHERE customer_id=$1', [customerId]);
    if (!debts || debts.length === 0) return 0;
    const sumCleared = r2(debts.reduce((s, d) => s + parseFloat(d.amount || 0), 0));
    const reasonsTxt = debts.map(d => `${d.reason || 'سلفة'} (${d.amount} ج)`).join('، ');
    await db.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, '', $2, 'clear_manual_debts', $3, '', $4)`,
      [customerId, cust.name || '', `تصفية ${debts.length} سلفة تلقائياً لوصول الدين لصفر (إجمالي ${sumCleared} ج): ${reasonsTxt}`, userName]
    ).catch(() => {});
    await db.query('DELETE FROM customer_manual_debts WHERE customer_id=$1', [customerId]);
    return debts.length;
  } catch (err) {
    console.error('[clearManualDebtsIfZero Error]:', err.message);
    return 0;
  }
}

async function safeInsertCustomerPayment(db, customerId, amount, cashAmount, instapayAmount, note, vodafoneAmount = 0, vodafoneFee = 0, realizedProfit = null, discountAmount = 0) {
  try {
    await db.query(
      'INSERT INTO customer_payments (customer_id, amount, cash_amount, instapay_amount, vodafone_amount, vodafone_fee, realized_profit, discount_amount, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [customerId, amount, cashAmount, instapayAmount, vodafoneAmount, vodafoneFee, realizedProfit, discountAmount, note || '']
    );
  } catch (err) {
    if (err.message && (err.message.includes('column') || err.message.includes('cash_amount') || err.message.includes('instapay_amount') || err.message.includes('vodafone') || err.message.includes('realized_profit') || err.message.includes('discount_amount'))) {
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS cash_amount NUMERIC DEFAULT 0').catch(() => {});
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS instapay_amount NUMERIC DEFAULT 0').catch(() => {});
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS vodafone_amount NUMERIC DEFAULT 0').catch(() => {});
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS vodafone_fee NUMERIC DEFAULT 0').catch(() => {});
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS realized_profit NUMERIC').catch(() => {});
      await db.query('ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0').catch(() => {});
      try {
        await db.query(
          'INSERT INTO customer_payments (customer_id, amount, cash_amount, instapay_amount, vodafone_amount, vodafone_fee, realized_profit, discount_amount, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [customerId, amount, cashAmount, instapayAmount, vodafoneAmount, vodafoneFee, realizedProfit, discountAmount, note || '']
        );
      } catch (_) {
        await db.query(
          'INSERT INTO customer_payments (customer_id, amount, note) VALUES ($1, $2, $3)',
          [customerId, amount, note || '']
        );
      }
    } else {
      throw err;
    }
  }
}

app.post(`${BASE}/api/customers/:cid/pay`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  const d = req.body;
  let cashAmt = r2(Math.max(0, parseFloat(d.cash_amount || 0)));
  let instaAmt = r2(Math.max(0, parseFloat(d.instapay_amount || 0)));
  let vodaAmt = r2(Math.max(0, parseFloat(d.vodafone_amount || 0)));
  const vodaFee = r2(Math.max(0, parseFloat(d.vodafone_fee || 0)));
  const discAmt = r2(Math.max(0, parseFloat(d.discount_amount || 0)));

  if (discAmt > 0 && !isMgr(req)) {
    return res.status(403).json({ error: 'إضافة خصم على الآجل مسموحة للمدير فقط' });
  }

  let paidAmount = r2(Math.max(0, parseFloat(d.amount != null ? d.amount : (cashAmt + instaAmt + vodaAmt))));
  if (cashAmt + instaAmt + vodaAmt === 0 && paidAmount > 0) cashAmt = paidAmount;
  const totalSettled = r2(paidAmount + discAmt);
  if (totalSettled <= 0) {
    return res.status(400).json({ error: 'أدخل مبلغ دفع أو خصم أكبر من صفر' });
  }
  const allocations = Array.isArray(d.allocations) ? d.allocations : null;

  try {
    const { rows: [custRow] } = await posDb.query('SELECT id, name, phone, COALESCE(total_debt, 0) AS total_debt FROM customers WHERE id=$1', [cid]);

    // 1. Update customer total debt (includes both paid money and settlement discount)
    const { rows: [updatedDebtRow] } = await posDb.query(
      'UPDATE customers SET total_debt = GREATEST(0, COALESCE(total_debt, 0) - $1) WHERE id=$2 RETURNING total_debt',
      [totalSettled, cid]
    );

    // 1b. Auto-sync scheduled installments oldest-first (after covering any open unscheduled debt first)
    const dominantWallet = instaAmt > 0 ? 'instapay' : (vodaAmt > 0 ? 'vodafone_cash' : 'cashier_drawer');
    const instSync = await syncInstallmentsOnDebtPayment(posDb, {
      customerId: cid,
      totalSettled,
      prevTotalDebt: parseFloat(custRow?.total_debt || 0),
      walletCode: dominantWallet,
    });

    // 2. Allocate to open invoices (oldest first FIFO) & compute exact realized profit on settled portions
    let totalRealizedProfit = 0;
    if (allocations && allocations.length > 0) {
      // Manual Allocation specified by cashier
      for (const alloc of allocations) {
        const saleId = parseInt(alloc.sale_id, 10);
        const allocAmt = parseFloat(alloc.amount || 0);
        if (saleId && allocAmt > 0) {
          const { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE id=$1 AND customer_id=$2', [saleId, cid]);
          if (sale) {
            let origDebt = 0;
            if (sale.payment_method === 'split') {
              try { origDebt = parseFloat(JSON.parse(sale.payment_split || '{}').credit || 0); } catch (_) {}
            } else {
              origDebt = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(sale.amount_received || 0));
            }
            const { rows: [retR] } = await posDb.query(
              'SELECT COALESCE(SUM(total_refund), 0) AS t FROM returns WHERE sale_id=$1',
              [saleId]
            ).catch(() => ({ rows: [{ t: 0 }] }));
            const netOrigDebt = Math.max(0, origDebt - parseFloat(retR?.t || 0));
            const currentPaid = parseFloat(sale.paid_amount || 0);
            const newPaid = currentPaid + allocAmt;
            const isFullyPaid = (newPaid >= netOrigDebt - 0.001);
            await safeUpdateSaleCreditStatus(posDb, saleId, newPaid, isFullyPaid);
            const ratio = await computeSaleProfitRatio(posDb, saleId);
            totalRealizedProfit += allocAmt * ratio;
          }
        }
      }
    } else if (totalSettled > 0) {
      // Automatic FIFO Allocation across truly open credit invoices (capped at customer's debt before payment)
      totalRealizedProfit = await allocateFifoOpenSales(posDb, {
        customerId: cid,
        settledAmount: totalSettled,
        prevTotalDebt: parseFloat(custRow?.total_debt || 0),
        computeSaleProfitRatio,
        safeUpdateSaleCreditStatus,
      });
    }

    // 3. Insert payment record with exact realized profit, Vodafone details, & manager discount
    await safeInsertCustomerPayment(
      posDb, cid, paidAmount, cashAmt, instaAmt, d.note || '',
      vodaAmt, vodaFee, r2(totalRealizedProfit), discAmt
    );

    if (discAmt > 0) {
      await posDb.query(
        `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
         VALUES ($1, '', $2, 'debt_discount', $3, '', $4)`,
        [cid, custRow?.name || '', `خصم تسوية على الآجل: ${discAmt} ج (مدفوع فعلي: ${paidAmount} ج — إجمالي مخصوم من الدين: ${totalSettled} ج)${d.note ? ' — ' + d.note : ''}`, req.session?.username || 'المدير']
      ).catch(() => {});
    }

    // 4. Clear manual debts automatically if customer's remaining debt reached 0
    const clearedCount = await clearManualDebtsIfZero(posDb, cid, req.session?.username || 'الكاشير');

    // 5. Record actual received payment (NOT settlement discount) into Treasury wallets
    try {
      await ensureTreasuryTables(posDb);
      await recordCustomerPaymentToTreasury(posDb, {
        customerId: cid,
        customerName: custRow?.name || '',
        cashAmount: cashAmt,
        instapayAmount: instaAmt,
        vodafoneAmount: vodaAmt,
        vodafoneFee: vodaFee,
        discountAmount: discAmt,
        notes: d.note || '',
        userName: req.session?.username || 'الكاشير',
      });
    } catch (trPayErr) {
      console.warn('[Treasury Customer Pay Hook Error]:', trPayErr.message);
    }

    res.json({
      ok: true,
      realized_profit: r2(totalRealizedProfit - discAmt),
      gross_realized_profit: r2(totalRealizedProfit),
      discount_amount: discAmt,
      total_settled: totalSettled,
      paid_amount: paidAmount,
      remaining_debt: r2(updatedDebtRow?.total_debt || 0),
      customer_name: custRow?.name || '',
      customer_phone: custRow?.phone || '',
      installments_applied: instSync?.applied || 0,
      installments_settled: instSync?.settledNumbers || [],
      manual_debts_cleared: clearedCount,
      message: clearedCount > 0
        ? `تم تسجيل العملية${discAmt > 0 ? ` (شامل خصم ${discAmt} ج)` : ''} وتصفية ${clearedCount} سلفة تلقائياً لوصول الدين لصفر!`
        : (discAmt > 0 ? `تم تسجيل الدفعة وخصم التسوية (${discAmt} ج) بنجاح!` : 'تم تسجيل الدفعة وتسوية الفواتير بنجاح!')
    });
  } catch (err) {
    console.error('[POST /api/customers/:cid/pay Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي في تسجيل الدفعة' });
  }
});

// POST /api/customers/:cid/reconcile-debt — تثبيت وتوزيع الدين الحالي تنازلياً من أحدث فاتورة لأقدم فاتورة في قاعدة البيانات
app.post([`${BASE}/api/customers/:cid/reconcile-debt`, '/api/customers/:cid/reconcile-debt'], async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows: [customer] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [cid]);
    if (!customer) return res.status(404).json({ error: 'العميل غير موجود' });

    // Fetch all sales matching customer by ID, name, or website alert phone
    const { rows: sales } = await posDb.query(
      `SELECT s.id, s.total_amount, s.amount_received, s.payment_method, s.payment_split, s.paid_amount, s.credit_paid, s.date
       FROM sales s
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       WHERE s.customer_id = $1
          OR ($2 != '' AND (
               LOWER(TRIM(COALESCE(s.customer_name, ''))) = LOWER(TRIM($2))
            OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(s.customer_name, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i'))) = LOWER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i')))
          ))
          OR ($3 != '' AND woa.customer_phone = $3)
       ORDER BY s.date DESC, s.id DESC`,
      [customer.id, (customer.name || '').trim(), (customer.phone || '').trim()]
    );

    // Ensure all these sales are linked to customer
    const unlinked = sales.map(s => s.id);
    if (unlinked.length > 0) {
      await posDb.query('UPDATE sales SET customer_id=$1 WHERE id=ANY($2::int[])', [customer.id, unlinked]).catch(() => {});
    }

    let remainingDebtToCover = Math.max(0, parseFloat(customer.total_debt || 0));

    for (const s of sales) {
      let origDebt = 0;
      if (s.payment_method === 'split') {
        try { origDebt = parseFloat(JSON.parse(s.payment_split || '{}').credit || 0); } catch (_) {}
      } else if (s.payment_method === 'credit') {
        origDebt = Math.max(0, parseFloat(s.total_amount || 0) - parseFloat(s.amount_received || 0));
      }

      const isCreditType = (s.payment_method === 'credit' || s.payment_method === 'split');
      if (!isCreditType || origDebt <= 0) {
        await safeUpdateSaleCreditStatus(posDb, s.id, parseFloat(s.paid_amount || origDebt), true);
        continue;
      }

      if (remainingDebtToCover > 0) {
        const debtOnThis = Math.min(origDebt, remainingDebtToCover);
        const paidOnThis = Math.max(0, origDebt - debtOnThis);
        const isFullyPaid = (debtOnThis <= 0.001);
        await safeUpdateSaleCreditStatus(posDb, s.id, paidOnThis, isFullyPaid);
        remainingDebtToCover -= debtOnThis;
      } else {
        // Debt covered by newer invoices -> mark older invoice fully paid
        await safeUpdateSaleCreditStatus(posDb, s.id, origDebt, true);
      }
    }

    res.json({ ok: true, message: 'تمت تسوية وتوزيع الدين بنجاح على الفواتير' });
  } catch (err) {
    console.error('[POST /api/customers/:cid/reconcile-debt Error]:', err);
    res.status(500).json({ error: err.message || 'خطأ أثناء تسوية وتوزيع الدين' });
  }
});

app.get(`${BASE}/api/customers/:cid/payments`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows } = await posDb.query('SELECT * FROM customer_payments WHERE customer_id=$1 ORDER BY date DESC', [cid]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/customers/:cid/statement`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows: [c] } = await posDb.query('SELECT * FROM customers WHERE id=$1', [cid]);
    if (!c) return res.status(404).json({ error: 'العميل غير موجود' });
    const { rows: creditSales } = await posDb.query(
      `SELECT s.total_amount, s.amount_received, s.payment_method, s.payment_split 
       FROM sales s
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       WHERE (s.customer_id = $1 
          OR ($2 != '' AND (
               LOWER(TRIM(COALESCE(s.customer_name, ''))) = LOWER(TRIM($2))
            OR LOWER(TRIM(REGEXP_REPLACE(COALESCE(s.customer_name, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i'))) = LOWER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '^(دكتور|د\\.|د/|د|dr\\.|dr)\\s+', '', 'i')))
          ))
          OR ($3 != '' AND woa.customer_phone = $3))
         AND s.payment_method IN ('credit','split')`,
      [cid, (c.name || '').trim(), (c.phone || '').trim()]
    );
    let totalInvoiced = 0;
    for (const s of creditSales) {
      if (s.payment_method === 'split') {
        try { totalInvoiced += parseFloat(JSON.parse(s.payment_split || '{}').credit || 0); } catch (_) {}
      } else {
        totalInvoiced += parseFloat(s.total_amount || 0) - parseFloat(s.amount_received || 0);
      }
    }
    const { rows: [tp] } = await posDb.query(
      "SELECT COALESCE(SUM(amount),0) as paid, COALESCE(SUM(COALESCE(discount_amount,0)),0) as disc FROM customer_payments WHERE customer_id=$1",
      [cid]
    ).catch(async () => {
      const fb = await posDb.query("SELECT COALESCE(SUM(amount),0) as paid, 0 as disc FROM customer_payments WHERE customer_id=$1", [cid]);
      return fb;
    });
    const { rows: [tr] } = await posDb.query("SELECT COALESCE(SUM(r.total_refund),0) as t FROM returns r JOIN sales s ON s.id=r.sale_id WHERE s.customer_id=$1 AND s.payment_method IN ('credit','split')", [cid]);
    const { rows: [md] } = await posDb.query("SELECT COALESCE(SUM(amount),0) as t FROM customer_manual_debts WHERE customer_id=$1", [cid]);
    const totalManualDebt = Math.round(parseFloat(md?.t || 0) * 100) / 100;
    totalInvoiced += totalManualDebt;
    const totalReturned = Math.round(parseFloat(tr.t) * 100) / 100;
    const netInvoiced   = Math.round(Math.max(0, totalInvoiced - totalReturned) * 100) / 100;
    const actualPaid    = Math.round(parseFloat(tp?.paid || 0) * 100) / 100;
    const totalDisc     = Math.round(parseFloat(tp?.disc || 0) * 100) / 100;
    res.json({
      total_invoiced: Math.round(totalInvoiced * 100) / 100,
      total_returned: totalReturned,
      net_invoiced:   netInvoiced,
      total_paid:     Math.round((actualPaid + totalDisc) * 100) / 100,
      actual_paid:    actualPaid,
      total_discount: totalDisc,
      remaining: Math.round(parseFloat(c.total_debt) * 100) / 100,
    });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── تعديل بيانات عميل ────────────────────────────────────────────────────────
app.patch([`${BASE}/api/customers/:cid`, '/api/customers/:cid'], async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'customers')) return res.status(403).json({ error: 'غير مصرح' });
  const cid = parseInt(req.params.cid, 10);
  if (isNaN(cid)) return res.status(400).json({ error: 'معرف العميل غير صحيح' });
  const { name, phone, address, installment_plan, addresses, city, region } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'الاسم مطلوب' });
  try {
    let normAddrsJson = null;
    let effectiveCity = city ? String(city).trim() : null;
    let effectiveRegion = region ? String(region).trim() : null;
    let effectiveAddress = address ? String(address).trim() : null;

    if (addresses) {
      const norm = normalizeEgyptianAddresses(addresses, address);
      normAddrsJson = JSON.stringify(norm);
      const def = norm.find(a => a.is_default) || norm[0];
      if (def) {
        effectiveCity = def.city || effectiveCity;
        effectiveRegion = def.region || effectiveRegion;
        effectiveAddress = def.address || def.details || effectiveAddress;
      }
    } else if (effectiveAddress && !effectiveCity) {
      const parsed = parseEgyptianAddress(effectiveAddress);
      if (parsed) {
        effectiveCity = parsed.city;
        effectiveRegion = parsed.region;
        normAddrsJson = JSON.stringify([parsed]);
      }
    }

    let extraPhonesStr = null;
    if (req.body.extra_phones !== undefined) {
      if (Array.isArray(req.body.extra_phones)) {
        extraPhonesStr = req.body.extra_phones.map(p => String(p).trim()).filter(Boolean).join(',');
      } else {
        extraPhonesStr = String(req.body.extra_phones || '').trim();
      }
    }

    const { rowCount } = await posDb.query(
      `UPDATE customers SET
         name             = $1,
         phone            = COALESCE(NULLIF($2,''), phone),
         address          = COALESCE(NULLIF($3,''), address),
         installment_plan = COALESCE(NULLIF($4,''), installment_plan),
         city             = COALESCE(NULLIF($5,''), city),
         region           = COALESCE(NULLIF($6,''), region),
         addresses        = CASE WHEN $7::text IS NOT NULL AND $7::text <> '' THEN $7::jsonb ELSE addresses END,
         extra_phones     = CASE WHEN $9::text IS NOT NULL THEN $9 ELSE extra_phones END
       WHERE id = $8`,
      [name.trim(), (phone||'').trim(), (effectiveAddress||'').trim(), (installment_plan||'').trim(), (effectiveCity||'').trim(), (effectiveRegion||'').trim(), normAddrsJson, cid, extraPhonesStr]
    );
    if (!rowCount) return res.status(404).json({ error: 'العميل غير موجود' });

    if (req.body.points_balance !== undefined && !isNaN(parseInt(req.body.points_balance, 10))) {
      const newPts = parseInt(req.body.points_balance, 10);
      await posDb.query('UPDATE customers SET points_balance=$1 WHERE id=$2', [newPts, cid]);
    }

    if (isMgr(req) && req.body.total_debt !== undefined && !isNaN(parseFloat(req.body.total_debt))) {
      const newDebt = Math.max(0, parseFloat(req.body.total_debt));
      await posDb.query('UPDATE customers SET total_debt=$1 WHERE id=$2', [newDebt, cid]);
    }

    if (req.body.clinic_lat !== undefined && req.body.clinic_lng !== undefined) {
      const latVal = (req.body.clinic_lat === '' || req.body.clinic_lat === null) ? null : parseFloat(req.body.clinic_lat);
      const lngVal = (req.body.clinic_lng === '' || req.body.clinic_lng === null) ? null : parseFloat(req.body.clinic_lng);
      if ((latVal === null && lngVal === null) || (!isNaN(latVal) && !isNaN(lngVal))) {
        await posDb.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC').catch(() => {});
        await posDb.query('ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC').catch(() => {});
        await posDb.query('UPDATE customers SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3', [latVal, lngVal, cid]);
        if (latVal !== null && lngVal !== null) {
          await posDb.query(
            `UPDATE sales SET clinic_lat=$1, clinic_lng=$2
             WHERE customer_id=$3 AND COALESCE(delivery_status, '') NOT IN ('delivered', 'completed', 'cancelled')`,
            [latVal, lngVal, cid]
          ).catch(() => {});
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[PATCH /api/customers/:cid] Error:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── تعديل نقاط ولاء العميل يدوياً للإدارة ─────────────────────────────────────
app.post([`${BASE}/api/customer/update-points`, '/api/customer/update-points'], async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'customers')) return res.status(403).json({ error: 'غير مصرح' });
  const { customer_id, points_balance, reason } = req.body;
  const cid = parseInt(customer_id, 10);
  const pts = parseInt(points_balance, 10);
  if (isNaN(cid) || isNaN(pts) || pts < 0) {
    return res.status(400).json({ error: 'بيانات النقاط غير صحيحة' });
  }
  try {
    const { rows: [cust] } = await posDb.query('SELECT name, points_balance, phone FROM customers WHERE id=$1', [cid]);
    if (!cust) return res.status(404).json({ error: 'العميل غير موجود' });
    const oldPts = parseInt(cust.points_balance || 0, 10);
    await posDb.query(
      `UPDATE customers
       SET points_balance=$1,
           points_expires_at = CASE WHEN $1 <= 0 THEN NULL ELSE COALESCE(points_expires_at, NOW() + INTERVAL '30 days') END
       WHERE id=$2`,
      [pts, cid]
    );

    // سجل تدقيق داخلي للإدارة فقط (لا يظهر للعميل على الموقع)
    await posDb.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'manual_points_edit', $4, $5, $6)`,
      [
        cid,
        '',
        cust.name || '',
        `تعديل يدوي لرصيد النقاط من ${oldPts} إلى ${pts} نقطة${reason ? ' (السبب: ' + reason + ')' : ''}`,
        cust.phone || '',
        req.session?.username || 'الإدارة'
      ]
    ).catch(() => {});

    // مزامنة مع موقع دنت روست في حال وجود حساب مربوط
    if (HAS_WEBSITE_DB && cust.phone) {
      try {
        const client = await dentrustDb.connect();
        try {
          await client.query('UPDATE customers SET points_balance=$1 WHERE phone=$2', [pts, cust.phone.trim()]);
        } finally { client.release(); }
      } catch (_) {}
    }

    res.json({ ok: true, old_points: oldPts, new_points: pts });
  } catch (err) {
    console.error('[POST /api/customer/update-points Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// ── Admin: Adjust customer points by phone (+delta or -delta) with mandatory reason & audit log ──
app.post([`${BASE}/api/admin/customer/adjust-points`, '/api/admin/customer/adjust-points'], async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'customers')) {
    return res.status(403).json({ error: 'غير مصرح — للإدارة فقط' });
  }
  const rawPhone = String(req.body?.phone || '').replace(/\D/g, '').trim();
  const cidParam = req.body?.customer_id != null ? parseInt(req.body.customer_id, 10) : null;
  const delta = parseInt(req.body?.delta, 10);
  const reason = String(req.body?.reason || '').trim();

  if (!rawPhone && (!cidParam || Number.isNaN(cidParam))) {
    return res.status(400).json({ error: 'رقم الهاتف أو معرف العميل مطلوب' });
  }
  if (!Number.isFinite(delta) || delta === 0) {
    return res.status(400).json({ error: 'قيمة التعديل (delta) يجب أن تكون رقماً صحيحاً غير صفري' });
  }
  if (!reason) {
    return res.status(400).json({ error: 'سبب إضافة أو خصم النقاط مطلوب' });
  }

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    let cust = null;
    if (cidParam && !Number.isNaN(cidParam)) {
      const { rows } = await client.query('SELECT id, name, phone, customer_code FROM customers WHERE id=$1 FOR UPDATE', [cidParam]);
      cust = rows[0] || null;
    } else {
      const suffix = rawPhone.slice(-10);
      const { rows } = await client.query(
        `SELECT id, name, phone, customer_code FROM customers
         WHERE phone=$1 OR RIGHT(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 10) = $2
         LIMIT 1 FOR UPDATE`,
        [rawPhone, suffix]
      );
      cust = rows[0] || null;
    }
    if (!cust) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'العميل غير موجود بهذا الرقم' });
    }

    const beforeState = await reconcileCustomerPoints(client, cust.id, null);
    let afterState;
    if (delta > 0) {
      afterState = await grantCustomerPoints(client, {
        customerId: cust.id,
        points: delta,
        source: 'admin_adjust',
        reason,
        dentrustDb,
      });
    } else {
      const ded = await deductCustomerPointsFifo(client, {
        customerId: cust.id,
        points: Math.abs(delta),
        dentrustDb,
      });
      if (!ded.ok) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `رصيد العميل الحالي (${ded.points_balance}) أقل من الكمية المطلوب خصمها (${Math.abs(delta)})`,
        });
      }
      afterState = ded;
    }

    const adminName = req.session?.username || 'الإدارة';
    const actionVerb = delta > 0 ? `إضافة +${delta}` : `خصم ${delta}`;
    await client.query(
      `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
       VALUES ($1, $2, $3, 'admin_adjust_points', $4, $5, $6)`,
      [
        cust.id,
        cust.customer_code || '',
        cust.name || '',
        `${actionVerb} نقطة يدوياً (من ${beforeState.points_balance} إلى ${afterState.points_balance}) — السبب: ${reason}`,
        cust.phone || '',
        adminName,
      ]
    );

    await client.query('COMMIT');
    return res.json({
      ok: true,
      customer_id: cust.id,
      customer_name: cust.name,
      phone: cust.phone,
      old_points: beforeState.points_balance,
      delta,
      new_points: afterState.points_balance,
      points_expires_at: afterState.points_expires_at,
      reason,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[POST /api/admin/customer/adjust-points Error]:', err);
    return res.status(500).json({ error: 'خطأ داخلي أثناء تعديل النقاط' });
  } finally {
    client.release();
  }
});

// ── ترحيل العناوين القديمة يدوياً أو عند الطلب ───────────────────────────────
app.post([`${BASE}/api/customers/migrate-addresses`, '/api/customers/migrate-addresses'], async (req, res) => {
  try {
    const { rows: legacyList } = await posDb.query(`
      SELECT id, name, address, addresses, city, region
      FROM customers
      WHERE (
        addresses IS NULL
        OR addresses::text = '[]'
        OR addresses::text = 'null'
        OR jsonb_array_length(CASE WHEN addresses IS NULL OR addresses::text = 'null' THEN '[]'::jsonb ELSE addresses END) = 0
      )
      AND address IS NOT NULL
      AND TRIM(address) <> ''
    `);

    let migrated = 0;
    const details = [];

    for (const cust of legacyList) {
      const normalized = normalizeEgyptianAddresses(cust.addresses, cust.address);
      if (normalized && normalized.length > 0) {
        const def = normalized.find(a => a.is_default) || normalized[0];
        await posDb.query(
          `UPDATE customers
           SET addresses = $1::jsonb,
               city = COALESCE(NULLIF(city, ''), $2),
               region = COALESCE(NULLIF(region, ''), $3)
           WHERE id = $4`,
          [JSON.stringify(normalized), def.city || 'القاهرة', def.region || '', cust.id]
        );
        migrated++;
        details.push({ id: cust.id, name: cust.name, old: cust.address, parsed: def });
      }
    }

    res.json({ ok: true, migrated_count: migrated, total_found: legacyList.length, details });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ أثناء الترحيل' });
  }
});

// ── دمج عميلين ────────────────────────────────────────────────────────────────
app.post(`${BASE}/api/customers/merge`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'المدير فقط يمكنه دمج العملاء' });
  const keepId = parseInt(req.body.keep_id, 10);
  const dropId = parseInt(req.body.drop_id, 10);
  if (!keepId || !dropId) return res.status(400).json({ error: 'يجب اختيار عميلين' });
  if (keepId === dropId) return res.status(400).json({ error: 'لا يمكن دمج عميل مع نفسه' });
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [keep] } = await client.query('SELECT * FROM customers WHERE id=$1', [keepId]);
    const { rows: [drop] } = await client.query('SELECT * FROM customers WHERE id=$1', [dropId]);
    if (!keep || !drop) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'أحد العملاء غير موجود' }); }
    await client.query('UPDATE sales                SET customer_id=$1 WHERE customer_id=$2', [keepId, dropId]);
    await client.query('UPDATE customer_payments    SET customer_id=$1 WHERE customer_id=$2', [keepId, dropId]);
    await client.query('UPDATE customer_manual_debts SET customer_id=$1 WHERE customer_id=$2', [keepId, dropId]).catch(() => {});
    await client.query('UPDATE installment_schedules SET customer_id=$1 WHERE customer_id=$2', [keepId, dropId]);
    const mergedDebt = parseFloat(keep.total_debt || 0) + parseFloat(drop.total_debt || 0);
    await client.query('UPDATE customers SET total_debt=$1 WHERE id=$2', [mergedDebt, keepId]);
    await client.query('DELETE FROM customers WHERE id=$1', [dropId]);
    await client.query('COMMIT');
    res.json({ ok: true, merged_debt: mergedDebt, kept: keep.name, dropped: drop.name });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  } finally { client.release(); }
});

app.delete([`${BASE}/api/customers/:cid`, '/api/customers/:cid'], async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'customers')) return res.status(403).json({ error: 'غير مصرح' });
  const cid = parseInt(req.params.cid, 10);
  if (isNaN(cid)) return res.status(400).json({ error: 'معرف العميل غير صحيح' });
  try {
    const { rows: [salesCount] } = await posDb.query('SELECT COUNT(*) as count FROM sales WHERE customer_id=$1', [cid]);
    if (parseInt(salesCount?.count || 0, 10) > 0) {
      return res.status(400).json({ error: 'لا يمكن حذف هذا العميل لوجود فواتير ومبيعات سابقة مسجلة باسمه' });
    }
    await posDb.query('DELETE FROM customer_payments WHERE customer_id=$1', [cid]).catch(() => {});
    await posDb.query('DELETE FROM customer_manual_debts WHERE customer_id=$1', [cid]).catch(() => {});
    await posDb.query('DELETE FROM installment_schedules WHERE customer_id=$1', [cid]).catch(() => {});
    await posDb.query('DELETE FROM customer_audit_logs WHERE customer_id=$1', [cid]).catch(() => {});
    const { rowCount } = await posDb.query('DELETE FROM customers WHERE id=$1', [cid]);
    if (!rowCount) return res.status(404).json({ error: 'العميل غير موجود' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[DELETE /api/customers/:cid] Error:', err);
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── Manual Debts ────────────────────────────────────────────────────────────

app.post(`${BASE}/api/customers/:cid/manual-debt`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  const { amount, reason } = req.body;
  if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
    return res.status(400).json({ error: 'أدخل مبلغاً صحيحاً' });
  }
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO customer_manual_debts (customer_id, amount, reason) VALUES ($1,$2,$3)',
      [cid, parseFloat(amount), reason || '']
    );
    await client.query(
      'UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2',
      [parseFloat(amount), cid]
    );
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

app.get(`${BASE}/api/customers/:cid/manual-debts`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM customer_manual_debts WHERE customer_id=$1 ORDER BY date DESC',
      [cid]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/customers/:cid/manual-debt/:did`, async (req, res) => {
  const cid = parseInt(req.params.cid, 10);
  const did = parseInt(req.params.did, 10);
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [debt] } = await client.query('SELECT * FROM customer_manual_debts WHERE id=$1 AND customer_id=$2', [did, cid]);
    if (!debt) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'غير موجود' });
    }
    await client.query('DELETE FROM customer_manual_debts WHERE id=$1', [did]);
    await client.query('UPDATE customers SET total_debt = GREATEST(0, total_debt - $1) WHERE id=$2', [parseFloat(debt.amount || 0), cid]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

// ── API: Expenses ─────────────────────────────────────────────────────────────

app.get(`${BASE}/api/expenses`, async (req, res) => {
  try {
    const period = req.query.period || 'all';
    const pf = periodFilter(period, 'date');
    const { rows } = await posDb.query(`SELECT * FROM expenses WHERE ${pf} AND (title NOT LIKE 'مردود #%' OR title IS NULL) ORDER BY date DESC`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/expenses`, async (req, res) => {
  const d = req.body;
  const walletCode = (d.wallet_code || 'cashier_drawer').trim();
  const amt = parseFloat(d.amount);
  const expDate = d.date || new Date().toISOString().substring(0, 10);
  if (!d.title || !(amt > 0)) return res.status(400).json({ error: 'يرجى إدخال بيان ومبلغ صحيح للمصروف' });
  try {
    await ensureTreasuryTables(posDb);
    const { rows: [exp] } = await posDb.query(
      'INSERT INTO expenses (title, amount, date, wallet_code) VALUES ($1,$2,$3,$4) RETURNING id',
      [d.title, amt, expDate, walletCode]
    );
    await recordTreasuryTx(posDb, {
      txType: 'expense',
      fromWallet: walletCode,
      amount: amt,
      title: `مصروف: ${d.title}`,
      referenceType: 'expense',
      referenceId: exp.id,
      userName: req.session?.username || 'المدير',
    }).catch(() => {});
    res.status(201).json({ ok: true, id: exp.id });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/expenses/:eid`, async (req, res) => {
  const eid = parseInt(req.params.eid, 10);
  try {
    await ensureTreasuryTables(posDb);
    const { rows: [exp] } = await posDb.query('SELECT * FROM expenses WHERE id=$1', [eid]);
    await posDb.query('DELETE FROM expenses WHERE id=$1', [eid]);
    if (exp && parseFloat(exp.amount || 0) > 0) {
      await recordTreasuryTx(posDb, {
        txType: 'expense_delete',
        toWallet: exp.wallet_code || 'cashier_drawer',
        amount: parseFloat(exp.amount),
        title: `إلغاء وحذف مصروف: ${exp.title || '#' + eid}`,
        referenceType: 'expense',
        referenceId: eid,
        userName: req.session?.username || 'المدير',
      }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Extra Profits ────────────────────────────────────────────────────────
app.get(`${BASE}/api/extra-profits`, async (req, res) => {
  try {
    const period = req.query.period || 'all';
    let where = '';
    if (period === 'today') where = `WHERE date::date = CURRENT_DATE`;
    else if (period === 'week')  where = `WHERE date::date >= CURRENT_DATE - INTERVAL '7 days'`;
    else if (period === 'month') where = `WHERE TO_CHAR(date::date,'YYYY-MM') = TO_CHAR(CURRENT_DATE,'YYYY-MM')`;
    const { rows } = await posDb.query(`SELECT * FROM extra_profits ${where} ORDER BY id DESC`);
    res.json(rows);
  } catch (err) { console.error(err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/extra-profits`, async (req, res) => {
  try {
    const { title, amount, date } = req.body;
    if (!title || !amount) return res.status(400).json({ error: 'البيان والمبلغ مطلوبان' });
    const d = date || new Date().toISOString().substring(0, 10);
    const { rows: [row] } = await posDb.query(
      'INSERT INTO extra_profits (title, amount, date) VALUES ($1, $2, $3) RETURNING *',
      [title, parseFloat(amount), d]
    );
    res.json(row);
  } catch (err) { console.error(err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/extra-profits/:id`, async (req, res) => {
  try {
    await posDb.query('DELETE FROM extra_profits WHERE id=$1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Reports ──────────────────────────────────────────────────────────────

function extractSaleCollectedParts(s) {
  const tot = parseFloat(s.total_amount || 0);
  const method = s.payment_method || 'cash';
  let cash = 0, visa = 0, instapay = 0, vodafone = 0, online = 0, creditUncollected = 0, collected = 0;
  if (method === 'credit' || method === 'installment') {
    if (s.payment_split) {
      try {
        const sp = JSON.parse(s.payment_split || '{}');
        cash = parseFloat(sp.cash || 0);
        visa = parseFloat(sp.visa || 0);
        instapay = parseFloat(sp.instapay || 0);
        vodafone = parseFloat(sp.vodafone || 0);
        collected = cash + visa + instapay + vodafone;
      } catch (_) {
        collected = parseFloat(s.amount_received || 0);
        cash = collected;
      }
    } else {
      collected = parseFloat(s.amount_received || 0);
      cash = collected;
    }
    creditUncollected = Math.max(0, tot - collected);
  } else if (method === 'split') {
    try {
      const sp = JSON.parse(s.payment_split || '{}');
      creditUncollected = parseFloat(sp.credit || 0);
      cash = parseFloat(sp.cash || 0);
      visa = parseFloat(sp.visa || 0);
      instapay = parseFloat(sp.instapay || 0);
      vodafone = parseFloat(sp.vodafone || 0);
      collected = cash + visa + instapay + vodafone;
    } catch (_) {
      collected = parseFloat(s.amount_received || 0);
      cash = collected;
    }
  } else {
    collected = tot;
    if (method === 'visa') visa = tot;
    else if (method === 'instapay') instapay = tot;
    else if (method === 'vodafone') vodafone = tot;
    else if (method === 'online') online = tot;
    else cash = tot;
  }
  return { cash, visa, instapay, vodafone, online, creditUncollected, collected };
}

app.get(`${BASE}/api/reports/summary`, async (req, res) => {
  const period = req.query.period || 'month';
  const basis = req.query.basis || 'cash';
  try {
    const df = periodFilter(period, 's.date');
    const ef = periodFilter(period, 'e.date');
    const rf = periodFilter(period, 'r.date');
    const cpf = periodFilter(period, 'cp.date');

    // 1. Accrual Sales Summary
    const { rows: [sdR] } = await posDb.query(
      `SELECT COALESCE(SUM(s.total_amount - COALESCE(s.delivery_amount,0)),0) as r
       FROM sales s WHERE ${df}`
    );
    const { rows: [spR] } = await posDb.query(
      `SELECT COALESCE(SUM(
         si.quantity * (si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0))
       ), 0) as sales_profit
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       LEFT JOIN products p ON p.id = si.product_id
       WHERE ${df}`
    );
    const { rows: [rt] } = await posDb.query(
      `SELECT COALESCE(SUM(r.total_refund),0) as t 
       FROM returns r 
       JOIN sales s ON s.id = r.sale_id 
       WHERE ${df}`
    );
    const { rows: [rpR] } = await posDb.query(
      `SELECT COALESCE(SUM(
         ri.quantity * (ri.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0))
       ), 0) as return_profit
       FROM return_items ri
       JOIN returns r ON r.id = ri.return_id
       JOIN sales s ON s.id = r.sale_id
       LEFT JOIN sale_items si ON si.id = ri.sale_item_id
       LEFT JOIN products p ON p.id = COALESCE(ri.product_id, si.product_id)
       WHERE ${df}`
    );

    const { rows: [et] } = await posDb.query(
      `SELECT COALESCE(SUM(e.amount),0) as t FROM expenses e WHERE ${ef} AND (e.title NOT LIKE 'مردود #%' OR e.title IS NULL)`
    );
    const { rows: [sc] } = await posDb.query(`SELECT COUNT(*) as cnt FROM sales s WHERE ${df}`);
    const pf = period === 'today' ? `WHERE date::date = CURRENT_DATE`
             : period === 'week'  ? `WHERE date::date >= CURRENT_DATE - INTERVAL '7 days'`
             : period === 'month' ? `WHERE TO_CHAR(date::date,'YYYY-MM') = TO_CHAR(CURRENT_DATE,'YYYY-MM')`
             : '';
    const { rows: [epR] } = await posDb.query(
      `SELECT COALESCE(SUM(amount),0) as t FROM extra_profits ${pf}`
    );

    // Customer Debt Payments in this period (exact FIFO realized_profit on new payments, legacy estimate for older rows, plus manager settlement discounts)
    const { rows: cpRows } = await posDb.query(`
      SELECT 
        COALESCE(SUM(amount), 0) AS debt_total,
        COALESCE(SUM(cash_amount), 0) AS debt_cash_sum,
        COALESCE(SUM(instapay_amount), 0) AS debt_insta_sum,
        COALESCE(SUM(vodafone_amount), 0) AS debt_voda_sum,
        COALESCE(SUM(COALESCE(discount_amount, 0)), 0) AS debt_discount_sum,
        COALESCE(SUM(CASE WHEN realized_profit IS NOT NULL THEN realized_profit ELSE 0 END), 0) AS exact_realized_profit,
        COALESCE(SUM(CASE WHEN realized_profit IS NULL THEN amount ELSE 0 END), 0) AS legacy_debt_total,
        COUNT(*) AS cnt
      FROM customer_payments cp
      WHERE ${cpf}
    `).catch(async () => {
      const fb = await posDb.query(`
        SELECT COALESCE(SUM(amount), 0) AS debt_total, COALESCE(SUM(cash_amount), 0) AS debt_cash_sum,
               COALESCE(SUM(instapay_amount), 0) AS debt_insta_sum, 0 AS debt_voda_sum, 0 AS debt_discount_sum,
               0 AS exact_realized_profit, COALESCE(SUM(amount), 0) AS legacy_debt_total, COUNT(*) AS cnt
        FROM customer_payments cp WHERE ${cpf}
      `).catch(() => ({ rows: [{ debt_total: 0, debt_cash_sum: 0, debt_insta_sum: 0, debt_voda_sum: 0, debt_discount_sum: 0, exact_realized_profit: 0, legacy_debt_total: 0, cnt: 0 }] }));
      return fb;
    });

    const rev = parseFloat(sdR.r || 0);
    const refunds = parseFloat(rt.t || 0);
    const netRev = Math.max(0, rev - refunds);

    const salesProfit = parseFloat(spR.sales_profit || 0);
    const returnProfit = parseFloat(rpR.return_profit || 0);
    const { rows: [discR] } = await posDb.query(
      `SELECT COALESCE(SUM(s.discount_amount), 0) as total_discounts FROM sales s WHERE ${df}`
    );
    const debtDiscounts = parseFloat(cpRows[0]?.debt_discount_sum || 0);
    const salesDiscounts = parseFloat(discR?.total_discounts || 0);
    const totalDiscounts = salesDiscounts + debtDiscounts;
    const grossSalesBeforeDebtDisc = salesProfit - returnProfit - salesDiscounts;
    const gross = grossSalesBeforeDebtDisc - debtDiscounts;
    const cost = netRev - gross;
    const exp = parseFloat(et.t || 0);
    const extraProfit = parseFloat(epR.t || 0);
    const netProfit = gross - exp + extraProfit;

    const { rows: payRows } = await posDb.query(
      `SELECT payment_method, COUNT(*) as cnt, SUM(total_amount) as total FROM sales s WHERE ${df} GROUP BY payment_method`
    );

    // 2. Cash Basis Calculations
    const { rows: salesRows } = await posDb.query(`
      SELECT 
        s.id, s.total_amount, s.delivery_amount, s.discount_amount, s.payment_method, s.payment_split, s.amount_received,
        COALESCE(prof.profit, 0) - COALESCE(s.discount_amount, 0) AS sale_profit
      FROM sales s
      LEFT JOIN (
        SELECT si.sale_id,
               SUM((si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0)) * si.quantity) AS profit
        FROM sale_items si
        LEFT JOIN products p ON p.id = si.product_id
        GROUP BY si.sale_id
      ) prof ON prof.sale_id = s.id
      WHERE ${df}
    `).catch(() => ({ rows: [] }));

    let cashSalesCollected = 0;
    let realizedProfitFromSales = 0;
    let payCash = 0;
    let payVisa = 0;
    let payInstapay = 0;
    let payVodafone = 0;
    let payOnline = 0;

    for (const s of salesRows) {
      const tot = parseFloat(s.total_amount || 0);
      const profit = parseFloat(s.sale_profit || 0);
      const parts = extractSaleCollectedParts(s);
      payCash += parts.cash;
      payVisa += parts.visa;
      payInstapay += parts.instapay;
      payVodafone += parts.vodafone;
      payOnline += parts.online;
      cashSalesCollected += parts.collected;
      if (tot > 0) {
        const ratio = Math.min(1, Math.max(0, parts.collected / tot));
        realizedProfitFromSales += profit * ratio;
      }
    }

    const debtTotal = parseFloat(cpRows[0]?.debt_total || 0);
    let debtCash = parseFloat(cpRows[0]?.debt_cash_sum || 0);
    let debtInsta = parseFloat(cpRows[0]?.debt_insta_sum || 0);
    const debtVoda = parseFloat(cpRows[0]?.debt_voda_sum || 0);
    if (debtCash + debtInsta + debtVoda === 0 && debtTotal > 0) {
      debtCash = debtTotal;
    }

    const avgMarginRatio = netRev > 0 ? Math.max(0.05, Math.min(0.40, grossSalesBeforeDebtDisc / netRev)) : 0.20;
    const exactRealized = parseFloat(cpRows[0]?.exact_realized_profit || 0);
    const legacyDebtAmt = parseFloat(cpRows[0]?.legacy_debt_total || 0);
    const debtRealizedProfit = exactRealized + (legacyDebtAmt * avgMarginRatio);

    const totalCashIn = Math.max(0, cashSalesCollected + debtTotal - refunds);
    const cashGrossProfit = realizedProfitFromSales + debtRealizedProfit - returnProfit - debtDiscounts;
    const cashNetProfit = cashGrossProfit - exp + extraProfit;

    const cashDrawerTotal = Math.max(0, payCash + debtCash);
    const instaDrawerTotal = Math.max(0, payInstapay + debtInsta);
    const vodaDrawerTotal = Math.max(0, payVodafone + debtVoda);

    const cashPaymentBreakdown = [
      { payment_method: 'cash', total: cashDrawerTotal, label: '💵 كاش (مبيعات + سداد ديون)' },
      { payment_method: 'instapay', total: instaDrawerTotal, label: '📱 InstaPay (مبيعات + سداد)' },
      { payment_method: 'vodafone', total: vodaDrawerTotal, label: '📲 Vodafone Cash (مبيعات + سداد)' },
      { payment_method: 'visa', total: payVisa, label: '💳 فيزا' },
      { payment_method: 'online', total: payOnline, label: '🌐 أونلاين' },
    ].filter(p => p.total > 0);

    const defProfitSummary = await computeDeferredProfitSummary(posDb);
    const totalDeferredProfit = r2(defProfitSummary.totalDeferredProfit || 0);

    // Return response with both bundles and top-level defaults
    res.json({
      deferred_profit: totalDeferredProfit,
      accrual: {
        revenue: r2(rev), refunds: r2(refunds), net_revenue: r2(netRev),
        cost: r2(cost), gross_profit: r2(gross), expenses: r2(exp), extra_profit: r2(extraProfit), net_profit: r2(netProfit),
        debt_discounts: r2(debtDiscounts),
        deferred_profit: totalDeferredProfit,
        sales_count: parseInt(sc.cnt, 10),
        payment_breakdown: payRows.map(r => ({ ...r, cnt: parseInt(r.cnt, 10), total: parseFloat(r.total || 0) })),
        cash_revenue: r2(payCash), instapay_revenue: r2(payInstapay), vodafone_revenue: r2(payVodafone),
      },
      cash: {
        revenue: r2(totalCashIn), refunds: r2(refunds), net_revenue: r2(totalCashIn),
        cost: r2(Math.max(0, totalCashIn - cashGrossProfit)), gross_profit: r2(cashGrossProfit),
        expenses: r2(exp), extra_profit: r2(extraProfit), net_profit: r2(cashNetProfit),
        debt_discounts: r2(debtDiscounts),
        deferred_profit: totalDeferredProfit,
        sales_cash_collected: r2(cashSalesCollected),
        debt_collected: r2(debtTotal),
        sales_count: parseInt(sc.cnt, 10),
        payment_breakdown: cashPaymentBreakdown,
        cash_revenue: r2(cashDrawerTotal), instapay_revenue: r2(instaDrawerTotal), vodafone_revenue: r2(vodaDrawerTotal),
      },
      // Top-level defaults based on req.query.basis (defaults to cash)
      revenue: basis === 'accrual' ? r2(rev) : r2(totalCashIn),
      refunds: r2(refunds),
      net_revenue: basis === 'accrual' ? r2(netRev) : r2(totalCashIn),
      cost: basis === 'accrual' ? r2(cost) : r2(Math.max(0, totalCashIn - cashGrossProfit)),
      gross_profit: basis === 'accrual' ? r2(gross) : r2(cashGrossProfit),
      expenses: r2(exp),
      extra_profit: r2(extraProfit),
      debt_discounts: r2(debtDiscounts),
      net_profit: basis === 'accrual' ? r2(netProfit) : r2(cashNetProfit),
      sales_count: parseInt(sc.cnt, 10),
      payment_breakdown: basis === 'accrual' ? payRows.map(r => ({ ...r, cnt: parseInt(r.cnt, 10), total: parseFloat(r.total || 0) })) : cashPaymentBreakdown,
      cash_revenue: basis === 'accrual' ? r2(payCash) : r2(cashDrawerTotal),
      instapay_revenue: basis === 'accrual' ? r2(payInstapay) : r2(instaDrawerTotal),
      vodafone_revenue: basis === 'accrual' ? r2(payVodafone) : r2(vodaDrawerTotal),
    });
  } catch (err) { console.error(err); res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/expiry-alerts`, async (req, res) => {
  const months = Math.max(1, parseInt(req.query.months || '3', 10) || 3);
  const days = months * 30;
  try {
    const { rows } = await posDb.query(
      `SELECT * FROM products WHERE expiry_date IS NOT NULL AND quantity > 0 AND expiry_date::date <= CURRENT_DATE + ($1 || ' days')::interval ORDER BY expiry_date`,
      [days]
    );
    const today = new Date().toISOString().substring(0, 10);
    res.json(rows.map(r => ({ ...r, status: String(r.expiry_date) < today ? 'expired' : 'warning' })));
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/reports/top-products`, async (req, res) => {
  const period = req.query.period || 'month';
  try {
    const df = periodFilter(period, 's.date');
    const { rows } = await posDb.query(
      `SELECT si.product_name,
              SUM(GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0))) as total_qty,
              SUM(GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0)) * si.unit_price) as total_revenue
       FROM sale_items si
       JOIN sales s ON s.id=si.sale_id
       LEFT JOIN (
         SELECT sale_item_id, SUM(quantity) as ret_qty
         FROM return_items
         GROUP BY sale_item_id
       ) ri ON ri.sale_item_id = si.id
       WHERE ${df}
       GROUP BY si.product_name
       HAVING SUM(GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0))) > 0
       ORDER BY total_qty DESC LIMIT 20`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/reports/top-customers`, async (req, res) => {
  const period = req.query.period || 'month';
  try {
    const df = periodFilter(period, 's.date');
    const { rows } = await posDb.query(
      `SELECT COALESCE(c.name, s.customer_name, 'عميل نقدي') as customer_name,
              COUNT(DISTINCT s.id) as order_count,
              SUM(GREATEST(0, s.total_amount - COALESCE(ret.refund_amt, 0))) as total_spent
       FROM sales s
       LEFT JOIN customers c ON c.id=s.customer_id
       LEFT JOIN (
         SELECT sale_id, SUM(total_refund) as refund_amt
         FROM returns
         GROUP BY sale_id
       ) ret ON ret.sale_id = s.id
       WHERE ${df}
       GROUP BY COALESCE(c.name, s.customer_name, 'عميل نقدي')
       ORDER BY total_spent DESC LIMIT 20`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/reports/hourly`, async (req, res) => {
  const period = req.query.period || 'today';
  try {
    const df = periodFilter(period, 's.date');
    const { rows } = await posDb.query(
      `SELECT TO_CHAR(s.date::timestamp, 'HH24') as hour, COUNT(*) as cnt, SUM(s.total_amount) as total
       FROM sales s WHERE ${df} GROUP BY hour ORDER BY hour`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Capital, Debt Ratio, Gold/USD Assets & Growth Scale ──────────────────
function deriveGoldKaratRates(gold21) {
  const g21 = Math.max(0, parseFloat(gold21) || 0);
  return {
    gold_21: r2(g21),
    gold_24: r2(g21 * 24 / 21),
    gold_18: r2(g21 * 18 / 21),
    gold_pound: r2(g21 * 8),
  };
}

async function ensureCapitalTables() {
  await posDb.query(`CREATE TABLE IF NOT EXISTS company_assets (
    id SERIAL PRIMARY KEY,
    asset_type TEXT NOT NULL,
    karat INTEGER DEFAULT 21,
    weight_grams NUMERIC DEFAULT 0,
    usd_amount NUMERIC DEFAULT 0,
    purchase_total_egp NUMERIC NOT NULL DEFAULT 0,
    notes TEXT,
    purchase_date TEXT DEFAULT (CURRENT_DATE::text),
    annual_growth_pct NUMERIC DEFAULT 0,
    manual_current_value_egp NUMERIC DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`).catch(() => {});
  await posDb.query('ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS annual_growth_pct NUMERIC DEFAULT 0').catch(() => {});
  await posDb.query('ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS manual_current_value_egp NUMERIC DEFAULT 0').catch(() => {});
  await posDb.query('ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS vehicle_subtype TEXT').catch(() => {});
  await posDb.query(`CREATE TABLE IF NOT EXISTS capital_snapshots (
    snapshot_date TEXT PRIMARY KEY,
    inventory_cost NUMERIC DEFAULT 0,
    inventory_retail NUMERIC DEFAULT 0,
    warehouse_cost NUMERIC DEFAULT 0,
    warehouse_retail NUMERIC DEFAULT 0,
    customer_debts NUMERIC DEFAULT 0,
    assets_value_egp NUMERIC DEFAULT 0,
    assets_cost_egp NUMERIC DEFAULT 0,
    total_capital_egp NUMERIC DEFAULT 0,
    gold_21_rate NUMERIC DEFAULT 0,
    usd_egp_rate NUMERIC DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`).catch(() => {});
}

async function fetchLiveEgyptRates() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const [erRes, auRes] = await Promise.all([
      fetch('https://open.er-api.com/v6/latest/USD', { signal: ctrl.signal }),
      fetch('https://data-asg.goldprice.org/dbXRates/USD', { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } })
    ]);
    const erJson = erRes.ok ? await erRes.json() : null;
    const auJson = auRes.ok ? await auRes.json() : null;
    const usdEgp = parseFloat(erJson?.rates?.EGP || 0);
    const xauUsd = parseFloat(auJson?.items?.[0]?.xauPrice || 0);
    const gold21 = (usdEgp > 0 && xauUsd > 0) ? r2(((xauUsd / 31.1034768) * usdEgp) * (21 / 24)) : 0;
    return { ok: usdEgp > 0 || gold21 > 0, usd_egp: usdEgp > 0 ? r2(usdEgp) : 0, gold_21_egp: gold21 };
  } catch (_) {
    return { ok: false, usd_egp: 0, gold_21_egp: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function getOrRefreshCapitalRates(forceRefresh = false) {
  let saved = { mode: 'auto', gold_21_egp: 3750, usd_egp: 50, updated_at: null, source: 'افتراضي' };
  try {
    const { rows: [row] } = await posDb.query("SELECT value FROM store_settings WHERE key='capital_market_rates'");
    if (row?.value) saved = { ...saved, ...JSON.parse(row.value) };
  } catch (_) {}

  const ageMs = saved.updated_at ? (Date.now() - new Date(saved.updated_at).getTime()) : Infinity;
  const shouldFetch = forceRefresh || (saved.mode !== 'manual' && ageMs > 30 * 60 * 1000);
  if (shouldFetch) {
    const live = await fetchLiveEgyptRates();
    if (live.ok) {
      if (live.usd_egp > 0) saved.usd_egp = live.usd_egp;
      if (live.gold_21_egp > 0) saved.gold_21_egp = live.gold_21_egp;
      saved.mode = forceRefresh ? 'auto' : (saved.mode || 'auto');
      saved.source = 'تحديث تلقائي عالمي';
      saved.updated_at = new Date().toISOString();
      await posDb.query(
        `INSERT INTO store_settings (key, value) VALUES ('capital_market_rates', $1)
         ON CONFLICT (key) DO UPDATE SET value=$1`,
        [JSON.stringify(saved)]
      ).catch(() => {});
      invalidateSettingsCache();
    }
  }
  return saved;
}

function sumProductVariantValuation(prod) {
  const qty = Math.max(0, parseInt(prod.quantity || 0, 10));
  const baseCost = parseFloat(prod.purchase_price || 0);
  const baseSale = parseFloat(prod.sale_price || 0);
  if (!prod.checkbox_values) {
    return { cost: qty * baseCost, retail: qty * baseSale };
  }
  try {
    const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : prod.checkbox_values;
    let optQtySum = 0, optCostSum = 0, optSaleSum = 0, hasOptStock = false;
    const visit = obj => {
      if (!obj || typeof obj !== 'object') return;
      for (const v of Object.values(obj)) {
        if (!v || typeof v !== 'object') continue;
        if (v.stock != null) {
          hasOptStock = true;
          const s = Math.max(0, parseInt(v.stock || 0, 10));
          const c = (v.cost_price != null && parseFloat(v.cost_price) > 0) ? parseFloat(v.cost_price) : baseCost;
          const p = (v.sale_price != null && parseFloat(v.sale_price) > 0) ? parseFloat(v.sale_price) : baseSale;
          optQtySum += s; optCostSum += s * c; optSaleSum += s * p;
        } else {
          visit(v);
        }
      }
    };
    visit(cbv);
    if (hasOptStock && optQtySum > 0) return { cost: optCostSum, retail: optSaleSum };
  } catch (_) {}
  return { cost: qty * baseCost, retail: qty * baseSale };
}

async function computeCapitalSummary(forceRefresh = false) {
  await ensureCapitalTables();
  const rates = await getOrRefreshCapitalRates(forceRefresh);
  const karats = deriveGoldKaratRates(rates.gold_21_egp);
  const usdRate = Math.max(0, parseFloat(rates.usd_egp || 0));

  // 1. Shop inventory valuation
  const { rows: prods } = await posDb.query(
    'SELECT id, quantity, purchase_price, sale_price, checkbox_values FROM products WHERE quantity > 0'
  ).catch(() => ({ rows: [] }));
  let inventoryCost = 0, inventoryRetail = 0;
  for (const p of prods) {
    const v = sumProductVariantValuation(p);
    inventoryCost += v.cost;
    inventoryRetail += v.retail;
  }

  // 2. Warehouse valuation (batches first, fallback to warehouse_items)
  const { rows: whItems } = await posDb.query(
    'SELECT id, quantity, cost_price, sale_price FROM warehouse_items'
  ).catch(() => ({ rows: [] }));
  const { rows: whBatches } = await posDb.query(
    `SELECT warehouse_item_id, COALESCE(SUM(quantity),0) AS qty,
            COALESCE(SUM(quantity * COALESCE(cost_price,0)),0) AS cost_sum
     FROM warehouse_batches WHERE quantity > 0 GROUP BY warehouse_item_id`
  ).catch(() => ({ rows: [] }));
  const batchByItem = {};
  for (const b of whBatches) batchByItem[b.warehouse_item_id] = b;

  let warehouseCost = 0, warehouseRetail = 0;
  for (const w of whItems) {
    const b = batchByItem[w.id];
    const sale = parseFloat(w.sale_price || 0);
    if (b && parseInt(b.qty || 0, 10) > 0) {
      const bq = parseInt(b.qty, 10);
      warehouseCost += parseFloat(b.cost_sum || 0) > 0 ? parseFloat(b.cost_sum) : (bq * parseFloat(w.cost_price || 0));
      warehouseRetail += bq * sale;
    } else if (parseInt(w.quantity || 0, 10) > 0) {
      const wq = parseInt(w.quantity, 10);
      warehouseCost += wq * parseFloat(w.cost_price || 0);
      warehouseRetail += wq * sale;
    }
  }

  // 3. Customer debts
  const { rows: [debtRow] } = await posDb.query(
    `SELECT COALESCE(SUM(GREATEST(0, COALESCE(total_debt,0))),0) AS total_debt,
            COUNT(*) FILTER (WHERE COALESCE(total_debt,0) > 0) AS debtors_count
     FROM customers`
  ).catch(() => ({ rows: [{ total_debt: 0, debtors_count: 0 }] }));
  const customerDebts = r2(debtRow?.total_debt || 0);
  const debtorsCount = parseInt(debtRow?.debtors_count || 0, 10);

  // 4. Company assets (Gold by gram/karat + USD + Real Estate + Vehicles)
  const { rows: assetsRaw } = await posDb.query(
    'SELECT * FROM company_assets ORDER BY purchase_date DESC, id DESC'
  ).catch(() => ({ rows: [] }));
  let assetsValue = 0, assetsCost = 0, totalUsd = 0, totalRealEstate = 0, totalVehicles = 0;
  const goldByKarat = { 24: 0, 21: 0, 18: 0, 218: 0 };
  const byType = {
    gold:        { value: 0, cost: 0, diff: 0, pct: 0, count: 0, monthly_rate_pct: 0, daily_change_egp: 0 },
    usd:         { value: 0, cost: 0, diff: 0, pct: 0, count: 0, monthly_rate_pct: 0, daily_change_egp: 0 },
    real_estate: { value: 0, cost: 0, diff: 0, pct: 0, count: 0, monthly_rate_pct: 0, daily_change_egp: 0 },
    vehicle:     { value: 0, cost: 0, diff: 0, pct: 0, count: 0, monthly_rate_pct: 0, daily_change_egp: 0 },
  };
  const assets = assetsRaw.map(a => {
    const cost = r2(a.purchase_total_egp);
    let curVal = 0;
    let unitRate = 0;
    const pDateMs = a.purchase_date ? new Date(a.purchase_date).getTime() : Date.now();
    const daysElapsed = (!isNaN(pDateMs) && pDateMs < Date.now()) ? Math.max(0, (Date.now() - pDateMs) / (1000 * 60 * 60 * 24)) : 0;
    if (a.asset_type === 'gold') {
      const k = parseInt(a.karat || 21, 10);
      const grams = parseFloat(a.weight_grams || 0);
      unitRate = k === 24 ? karats.gold_24 : (k === 18 ? karats.gold_18 : karats.gold_21);
      curVal = r2(grams * unitRate);
      if (goldByKarat[k] !== undefined) goldByKarat[k] = r2(goldByKarat[k] + grams);
    } else if (a.asset_type === 'usd') {
      const usd = parseFloat(a.usd_amount || 0);
      unitRate = usdRate;
      curVal = r2(usd * usdRate);
      totalUsd = r2(totalUsd + usd);
    } else if (a.asset_type === 'real_estate') {
      const annualPct = Math.max(0, parseFloat(a.annual_growth_pct || 0));
      const manualBase = parseFloat(a.manual_current_value_egp || 0);
      curVal = manualBase > 0 ? r2(manualBase) : r2(cost * (1 + (annualPct / 100) * (daysElapsed / 365)));
      totalRealEstate = r2(totalRealEstate + curVal);
    } else if (a.asset_type === 'vehicle') {
      const depPct = Math.max(0, parseFloat(a.annual_growth_pct || 15));
      const manualBase = parseFloat(a.manual_current_value_egp || 0);
      curVal = manualBase > 0 ? r2(manualBase) : Math.max(0, r2(cost * (1 - (depPct / 100) * (daysElapsed / 365))));
      totalVehicles = r2(totalVehicles + curVal);
    }
    const diff = r2(curVal - cost);
    const monthsElapsed = Math.max(1 / 30, daysElapsed / 30);
    const monthlyRatePct = cost > 0 ? r2(((diff / cost) * 100) / Math.max(1, monthsElapsed)) : 0;
    const dailyChangeEgp = daysElapsed >= 1 ? r2(diff / daysElapsed) : (a.asset_type === 'vehicle' ? r2(-(cost * (parseFloat(a.annual_growth_pct || 15) / 100)) / 365) : 0);

    assetsValue += curVal;
    assetsCost += cost;
    const bucket = byType[a.asset_type];
    if (bucket) {
      bucket.value = r2(bucket.value + curVal);
      bucket.cost = r2(bucket.cost + cost);
      bucket.diff = r2(bucket.diff + diff);
      bucket.daily_change_egp = r2(bucket.daily_change_egp + dailyChangeEgp);
      bucket.count++;
    }
    return {
      ...a,
      karat: parseInt(a.karat || 21, 10),
      weight_grams: parseFloat(a.weight_grams || 0),
      usd_amount: parseFloat(a.usd_amount || 0),
      annual_growth_pct: parseFloat(a.annual_growth_pct || 0),
      manual_current_value_egp: parseFloat(a.manual_current_value_egp || 0),
      vehicle_subtype: a.vehicle_subtype || '',
      purchase_total_egp: cost,
      unit_rate_today: unitRate,
      current_value_egp: curVal,
      profit_loss_egp: diff,
      profit_loss_pct: cost > 0 ? r2((diff / cost) * 100) : 0,
      monthly_rate_pct: monthlyRatePct,
      daily_change_egp: dailyChangeEgp,
    };
  });
  Object.values(byType).forEach(bt => {
    bt.pct = bt.cost > 0 ? r2((bt.diff / bt.cost) * 100) : 0;
    bt.monthly_rate_pct = bt.cost > 0 ? r2((bt.daily_change_egp * 30 / bt.cost) * 100) : 0;
  });

  inventoryCost = r2(inventoryCost);
  inventoryRetail = r2(inventoryRetail);
  warehouseCost = r2(warehouseCost);
  warehouseRetail = r2(warehouseRetail);
  assetsValue = r2(assetsValue);
  assetsCost = r2(assetsCost);
  const assetsGain = r2(assetsValue - assetsCost);

  const totalCapitalCost = r2(inventoryCost + warehouseCost + customerDebts + assetsValue);
  const totalCapitalRetail = r2(inventoryRetail + warehouseRetail + customerDebts + assetsValue);
  const pct = part => totalCapitalCost > 0 ? r2((part / totalCapitalCost) * 100) : 0;

  // Save today's snapshot
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  await posDb.query(
    `INSERT INTO capital_snapshots
       (snapshot_date, inventory_cost, inventory_retail, warehouse_cost, warehouse_retail,
        customer_debts, assets_value_egp, assets_cost_egp, total_capital_egp, gold_21_rate, usd_egp_rate, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
     ON CONFLICT (snapshot_date) DO UPDATE SET
       inventory_cost=$2, inventory_retail=$3, warehouse_cost=$4, warehouse_retail=$5,
       customer_debts=$6, assets_value_egp=$7, assets_cost_egp=$8, total_capital_egp=$9,
       gold_21_rate=$10, usd_egp_rate=$11, updated_at=NOW()`,
    [todayStr, inventoryCost, inventoryRetail, warehouseCost, warehouseRetail,
     customerDebts, assetsValue, assetsCost, totalCapitalCost, karats.gold_21, usdRate]
  ).catch(() => {});

  // 5. Monthly operating P&L + capital growth scale (last 6 months)
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
    const label = dt.toLocaleDateString('ar-EG', { month: 'short', year: '2-digit' });
    months.push({ ym, label, net_profit: 0, capital: 0 });
  }
  const ymSet = new Map(months.map(m => [m.ym, m]));

  const [salesProfRows, salesDiscRows, debtDiscRows, retProfRows, expMonthRows, extraMonthRows, snapRows] = await Promise.all([
    posDb.query(`
      SELECT TO_CHAR(s.date::date, 'YYYY-MM') AS ym,
             COALESCE(SUM(si.quantity * (si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price,0), p.purchase_price, 0))), 0) AS gross
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`
      SELECT TO_CHAR(date::date, 'YYYY-MM') AS ym, COALESCE(SUM(discount_amount),0) AS disc
      FROM sales
      WHERE date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`
      SELECT TO_CHAR(date::date, 'YYYY-MM') AS ym, COALESCE(SUM(COALESCE(discount_amount,0)),0) AS disc
      FROM customer_payments
      WHERE date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`
      SELECT TO_CHAR(s.date::date, 'YYYY-MM') AS ym,
             COALESCE(SUM(ri.quantity * (ri.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price,0), p.purchase_price, 0))), 0) AS ret_prof
      FROM return_items ri
      JOIN returns r ON r.id = ri.return_id
      JOIN sales s ON s.id = r.sale_id
      LEFT JOIN sale_items si ON si.id = ri.sale_item_id
      LEFT JOIN products p ON p.id = COALESCE(ri.product_id, si.product_id)
      WHERE s.date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`
      SELECT TO_CHAR(date::date, 'YYYY-MM') AS ym, COALESCE(SUM(amount),0) AS exp
      FROM expenses
      WHERE date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
        AND (title NOT LIKE 'مردود #%' OR title IS NULL)
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`
      SELECT TO_CHAR(date::date, 'YYYY-MM') AS ym, COALESCE(SUM(amount),0) AS extra
      FROM extra_profits
      WHERE date::date >= (DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '5 months')
      GROUP BY 1
    `).catch(() => ({ rows: [] })),
    posDb.query(`SELECT snapshot_date, total_capital_egp FROM capital_snapshots WHERE snapshot_date >= (CURRENT_DATE - INTERVAL '90 days')::text ORDER BY snapshot_date ASC`).catch(() => ({ rows: [] }))
  ]);

  for (const row of salesProfRows.rows) if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit += parseFloat(row.gross || 0);
  for (const row of salesDiscRows.rows) if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit -= parseFloat(row.disc || 0);
  for (const row of debtDiscRows.rows)  if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit -= parseFloat(row.disc || 0);
  for (const row of retProfRows.rows)   if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit -= parseFloat(row.ret_prof || 0);
  for (const row of expMonthRows.rows)  if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit -= parseFloat(row.exp || 0);
  for (const row of extraMonthRows.rows) if (ymSet.has(row.ym)) ymSet.get(row.ym).net_profit += parseFloat(row.extra || 0);

  // Map latest snapshot per month if available, otherwise walk backwards from current total capital
  // Applying the 50% reinvestment rule: 50% of positive monthly net profit stays in capital (goods or assets)
  const snapByMonth = {};
  for (const s of snapRows.rows) {
    snapByMonth[String(s.snapshot_date).slice(0, 7)] = parseFloat(s.total_capital_egp || 0);
  }
  for (const m of months) {
    m.net_profit = r2(m.net_profit);
    m.reinvested_profit = m.net_profit > 0 ? r2(m.net_profit * 0.5) : m.net_profit;
    m.owner_share = m.net_profit > 0 ? r2(m.net_profit * 0.5) : 0;
  }
  months[months.length - 1].capital = totalCapitalCost;
  for (let i = months.length - 2; i >= 0; i--) {
    const next = months[i + 1];
    if (snapByMonth[months[i].ym]) {
      months[i].capital = r2(snapByMonth[months[i].ym]);
    } else {
      const stripAssetsGain = (i === months.length - 2) ? assetsGain : 0;
      months[i].capital = r2(Math.max(0, next.capital - next.reinvested_profit - stripAssetsGain));
    }
  }

  const curMonth = months[months.length - 1];
  const prevMonth = months[months.length - 2];
  const monthlyChangeEgp = r2(curMonth.capital - prevMonth.capital);
  const monthlyGrowthPct = prevMonth.capital > 0 ? r2((monthlyChangeEgp / prevMonth.capital) * 100) : 0;
  const startCap = months[0].capital;
  const sixMonthChangeEgp = r2(curMonth.capital - startCap);
  const sixMonthGrowthPct = startCap > 0 ? r2((sixMonthChangeEgp / startCap) * 100) : 0;

  let status = 'stable';
  if (monthlyChangeEgp > 100 || curMonth.reinvested_profit > 100) status = 'growing';
  else if (monthlyChangeEgp < -100) status = 'shrinking';

  return {
    total_capital_cost: totalCapitalCost,
    total_capital_retail: totalCapitalRetail,
    breakdown: {
      inventory_cost: inventoryCost,
      inventory_retail: inventoryRetail,
      inventory_pct: pct(inventoryCost),
      warehouse_cost: warehouseCost,
      warehouse_retail: warehouseRetail,
      warehouse_pct: pct(warehouseCost),
      customer_debts: customerDebts,
      debtors_count: debtorsCount,
      debts_pct: pct(customerDebts),
      assets_value: assetsValue,
      assets_cost: assetsCost,
      assets_gain: assetsGain,
      assets_pct: pct(assetsValue),
    },
    rates: {
      mode: rates.mode || 'auto',
      source: rates.source || 'افتراضي',
      updated_at: rates.updated_at,
      usd_egp: usdRate,
      ...karats,
    },
    assets_summary: {
      total_usd: totalUsd,
      gold_grams_24: goldByKarat[24],
      gold_grams_21: goldByKarat[21],
      gold_grams_18: goldByKarat[18],
      gold_grams_pound: goldByKarat[218],
      real_estate_value: totalRealEstate,
      vehicles_value: totalVehicles,
    },
    assets_by_type: byType,
    assets,
    growth_series: months,
    snapshots: snapRows.rows,
    scale_metrics: {
      status,
      reinvestment_rate_pct: 50,
      current_month_profit: curMonth.net_profit,
      current_month_reinvested: curMonth.reinvested_profit,
      current_month_owner_share: curMonth.owner_share,
      prev_month_profit: prevMonth.net_profit,
      assets_gain_egp: assetsGain,
      monthly_change_egp: monthlyChangeEgp,
      monthly_growth_pct: monthlyGrowthPct,
      six_month_change_egp: sixMonthChangeEgp,
      six_month_growth_pct: sixMonthGrowthPct,
    }
  };
}

app.get(`${BASE}/api/accounting/capital`, async (req, res) => {
  if (req.session?.user_id && !hasPerm(req, 'accounting')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  try {
    const data = await computeCapitalSummary(req.query.refresh_rates === '1');
    res.json(data);
  } catch (err) {
    console.error('[GET /api/accounting/capital Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي في حساب رأس المال' });
  }
});

app.post(`${BASE}/api/accounting/capital/rates`, async (req, res) => {
  if (req.session?.user_id && !hasPerm(req, 'accounting')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  try {
    await ensureCapitalTables();
    const { mode, gold_21_egp, usd_egp } = req.body || {};
    if (mode === 'auto') {
      const live = await fetchLiveEgyptRates();
      let prev = { gold_21_egp: 3750, usd_egp: 50 };
      try {
        const { rows: [r] } = await posDb.query("SELECT value FROM store_settings WHERE key='capital_market_rates'");
        if (r?.value) prev = { ...prev, ...JSON.parse(r.value) };
      } catch (_) {}
      const next = {
        mode: 'auto',
        gold_21_egp: live.gold_21_egp > 0 ? live.gold_21_egp : prev.gold_21_egp,
        usd_egp: live.usd_egp > 0 ? live.usd_egp : prev.usd_egp,
        source: live.ok ? 'تحديث تلقائي عالمي' : 'آخر سعر محفوظ (تعذر الجلب التلقائي)',
        updated_at: new Date().toISOString()
      };
      await posDb.query(
        `INSERT INTO store_settings (key, value) VALUES ('capital_market_rates', $1)
         ON CONFLICT (key) DO UPDATE SET value=$1`,
        [JSON.stringify(next)]
      );
      invalidateSettingsCache();
      return res.json({ ok: true, live_fetched: live.ok, rates: { ...next, ...deriveGoldKaratRates(next.gold_21_egp) } });
    }
    const g21 = parseFloat(gold_21_egp);
    const usd = parseFloat(usd_egp);
    if (isNaN(g21) || g21 <= 0 || isNaN(usd) || usd <= 0) {
      return res.status(400).json({ error: 'أدخل سعر صحيح للدهب عيار 21 والدولار أكبر من صفر' });
    }
    const next = {
      mode: 'manual',
      gold_21_egp: r2(g21),
      usd_egp: r2(usd),
      source: 'تعديل يدوي',
      updated_at: new Date().toISOString()
    };
    await posDb.query(
      `INSERT INTO store_settings (key, value) VALUES ('capital_market_rates', $1)
       ON CONFLICT (key) DO UPDATE SET value=$1`,
      [JSON.stringify(next)]
    );
    invalidateSettingsCache();
    res.json({ ok: true, rates: { ...next, ...deriveGoldKaratRates(next.gold_21_egp) } });
  } catch (err) {
    console.error('[POST /api/accounting/capital/rates Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/accounting/capital/assets`, async (req, res) => {
  if (req.session?.user_id && !hasPerm(req, 'accounting')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  try {
    await ensureCapitalTables();
    const {
      asset_type, karat, weight_grams, usd_amount, purchase_total_egp,
      purchase_date, notes, annual_growth_pct, manual_current_value_egp, vehicle_subtype
    } = req.body || {};
    if (!['gold', 'usd', 'real_estate', 'vehicle'].includes(asset_type)) {
      return res.status(400).json({ error: 'نوع الأصل لازم يكون دهب أو دولار أو عقار أو مركبة' });
    }
    const cost = parseFloat(purchase_total_egp);
    if (isNaN(cost) || cost < 0 || ((asset_type === 'real_estate' || asset_type === 'vehicle') && cost <= 0)) {
      return res.status(400).json({ error: 'أدخل سعر شراء صحيح بالجنيه' });
    }
    let k = 21, grams = 0, usd = 0, growthPct = 0, manualVal = 0;
    const vSubtype = asset_type === 'vehicle' ? String(vehicle_subtype || 'scooter').trim() : '';
    if (asset_type === 'gold') {
      k = parseInt(karat || 21, 10);
      if (![24, 21, 18, 218].includes(k)) k = 21;
      grams = parseFloat(weight_grams || 0);
      if (isNaN(grams) || grams <= 0) return res.status(400).json({ error: 'أدخل وزن الدهب بالجرام أكبر من صفر' });
    } else if (asset_type === 'usd') {
      usd = parseFloat(usd_amount || 0);
      if (isNaN(usd) || usd <= 0) return res.status(400).json({ error: 'أدخل المبلغ بالدولار أكبر من صفر' });
    } else if (asset_type === 'real_estate') {
      const gp = parseFloat(annual_growth_pct);
      growthPct = (!isNaN(gp) && gp >= 0) ? gp : 20;
      const mv = parseFloat(manual_current_value_egp || 0);
      manualVal = (!isNaN(mv) && mv > 0) ? r2(mv) : 0;
    } else if (asset_type === 'vehicle') {
      const dp = parseFloat(annual_growth_pct);
      growthPct = (!isNaN(dp) && dp >= 0) ? dp : 15; // annual depreciation % for vehicles
      const mv = parseFloat(manual_current_value_egp || 0);
      manualVal = (!isNaN(mv) && mv > 0) ? r2(mv) : 0;
    }
    const pDate = (purchase_date && /^\d{4}-\d{2}-\d{2}$/.test(purchase_date))
      ? purchase_date
      : new Date().toISOString().slice(0, 10);
    const { rows: [inserted] } = await posDb.query(
      `INSERT INTO company_assets (asset_type, karat, weight_grams, usd_amount, purchase_total_egp, annual_growth_pct, manual_current_value_egp, vehicle_subtype, notes, purchase_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [asset_type, k, grams, usd, r2(cost), growthPct, manualVal, vSubtype, (notes || '').trim(), pDate]
    );
    res.status(201).json({ ok: true, asset: inserted });
  } catch (err) {
    console.error('[POST /api/accounting/capital/assets Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي في حفظ الأصل' });
  }
});

app.put(`${BASE}/api/accounting/capital/assets/:id`, async (req, res) => {
  if (req.session?.user_id && !hasPerm(req, 'accounting')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  try {
    await ensureCapitalTables();
    const id = parseInt(req.params.id, 10);
    const { annual_growth_pct, manual_current_value_egp } = req.body || {};
    const gp = parseFloat(annual_growth_pct);
    const mv = parseFloat(manual_current_value_egp);
    await posDb.query(
      `UPDATE company_assets
       SET annual_growth_pct = COALESCE($1, annual_growth_pct),
           manual_current_value_egp = COALESCE($2, manual_current_value_egp)
       WHERE id=$3`,
      [!isNaN(gp) && gp >= 0 ? gp : null, !isNaN(mv) && mv >= 0 ? r2(mv) : null, id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[PUT /api/accounting/capital/assets Error]:', err);
    res.status(500).json({ error: 'خطأ داخلي في تحديث الأصل' });
  }
});

app.delete(`${BASE}/api/accounting/capital/assets/:id`, async (req, res) => {
  if (req.session?.user_id && !hasPerm(req, 'accounting')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  try {
    await ensureCapitalTables();
    const id = parseInt(req.params.id, 10);
    await posDb.query('DELETE FROM company_assets WHERE id=$1', [id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// ── API: Daily Comprehensive Report (التقرير الإداري والمالي اليومي الشامل) ───
app.get(`${BASE}/api/reports/daily-comprehensive`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'accounting') && !hasPerm(req, 'reports')) {
    return res.status(403).json({ error: 'غير مصرح' });
  }
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const defaultToday = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  let startDate = defaultToday;
  let endDate = defaultToday;
  let periodLabel = 'اليوم';

  const period = req.query.period;
  if (period === 'yesterday') {
    const y = new Date();
    y.setDate(y.getDate() - 1);
    startDate = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
    endDate = startDate;
    periodLabel = 'أمس';
  } else if (period === 'week') {
    const w = new Date();
    w.setDate(w.getDate() - 6);
    startDate = `${w.getFullYear()}-${pad(w.getMonth() + 1)}-${pad(w.getDate())}`;
    endDate = defaultToday;
    periodLabel = 'آخر 7 أيام';
  } else if (period === 'month') {
    startDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    endDate = defaultToday;
    periodLabel = 'هذا الشهر';
  } else if (req.query.start_date && req.query.end_date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.start_date) && /^\d{4}-\d{2}-\d{2}$/.test(req.query.end_date)) {
    startDate = req.query.start_date;
    endDate = req.query.end_date;
    periodLabel = startDate === endDate ? startDate : `من ${startDate} إلى ${endDate}`;
  } else if (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
    startDate = req.query.date;
    endDate = req.query.date;
    periodLabel = startDate;
  }

  try {
    // 1. Sales summary in this date range (Accrual basis)
    const { rows: [salesSummary] } = await posDb.query(`
      SELECT 
        COUNT(s.id) AS invoices_count,
        COALESCE(SUM(s.total_amount + COALESCE(s.discount_amount, 0)), 0) AS gross_sales,
        COALESCE(SUM(s.discount_amount), 0) AS total_discounts,
        COALESCE(SUM(s.delivery_amount), 0) AS total_delivery,
        COALESCE(SUM(s.total_amount - COALESCE(s.delivery_amount, 0)), 0) AS net_sales,
        COALESCE(SUM(CASE WHEN s.source = 'online' OR s.dentrust_order_id IS NOT NULL THEN s.total_amount - COALESCE(s.delivery_amount, 0) ELSE 0 END), 0) AS online_sales,
        COALESCE(SUM(CASE WHEN s.source = 'online' OR s.dentrust_order_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS online_count,
        COALESCE(SUM(CASE WHEN COALESCE(s.source, 'pos') != 'online' AND s.dentrust_order_id IS NULL THEN s.total_amount - COALESCE(s.delivery_amount, 0) ELSE 0 END), 0) AS pos_sales,
        COALESCE(SUM(CASE WHEN COALESCE(s.source, 'pos') != 'online' AND s.dentrust_order_id IS NULL THEN 1 ELSE 0 END), 0) AS pos_count
      FROM sales s
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
    `, [startDate, endDate]).catch(() => ({ rows: [{}] }));

    // COGS (Cost of goods sold in this period)
    const { rows: [cogsSummary] } = await posDb.query(`
      SELECT 
        COALESCE(SUM(
          si.quantity * COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0)
        ), 0) AS total_cogs
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
    `, [startDate, endDate]).catch(() => ({ rows: [{ total_cogs: 0 }] }));

    // Raw sales profit from item unit prices minus purchase costs
    const { rows: [spRow] } = await posDb.query(`
      SELECT COALESCE(SUM(
        si.quantity * (si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0))
      ), 0) AS raw_sales_profit
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
    `, [startDate, endDate]).catch(() => ({ rows: [{ raw_sales_profit: 0 }] }));

    // Expenses in this period
    const { rows: expensesList } = await posDb.query(`
      SELECT id, title, amount, date
      FROM expenses
      WHERE date::date >= $1::date AND date::date <= $2::date
        AND (title NOT LIKE 'مردود #%' OR title IS NULL)
      ORDER BY id ASC
    `, [startDate, endDate]).catch(() => ({ rows: [] }));

    const totalExpenses = expensesList.reduce((sum, e) => sum + parseFloat(e.amount || 0), 0);

    // Payment methods breakdown (Accrual / invoices issue method)
    const { rows: accrualPaymentBreakdown } = await posDb.query(`
      SELECT 
        COALESCE(s.payment_method, 'cash') AS payment_method,
        COALESCE(SUM(s.total_amount), 0) AS total,
        COUNT(s.id) AS cnt
      FROM sales s
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
      GROUP BY s.payment_method
      ORDER BY total DESC
    `, [startDate, endDate]).catch(() => ({ rows: [] }));

    // Refunds / Returns in this period
    const { rows: [refundsSummary] } = await posDb.query(`
      SELECT COALESCE(SUM(total_refund), 0) AS total_refunds
      FROM returns
      WHERE date::date >= $1::date AND date::date <= $2::date
    `, [startDate, endDate]).catch(() => ({ rows: [{ total_refunds: 0 }] }));

    const grossSales = parseFloat(salesSummary?.gross_sales || 0);
    const salesDiscounts = parseFloat(salesSummary?.total_discounts || 0);
    const netSales = parseFloat(salesSummary?.net_sales || 0);
    const totalCogs = parseFloat(cogsSummary?.total_cogs || 0);
    const rawProfit = parseFloat(spRow?.raw_sales_profit || 0);
    const accrualGrossProfitSalesOnly = rawProfit - salesDiscounts;
    const refunds = parseFloat(refundsSummary?.total_refunds || 0);

    // ── CASH BASIS CALCULATIONS ──────────────────────────────────────────
    // Fetch individual sales with profits to compute exact cash collected & realized profit
    const { rows: salesRows } = await posDb.query(`
      SELECT 
        s.id, s.total_amount, s.delivery_amount, s.discount_amount, s.payment_method, s.payment_split, s.amount_received,
        COALESCE(prof.profit, 0) - COALESCE(s.discount_amount, 0) AS sale_profit
      FROM sales s
      LEFT JOIN (
        SELECT si.sale_id,
               SUM((si.unit_price - COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0)) * si.quantity) AS profit
        FROM sale_items si
        LEFT JOIN products p ON p.id = si.product_id
        GROUP BY si.sale_id
      ) prof ON prof.sale_id = s.id
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
    `, [startDate, endDate]).catch(() => ({ rows: [] }));

    let cashSalesCollected = 0;
    let realizedProfitFromSales = 0;
    let payCash = 0;
    let payVisa = 0;
    let payInstapay = 0;
    let payVodafone = 0;
    let payOnline = 0;
    let payCreditUncollected = 0;

    for (const s of salesRows) {
      const tot = parseFloat(s.total_amount || 0);
      const profit = parseFloat(s.sale_profit || 0);
      const parts = extractSaleCollectedParts(s);
      payCash += parts.cash;
      payVisa += parts.visa;
      payInstapay += parts.instapay;
      payVodafone += parts.vodafone;
      payOnline += parts.online;
      payCreditUncollected += parts.creditUncollected;
      cashSalesCollected += parts.collected;
      if (tot > 0) {
        const ratio = Math.min(1, Math.max(0, parts.collected / tot));
        realizedProfitFromSales += profit * ratio;
      }
    }

    // Customer payments / Debt settlements in this period
    const { rows: customerPaymentsList } = await posDb.query(`
      SELECT 
        cp.id, cp.customer_id, cp.amount, cp.cash_amount, cp.instapay_amount,
        cp.vodafone_amount, cp.vodafone_fee, cp.realized_profit,
        COALESCE(cp.discount_amount, 0) AS discount_amount,
        cp.note, cp.date,
        COALESCE(c.name, 'عميل #' || cp.customer_id) AS customer_name,
        c.phone AS customer_phone
      FROM customer_payments cp
      LEFT JOIN customers c ON c.id = cp.customer_id
      WHERE cp.date::date >= $1::date AND cp.date::date <= $2::date
      ORDER BY cp.date DESC
    `, [startDate, endDate]).catch(async () => {
      const fb = await posDb.query(`
        SELECT cp.id, cp.customer_id, cp.amount, cp.cash_amount, cp.instapay_amount, 0 AS discount_amount, cp.note, cp.date,
               COALESCE(c.name, 'عميل #' || cp.customer_id) AS customer_name, c.phone AS customer_phone
        FROM customer_payments cp LEFT JOIN customers c ON c.id = cp.customer_id
        WHERE cp.date::date >= $1::date AND cp.date::date <= $2::date ORDER BY cp.date DESC
      `, [startDate, endDate]).catch(() => ({ rows: [] }));
      return fb;
    });

    let debtCollectionsTotal = 0;
    let debtCash = 0;
    let debtInstapay = 0;
    let debtVodafone = 0;
    let debtDiscountsTotal = 0;
    let exactDebtProfit = 0;
    let legacyDebtTotal = 0;

    for (const cp of customerPaymentsList) {
      const amt = parseFloat(cp.amount || 0);
      const cAmt = parseFloat(cp.cash_amount || 0);
      const iAmt = parseFloat(cp.instapay_amount || 0);
      const vAmt = parseFloat(cp.vodafone_amount || 0);
      debtDiscountsTotal += parseFloat(cp.discount_amount || 0);
      debtCollectionsTotal += amt;
      if (cp.realized_profit !== null && cp.realized_profit !== undefined) {
        exactDebtProfit += parseFloat(cp.realized_profit || 0);
      } else {
        legacyDebtTotal += amt;
      }
      if (cAmt + iAmt + vAmt > 0) {
        debtCash += cAmt;
        debtInstapay += iAmt;
        debtVodafone += vAmt;
      } else if (amt > 0) {
        debtCash += amt;
      }
    }

    const totalDiscounts = salesDiscounts + debtDiscountsTotal;
    const accrualGrossProfit = accrualGrossProfitSalesOnly - debtDiscountsTotal;
    const accrualNetProfit = accrualGrossProfit - totalExpenses;

    // Exact FIFO profit for new payments + average margin ratio only for historical rows where realized_profit IS NULL
    const avgMarginRatio = netSales > 0 ? Math.max(0.05, Math.min(0.40, accrualGrossProfitSalesOnly / netSales)) : 0.20;
    const debtRealizedProfit = exactDebtProfit + (legacyDebtTotal * avgMarginRatio);

    const totalCashIn = cashSalesCollected + debtCollectionsTotal;
    const cashGrossProfit = realizedProfitFromSales + debtRealizedProfit - debtDiscountsTotal;
    const cashNetProfit = cashGrossProfit - totalExpenses;

    const cashPaymentBreakdown = [
      { payment_method: 'cash', total: payCash + debtCash, label: '💵 كاش (مبيعات + تحصيل ديون)' },
      { payment_method: 'instapay', total: payInstapay + debtInstapay, label: '📱 InstaPay (مبيعات + تحصيل)' },
      { payment_method: 'vodafone', total: payVodafone + debtVodafone, label: '📲 Vodafone Cash (مبيعات + تحصيل)' },
      { payment_method: 'visa', total: payVisa, label: '💳 فيزا' },
      { payment_method: 'online', total: payOnline, label: '🌐 أونلاين' },
    ].filter(p => p.total > 0);

    // 2. Products sold in this date range
    const { rows: productsSold } = await posDb.query(`
      SELECT 
        si.product_id,
        si.product_name,
        COALESCE(p.barcode, '—') AS barcode,
        COALESCE(p.category, 'عام') AS category,
        COALESCE(SUM(si.quantity), 0) AS quantity_sold,
        COALESCE(AVG(si.unit_price), 0) AS avg_unit_price,
        COALESCE(SUM(si.quantity * si.unit_price), 0) AS total_sales_amount
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.date::date >= $1::date AND s.date::date <= $2::date
      GROUP BY si.product_id, si.product_name, p.barcode, p.category
      ORDER BY quantity_sold DESC, total_sales_amount DESC
    `, [startDate, endDate]).catch((err) => {
      console.error('[Error fetching productsSold]:', err);
      return { rows: [] };
    });

    // 3. Shortages (strictly where min_stock > 0 and quantity <= min_stock, joined with warehouse stock)
    const { rows: shortages } = await posDb.query(`
      SELECT 
        p.id,
        COALESCE(p.barcode, '—') AS barcode,
        p.product_name,
        COALESCE(p.category, 'عام') AS category,
        COALESCE(p.quantity, 0) AS shop_qty,
        COALESCE(p.min_stock, 0) AS min_stock,
        COALESCE(p.purchase_price, 0) AS cost_price,
        COALESCE(p.sale_price, 0) AS sale_price,
        COALESCE(wh.wh_qty, 0) AS warehouse_qty
      FROM products p
      LEFT JOIN (
        SELECT 
          product_id,
          COALESCE(SUM(quantity), 0) AS wh_qty
        FROM warehouse_items
        WHERE product_id IS NOT NULL
        GROUP BY product_id
      ) wh ON wh.product_id = p.id
      WHERE p.min_stock > 0 
        AND COALESCE(p.quantity, 0) <= p.min_stock
      ORDER BY (p.min_stock - COALESCE(p.quantity, 0)) DESC, p.product_name ASC
    `).catch(() => ({ rows: [] }));

    // 4. Expiry Tracker (products expiring within 15 months from endDate)
    const { rows: expiryRows } = await posDb.query(`
      SELECT 
        p.id,
        COALESCE(p.barcode, '—') AS barcode,
        p.product_name,
        COALESCE(p.category, 'عام') AS category,
        COALESCE(p.quantity, 0) AS quantity,
        p.expiry_date,
        COALESCE(p.sale_price, 0) AS sale_price
      FROM products p
      WHERE p.expiry_date IS NOT NULL 
        AND p.expiry_date::text ~ '^\\d{4}-\\d{2}-\\d{2}'
        AND COALESCE(p.quantity, 0) > 0
        AND p.expiry_date::date <= $1::date + INTERVAL '15 months'
      ORDER BY p.expiry_date ASC
    `, [endDate]).catch(() => ({ rows: [] }));

    const refDate = new Date(endDate);
    const expiries = expiryRows.map(item => {
      const expDate = new Date(item.expiry_date);
      const diffTime = expDate.getTime() - refDate.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      const monthsLeft = (diffDays / 30.4).toFixed(1);

      let tier = 'green';
      let tierLabel = '🟢 صالح للمتابعة (10 - 15 شهر)';
      if (diffDays <= 150) {
        tier = 'red';
        tierLabel = diffDays <= 0 ? '🔴 منتهي الصلاحية' : '🔴 حرج جداً (أقل من 5 شهور)';
      } else if (diffDays <= 300) {
        tier = 'yellow';
        tierLabel = '🟡 تحذير متوسط (5 - 10 شهور)';
      }

      return {
        ...item,
        diff_days: diffDays,
        months_left: monthsLeft,
        tier,
        tier_label: tierLabel,
      };
    });

    return res.json({
      ok: true,
      date: startDate === endDate ? startDate : `${startDate} إلى ${endDate}`,
      start_date: startDate,
      end_date: endDate,
      period_label: periodLabel,
      financial: {
        // Default top-level for backward compatibility
        invoices_count: parseInt(salesSummary?.invoices_count || 0, 10),
        gross_sales: grossSales,
        total_discounts: totalDiscounts,
        debt_discounts: r2(debtDiscountsTotal),
        net_sales: netSales,
        cogs: totalCogs,
        gross_profit: accrualGrossProfit,
        expenses_total: totalExpenses,
        net_profit: accrualNetProfit,
        refunds: refunds,
        expenses_list: expensesList,
        payment_breakdown: accrualPaymentBreakdown,

        // Dual Basis detailed views
        accrual: {
          invoices_count: parseInt(salesSummary?.invoices_count || 0, 10),
          gross_sales: grossSales,
          total_discounts: totalDiscounts,
          debt_discounts: r2(debtDiscountsTotal),
          net_sales: netSales,
          cogs: totalCogs,
          gross_profit: accrualGrossProfit,
          expenses_total: totalExpenses,
          net_profit: accrualNetProfit,
          refunds: refunds,
          payment_breakdown: accrualPaymentBreakdown,
          uncollected_credit: payCreditUncollected,
        },
        cash: {
          invoices_count: parseInt(salesSummary?.invoices_count || 0, 10),
          cash_sales_collected: cashSalesCollected,
          debt_collected: debtCollectionsTotal,
          debt_discounts: r2(debtDiscountsTotal),
          debt_collections_count: customerPaymentsList.length,
          total_cash_in: totalCashIn,
          realized_gross_profit: cashGrossProfit,
          expenses_total: totalExpenses,
          realized_net_profit: cashNetProfit,
          payment_breakdown: cashPaymentBreakdown,
          customer_payments_list: customerPaymentsList,
        },
        channels: {
          pos_sales: parseFloat(salesSummary?.pos_sales || 0),
          pos_count: parseInt(salesSummary?.pos_count || 0, 10),
          online_sales: parseFloat(salesSummary?.online_sales || 0),
          online_count: parseInt(salesSummary?.online_count || 0, 10),
        },
        customer_payments_list: customerPaymentsList,
      },
      products_sold: productsSold,
      shortages: shortages,
      expiries: expiries,
    });
  } catch (err) {
    console.error('[Daily Comprehensive Report Error]', err);
    return res.status(500).json({ ok: false, error: 'حدث خطأ أثناء جلب التقرير: ' + err.message });
  }
});

app.get(`${BASE}/api/stats`, async (req, res) => {
  try {
    const [inv, fin, exp, retData] = await Promise.all([
      posDb.query(`SELECT COUNT(*) as total_products,
                          COALESCE(SUM(CASE WHEN quantity <= min_stock AND min_stock > 0 THEN 1 ELSE 0 END), 0) as low_stock
                   FROM products`),
      posDb.query(`SELECT
                          COALESCE(SUM(CASE WHEN COALESCE(s.source,'pos')='pos' THEN s.total_amount - COALESCE(s.delivery_amount,0) ELSE 0 END),0) as pos_revenue,
                          COALESCE(SUM(CASE WHEN s.source='online' THEN s.total_amount - COALESCE(s.delivery_amount,0) ELSE 0 END),0) as online_revenue,
                          COALESCE(SUM(s.total_amount - COALESCE(s.delivery_amount,0)),0) as revenue,
                          COALESCE(SUM(si.quantity * COALESCE(si.snapshot_purchase_price, 0)),0) as cost
                   FROM sales s
                   LEFT JOIN sale_items si ON si.sale_id = s.id
                   WHERE s.payment_method != 'refund'`),
      posDb.query(`SELECT COALESCE(SUM(amount),0) as total_expenses FROM expenses WHERE (title NOT LIKE 'مردود #%' OR title IS NULL)`),
      posDb.query(`SELECT
                     COALESCE(SUM(r.total_refund),0) as total_refunds,
                     COALESCE(SUM(CASE WHEN COALESCE(s.source,'pos')='pos' THEN r.total_refund ELSE 0 END),0) as pos_refunds,
                     COALESCE(SUM(CASE WHEN s.source='online' THEN r.total_refund ELSE 0 END),0) as online_refunds,
                     COALESCE((
                       SELECT SUM(ri.quantity * COALESCE(si2.snapshot_purchase_price,0))
                       FROM return_items ri
                       JOIN sale_items si2 ON si2.id = ri.sale_item_id
                     ),0) as returned_cost
                   FROM returns r
                   JOIN sales s ON s.id = r.sale_id`),
    ]);
    const origRevenue = parseFloat(fin.rows[0].revenue);
    const origCost    = parseFloat(fin.rows[0].cost);
    const expenses = parseFloat(exp.rows[0].total_expenses);
    const origPosRevenue = parseFloat(fin.rows[0].pos_revenue || fin.rows[0].revenue);
    const origOnlineRevenue = parseFloat(fin.rows[0].online_revenue || 0);

    const totalRefunds = parseFloat(retData.rows[0].total_refunds || 0);
    const posRefunds = parseFloat(retData.rows[0].pos_refunds || 0);
    const onlineRefunds = parseFloat(retData.rows[0].online_refunds || 0);
    const returnedCost = parseFloat(retData.rows[0].returned_cost || 0);

    const posRevenue = Math.max(0, origPosRevenue - posRefunds);
    const onlineRevenue = Math.max(0, origOnlineRevenue - onlineRefunds);
    const totalRevenue = Math.max(0, origRevenue - totalRefunds);
    const netCost = Math.max(0, origCost - returnedCost);
    const netProfit = totalRevenue - netCost - expenses;

    res.json({
      total_products: parseInt(inv.rows[0].total_products, 10),
      low_stock:      parseInt(inv.rows[0].low_stock, 10),
      posRevenue,
      onlineRevenue,
      totalRevenue,
      posCost:     netCost,
      posExpenses: expenses,
      posNetProfit: netProfit,
    });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Invoices ─────────────────────────────────────────────────────────────

app.get(`${BASE}/api/invoices`, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone,
              cr.name AS courier_name, cr.phone AS courier_phone,
              COALESCE(ret.total_refunded,0) AS total_refunded,
              COALESCE(ret.return_count,0) AS return_count,
              COALESCE(prof.profit,0) - COALESCE(s.discount_amount,0) AS profit
       FROM sales s
       LEFT JOIN customers c ON s.customer_id = c.id
       LEFT JOIN couriers cr ON s.courier_id = cr.id
       LEFT JOIN (SELECT sale_id, SUM(total_refund) AS total_refunded, COUNT(*) AS return_count FROM returns GROUP BY sale_id) ret ON ret.sale_id = s.id
       LEFT JOIN (
         SELECT si.sale_id,
                SUM((si.unit_price - COALESCE(si.snapshot_purchase_price,0)) * GREATEST(0, si.quantity - COALESCE(ri.ret_qty, 0))) AS profit
         FROM sale_items si
         LEFT JOIN (
           SELECT sale_item_id, SUM(quantity) AS ret_qty
           FROM return_items
           GROUP BY sale_item_id
         ) ri ON ri.sale_item_id = si.id
         GROUP BY si.sale_id
       ) prof ON prof.sale_id = s.id
       ORDER BY s.date DESC`
    );
    const result = rows.map(r => {
      const totalRefunded = parseFloat(r.total_refunded || 0);
      const totalAmt = parseFloat(r.total_amount || 0);
      let returnStatus = 0;
      if (totalRefunded >= totalAmt && totalAmt > 0) returnStatus = 2;
      else if (totalRefunded > 0) returnStatus = 1;
      return { ...r, return_status: returnStatus, is_returned: returnStatus === 2 };
    });
    res.json(result);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/invoices/:sid`, async (req, res) => {
  const sid = parseInt(req.params.sid, 10);
  try {
    const { rows: [inv] } = await posDb.query(
      `SELECT s.*, 
              COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), woa.customer_name) AS customer_name,
              COALESCE(NULLIF(c.phone,''), woa.customer_phone) AS customer_phone,
              COALESCE(NULLIF(c.address,''), woa.customer_address) AS customer_address,
              COALESCE(NULLIF(c.city,''), woa.customer_city) AS customer_city,
              COALESCE(NULLIF(s.delivery_amount, 0), woa.delivery_amount, 0) AS delivery_amount,
              COALESCE(NULLIF(s.discount_amount, 0), woa.discount_amount, 0) AS discount_amount,
              woa.promo_code,
              cr.name AS courier_name,
              cr.phone AS courier_phone
       FROM sales s 
       LEFT JOIN customers c ON s.customer_id = c.id 
       LEFT JOIN website_order_alerts woa ON s.dentrust_order_id::text = woa.dentrust_order_id::text
       LEFT JOIN couriers cr ON s.courier_id = cr.id
       WHERE s.id=$1`, [sid]
    );
    if (!inv) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
    const { rows: [refRow] } = await posDb.query(
      `SELECT COALESCE(SUM(total_refund),0) AS total_refunded FROM returns WHERE sale_id=$1`, [sid]
    );
    inv.total_refunded = parseFloat(refRow.total_refunded || 0);
    const { rows: itemsRaw } = await posDb.query('SELECT * FROM sale_items WHERE sale_id=$1 ORDER BY id ASC', [sid]);
    const items = [];
    for (const item of itemsRaw) {
      const { rows: [ret] } = await posDb.query(
        'SELECT COALESCE(SUM(ri.quantity),0) as qty FROM return_items ri WHERE ri.sale_item_id=$1', [item.id]
      );
      const returnedQty = parseInt(ret?.qty || 0, 10);
      items.push({ ...item, returned_qty: returnedQty, remaining_qty: Math.max(0, item.quantity - returnedQty) });
    }
    const totalRemaining = items.reduce((s, i) => s + i.remaining_qty, 0);
    const totalSold = items.reduce((s, i) => s + i.quantity, 0);
    const returnStatus = (totalRemaining === 0 && totalSold > 0) ? 2 : (totalRemaining < totalSold ? 1 : 0);
    inv.return_status = returnStatus;
    const rawItemsProfit = items.reduce((s, i) => s + (parseFloat(i.unit_price||0) - parseFloat(i.snapshot_purchase_price||0)) * parseInt(i.remaining_qty != null ? i.remaining_qty : (i.quantity || 0), 10), 0);
    inv.profit = rawItemsProfit - parseFloat(inv.discount_amount || 0);

    // Auto-detect delivery fee if missing on online orders
    const itemsTotal = items.reduce((s, i) => s + (parseFloat(i.unit_price || 0) * parseInt(i.remaining_qty != null ? i.remaining_qty : (i.quantity || 0))), 0);
    const netTotal = Math.max(0, Math.round((parseFloat(inv.total_amount || 0) - parseFloat(inv.total_refunded || 0)) * 100) / 100);
    if ((!inv.delivery_amount || parseFloat(inv.delivery_amount) === 0) && (inv.source === 'online' || inv.dentrust_order_id) && netTotal > itemsTotal) {
      inv.delivery_amount = Math.max(0, Math.round((netTotal + parseFloat(inv.discount_amount || 0) - itemsTotal) * 100) / 100);
    }

    let previousBalance = 0;
    let customerTotalDebt = 0;
    if (inv.customer_id) {
      const { rows: [cRow] } = await posDb.query('SELECT total_debt FROM customers WHERE id=$1', [inv.customer_id]);
      customerTotalDebt = parseFloat(cRow?.total_debt || 0);
      let saleDebtPortion = (inv.payment_method === 'credit')
        ? Math.max(0, netTotal - parseFloat(inv.amount_received || 0) - parseFloat(inv.paid_amount || 0))
        : 0;
      if (inv.payment_method === 'split') {
        try {
          const spCredit = parseFloat(JSON.parse(inv.payment_split || '{}').credit || 0);
          saleDebtPortion = Math.max(0, spCredit - parseFloat(inv.paid_amount || 0));
        } catch (_) {}
      }
      previousBalance = Math.max(0, customerTotalDebt - saleDebtPortion);
    }
    inv.net_total = netTotal;
    inv.customer_total_debt = customerTotalDebt;
    inv.previous_balance = previousBalance;

    const { rows: returns } = await posDb.query(
      `SELECT r.*, u.username AS processed_by_name FROM returns r
       LEFT JOIN users u ON u.id = r.processed_by WHERE r.sale_id=$1 ORDER BY r.date`, [sid]
    );
    res.json({ invoice: inv, items, returns });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── تعديل بيانات العميل على الفاتورة ──────────────────────────────────────────
app.patch(`${BASE}/api/sales/:sid/customer`, async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'invoices')) return res.status(403).json({ error: 'غير مصرح' });
  const sid = parseInt(req.params.sid, 10);
  const { customer_name, customer_phone, customer_address } = req.body;
  try {
    const { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE id=$1', [sid]);
    if (!sale) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
    await posDb.query('UPDATE sales SET customer_name=$1 WHERE id=$2', [customer_name || sale.customer_name, sid]);
    if (sale.customer_id) {
      await posDb.query(
        `UPDATE customers SET
           name    = COALESCE(NULLIF($1,''), name),
           phone   = COALESCE(NULLIF($2,''), phone),
           address = COALESCE(NULLIF($3,''), address)
         WHERE id=$4`,
        [customer_name, customer_phone, customer_address, sale.customer_id]
      );
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── تعديل أسعار الأصناف في الفاتورة ──────────────────────────────────────────
app.patch(`${BASE}/api/sales/:sid/item-prices`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'المدير فقط يمكنه تعديل الأسعار' });
  const sid = parseInt(req.params.sid, 10);
  const { items } = req.body; // [{ id, unit_price }]
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'لا توجد أصناف للتعديل' });
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [oldSale] } = await client.query(
      'SELECT total_amount, payment_method, customer_id, amount_received, payment_split FROM sales WHERE id=$1', [sid]
    );
    for (const it of items) {
      const price = parseFloat(it.unit_price);
      if (isNaN(price) || price < 0) continue;
      await client.query(
        'UPDATE sale_items SET unit_price=$1, snapshot_unit_price=$1 WHERE id=$2 AND sale_id=$3',
        [price, parseInt(it.id, 10), sid]
      );
    }
    const { rows: [tot] } = await client.query(
      'SELECT COALESCE(SUM(unit_price * quantity),0) AS t FROM sale_items WHERE sale_id=$1', [sid]
    );
    const { rows: [disc] } = await client.query('SELECT discount_amount, delivery_amount FROM sales WHERE id=$1', [sid]);
    const newTotal = Math.max(0, parseFloat(tot.t) - parseFloat(disc?.discount_amount || 0) + parseFloat(disc?.delivery_amount || 0));
    await client.query('UPDATE sales SET total_amount=$1 WHERE id=$2', [newTotal, sid]);
    if (oldSale?.customer_id && ['credit','split'].includes(oldSale.payment_method)) {
      let oldDebt, newDebt;
      if (oldSale.payment_method === 'split') {
        const sp = JSON.parse(oldSale.payment_split || '{}');
        oldDebt = parseFloat(sp.credit || 0);
        // For split: credit portion changes proportionally with total change
        const ratio = oldSale.total_amount > 0 ? (newTotal / parseFloat(oldSale.total_amount)) : 1;
        newDebt = Math.max(0, oldDebt * ratio);
      } else {
        const amtReceived = parseFloat(oldSale.amount_received || 0);
        oldDebt = Math.max(0, parseFloat(oldSale.total_amount || 0) - amtReceived);
        newDebt = Math.max(0, newTotal - amtReceived);
      }
      const diff = Math.round((newDebt - oldDebt) * 100) / 100;
      if (diff !== 0) {
        await client.query(
          'UPDATE customers SET total_debt = GREATEST(0, total_debt + $1) WHERE id=$2',
          [diff, oldSale.customer_id]
        );
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, new_total: newTotal });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

app.post(`${BASE}/api/invoices/:sid/return`, async (req, res) => {
  if (!hasPerm(req, 'process_returns')) return res.status(403).json({ error: 'ليس لديك صلاحية معالجة المردودات' });
  const sid = parseInt(req.params.sid, 10);
  const d = req.body;
  const reason = d.reason || '';
  let selected = d.items || [];
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [sale] } = await client.query('SELECT * FROM sales WHERE id=$1', [sid]);
    if (!sale) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الفاتورة غير موجودة' }); }
    const { rows: allItems } = await client.query('SELECT * FROM sale_items WHERE sale_id=$1', [sid]);
    if (!selected.length) {
      for (const item of allItems) {
        const { rows: [al] } = await client.query('SELECT COALESCE(SUM(ri.quantity),0) as qty FROM return_items ri WHERE ri.sale_item_id=$1', [item.id]);
        const rem = item.quantity - parseInt(al.qty, 10);
        if (rem > 0) selected.push({ sale_item_id: item.id, quantity: rem });
      }
    }
    if (!selected.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'لا توجد أصناف متبقية للاسترجاع' }); }
    let totalRefund = 0;
    const validated = [];
    for (const sel of selected) {
      const selSid = parseInt(sel.sale_item_id, 10);
      const qty = parseInt(sel.quantity || 0, 10);
      const { rows: [item] } = await client.query('SELECT * FROM sale_items WHERE id=$1 AND sale_id=$2', [selSid, sid]);
      if (!item || qty <= 0) continue;
      const { rows: [al] } = await client.query('SELECT COALESCE(SUM(ri.quantity),0) as qty FROM return_items ri WHERE ri.sale_item_id=$1', [selSid]);
      const allowed = Math.min(qty, item.quantity - parseInt(al.qty, 10));
      if (allowed <= 0) continue;
      validated.push({ item, quantity: allowed });
      totalRefund += allowed * parseFloat(item.unit_price);
    }
    if (!validated.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'الكميات غير صحيحة أو مسترجعة مسبقاً' }); }
    const { rows: [ret] } = await client.query(
      'INSERT INTO returns (sale_id, total_refund, reason, processed_by) VALUES ($1,$2,$3,$4) RETURNING id',
      [sid, totalRefund, reason || '', req.session?.user_id || null]
    );
    const returnId = ret.id;
    for (const v of validated) {
      const { item, quantity } = v;
      let validProdId = null;
      if (item.product_id) {
        try {
          const { rows: [pExists] } = await client.query('SELECT id FROM products WHERE id=$1', [item.product_id]);
          if (pExists) validProdId = item.product_id;
        } catch (_) {}
      }
      await client.query(
        'INSERT INTO return_items (return_id, sale_item_id, product_id, product_name, quantity, unit_price) VALUES ($1,$2,$3,$4,$5,$6)',
        [returnId, item.id, validProdId, item.product_name || '', quantity, parseFloat(item.unit_price || 0)]
      );
      if (validProdId) await client.query('UPDATE products SET quantity = quantity + $1 WHERE id=$2', [quantity, validProdId]);
      // Restore checkbox_values stock or variants stock if the returned item had an option/size
      if (validProdId && item.selected_option) {
        try {
          const { rows: [pcb] } = await client.query('SELECT checkbox_values, variants FROM products WHERE id=$1', [validProdId]);
          if (pcb?.checkbox_values) {
            const cbv = typeof pcb.checkbox_values === 'string' ? JSON.parse(pcb.checkbox_values) : { ...pcb.checkbox_values };
            if (cbv[item.selected_option] && typeof cbv[item.selected_option] === 'object' && cbv[item.selected_option].stock != null) {
              cbv[item.selected_option].stock = (cbv[item.selected_option].stock || 0) + quantity;
              cbv[item.selected_option].disabled = false;
              // Recalculate main quantity from sum of all checkbox stocks to stay in sync
              const totalCbQty = Object.values(cbv).reduce((sum, v) =>
                sum + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0);
              await client.query(
                'UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
                [totalCbQty, JSON.stringify(cbv), validProdId]
              );
            }
          }
          if (pcb?.variants) {
            const vObj = typeof pcb.variants === 'string' ? JSON.parse(pcb.variants) : { ...pcb.variants };
            const sIdx = (vObj.sizes || []).findIndex(s => s.label === item.selected_option);
            if (sIdx >= 0) {
              vObj.sizes[sIdx].qty = (vObj.sizes[sIdx].qty || 0) + quantity;
              await client.query('UPDATE products SET variants=$1 WHERE id=$2', [JSON.stringify(vObj), validProdId]);
            }
          }
        } catch (_cbErr) {}
      }

      // Restore quantity in product_cost_batches so FIFO stays accurate
      if (validProdId) {
        try {
          let costPrice = parseFloat(item.snapshot_purchase_price || 0);
          try {
            const { rows: [pRow] } = await client.query('SELECT purchase_price FROM products WHERE id=$1', [validProdId]);
            if (pRow && pRow.purchase_price != null && parseFloat(pRow.purchase_price) > 0) {
              costPrice = parseFloat(pRow.purchase_price);
            }
          } catch (_) {}
          const { rows: [existBatch] } = await client.query(
            `SELECT id FROM product_cost_batches 
             WHERE product_id=$1 AND (selected_option=$2 OR (selected_option IS NULL AND $2 IS NULL)) 
               AND cost_price=$3 
             ORDER BY id DESC LIMIT 1`,
            [validProdId, item.selected_option || null, costPrice]
          );
          if (existBatch) {
            await client.query('UPDATE product_cost_batches SET remaining_quantity = remaining_quantity + $1 WHERE id=$2', [quantity, existBatch.id]);
          } else {
            await client.query(
              `INSERT INTO product_cost_batches (product_id, selected_option, quantity, remaining_quantity, cost_price, source, reference_id)
               VALUES ($1,$2,$3,$4,$5,'customer_return',$6)`,
              [validProdId, item.selected_option || null, quantity, quantity, costPrice, returnId]
            );
          }
        } catch (_) {}
      }

      // Log movement to audit log
      await logProductMovement({
        productId: validProdId,
        productName: item.product_name || '',
        movementType: 'return',
        referenceId: sid,
        referenceTitle: `مرتجع إذن #${returnId} فاتورة #${sid}`,
        selectedOption: item.selected_option || null,
        quantityChange: Math.abs(parseInt(quantity || 0, 10)),
        quantityBefore: 0,
        quantityAfter: quantity,
        unitPrice: parseFloat(item.unit_price || 0),
        unitCost: 0,
        userName: req.session?.username || 'كاشير',
        notes: `مرتجع فاتورة: ${reason || 'بدون سبب'}`
      }, client);
    }
    if (sale.customer_id && ['credit','split','installment'].includes(sale.payment_method || '')) {
      await client.query('UPDATE customers SET total_debt = GREATEST(0, total_debt - $1) WHERE id=$2', [totalRefund, sale.customer_id]);
      await syncInstallmentsOnReturn(client, { saleId: sid, refundAmount: totalRefund });
    }
    // Adjust loyalty points proportionally when an eligible cash invoice has a return
    if (parseInt(sale.points_earned || 0, 10) > 0 && !['credit','split','installment'].includes(sale.payment_method || '')) {
      try {
        const { rows: [allRet] } = await client.query('SELECT COALESCE(SUM(total_refund), 0) AS t FROM returns WHERE sale_id=$1', [sid]);
        const totalRetOnSale = parseFloat(allRet?.t || 0);
        let isVip = false;
        if (sale.customer_id) {
          const { rows: [cVip] } = await client.query('SELECT is_vip FROM customers WHERE id=$1', [sale.customer_id]);
          isVip = !!cVip?.is_vip;
        }
        const remNet = Math.max(0, parseFloat(sale.total_amount || 0) - parseFloat(sale.delivery_amount || 0) - totalRetOnSale);
        const newMaxPts = Math.floor(remNet / 100) * (isVip ? 2 : 1);
        const curSalePts = parseInt(sale.points_earned || 0, 10);
        const ptsDelta = Math.max(0, curSalePts - newMaxPts);
        if (ptsDelta > 0) {
          await client.query('UPDATE sales SET points_earned = GREATEST(0, COALESCE(points_earned, 0) - $1) WHERE id=$2', [ptsDelta, sid]);
          const wasClaimed = (sale.points_claimed === true) || !sale.qr_claim_token;
          if (sale.customer_id && wasClaimed) {
            await client.query(
              `UPDATE customers
               SET points_balance = GREATEST(0, COALESCE(points_balance, 0) - $1),
                   points_expires_at = CASE WHEN GREATEST(0, COALESCE(points_balance, 0) - $1) <= 0 THEN NULL ELSE points_expires_at END
               WHERE id=$2`,
              [ptsDelta, sale.customer_id]
            );
            await client.query(
              `INSERT INTO customer_audit_logs (customer_id, customer_code, customer_name, action_type, details, current_phones, user_name)
               VALUES ($1, '', $2, 'points_revoked_return', $3, '', $4)`,
              [sale.customer_id, sale.customer_name || '', `خصم ${ptsDelta} نقطة تلقائياً بسبب مرتجع على فاتورة #${sid}`, req.session?.username || 'كاشير']
            ).catch(() => {});
          }
        }
      } catch (retPtsErr) {
        console.warn('[Return loyalty points adjustment error]:', retPtsErr.message);
      }
    }
    // Note: Returns are recorded in returns and return_items and are deducted from revenue / profit formulas.
    // They are NOT operating expenses and must NOT be added to expenses table.
    await client.query('SAVEPOINT sp_treasury_return');
    try {
      await ensureTreasuryTables(posDb);
      await recordReturnToTreasury(client, {
        sale,
        returnId,
        refundAmount: totalRefund,
        reason,
        userName: req.session?.username || 'كاشير',
      });
      await client.query('RELEASE SAVEPOINT sp_treasury_return');
    } catch (trRetErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_treasury_return');
      console.warn('[Treasury Return Hook Error]:', trRetErr.message);
    }
    await client.query('COMMIT');
    syncProductsNow(validated.filter(v => v.item.product_id).map(v => v.item.product_id)).catch(() => {});
    res.status(201).json({ ok: true, refund_amount: totalRefund });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Invoice return error:', err);
    res.status(500).json({ error: 'خطأ أثناء الاسترجاع: ' + err.message });
  } finally { client.release(); }
});

app.delete(`${BASE}/api/returns/:rid`, async (req, res) => {
  if (!hasPerm(req, 'process_returns')) return res.status(403).json({ error: 'ليس لديك صلاحية' });
  const rid = parseInt(req.params.rid, 10);
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [ret] } = await client.query('SELECT * FROM returns WHERE id=$1', [rid]);
    if (!ret) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'المردود غير موجود' }); }
    const { rows: [sale] } = await client.query('SELECT * FROM sales WHERE id=$1', [ret.sale_id]);
    const { rows: returnItems } = await client.query('SELECT * FROM return_items WHERE return_id=$1', [rid]);
    const productIds = [];
    for (const ri of returnItems) {
      if (ri.product_id) {
        await client.query('UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2', [ri.quantity, ri.product_id]);
        productIds.push(ri.product_id);
      }
      if (ri.product_id && ri.sale_item_id) {
        try {
          const { rows: [si] } = await client.query('SELECT selected_option FROM sale_items WHERE id=$1', [ri.sale_item_id]);
          if (si?.selected_option) {
            const { rows: [pcb] } = await client.query('SELECT checkbox_values, variants FROM products WHERE id=$1', [ri.product_id]);
            if (pcb?.checkbox_values) {
              const cbv = typeof pcb.checkbox_values === 'string' ? JSON.parse(pcb.checkbox_values) : { ...pcb.checkbox_values };
              if (cbv[si.selected_option] && typeof cbv[si.selected_option] === 'object' && cbv[si.selected_option].stock != null) {
                cbv[si.selected_option].stock = Math.max(0, (cbv[si.selected_option].stock || 0) - ri.quantity);
                if (cbv[si.selected_option].stock === 0) cbv[si.selected_option].disabled = true;
                const totalCbQty = Object.values(cbv).reduce((sum, v) =>
                  sum + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0);
                await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
                  [totalCbQty, JSON.stringify(cbv), ri.product_id]);
              }
            }
            if (pcb?.variants) {
              const vObj = typeof pcb.variants === 'string' ? JSON.parse(pcb.variants) : { ...pcb.variants };
              const sIdx = (vObj.sizes || []).findIndex(s => s.label === si.selected_option);
              if (sIdx >= 0) {
                vObj.sizes[sIdx].qty = Math.max(0, (vObj.sizes[sIdx].qty || 0) - ri.quantity);
                await client.query('UPDATE products SET variants=$1 WHERE id=$2', [JSON.stringify(vObj), ri.product_id]);
              }
            }
          }
        } catch (_cbUndoErr) {}
      }
    }
    if (sale?.customer_id && ['credit','split'].includes(sale?.payment_method)) {
      await client.query('UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2', [ret.total_refund, sale.customer_id]);
    }
    // Delete matching expense — try new format (includes return id) then fall back to old format
    await client.query(
      `DELETE FROM expenses WHERE id = (
         SELECT id FROM expenses
         WHERE (title LIKE $1 OR title LIKE $2) AND amount=$3
         ORDER BY id DESC LIMIT 1
       )`,
      [`مردود #${rid} %`, `مردود فاتورة #${ret.sale_id}%`, ret.total_refund]
    );
    await client.query('DELETE FROM return_items WHERE return_id=$1', [rid]);
    await client.query('DELETE FROM returns WHERE id=$1', [rid]);
    await client.query('COMMIT');
    if (productIds.length) syncProductsNow(productIds).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

app.post(`${BASE}/api/invoices/:sid/add-items`, async (req, res) => {
  const sid = parseInt(req.params.sid, 10);
  const { items } = req.body;
  if (!items?.length) return res.status(400).json({ error: 'لا توجد أصناف' });
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [sale] } = await client.query('SELECT * FROM sales WHERE id=$1', [sid]);
    if (!sale) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'الفاتورة غير موجودة' }); }
    let extraTotal = 0;
    const updatedProductIds = [];
    for (const item of items) {
      const prodId = item.product_id;
      const qty = parseInt(item.quantity || 1, 10);
      const price = parseFloat(item.unit_price || 0);
      const name = item.product_name || '';
      const selOpt = item.selected_option || item.selectedOption || item._checkbox || item._size || item.selected_size || null;
      let prod = null;
      if (prodId) {
        const { rows: [p] } = await client.query('SELECT * FROM products WHERE id=$1', [prodId]);
        if (!p) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'المنتج غير موجود' }); }
        if (p.quantity < qty) { await client.query('ROLLBACK'); return res.status(400).json({ error: `مخزون غير كافٍ لـ ${p.product_name}` }); }

        // Variant stock check
        if (selOpt && p.variants) {
          try {
            const vObj = typeof p.variants === 'string' ? JSON.parse(p.variants) : p.variants;
            const vSz = (vObj?.sizes || []).find(s => s.label === selOpt);
            if (vSz !== undefined && vSz.qty < qty) {
              await client.query('ROLLBACK');
              return res.status(400).json({ error: `الكمية المطلوبة تتجاوز مخزون المقاس "${selOpt}" المتاح (${vSz.qty})` });
            }
          } catch (_) {}
        }
        // Checkbox stock check
        if (selOpt && p.checkbox_values) {
          try {
            const cbv = typeof p.checkbox_values === 'string' ? JSON.parse(p.checkbox_values) : p.checkbox_values;
            const cbOpt = cbv?.[selOpt];
            if (cbOpt && typeof cbOpt === 'object' && cbOpt.stock != null && cbOpt.stock < qty) {
              await client.query('ROLLBACK');
              return res.status(400).json({ error: `الكمية المطلوبة تتجاوز المخزون المتاح للخيار "${selOpt}" (${cbOpt.stock})` });
            }
          } catch (_) {}
        }
        prod = p;
      }
      const snapPp = prod ? parseFloat(prod.purchase_price || 0) : 0;
      await client.query(
        'INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, snapshot_purchase_price, snapshot_unit_price, selected_option) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [sid, prodId, name || prod?.product_name || '', qty, price, snapPp, price, selOpt]
      );
      if (prodId) {
        const stockRes = await client.query(
          'UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2 AND quantity >= $1 RETURNING id',
          [qty, prodId]
        );
        if (!stockRes.rows.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `نفد المخزون للمنتج ${name || prod?.product_name || '#' + prodId}` });
        }
        // Deduct variant stock
        if (selOpt && prod?.variants) {
          try {
            const vObj = typeof prod.variants === 'string' ? JSON.parse(prod.variants) : { ...prod.variants };
            const sIdx = (vObj.sizes || []).findIndex(s => s.label === selOpt);
            if (sIdx >= 0) {
              vObj.sizes[sIdx].qty = Math.max(0, (vObj.sizes[sIdx].qty || 0) - qty);
              await client.query('UPDATE products SET variants=$1 WHERE id=$2', [JSON.stringify(vObj), prodId]);
            }
          } catch (_) {}
        }
        // Deduct checkbox stock
        if (selOpt && prod?.checkbox_values) {
          try {
            const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : { ...prod.checkbox_values };
            if (cbv[selOpt] && typeof cbv[selOpt] === 'object' && cbv[selOpt].stock != null) {
              cbv[selOpt].stock = Math.max(0, (cbv[selOpt].stock || 0) - qty);
              if (cbv[selOpt].stock === 0) cbv[selOpt].disabled = true;
              const totalCbQty = Object.values(cbv).reduce((sum, v) =>
                sum + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0);
              await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
                [totalCbQty, JSON.stringify(cbv), prodId]);
            }
          } catch (_) {}
        }
        updatedProductIds.push(prodId);
      }
      extraTotal += qty * price;
    }
    await client.query('UPDATE sales SET total_amount = total_amount + $1 WHERE id=$2', [extraTotal, sid]);
    if (sale.customer_id) {
      if (sale.payment_method === 'credit') {
        await client.query('UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2', [extraTotal, sale.customer_id]);
        if (sale.credit_paid) {
          await client.query('UPDATE sales SET credit_paid=0 WHERE id=$1', [sid]);
        }
      } else if (sale.payment_method === 'split') {
        let splitData = {};
        try { splitData = JSON.parse(sale.payment_split || '{}'); } catch(_) {}
        splitData.credit = (parseFloat(splitData.credit || 0) + extraTotal);
        await client.query('UPDATE sales SET payment_split=$1 WHERE id=$2', [JSON.stringify(splitData), sid]);
        await client.query('UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2', [extraTotal, sale.customer_id]);
      }
    }
    await client.query('COMMIT');
    if (updatedProductIds.length) syncProductsNow(updatedProductIds).catch(() => {});
    res.status(201).json({ ok: true, added_amount: extraTotal });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

// ── API: Settings ─────────────────────────────────────────────────────────────

app.get(`${BASE}/api/backup`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    const tables = ['products', 'customers', 'sales', 'sale_items', 'expenses',
                    'suppliers', 'store_settings', 'users', 'cash_register_entries'];
    const backup = { exported_at: new Date().toISOString(), tables: {} };
    for (const t of tables) {
      try {
        const { rows } = await posDb.query(`SELECT * FROM ${t}`);
        backup.tables[t] = rows;
      } catch (_) { backup.tables[t] = []; }
    }
    const json = JSON.stringify(backup, null, 2);
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="pos_backup_${date}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(json);
  } catch (err) { res.status(500).json({ error: 'خطأ في التصدير' }); }
});

app.post(`${BASE}/api/restore`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    const { tables } = req.body;
    if (!tables || typeof tables !== 'object') return res.status(400).json({ error: 'بيانات غير صالحة' });
    const RESTORE_ORDER = ['suppliers', 'customers', 'products', 'users', 'store_settings',
                           'sales', 'sale_items', 'expenses', 'cash_register_entries'];
    let restored = 0;
    for (const table of RESTORE_ORDER) {
      const rows = tables[table];
      if (!Array.isArray(rows) || !rows.length) continue;
      const cols = Object.keys(rows[0]).filter(c => c !== 'id');
      if (!cols.length) continue;
      for (const row of rows) {
        try {
          const vals = cols.map(c => row[c]);
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await posDb.query(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            vals
          );
          restored++;
        } catch (_) {}
      }
    }
    invalidateSettingsCache();
    res.json({ ok: true, restored });
  } catch (err) { res.status(500).json({ error: 'خطأ في الاستعادة' }); }
});

app.get(`${BASE}/api/settings`, async (req, res) => {
  try { res.json(await getSettings()); } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/settings`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const d = req.body;
  try {
    for (const [k, v] of Object.entries(d)) {
      await posDb.query(
        'INSERT INTO store_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2',
        [k, String(v)]
      );
    }
    invalidateSettingsCache();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Suppliers ────────────────────────────────────────────────────────────

app.get(`${BASE}/api/suppliers`, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      `SELECT s.*, COUNT(p.id) as product_count
       FROM suppliers s LEFT JOIN products p ON p.supplier_id=s.id
       GROUP BY s.id ORDER BY s.name`
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/suppliers`, async (req, res) => {
  const d = req.body;
  try {
    await posDb.query('INSERT INTO suppliers (name, phone, address, notes) VALUES ($1,$2,$3,$4)', [d.name, d.phone || '', d.address || '', d.notes || '']);
    res.status(201).json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.put(`${BASE}/api/suppliers/:sid`, async (req, res) => {
  const d = req.body;
  try {
    await posDb.query('UPDATE suppliers SET name=$1, phone=$2, address=$3, notes=$4 WHERE id=$5', [d.name, d.phone || '', d.address || '', d.notes || '', req.params.sid]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/suppliers/:sid`, async (req, res) => {
  try {
    await posDb.query('UPDATE products SET supplier_id=NULL WHERE supplier_id=$1', [req.params.sid]);
    await posDb.query('DELETE FROM suppliers WHERE id=$1', [req.params.sid]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/suppliers/:sid/products`, async (req, res) => {
  try {
    const { rows } = await posDb.query('SELECT * FROM products WHERE supplier_id=$1 ORDER BY product_name', [req.params.sid]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: Installments ─────────────────────────────────────────────────────────

app.get(`${BASE}/api/installments`, async (req, res) => {
  try {
    const customerId = req.query.customer_id || req.query.cid;
    let sql = `SELECT i.*, c.name as customer_name FROM installment_schedules i LEFT JOIN customers c ON c.id=i.customer_id WHERE 1=1`;
    const params = [];
    if (customerId) { params.push(customerId); sql += ` AND i.customer_id=$${params.length}`; }
    sql += ' ORDER BY i.due_date ASC';
    const { rows } = await posDb.query(sql, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/installments`, async (req, res) => {
  const d = req.body;
  try {
    await posDb.query(
      'INSERT INTO installment_schedules (customer_id, sale_id, installment_number, amount, due_date, notes) VALUES ($1,$2,$3,$4,$5,$6)',
      [d.customer_id, d.sale_id || null, d.installment_number || 1, d.amount, d.due_date, d.notes || '']
    );
    res.status(201).json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.put(`${BASE}/api/installments/:iid`, async (req, res) => {
  const d = req.body;
  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [prev] } = await client.query('SELECT * FROM installment_schedules WHERE id=$1', [req.params.iid]);
    await client.query('UPDATE installment_schedules SET status=$1, paid_date=$2, notes=$3 WHERE id=$4',
      [d.status, d.paid_date || null, d.notes || '', req.params.iid]);
    if (prev && d.status === 'paid' && prev.status !== 'paid' && prev.customer_id) {
      await client.query(
        'UPDATE customers SET total_debt = GREATEST(0, total_debt - $1) WHERE id=$2',
        [parseFloat(prev.amount || 0), prev.customer_id]
      );
    }
    if (prev && d.status !== 'paid' && prev.status === 'paid' && prev.customer_id) {
      await client.query(
        'UPDATE customers SET total_debt = total_debt + $1 WHERE id=$2',
        [parseFloat(prev.amount || 0), prev.customer_id]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: 'خطأ داخلي' });
  } finally { client.release(); }
});

app.delete(`${BASE}/api/installments/:iid`, async (req, res) => {
  try {
    await posDb.query('DELETE FROM installment_schedules WHERE id=$1', [req.params.iid]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── API: CSV Export ────────────────────────────────────────────────────────────

app.get(`${BASE}/api/export/csv`, async (req, res) => {
  const type = req.query.type || 'sales';
  const period = req.query.period || 'all';
  function periodFilter(col) {
    if (period === 'today') return `AND DATE(${col}) = CURRENT_DATE`;
    if (period === 'week')  return `AND DATE(${col}) >= CURRENT_DATE - INTERVAL '7 days'`;
    if (period === 'month') return `AND DATE(${col}) >= DATE_TRUNC('month', CURRENT_DATE)`;
    if (period === 'year')  return `AND DATE(${col}) >= DATE_TRUNC('year', CURRENT_DATE)`;
    return '';
  }
  try {
    let rows, headers;
    if (type === 'sales') {
      ({ rows } = await posDb.query(`SELECT s.id, s.date, s.total_amount, s.payment_method, COALESCE(c.name,'') as customer FROM sales s LEFT JOIN customers c ON c.id=s.customer_id WHERE 1=1 ${periodFilter('s.date')} ORDER BY s.date DESC`));
      headers = ['id', 'date', 'total_amount', 'payment_method', 'customer'];
    } else if (type === 'products') {
      ({ rows } = await posDb.query('SELECT id, barcode, product_name, quantity, purchase_price, sale_price, category FROM products ORDER BY product_name'));
      headers = ['id', 'barcode', 'product_name', 'quantity', 'purchase_price', 'sale_price', 'category'];
    } else if (type === 'customers') {
      ({ rows } = await posDb.query('SELECT id, name, phone, total_debt FROM customers ORDER BY name'));
      headers = ['id', 'name', 'phone', 'total_debt'];
    } else if (type === 'expenses') {
      ({ rows } = await posDb.query(`SELECT e.id, e.date, e.title, e.amount FROM expenses e WHERE 1=1 ${periodFilter('e.date')} ORDER BY e.date DESC`));
      headers = ['id', 'date', 'title', 'amount'];
    } else if (type === 'top-products') {
      ({ rows } = await posDb.query(`SELECT si.product_name, SUM(si.quantity) as total_qty, SUM(si.quantity * si.unit_price) as total_revenue FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE 1=1 ${periodFilter('s.date')} GROUP BY si.product_name ORDER BY total_qty DESC LIMIT 100`));
      headers = ['product_name', 'total_qty', 'total_revenue'];
    } else if (type === 'top-customers') {
      ({ rows } = await posDb.query(`SELECT c.name, c.phone, COUNT(s.id) as orders, SUM(s.total_amount) as total_spent FROM sales s JOIN customers c ON c.id=s.customer_id WHERE 1=1 ${periodFilter('s.date')} GROUP BY c.id, c.name, c.phone ORDER BY total_spent DESC LIMIT 100`));
      headers = ['name', 'phone', 'orders', 'total_spent'];
    } else {
      ({ rows } = await posDb.query('SELECT id, name, phone, total_debt FROM customers ORDER BY name'));
      headers = ['id', 'name', 'phone', 'total_debt'];
    }
    const csv = [headers.join(','), ...rows.map(r => headers.map(h => `"${String(r[h] || '').replace(/"/g, '""')}"`).join(','))].join('\n');
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="${type}.csv"`).send('\uFEFF' + csv);
  } catch (err) { res.status(500).send('خطأ'); }
});

// ── API: Professional Excel (.xlsx) Export ──────────────────────────────────
app.get(`${BASE}/api/export/excel`, async (req, res) => {
  const type = req.query.type || 'pricelist'; // 'pricelist' | 'warehouse_full'
  try {
    // 1. Fetch products from store
    const { rows: prods } = await posDb.query(`
      SELECT 
        p.id,
        p.barcode,
        p.product_name,
        p.category,
        COALESCE(p.purchase_price, 0) AS cost_price,
        COALESCE(p.sale_price, 0) AS sale_price,
        COALESCE(p.quantity, 0) AS shop_quantity,
        COALESCE(p.min_stock, 0) AS min_stock,
        p.variants,
        p.checkbox_values
      FROM products p
      ORDER BY p.category ASC, p.product_name ASC
    `).catch(() => ({ rows: [] }));

    // 2. Fetch central warehouse items & batches
    const { rows: whItems } = await posDb.query(`
      SELECT 
        w.id,
        w.product_id,
        w.barcode,
        w.product_name,
        w.category,
        COALESCE(w.cost_price, 0) AS cost_price,
        COALESCE(w.sale_price, 0) AS sale_price,
        COALESCE(w.quantity, 0) AS quantity,
        w.variants,
        w.checkbox_values
      FROM warehouse_items w
      ORDER BY w.id ASC
    `).catch(() => ({ rows: [] }));

    const { rows: batches } = await posDb.query(`
      SELECT 
        warehouse_item_id, 
        COALESCE(SUM(quantity), 0) AS total_qty, 
        MAX(cost_price) AS latest_cost
      FROM warehouse_batches 
      WHERE quantity > 0
      GROUP BY warehouse_item_id
    `).catch(() => ({ rows: [] }));

    // Map batches to warehouse items
    const batchMap = {};
    (batches || []).forEach(b => {
      batchMap[b.warehouse_item_id] = {
        qty: parseInt(b.total_qty || 0, 10),
        cost: parseFloat(b.latest_cost || 0)
      };
    });

    const matchedWhIds = new Set();
    const whByProdId = {};
    const whByBarcode = {};
    const whByName = {};

    whItems.forEach(w => {
      const bInfo = batchMap[w.id];
      if (bInfo) {
        w.quantity = bInfo.qty;
        if (bInfo.cost > 0) w.cost_price = bInfo.cost;
      }
      if (w.product_id) whByProdId[w.product_id] = w;
      if (w.barcode && String(w.barcode).trim()) whByBarcode[String(w.barcode).trim()] = w;
      if (w.product_name && String(w.product_name).trim()) whByName[String(w.product_name).trim().toLowerCase()] = w;
    });

    // Helper to format variants / checkbox specs
    function formatSpecs(variants, checkboxValues) {
      const parts = [];
      if (checkboxValues) {
        let cbv = checkboxValues;
        if (typeof cbv === 'string') {
          try { cbv = JSON.parse(cbv); } catch (_) {}
        }
        if (typeof cbv === 'object' && cbv !== null) {
          for (const [k, v] of Object.entries(cbv)) {
            if (!k) continue;
            if (typeof v === 'object' && v !== null) {
              const qty = v.stock != null ? v.stock : (v.quantity != null ? v.quantity : '');
              parts.push(qty !== '' ? `${k} (${qty})` : k);
            } else if (typeof v === 'number' || typeof v === 'string') {
              parts.push(`${k} (${v})`);
            } else if (v === true) {
              parts.push(k);
            }
          }
        }
      }
      if (parts.length > 0) return parts.join(' | ');
      if (variants) {
        if (typeof variants === 'string') return variants.trim();
        if (Array.isArray(variants)) return variants.join(' | ');
      }
      return '—';
    }

    // Build unified item list
    const combined = [];
    prods.forEach(p => {
      let matchedWh = null;
      if (whByProdId[p.id]) {
        matchedWh = whByProdId[p.id];
      } else if (p.barcode && whByBarcode[String(p.barcode).trim()]) {
        matchedWh = whByBarcode[String(p.barcode).trim()];
      } else if (p.product_name && whByName[String(p.product_name).trim().toLowerCase()]) {
        matchedWh = whByName[String(p.product_name).trim().toLowerCase()];
      }

      if (matchedWh) matchedWhIds.add(matchedWh.id);

      const whQty = matchedWh ? parseInt(matchedWh.quantity || 0, 10) : 0;
      const shopQty = parseInt(p.shop_quantity || 0, 10);
      let costPrice = parseFloat(p.cost_price || 0);
      if (costPrice === 0 && matchedWh && parseFloat(matchedWh.cost_price || 0) > 0) {
        costPrice = parseFloat(matchedWh.cost_price);
      }
      let salePrice = parseFloat(p.sale_price || 0);
      if (salePrice === 0 && matchedWh && parseFloat(matchedWh.sale_price || 0) > 0) {
        salePrice = parseFloat(matchedWh.sale_price);
      }

      combined.push({
        id: p.id,
        barcode: p.barcode || '',
        name: p.product_name || '',
        category: p.category || 'عام',
        specs: formatSpecs(p.variants, p.checkbox_values || (matchedWh ? matchedWh.checkbox_values : null)),
        shop_qty: shopQty,
        wh_qty: whQty,
        total_qty: shopQty + whQty,
        cost_price: costPrice,
        sale_price: salePrice,
        min_stock: parseInt(p.min_stock || 0, 10),
      });
    });

    // Add unlinked warehouse items (items in warehouse not in products table)
    whItems.forEach(w => {
      if (!matchedWhIds.has(w.id)) {
        const whQty = parseInt(w.quantity || 0, 10);
        combined.push({
          id: `WH-${w.id}`,
          barcode: w.barcode || '',
          name: w.product_name || '',
          category: w.category || 'المستودع الرئيسي',
          specs: formatSpecs(w.variants, w.checkbox_values),
          shop_qty: 0,
          wh_qty: whQty,
          total_qty: whQty,
          cost_price: parseFloat(w.cost_price || 0),
          sale_price: parseFloat(w.sale_price || 0),
          min_stock: 0,
        });
      }
    });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'DenTrust Dental POS';
    workbook.created = new Date();

    const nowStr = new Date().toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' });

    if (type === 'pricelist') {
      // ══════════════════════════════════════════════════════════════════════
      // TYPE: PRICE LIST (قائمة أسعار للعملاء بدون تكاليف)
      // ══════════════════════════════════════════════════════════════════════
      const sheet = workbook.addWorksheet('قائمة الأسعار', {
        views: [{ rightToLeft: true }]
      });

      // Title rows
      sheet.mergeCells('A1:H1');
      const titleCell = sheet.getCell('A1');
      titleCell.value = '🦷 DenTrust Dental Supplies — قائمة أسعار الخامات والمستلزمات الطبية';
      titleCell.font = { name: 'Segoe UI', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A2463' } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.getRow(1).height = 42;

      sheet.mergeCells('A2:H2');
      const subCell = sheet.getCell('A2');
      subCell.value = `تاريخ الإصدار: ${nowStr}  |  إجمالي الأصناف المعروضة: ${combined.length} صنف  |  الأسعار بالجنيه المصري (EGP)`;
      subCell.font = { name: 'Segoe UI', size: 10, italic: true, color: { argb: 'FF334155' } };
      subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      subCell.alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.getRow(2).height = 24;

      sheet.addRow([]); // Blank row 3
      sheet.getRow(3).height = 10;

      // Table Header row 4
      const headers = [
        'م',
        'كود الصنف',
        'الباركود',
        'اسم الخامة / الصنف',
        'القسم / التصنيف',
        'المقاسات والمواصفات المتاحة',
        'سعر البيع',
        'حالة التوفر'
      ];
      const headerRow = sheet.addRow(headers);
      headerRow.height = 30;
      headerRow.eachCell((cell) => {
        cell.font = { name: 'Segoe UI', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = {
          top: { style: 'medium', color: { argb: 'FF0A2463' } },
          bottom: { style: 'medium', color: { argb: 'FF0A2463' } },
          left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
        };
      });

      // Data Rows
      combined.forEach((item, idx) => {
        let availability = 'متوفر';
        let availColor = 'FF15803D'; // green
        if (item.total_qty <= 0) {
          availability = 'غير متوفر حالياً';
          availColor = 'FFDC2626'; // red
        } else if (item.total_qty <= 3) {
          availability = 'كمية محدودة';
          availColor = 'FFD97706'; // amber
        }

        const row = sheet.addRow([
          idx + 1,
          item.id,
          item.barcode || '—',
          item.name,
          item.category,
          item.specs,
          item.sale_price,
          availability
        ]);
        row.height = 24;

        const isEven = idx % 2 === 0;
        const rowBg = isEven ? 'FFFFFFFF' : 'FFF8FAFC';

        row.eachCell((cell, colNumber) => {
          cell.font = { name: 'Segoe UI', size: 10, color: { argb: 'FF1E293B' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBg } };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
          };

          // Alignment
          if (colNumber === 4 || colNumber === 5 || colNumber === 6) {
            cell.alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
          } else {
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
          }

          // Price formatting
          if (colNumber === 7) {
            cell.numFmt = '#,##0.00 "ج.م"';
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF0F172A' } };
          }

          // Availability formatting
          if (colNumber === 8) {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: availColor } };
          }
        });
      });

      // Column widths
      sheet.getColumn(1).width = 7;   // م
      sheet.getColumn(2).width = 13;  // كود الصنف
      sheet.getColumn(3).width = 18;  // الباركود
      sheet.getColumn(4).width = 36;  // اسم الخامة
      sheet.getColumn(5).width = 20;  // القسم
      sheet.getColumn(6).width = 32;  // المقاسات
      sheet.getColumn(7).width = 18;  // سعر البيع
      sheet.getColumn(8).width = 18;  // حالة التوفر

      const filename = `قائمة_أسعار_DenTrust_${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Dentrust_Pricelist.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      const buffer = await workbook.xlsx.writeBuffer();
      return res.end(Buffer.from(buffer));

    } else {
      // ══════════════════════════════════════════════════════════════════════
      // TYPE: WAREHOUSE FULL (جرد المخزن الشامل مع التكاليف والمحل والأرباح)
      // ══════════════════════════════════════════════════════════════════════
      const sheet = workbook.addWorksheet('جرد المخزن الشامل', {
        views: [{ rightToLeft: true }]
      });

      // Title Banner
      sheet.mergeCells('A1:P1');
      const titleCell = sheet.getCell('A1');
      titleCell.value = '🏢 DenTrust Dental Supplies — تقرير جرد المخزن والمستودع الشامل';
      titleCell.font = { name: 'Segoe UI', size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.getRow(1).height = 42;

      sheet.mergeCells('A2:P2');
      const subCell = sheet.getCell('A2');
      subCell.value = `تاريخ الجرد: ${nowStr}  |  شامل رصيد المحل والمستودع المركزي ورأس المال المستثمر والأرباح المتوقعة`;
      subCell.font = { name: 'Segoe UI', size: 10, italic: true, color: { argb: 'FF475569' } };
      subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      subCell.alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.getRow(2).height = 24;

      sheet.addRow([]); // Blank row 3
      sheet.getRow(3).height = 10;

      // Table Headers row 4
      const headers = [
        'م',
        'كود الصنف',
        'الباركود',
        'اسم الخامة / الصنف',
        'القسم',
        'المقاسات والمواصفات',
        'رصيد المحل',
        'رصيد المستودع',
        'إجمالي الكمية',
        'سعر التكلفة',
        'سعر البيع',
        'إجمالي رأس المال',
        'إجمالي القيمة البيعية',
        'صافي الربح المتوقع',
        'حد الطلب',
        'حالة المخزون'
      ];
      const headerRow = sheet.addRow(headers);
      headerRow.height = 32;
      headerRow.eachCell((cell) => {
        cell.font = { name: 'Segoe UI', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A2463' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = {
          top: { style: 'medium', color: { argb: 'FF020617' } },
          bottom: { style: 'medium', color: { argb: 'FF020617' } },
          left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
        };
      });

      let sumShopQty = 0;
      let sumWhQty = 0;
      let sumTotalQty = 0;
      let sumTotalCost = 0;
      let sumTotalRevenue = 0;
      let sumTotalProfit = 0;

      combined.forEach((item, idx) => {
        const totalQty = item.total_qty;
        const totalCost = totalQty * item.cost_price;
        const totalRev = totalQty * item.sale_price;
        const profit = totalRev - totalCost;

        sumShopQty += item.shop_qty;
        sumWhQty += item.wh_qty;
        sumTotalQty += totalQty;
        sumTotalCost += totalCost;
        sumTotalRevenue += totalRev;
        sumTotalProfit += profit;

        let statusText = '✅ متوفر';
        let statusColor = 'FF15803D';
        if (totalQty <= 0) {
          statusText = '❌ نفذ من المخزون';
          statusColor = 'FFDC2626';
        } else if (item.min_stock > 0 && totalQty <= item.min_stock) {
          statusText = '⚠️ بلغ حد الطلب';
          statusColor = 'FFD97706';
        }

        const row = sheet.addRow([
          idx + 1,
          item.id,
          item.barcode || '—',
          item.name,
          item.category,
          item.specs,
          item.shop_qty,
          item.wh_qty,
          totalQty,
          item.cost_price,
          item.sale_price,
          totalCost,
          totalRev,
          profit,
          item.min_stock || '—',
          statusText
        ]);
        row.height = 24;

        const isEven = idx % 2 === 0;
        const rowBg = isEven ? 'FFFFFFFF' : 'FFF8FAFC';

        row.eachCell((cell, colNumber) => {
          cell.font = { name: 'Segoe UI', size: 10, color: { argb: 'FF1E293B' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowBg } };
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
          };

          // Alignment
          if (colNumber === 4 || colNumber === 5 || colNumber === 6) {
            cell.alignment = { vertical: 'middle', horizontal: 'right', wrapText: true };
          } else {
            cell.alignment = { vertical: 'middle', horizontal: 'center' };
          }

          // Quantities formatting
          if (colNumber === 7 || colNumber === 8 || colNumber === 9) {
            cell.numFmt = '#,##0';
            cell.font = { name: 'Segoe UI', size: 10, bold: colNumber === 9, color: { argb: 'FF0F172A' } };
          }

          // Financial columns formatting
          if (colNumber === 10 || colNumber === 11 || colNumber === 12 || colNumber === 13 || colNumber === 14) {
            cell.numFmt = '#,##0.00 "ج.م"';
          }
          if (colNumber === 12) {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFB45309' } }; // Amber/Cost
          }
          if (colNumber === 13) {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF1D4ED8' } }; // Blue/Revenue
          }
          if (colNumber === 14) {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: profit >= 0 ? 'FF15803D' : 'FFDC2626' } }; // Profit
          }
          if (colNumber === 16) {
            cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: statusColor } };
          }
        });
      });

      // Add Total / Summary Row at the bottom
      const totalRow = sheet.addRow([
        'الإجمالي',
        '',
        '',
        `إجمالي أصناف الجرد: ${combined.length}`,
        '',
        '',
        sumShopQty,
        sumWhQty,
        sumTotalQty,
        '',
        '',
        sumTotalCost,
        sumTotalRevenue,
        sumTotalProfit,
        '',
        ''
      ]);
      totalRow.height = 32;

      totalRow.eachCell((cell, colNumber) => {
        cell.font = { name: 'Segoe UI', size: 11, bold: true, color: { argb: 'FF0F172A' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } }; // Soft Amber
        cell.border = {
          top: { style: 'medium', color: { argb: 'FFD97706' } },
          bottom: { style: 'double', color: { argb: 'FFD97706' } },
          left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
        };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };

        if (colNumber === 7 || colNumber === 8 || colNumber === 9) {
          cell.numFmt = '#,##0';
        }
        if (colNumber === 12 || colNumber === 13 || colNumber === 14) {
          cell.numFmt = '#,##0.00 "ج.م"';
        }
      });

      // Column widths
      sheet.getColumn(1).width = 7;   // م
      sheet.getColumn(2).width = 12;  // كود الصنف
      sheet.getColumn(3).width = 16;  // الباركود
      sheet.getColumn(4).width = 34;  // اسم الخامة
      sheet.getColumn(5).width = 18;  // القسم
      sheet.getColumn(6).width = 30;  // المقاسات
      sheet.getColumn(7).width = 13;  // رصيد المحل
      sheet.getColumn(8).width = 14;  // رصيد المستودع
      sheet.getColumn(9).width = 14;  // إجمالي الكمية
      sheet.getColumn(10).width = 15; // سعر التكلفة
      sheet.getColumn(11).width = 15; // سعر البيع
      sheet.getColumn(12).width = 22; // إجمالي رأس المال
      sheet.getColumn(13).width = 22; // إجمالي القيمة البيعية
      sheet.getColumn(14).width = 20; // صافي الربح
      sheet.getColumn(15).width = 12; // حد الطلب
      sheet.getColumn(16).width = 18; // حالة المخزون

      const filename = `جرد_المخزن_الشامل_DenTrust_${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Dentrust_Warehouse_Inventory.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
      const buffer = await workbook.xlsx.writeBuffer();
      return res.end(Buffer.from(buffer));
    }
  } catch (err) {
    console.error('[Export Excel Error]', err);
    res.status(500).send('حدث خطأ أثناء تصدير ملف الإكسيل: ' + err.message);
  }
});

// ── Supabase Storage Image Upload ─────────────────────────────────────────────
// Uploads a base64 data-URL to Supabase Storage and returns the public URL.
// Requires SUPABASE_SERVICE_KEY env var (Supabase → Settings → API → service_role).
async function uploadBase64ToSupabase(dataUrl) {
  if (!SUPABASE_SERVICE_KEY || !dataUrl || !dataUrl.startsWith('data:')) return null;
  try {
    const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!matches) return null;
    const [, mimeType, base64Data] = matches;
    const buffer = Buffer.from(base64Data, 'base64');
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
    const filename = `uploads/${uuidv4()}.${ext}`;
    const uploadUrl = `${SUPABASE_BASE}/storage/v1/object/products/${filename}`;
    const resp = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': mimeType,
        'x-upsert': 'true',
      },
      body: buffer,
    });
    if (!resp.ok) return null;
    return `${SUPABASE_BASE}/storage/v1/object/public/products/${filename}`;
  } catch (_) { return null; }
}

// ── DenTrust Sync Helpers ─────────────────────────────────────────────────────

async function syncDentrustBatch(updates) {
  if (!updates.length || !HAS_WEBSITE_DB) return;
  const client = await dentrustDb.connect();
  try {
    for (const { pid, delta, selectedOption } of updates) {
      const { rows: [row] } = await posDb.query('SELECT dentrust_id FROM products WHERE id=$1', [pid]);
      if (!row?.dentrust_id) continue;
      // Deduct overall stock
      await client.query(
        'UPDATE products SET stock = GREATEST(0, COALESCE(stock,0) + $1), is_sold_out = (GREATEST(0, COALESCE(stock,0) + $1) <= 0) WHERE id=$2',
        [delta, row.dentrust_id]
      );
      // Deduct checkbox variant stock if selectedOption provided
      if (selectedOption && delta < 0) {
        try {
          const { rows: [prod] } = await client.query('SELECT checkbox_values FROM products WHERE id=$1', [row.dentrust_id]);
          if (prod?.checkbox_values) {
            const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : { ...prod.checkbox_values };
            // Try both full key "category::key" and short key "key"
            const shortKey = selectedOption.includes('::') ? selectedOption.split('::').pop() : null;
            const optKey = cbv[selectedOption] !== undefined ? selectedOption
                         : (shortKey && cbv[shortKey] !== undefined ? shortKey : null);
            if (optKey && typeof cbv[optKey] === 'object' && cbv[optKey].stock != null) {
              cbv[optKey].stock = Math.max(0, cbv[optKey].stock + delta);
              // Recalculate total stock as sum of all variant stocks (same logic as POS)
              const newTotalStock = Object.values(cbv).reduce(
                (s, v) => s + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0
              );
              await client.query(
                'UPDATE products SET stock=$1, is_sold_out=$2, checkbox_values=$3 WHERE id=$4',
                [newTotalStock, newTotalStock <= 0, JSON.stringify(cbv), row.dentrust_id]
              );
            }
          }
        } catch(_) {}
      }
    }
  } finally { client.release(); }
}

// Push actual current POS stock values to website for specific products (real-time, state-based not delta-based)
async function syncProductsNow(productIds) {
  if (!productIds.length || !HAS_WEBSITE_DB) return;
  try {
    const ids = [...new Set(productIds.filter(Boolean))];
    if (!ids.length) return;
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
    const { rows: linked } = await posDb.query(
      `SELECT id, dentrust_id, quantity, checkbox_values, variants FROM products WHERE dentrust_id IS NOT NULL AND id IN (${placeholders})`,
      ids
    );
    if (!linked.length) return;
    const client = await dentrustDb.connect();
    try {
      for (const p of linked) {
        try {
          const cbJson = p.checkbox_values
            ? (typeof p.checkbox_values === 'string' ? p.checkbox_values : JSON.stringify(p.checkbox_values))
            : null;
          const varJson = p.variants
            ? (typeof p.variants === 'string' ? p.variants : JSON.stringify(p.variants))
            : null;
          // جيب الصورة من الموقع عشان تتزبط في الـ POS
          const { rows: [webProd] } = await client.query(
            'SELECT photos FROM products WHERE id=$1', [p.dentrust_id]
          ).catch(() => ({ rows: [null] }));
          if (cbJson) {
            await client.query(
              'UPDATE products SET stock=$1, is_sold_out=$2, checkbox_values=$3 WHERE id=$4',
              [p.quantity, p.quantity <= 0, cbJson, p.dentrust_id]
            );
          } else if (varJson) {
            await client.query(
              'UPDATE products SET stock=$1, is_sold_out=$2, variants=$3 WHERE id=$4',
              [p.quantity, p.quantity <= 0, varJson, p.dentrust_id]
            );
          } else {
            await client.query(
              'UPDATE products SET stock=$1, is_sold_out=$2 WHERE id=$3',
              [p.quantity, p.quantity <= 0, p.dentrust_id]
            );
          }
          if (firstPhoto) {
            await posDb.query(
              'UPDATE products SET image_url=COALESCE(NULLIF(image_url,\'\'), $1) WHERE id=$2',
              [firstPhoto, p.id]
            ).catch(() => {});
          }
        } catch (_) {}
      }
      cacheDel('site_products');
    } finally { client.release(); }
  } catch (_) {}
}


async function syncNewProductToDentrust(posId, d) {
  const client = await dentrustDb.connect();
  try {
    const catName = (d.category || '').trim() || 'General';
    let { rows: [catRow] } = await client.query("SELECT id FROM categories WHERE LOWER(TRIM(name))=LOWER($1) LIMIT 1", [catName.toLowerCase()]);
    if (!catRow) {
      try {
        const { rows: [newCat] } = await client.query("INSERT INTO categories (name, section) VALUES ($1, 'dental') RETURNING id", [catName]);
        catRow = newCat;
      } catch (_dupErr) {
        const { rows: [existing] } = await client.query("SELECT id FROM categories WHERE LOWER(TRIM(name))=LOWER($1) LIMIT 1", [catName.toLowerCase()]);
        catRow = existing;
      }
    }
    const details = (d.description || '').trim() || d.product_name;
    const variantsJson = d.variants ? JSON.stringify(d.variants) : null;
    const cbJson = d.checkbox_values ? JSON.stringify(d.checkbox_values) : null;
    // Upload image to Supabase Storage so it appears on the website
    let photosArr = [];
    if (d.image_url) {
      if (d.image_url.startsWith('data:')) {
        const imgUrl = await uploadBase64ToSupabase(d.image_url);
        if (imgUrl) photosArr = [imgUrl];
      } else if (d.image_url.startsWith('http')) {
        photosArr = [d.image_url];
      }
    }
    const pPrice = (d.purchase_price !== undefined && d.purchase_price !== null && d.purchase_price !== '' && !isNaN(parseFloat(d.purchase_price)))
      ? parseFloat(d.purchase_price)
      : 0;
    const sPrice = (d.sale_price !== undefined && d.sale_price !== null && d.sale_price !== '' && !isNaN(parseFloat(d.sale_price)))
      ? parseFloat(d.sale_price)
      : 0;
    const qty = !isNaN(parseInt(d.quantity, 10)) ? parseInt(d.quantity, 10) : 0;

    const genderVal = d.gender || (d.section === 'medical' ? 'unisex' : null);
    const isHidden = d.is_hidden_from_website === true || d.is_hidden_from_website === 'true' || d.is_hidden_from_website === 1;
    const effectiveSection = isHidden ? 'hidden' : (d.section || 'dental');
    const origSection = d.orig_section || d.section || 'dental';

    const wholesaleMinQty = !isNaN(parseInt(d.wholesale_min_qty, 10)) ? Math.max(0, parseInt(d.wholesale_min_qty, 10)) : 0;
    const wholesalePrice = (d.wholesale_price !== undefined && d.wholesale_price !== null && d.wholesale_price !== '' && !isNaN(parseFloat(d.wholesale_price)) && parseFloat(d.wholesale_price) > 0)
      ? parseFloat(d.wholesale_price)
      : null;

    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS orig_section TEXT').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC').catch(() => {});

    const { rows: [ins] } = await client.query(
      `INSERT INTO products (name, price, purchase_price, stock, is_offer, photos, category_id, expiry_date, details, section, variants, checkbox_values, gender, is_hidden, hidden, is_hidden_from_website, is_active, orig_section, wholesale_min_qty, wholesale_price)
       VALUES ($1,$2,$3,$4,false,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [d.product_name, sPrice, pPrice,
       qty, photosArr, catRow.id, d.expiry_date || null, details,
       effectiveSection, variantsJson, cbJson, genderVal,
       isHidden, isHidden, isHidden, !isHidden, origSection,
       wholesaleMinQty, wholesalePrice]
    );
    await posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2', [ins.id, posId]);
    cacheDel('site_products');
  } finally { client.release(); }
}

async function syncUpdateProductToDentrust(pid, d) {
  let targetWebId = null;
  const { rows: [row] } = await posDb.query('SELECT dentrust_id, product_name, barcode FROM products WHERE id=$1', [pid]);
  targetWebId = row?.dentrust_id || pid;
  
  const client = await dentrustDb.connect();
  try {
    if (!row?.dentrust_id && row?.product_name) {
      const { rows: [found] } = await client.query(
        'SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) OR (barcode IS NOT NULL AND barcode = $2 AND barcode != \'\') LIMIT 1',
        [row.product_name, row.barcode || '']
      ).catch(() => ({ rows: [] }));
      if (found) {
        targetWebId = found.id;
        await posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2', [targetWebId, pid]).catch(() => {});
      }
    }

    const variantsJson = d.variants ? JSON.stringify(d.variants) : null;
    const cbJson = d.checkbox_values ? JSON.stringify(d.checkbox_values) : null;
    const isHidden = d.is_hidden_from_website === true || d.is_hidden_from_website === 'true';
    const pPrice = (d.purchase_price !== undefined && d.purchase_price !== null && d.purchase_price !== '' && !isNaN(parseFloat(d.purchase_price)))
      ? parseFloat(d.purchase_price)
      : 0;
    const sPrice = (d.sale_price !== undefined && d.sale_price !== null && d.sale_price !== '' && !isNaN(parseFloat(d.sale_price)))
      ? parseFloat(d.sale_price)
      : 0;
    const qty = !isNaN(parseInt(d.quantity, 10)) ? parseInt(d.quantity, 10) : 0;

    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0').catch(() => {});
    await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC').catch(() => {});

    const wholesaleMinQty = !isNaN(parseInt(d.wholesale_min_qty, 10)) ? Math.max(0, parseInt(d.wholesale_min_qty, 10)) : 0;
    const wholesalePrice = (d.wholesale_price !== undefined && d.wholesale_price !== null && d.wholesale_price !== '' && !isNaN(parseFloat(d.wholesale_price)) && parseFloat(d.wholesale_price) > 0)
      ? parseFloat(d.wholesale_price)
      : null;

    let catId = null;
    if (d.category && d.category.trim()) {
      const catName = d.category.trim();
      let { rows: [catRow] } = await client.query("SELECT id FROM categories WHERE LOWER(TRIM(name))=LOWER($1) LIMIT 1", [catName.toLowerCase()]).catch(() => ({ rows: [] }));
      if (!catRow) {
        try {
          const { rows: [newCat] } = await client.query("INSERT INTO categories (name, section) VALUES ($1, $2) RETURNING id", [catName, d.section || 'dental']);
          catRow = newCat;
        } catch (_dupErr) {
          const { rows: [existing] } = await client.query("SELECT id FROM categories WHERE LOWER(TRIM(name))=LOWER($1) LIMIT 1", [catName.toLowerCase()]).catch(() => ({ rows: [] }));
          catRow = existing;
        }
      }
      if (catRow) catId = catRow.id;
    }

    if (isHidden) {
      await client.query(
        `UPDATE products SET 
          name=$1, price=$2, stock=$3, expiry_date=$4, purchase_price=$5, 
          variants=$6, checkbox_values=$7, is_hidden=true, hidden=true, is_hidden_from_website=true, 
          is_active=false, orig_section=COALESCE(NULLIF(section, 'hidden'), orig_section, $8), section='hidden',
          category_id=COALESCE($11, category_id),
          wholesale_min_qty=$12, wholesale_price=$13
         WHERE id=$9 OR id=$10 OR LOWER(TRIM(name))=LOWER(TRIM($1))`,
        [d.product_name, sPrice, qty, d.expiry_date || null,
         pPrice, variantsJson,
         cbJson, d.section || 'dental', targetWebId, pid, catId, wholesaleMinQty, wholesalePrice]);
    } else {
      const genderVal = d.gender || (d.section === 'medical' ? 'unisex' : null);
      await client.query(
        `UPDATE products SET 
          name=$1, price=$2, stock=$3, expiry_date=$4, purchase_price=$5, 
          variants=$6, section=$7, checkbox_values=$8, is_hidden=false, hidden=false, 
          is_hidden_from_website=false, is_active=true, gender=COALESCE($11, gender, 'unisex'),
          category_id=COALESCE($12, category_id),
          wholesale_min_qty=$13, wholesale_price=$14
         WHERE id=$9 OR id=$10 OR LOWER(TRIM(name))=LOWER(TRIM($1))`,
        [d.product_name, sPrice, qty, d.expiry_date || null,
         pPrice, variantsJson,
         d.section || 'dental', cbJson, targetWebId, pid, genderVal, catId, wholesaleMinQty, wholesalePrice]);
    }
    cacheDel('site_products');
  } finally { client.release(); }
}

// ── Sync POS customer → Supabase (creates account with token for website login) ─
async function syncCustomerToSupabase(posCustomer) {
  if (!HAS_WEBSITE_DB) return null;
  const phone = posCustomer.phone?.trim();
  if (!phone) return null;
  const client = await dentrustDb.connect();
  try {
    const { rows: [existing] } = await client.query(
      'SELECT id FROM customers WHERE phone=$1', [phone]
    );
    if (existing) {
      await client.query(
        `UPDATE customers SET name = CASE WHEN name IS NULL OR name='' THEN $1 ELSE name END WHERE phone=$2`,
        [posCustomer.name || '', phone]
      );
      if (posCustomer.id) {
        await posDb.query(
          'UPDATE customers SET dentrust_id=$1 WHERE id=$2 AND dentrust_id IS NULL',
          [existing.id, posCustomer.id]
        );
      }
      return existing.id;
    } else {
      const token = uuidv4();
      const { rows: [ins] } = await client.query(
        'INSERT INTO customers (name, phone, token) VALUES ($1,$2,$3) RETURNING id',
        [posCustomer.name || '', phone, token]
      );
      if (ins && posCustomer.id) {
        await posDb.query('UPDATE customers SET dentrust_id=$1 WHERE id=$2', [ins.id, posCustomer.id]);
      }
      return ins?.id ?? null;
    }
  } finally {
    client.release();
  }
}

// ── Sync POS sale → Supabase orders (so customer sees it on the website) ────
async function syncSaleToSupabase(posCustomerId, posCustomerName, saleId, totalAmount, paymentMethod, splitData, items) {
  if (!HAS_WEBSITE_DB || !posCustomerId) return;
  const { rows: [cust] } = await posDb.query(
    'SELECT name, phone, city, region, street, building_number, landmark FROM customers WHERE id=$1', [posCustomerId]
  );
  // Fix: لو مفيش تليفون، نستخدم identifier بديل بدل ما نوقف الـ sync
  const phone = cust?.phone?.trim() || `pos_customer_${posCustomerId}`;
  const custName = cust?.name || posCustomerName || 'عميل نقدي';
  // Fix: أوردرات البيع من الكاشير مفيهاش عنوان توصيل، لكن الجدول محتاج القيم دي موجودة
  // (حتى لو فاضية) زي بالظبط ما بيحصل لما العميل يطلب من الموقع نفسه
  const city = cust?.city || '';
  const region = cust?.region || '';
  const street = cust?.street || '';
  const buildingNumber = cust?.building_number || '';
  const landmark = cust?.landmark || '';
  const client = await dentrustDb.connect();
  try {
    const instapayAmt = parseFloat(splitData?.instapay || 0);
    await client.query('BEGIN');
    const { rows: [order] } = await client.query(
      `INSERT INTO orders (customer_name, phone, total_price, payment_method, status, shipping_fee, instapay_amount, city, region, street, building_number, landmark)
       VALUES ($1,$2,$3,$4,'delivered',0,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [custName, phone, totalAmount, paymentMethod, instapayAmt, city, region, street, buildingNumber, landmark]
    );
    if (!order) { await client.query('ROLLBACK'); return; }
    // Fix: كانت أخطاء إدراج المنتجات هنا بتُبلَع بصمت (catch فاضي)، فكان
    // ينشأ الطلب بسعره الصحيح لكن بدون منتجات بشكل نهائي بدون أي تنبيه.
    // دلوقتي: أي خطأ في إدراج أي منتج يفشّل العملية كاملة (rollback) ويترفع
    // الخطأ لفوق، عشان الطلب يتحفظ في sync_queue ويُعاد المحاولة تلقائيًا
    // بدل ما يفضل طلب ناقص المنتجات للأبد.
    for (const item of items) {
      await client.query(
        'INSERT INTO order_items (order_id, product_name, quantity, unit_price, selected_option) VALUES ($1,$2,$3,$4,$5)',
        [
          order.id,
          item.product_name || 'منتج',
          item.quantity || 1,
          item.unit_price || 0,
          item.selected_option || item.selectedOption || item._checkbox || null,
        ]
      );
    }
    await client.query('COMMIT');
    await posDb.query('UPDATE sales SET dentrust_order_id=$1 WHERE id=$2', [String(order.id), saleId]).catch(() => {});
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[syncSaleToSupabase] failed, will retry via sync_queue:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

async function upsertCustomerInPOS(data) {
  const { name, phone, city, region, street, building, landmark, address, dentrust_id } = data;
  if (!phone) return null;
  const cleanPhone = phone.trim();
  let cleanStreet = (street || '').trim();
  if (cleanStreet.includes('استلام من مقر الشركة') || cleanStreet.includes('الفرع الرئيسي')) {
    cleanStreet = '';
  }
  let fullAddr = address || [cleanStreet, building, region].filter(Boolean).join('، ');
  if (fullAddr.includes('استلام من مقر الشركة') || fullAddr.includes('الفرع الرئيسي')) {
    fullAddr = '';
  }
  const { rows: [existing] } = await posDb.query('SELECT id FROM customers WHERE phone=$1', [cleanPhone]);
  if (existing) {
    await posDb.query(
      `UPDATE customers SET
        name = CASE WHEN name IS NULL OR name='' THEN $1 ELSE name END,
        city = COALESCE(NULLIF($2,''), city), region = COALESCE(NULLIF($3,''), region),
        street = CASE WHEN $4 != '' THEN $4 ELSE street END,
        building_number = COALESCE(NULLIF($5,''), building_number),
        landmark = COALESCE(NULLIF($6,''), landmark),
        address = CASE WHEN $7 != '' THEN $7 ELSE address END,
        dentrust_id = COALESCE(dentrust_id, $8) WHERE phone=$9`,
      [name, city || '', region || '', cleanStreet, building || '', landmark || '', fullAddr, dentrust_id, cleanPhone]
    );
    return existing.id;
  }
  const { rows: [ins] } = await posDb.query(
    'INSERT INTO customers (name, phone, city, region, street, building_number, landmark, address, dentrust_id, points_balance) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, 50) RETURNING id',
    [name, cleanPhone, city || '', region || '', street || '', building || '', landmark || '', fullAddr, dentrust_id]
  );
  return ins.id;
}

// ── API: Sync Routes ──────────────────────────────────────────────────────────

app.get(`${BASE}/api/sync/dentrust-products`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const client = await dentrustDb.connect();
    try {
      const { rows } = await client.query('SELECT id, name, stock FROM products ORDER BY name');
      res.json(rows);
    } finally { client.release(); }
  } catch (err) { res.status(503).json({ error: 'فشل الاتصال بـ DenTrust' }); }
});

app.get(`${BASE}/api/sync/pos-products`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    const { rows } = await posDb.query('SELECT id, product_name, quantity, dentrust_id FROM products ORDER BY product_name');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/sync/dentrust-customers`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const client = await dentrustDb.connect();
    try {
      const { rows } = await client.query('SELECT id, name, phone FROM customers ORDER BY name LIMIT 1000');
      res.json(rows);
    } finally { client.release(); }
  } catch (err) { res.status(503).json({ error: 'فشل الاتصال بـ DenTrust' }); }
});

app.get(`${BASE}/api/sync/pos-customers`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    const { rows } = await posDb.query('SELECT id, name, phone, dentrust_id FROM customers ORDER BY name');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/link`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // Support both payload formats: {pos_id, dentrust_id} and {pos_product_id, dentrust_product_id}
  const posId      = req.body.pos_id       || req.body.pos_product_id;
  const dentrustId = req.body.dentrust_id  || req.body.dentrust_product_id;
  await posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2', [dentrustId || null, posId]);
  res.json({ ok: true });
});

app.post(`${BASE}/api/sync/push-unlinked`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const { rows: unlinked } = await posDb.query('SELECT * FROM products WHERE dentrust_id IS NULL');
    let pushed = 0, failed = 0;
    for (const p of unlinked) {
      try {
        await syncNewProductToDentrust(p.id, { product_name: p.product_name, sale_price: p.sale_price, purchase_price: p.purchase_price, quantity: p.quantity, category: p.category, description: p.description, expiry_date: p.expiry_date });
        pushed++;
      } catch (_) { failed++; }
    }
    res.json({ ok: true, pushed, failed });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/push-stock`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const { rows: linked } = await posDb.query('SELECT * FROM products WHERE dentrust_id IS NOT NULL');
    const client = await dentrustDb.connect();
    let updated = 0;
    try {
      for (const p of linked) {
        try { await client.query('UPDATE products SET stock=$1, is_sold_out=$2 WHERE id=$3', [p.quantity, p.quantity <= 0, p.dentrust_id]); updated++; } catch (_) {}
      }
    } finally { client.release(); }
    res.json({ ok: true, updated });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/push-images`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  if (!SUPABASE_SERVICE_KEY) return res.status(400).json({ error: 'SUPABASE_SERVICE_KEY غير مضبوط في الـ Environment Variables' });
  try {
    const { rows: linked } = await posDb.query(
      `SELECT id, dentrust_id, image_url FROM products WHERE dentrust_id IS NOT NULL AND image_url IS NOT NULL AND image_url != ''`
    );
    const client = await dentrustDb.connect();
    let uploaded = 0, skipped = 0, failed = 0;
    try {
      for (const p of linked) {
        try {
          // Skip if already a Supabase Storage URL
          if (p.image_url && p.image_url.startsWith('http')) {
            await client.query('UPDATE products SET photos=$1 WHERE id=$2 AND (photos IS NULL OR photos=\'[]\' OR photos=\'\')',
              [JSON.stringify([p.image_url]), p.dentrust_id]);
            skipped++;
            continue;
          }
          if (!p.image_url.startsWith('data:')) {
            // Old broken filesystem path — clear it in POS DB
            await posDb.query('UPDATE products SET image_url=NULL WHERE id=$1', [p.id]);
            skipped++;
            continue;
          }
          const imgUrl = await uploadBase64ToSupabase(p.image_url);
          if (imgUrl) {
            // Update website photos
            await client.query('UPDATE products SET photos=$1 WHERE id=$2', [JSON.stringify([imgUrl]), p.dentrust_id]);
            // Also update POS image_url with the new Supabase URL so it shows in POS inventory
            await posDb.query('UPDATE products SET image_url=$1 WHERE id=$2', [imgUrl, p.id]);
            uploaded++;
          } else { failed++; }
        } catch (_) { failed++; }
      }
    } finally { client.release(); }
    cacheDel('site_products');
    res.json({ ok: true, uploaded, skipped, failed, total: linked.length });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/pull-images`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    // Get all POS products linked to website that have no valid image_url
    const { rows: linked } = await posDb.query(
      `SELECT p.id, p.dentrust_id, p.image_url FROM products p
       WHERE p.dentrust_id IS NOT NULL
       AND (p.image_url IS NULL OR p.image_url = '' OR (p.image_url NOT LIKE 'data:%' AND p.image_url NOT LIKE 'http%'))`
    );
    const client = await dentrustDb.connect();
    let updated = 0, skipped = 0;
    try {
      for (const p of linked) {
        try {
          const { rows: [wp] } = await client.query(
            'SELECT photos FROM products WHERE id=$1', [p.dentrust_id]
          );
          if (!wp) { skipped++; continue; }
          let photos = [];
          try { photos = typeof wp.photos === 'string' ? JSON.parse(wp.photos) : (wp.photos || []); } catch(_) {}
          const firstPhoto = photos.find(u => u && u.startsWith('http'));
          if (!firstPhoto) { skipped++; continue; }
          await posDb.query('UPDATE products SET image_url=$1 WHERE id=$2', [firstPhoto, p.id]);
          updated++;
        } catch (_) { skipped++; }
      }
    } finally { client.release(); }
    res.json({ ok: true, updated, skipped, total: linked.length });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/push-purchase-prices`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const { rows: linked } = await posDb.query('SELECT * FROM products WHERE dentrust_id IS NOT NULL AND purchase_price > 0');
    const client = await dentrustDb.connect();
    let updated = 0;
    try {
      for (const p of linked) {
        try { await client.query('UPDATE products SET purchase_price=$1 WHERE id=$2', [String(p.purchase_price), p.dentrust_id]); updated++; } catch (_) {}
      }
    } finally { client.release(); }
    res.json({ ok: true, updated });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/pull-stock`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const { rows: linked } = await posDb.query('SELECT * FROM products WHERE dentrust_id IS NOT NULL');
    const client = await dentrustDb.connect();
    let updated = 0;
    try {
      for (const p of linked) {
        try {
          const { rows: [dt] } = await client.query('SELECT stock FROM products WHERE id=$1', [p.dentrust_id]);
          if (dt) { await posDb.query('UPDATE products SET quantity=$1 WHERE id=$2', [dt.stock || 0, p.id]); updated++; }
        } catch (_) {}
      }
    } finally { client.release(); }
    res.json({ ok: true, updated });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/import-products`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const client = await dentrustDb.connect();
    let created = 0, updated = 0;
    try {
      const { rows: dtProducts } = await client.query('SELECT p.*, c.name as cat_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.name');
      for (const p of dtProducts) {
        try {
          const photoUrl = Array.isArray(p.photos) && p.photos.length > 0
            ? p.photos[0]
            : (typeof p.photos === 'string' ? p.photos : null);
          const { rows: [existing] } = await posDb.query('SELECT id FROM products WHERE dentrust_id=$1', [p.id]);
          if (!existing) {
            await posDb.query(
              `INSERT INTO products (product_name, sale_price, quantity, category, expiry_date, description, dentrust_id, image_url)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
              [p.name, p.price || 0, p.stock || 0, p.cat_name || '', p.expiry_date || null, p.details || '', p.id, photoUrl]
            );
            created++;
          } else {
            await posDb.query(
              `UPDATE products SET product_name=$1, sale_price=$2, quantity=$3, category=$4, image_url=COALESCE($6, image_url) WHERE id=$5`,
              [p.name, p.price || 0, p.stock || 0, p.cat_name || '', existing.id, photoUrl]
            );
            updated++;
          }
        } catch (_) {}
      }
    } finally { client.release(); }
    res.json({ ok: true, created, updated, total: created + updated });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/import-customers`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  // connected to website DB (single-DB or Supabase mode)
  try {
    const client = await dentrustDb.connect();
    let created = 0, skipped = 0;
    try {
      const { rows: dtCustomers } = await client.query('SELECT * FROM customers ORDER BY name LIMIT 2000');
      for (const c of dtCustomers) {
        try {
          const phone = c.phone || c.phone_number || '';
          const { rows: [existing] } = await posDb.query('SELECT id FROM customers WHERE phone=$1 OR dentrust_id=$2', [phone, c.id]);
          if (existing) { skipped++; }
          else {
            await upsertCustomerInPOS({ name: c.name, phone, city: c.city, region: c.region, street: c.street, building: c.building_number, landmark: c.landmark, dentrust_id: c.id });
            created++;
          }
        } catch (_) { skipped++; }
      }
    } finally { client.release(); }
    res.json({ ok: true, created, skipped, total: created + skipped });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.get(`${BASE}/api/sync/status`, (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  res.json({
    lastPull: null,
    lastPush: null,
    intervalMinutes: 1,
  });
});

app.get(`${BASE}/tools/cleanup-categories`, (req, res) => {
  if (!isMgr(req)) return res.redirect(`${BASE}/login`);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>تنظيف Categories المكررة — DenTrust</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Cairo','Segoe UI',sans-serif;background:#f0f4ff;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.card{background:#fff;border-radius:16px;padding:40px;max-width:480px;width:100%;box-shadow:0 4px 24px rgba(0,0,0,.1);text-align:center}
.icon{font-size:52px;margin-bottom:16px}
h1{font-size:20px;color:#1a1a2e;margin-bottom:10px}
p{font-size:14px;color:#666;line-height:1.8;margin-bottom:28px}
button{background:#1a56db;color:#fff;border:none;border-radius:10px;padding:14px 36px;font-size:16px;cursor:pointer;width:100%;transition:background .2s}
button:hover:not(:disabled){background:#1342b0}
button:disabled{background:#93b4f5;cursor:not-allowed}
.result{display:none;margin-top:20px;padding:14px;border-radius:10px;font-size:15px;font-weight:600}
.ok{background:#ecfdf5;color:#065f46;border:1px solid #6ee7b7}
.err{background:#fef2f2;color:#991b1b;border:1px solid #fca5a5}
.spinner{display:none;margin:14px auto 0;width:26px;height:26px;border:3px solid #e0e7ff;border-top-color:#1a56db;border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
</style>
</head>
<body>
<div class="card">
  <div class="icon">🧹</div>
  <h1>تنظيف الـ Categories المكررة</h1>
  <p>تحذف الـ categories المكررة من قاعدة بيانات الموقع<br>وتربط كل المنتجات بالـ category الصحيحة تلقائياً.</p>
  <button id="btn" onclick="run()">🧹 تنظيف الـ Categories المكررة</button>
  <div class="spinner" id="sp"></div>
  <div class="result" id="res"></div>
</div>
<script>
async function run(){
  const btn=document.getElementById('btn'),sp=document.getElementById('sp'),res=document.getElementById('res');
  btn.disabled=true; sp.style.display='block'; res.style.display='none';
  try{
    const r=await fetch('${BASE}/api/sync/cleanup-website-categories',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'}});
    const d=await r.json();
    res.style.display='block';
    if(r.ok&&d.ok){
      res.className='result ok';
      res.textContent=d.removed===0?'✅ ممتاز! مفيش categories مكررة.':'✅ تم حذف '+d.removed+' category مكررة من '+d.groups+' مجموعة!';
    }else{
      res.className='result err';
      res.textContent='❌ '+(d.error||'خطأ غير متوقع');
    }
  }catch(e){
    res.style.display='block';
    res.className='result err';
    res.textContent='❌ تعذّر الاتصال: '+e.message;
  }finally{sp.style.display='none';btn.disabled=false;}
}
</script>
</body>
</html>`);
});


app.post(`${BASE}/api/sync/cleanup-website-categories`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  if (!HAS_WEBSITE_DB) return res.status(400).json({ error: 'لا توجد قاعدة بيانات موقع' });
  const client = await dentrustDb.connect();
  try {
    // Find canonical id (MIN) for each name group
    const { rows: dupes } = await client.query(`
      SELECT LOWER(TRIM(name)) AS norm, MIN(id) AS keep_id, array_agg(id ORDER BY id) AS all_ids
      FROM categories
      GROUP BY LOWER(TRIM(name))
      HAVING COUNT(*) > 1
    `);
    let fixed = 0;
    for (const row of dupes) {
      const dupIds = row.all_ids.filter(id => id !== row.keep_id);
      // Re-point products that reference duplicate category ids to the canonical one
      await client.query(
        `UPDATE products SET category_id=$1 WHERE category_id = ANY($2::int[])`,
        [row.keep_id, dupIds]
      );
      // Delete the duplicate categories
      await client.query('DELETE FROM categories WHERE id = ANY($1::int[])', [dupIds]);
      fixed += dupIds.length;
    }
    res.json({ ok: true, removed: fixed, groups: dupes.length });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي', detail: err.message });
  } finally { client.release(); }
});

async function doFullSync() {
  let synced_products = 0, synced_customers = 0;
  // website DB available via dentrustDb
  const client = await dentrustDb.connect();
  try {
    // Sync products
    const { rows: dtProducts } = await client.query('SELECT p.*, c.name as cat_name FROM products p LEFT JOIN categories c ON c.id=p.category_id ORDER BY p.name');
    for (const p of dtProducts) {
      try {
        const photoUrl = Array.isArray(p.photos) && p.photos.length > 0 ? p.photos[0] : null;
        const cbJson = p.checkbox_values
          ? (typeof p.checkbox_values === 'string' ? p.checkbox_values : JSON.stringify(p.checkbox_values))
          : null;
        const { rows: [ex] } = await posDb.query('SELECT id FROM products WHERE dentrust_id=$1', [p.id]);
        if (!ex) {
          await posDb.query(
            `INSERT INTO products (product_name, sale_price, quantity, category, expiry_date, description, dentrust_id, image_url, checkbox_values)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
            [p.name, p.price || 0, p.stock || 0, p.cat_name || '', p.expiry_date || null, p.details || '', p.id, photoUrl, cbJson]
          );
        } else {
          // السعر محمي — لا يُعدَّل إلا من POS
          await posDb.query(
            `UPDATE products SET product_name=$1, quantity=$2, category=$3,
             image_url=COALESCE($4, image_url), checkbox_values=COALESCE($5, checkbox_values),
             expiry_date=COALESCE($6, expiry_date) WHERE id=$7`,
            [p.name, p.stock || 0, p.cat_name || '', photoUrl, cbJson, p.expiry_date || null, ex.id]);
        }
        synced_products++;
      } catch (_) {}
    }
    // Sync customers
    const { rows: dtCustomers } = await client.query('SELECT * FROM customers ORDER BY name LIMIT 2000');
    for (const c of dtCustomers) {
      try {
        const phone = c.phone || c.phone_number || '';
        await upsertCustomerInPOS({ name: c.name, phone, city: c.city, region: c.region, street: c.street, building: c.building_number, landmark: c.landmark, dentrust_id: c.id });
        synced_customers++;
      } catch (_) {}
    }
  } finally { client.release(); }
  return { synced_products, synced_customers };
}

app.post(`${BASE}/api/sync/full`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    const result = await doFullSync();
    res.json({ ok: true, ...result });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/force-full`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  try {
    const result = await doFullSync();
    res.json({ ok: true, ...result });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Bulk push: POS customers → Supabase ──────────────────────────────────────
app.post(`${BASE}/api/sync/push-customers-to-supabase`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  if (!HAS_WEBSITE_DB) return res.status(503).json({ error: 'الاتصال بـ Supabase غير متاح' });
  try {
    const { rows: posCustomers } = await posDb.query(
      "SELECT id, name, phone FROM customers WHERE phone IS NOT NULL AND phone <> '' ORDER BY id"
    );
    let synced = 0, failed = 0;
    for (const c of posCustomers) {
      try { await syncCustomerToSupabase(c); synced++; } catch (_) { failed++; }
    }
    res.json({ ok: true, total: posCustomers.length, synced, failed });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Bulk push: POS sales → Supabase orders ────────────────────────────────────
app.post(`${BASE}/api/sync/push-sales-to-supabase`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  if (!HAS_WEBSITE_DB) return res.status(503).json({ error: 'الاتصال بـ Supabase غير متاح' });
  try {
    const { rows: sales } = await posDb.query(
      `SELECT s.id, s.total_amount, s.payment_method, s.payment_split, s.customer_id, s.customer_name
       FROM sales s
       JOIN customers c ON c.id = s.customer_id AND c.phone IS NOT NULL AND c.phone <> ''
       WHERE s.dentrust_order_id IS NULL
       ORDER BY s.id`
    );
    let synced = 0, failed = 0;
    for (const sale of sales) {
      try {
        const { rows: items } = await posDb.query(
          'SELECT product_name, quantity, unit_price FROM sale_items WHERE sale_id=$1', [sale.id]
        );
        const splitData = sale.payment_split ? JSON.parse(sale.payment_split) : null;
        await syncSaleToSupabase(sale.customer_id, sale.customer_name, sale.id, sale.total_amount, sale.payment_method, splitData, items);
        synced++;
      } catch (_) { failed++; }
    }
    res.json({ ok: true, total: sales.length, synced, failed });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/fix-missing-items`, async (req, res) => {
  if (!isMgr(req)) return res.status(200).json({ ok: true, fixed: 0, skipped: 0, failed: 0 });
  if (!HAS_WEBSITE_DB) return res.status(503).json({ error: 'لا يوجد اتصال بـ Supabase' });
  try {
    const { rows: sales } = await posDb.query(
      `SELECT s.id, s.dentrust_order_id FROM sales s
       WHERE s.dentrust_order_id IS NOT NULL
       ORDER BY s.id`
    );
    let fixed = 0, skipped = 0, failed = 0;
    for (const sale of sales) {
      try {
        const dtId = parseInt(sale.dentrust_order_id);
        if (!dtId) { skipped++; continue; }
        const client = await dentrustDb.connect();
        try {
          const { rows: existing } = await client.query(
            'SELECT id FROM order_items WHERE order_id=$1 LIMIT 1', [dtId]
          );
          if (existing.length > 0) { skipped++; continue; }
          const { rows: items } = await posDb.query(
            'SELECT product_name, quantity, unit_price FROM sale_items WHERE sale_id=$1', [sale.id]
          );
          if (!items.length) { skipped++; continue; }
          for (const item of items) {
            await client.query(
              'INSERT INTO order_items (order_id, product_name, quantity, unit_price) VALUES ($1,$2,$3,$4)',
              [dtId, item.product_name || 'منتج', item.quantity || 1, item.unit_price || 0]
            );
          }
          fixed++;
        } finally { client.release(); }
      } catch (_) { failed++; }
    }
    res.json({ ok: true, fixed, skipped, failed });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/upsert-customer`, async (req, res) => {
  const d = req.body;
  try {
    // Accept both canonical and legacy alias field names
    const posId = await upsertCustomerInPOS({
      name:        d.name        || d.customer_name,
      phone:       d.phone       || d.customer_phone || d.phone_number,
      city:        d.city        || d.customer_city,
      region:      d.region      || d.customer_region,
      street:      d.street      || d.customer_street,
      building:    d.building_number || d.customer_building || d.building,
      landmark:    d.landmark    || d.customer_landmark,
      address:     d.address,
      dentrust_id: d.dentrust_id || d.dentrust_customer_id,
    });
    res.json({ ok: true, customer_id: posId });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Safety net: guarantee order_items are saved on the website DB ───────────
// The website (Hostinger/React) writes the order itself directly to Supabase
// on checkout, then calls this endpoint with the same items as a courtesy
// notification for the POS. If the website's own order_items insert silently
// failed (e.g. blocked by a Supabase RLS policy, a dropped request, etc.) the
// order would otherwise be left with a price but no items — exactly the "my
// orders" bug. This function re-checks and backfills order_items using the
// POS server's direct (RLS-bypassing) Postgres connection, so the order is
// always complete regardless of what happened on the frontend.
async function ensureOrderItemsSaved(dentrustOrderId, items) {
  if (!HAS_WEBSITE_DB || !dentrustOrderId || !items || !items.length) return;
  const orderId = parseInt(dentrustOrderId, 10);
  if (!orderId) return;
  const client = await dentrustDb.connect();
  try {
    const { rows: existing } = await client.query(
      'SELECT id FROM order_items WHERE order_id=$1 LIMIT 1', [orderId]
    );
    if (existing.length > 0) return; // already saved correctly, nothing to do
    for (const item of items) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, selected_option) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          orderId,
          item.product_id || item.productId || null,
          item.product_name || item.name || 'منتج',
          item.quantity || 1,
          item.unit_price || 0,
          item.selected_option || item.selectedOption || null,
        ]
      );
    }
  } catch (err) {
    console.error('[ensureOrderItemsSaved] failed to backfill order_items for order', dentrustOrderId, err.message);
  } finally {
    client.release();
  }
}

// ── فحص المخزون اللحظي السريع قبل إتمام الدفع بالموقع ──────────────────────────
app.post(`${BASE}/api/cart/validate-stock`, async (req, res) => {
  const items = req.body.items || [];
  if (!items.length) return res.json({ ok: true, available: true });
  try {
    const unavailable = [];
    for (const item of items) {
      const pid = item.product_id || item.productId || item.id;
      let prod = null;
      if (pid) {
        const { rows: [p] } = await posDb.query('SELECT id, product_name, quantity, checkbox_values FROM products WHERE id=$1', [pid]);
        prod = p;
      } else if (item.product_name || item.name) {
        const { rows: [p] } = await posDb.query('SELECT id, product_name, quantity, checkbox_values FROM products WHERE LOWER(product_name)=LOWER($1) LIMIT 1', [item.product_name || item.name]);
        prod = p;
      }
      if (!prod) continue;
      const reqQty = parseInt(item.quantity || 1, 10);
      const selOpt = item.selected_option || item.selectedOption;
      if (selOpt && prod.checkbox_values) {
        try {
          const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : prod.checkbox_values;
          let optStock = null;
          if (cbv[selOpt] && cbv[selOpt].stock != null) optStock = parseInt(cbv[selOpt].stock || 0, 10);
          if (optStock !== null && optStock < reqQty) {
            unavailable.push({ id: prod.id, name: `${prod.product_name} (${selOpt})`, requested: reqQty, available: Math.max(0, optStock) });
            continue;
          }
        } catch (_) {}
      }
      if (prod.quantity < reqQty) {
        unavailable.push({ id: prod.id, name: prod.product_name, requested: reqQty, available: Math.max(0, prod.quantity) });
      }
    }
    if (unavailable.length > 0) {
      return res.json({ ok: false, available: false, unavailable });
    }
    res.json({ ok: true, available: true });
  } catch (err) {
    console.error('[validate-stock error]:', err.message);
    res.json({ ok: true, available: true });
  }
});

async function processOrderPlacedSync(d) {
    if (d.dentrust_order_id) {
      const { rows: [existingSale] } = await posDb.query(
        'SELECT id FROM sales WHERE dentrust_order_id::text = $1 LIMIT 1',
        [String(d.dentrust_order_id)]
      ).catch(() => ({ rows: [] }));
      if (existingSale) {
        return { ok: true, sale_id: existingSale.id, duplicate: true };
      }
    }
    // 🔔 Insert alert for POS staff
    const alertItems = (d.items || []);
    const alertSummary = alertItems.map(i => `${i.product_name || i.name || '?'} x${i.quantity || 1}`).join('، ');
    const alertTotal = parseFloat(d.total_amount || d.total || 0) ||
      alertItems.reduce((s, i) => s + parseFloat(i.unit_price || 0) * parseInt(i.quantity || 1, 10), 0);
    let insertedAlert = null;
    try {
      const alertLat = d.clinic_lat != null && !Number.isNaN(parseFloat(d.clinic_lat)) ? parseFloat(d.clinic_lat) : null;
      const alertLng = d.clinic_lng != null && !Number.isNaN(parseFloat(d.clinic_lng)) ? parseFloat(d.clinic_lng) : null;
      const { rows: [al] } = await posDb.query(
        `INSERT INTO website_order_alerts
           (customer_name, customer_phone, customer_city, customer_address, dentrust_order_id,
            total_amount, items_count, items_summary, promo_code, discount_amount, delivery_amount, clinic_lat, clinic_lng)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [
          d.customer_name || 'عميل',
          d.customer_phone || '',
          d.customer_city || d.city || '',
          [d.customer_region || d.region, d.customer_street || d.street,
           d.customer_building || d.building_number, d.customer_landmark || d.landmark
          ].filter(Boolean).join(' - ') || '',
          d.dentrust_order_id || null,
          alertTotal, alertItems.length, alertSummary || '—',
          d.promo_code || null,
          d.discount_amount != null && d.discount_amount !== '' ? parseFloat(d.discount_amount) : null,
          (d.delivery_amount != null && d.delivery_amount !== '' ? parseFloat(d.delivery_amount) : (d.delivery_fee != null && d.delivery_fee !== '' ? parseFloat(d.delivery_fee) : null)),
          alertLat,
          alertLng
        ]
      );
      insertedAlert = al;
    } catch (_) {}

    // 🦷 Auto-Route online order to Doctor's Main Clinic Warehouse immediately
    if (insertedAlert?.id) {
      autoRouteOrderToClinicInventory(insertedAlert.id, alertItems).catch(e => console.error('[AutoRoute immediate online order error]:', e.message));
    }

    // 🔔 Send push notification to POS staff & managers ONLY (never customers!)
    sendPushToStaff(
      '🛒 طلب جديد من الموقع!',
      `العميل: ${d.customer_name || 'عميل'} — الإجمالي: ${alertTotal.toFixed(2)} ج.م`,
      `${BASE}/website-orders`,
      'web-order'
    ).catch(() => {});

    const customerId = await upsertCustomerInPOS({
      name: d.customer_name,
      phone: d.customer_phone,
      city:     d.customer_city     || d.city,
      region:   d.customer_region   || d.region,
      street:   d.customer_street   || d.street,
      building: d.customer_building || d.building_number,
      landmark: d.customer_landmark || d.landmark,
      dentrust_id: d.dentrust_customer_id,
    });
    const items = d.items || [];
    // Safety net — make sure the order actually has its items saved on the
    // website DB, regardless of what happened on the frontend checkout call.
    await ensureOrderItemsSaved(d.dentrust_order_id, items);
    let total = parseFloat(d.total_amount || d.total || 0);
    if (!total && items.length) total = items.reduce((s, i) => s + parseFloat(i.unit_price || 0) * parseInt(i.quantity || 1, 10), 0);
    const onlineDiscount = d.discount_amount != null && d.discount_amount !== '' ? parseFloat(d.discount_amount) : 0;
    const isPickup = d.delivery_type === 'store_pickup' || d.delivery_type === 'pickup' ||
      (d.customer_street && (d.customer_street.includes('استلام من مقر الشركة') || d.customer_street.includes('الفرع الرئيسي'))) ||
      (d.customer_address && (d.customer_address.includes('استلام من مقر الشركة') || d.customer_address.includes('الفرع الرئيسي')));
    const effectiveDeliveryType = isPickup ? 'pickup' : 'delivery';
    const effectivePayMethod = isPickup ? 'pickup' : (d.payment_method === 'instapay' ? 'instapay' : (d.payment_method === 'split' ? 'split' : (d.payment_method || 'cash')));
    const effectiveDelivery = isPickup ? 0 : (d.delivery_amount != null && d.delivery_amount !== '' ? parseFloat(d.delivery_amount) : (d.delivery_fee != null && d.delivery_fee !== '' ? parseFloat(d.delivery_fee) : 0));

    const webClinicLat = d.clinic_lat != null && !Number.isNaN(parseFloat(d.clinic_lat)) ? parseFloat(d.clinic_lat) : null;
    const webClinicLng = d.clinic_lng != null && !Number.isNaN(parseFloat(d.clinic_lng)) ? parseFloat(d.clinic_lng) : null;
    const webClinicAddr = [d.customer_city || d.city, d.customer_region || d.region, d.customer_street || d.street].filter(Boolean).join(' - ') || null;
    const webTrackToken = !isPickup ? uuidv4().replace(/-/g, '').slice(0, 20) : null;

    const { rows: [sale] } = await posDb.query(
      `INSERT INTO sales (total_amount, payment_method, customer_id, source, dentrust_order_id, customer_name, discount_amount, delivery_amount, delivery_type, clinic_address, clinic_lat, clinic_lng, tracking_token)
       VALUES ($1,$2,$3,'online',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [total, effectivePayMethod, customerId, d.dentrust_order_id || null, d.customer_name || '', onlineDiscount, effectiveDelivery, effectiveDeliveryType, webClinicAddr, webClinicLat, webClinicLng, webTrackToken]
    );
    if (customerId && webClinicLat != null && webClinicLng != null) {
      await posDb.query('UPDATE customers SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3', [webClinicLat, webClinicLng, customerId]).catch(() => {});
    }
    const saleId = sale.id;
    let deducted = 0;
    // Helper: find POS product by dentrust_id first, then barcode, then name
    async function findPosProduct(item) {
      const dtProdId = item.dentrust_product_id || item.productId || item.product_id;
      // 1. Try by dentrust_id (fastest — requires sync setup)
      if (dtProdId) {
        const { rows: [r] } = await posDb.query(
          'SELECT id, product_name, purchase_price FROM products WHERE dentrust_id=$1', [dtProdId]
        );
        if (r) return r;
      }
      // 2. Try by barcode
      if (item.barcode) {
        const { rows: [r] } = await posDb.query(
          'SELECT id, product_name, purchase_price FROM products WHERE barcode=$1', [item.barcode]
        );
        if (r) {
          // Auto-link dentrust_id so future orders find it instantly
          if (dtProdId) posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2 AND dentrust_id IS NULL', [dtProdId, r.id]).catch(() => {});
          return r;
        }
      }
      // 3. Try by product_name (case-insensitive exact match)
      const pname = (item.product_name || item.name || '').trim();
      if (pname) {
        const { rows: [r] } = await posDb.query(
          'SELECT id, product_name, purchase_price FROM products WHERE LOWER(product_name)=LOWER($1)', [pname]
        );
        if (r) {
          // Auto-link dentrust_id for next time
          if (dtProdId) posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2 AND dentrust_id IS NULL', [dtProdId, r.id]).catch(() => {});
          return r;
        }
      }
      return null;
    }

    const deductedProdIds = [];
    for (const item of items) {
      const prod = await findPosProduct(item);
      const itemQty = item.quantity || 1;
      const selOpt  = item.selectedOption || item.selected_option || null;
      await posDb.query(
        'INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, snapshot_unit_price, snapshot_purchase_price, selected_option) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [saleId, prod?.id || null, item.product_name || item.name || prod?.product_name || '', itemQty, item.unit_price || 0, item.unit_price || 0, prod?.purchase_price || 0, selOpt]
      );
      if (prod?.id) {
        // Deduct overall quantity first (covers non-checkbox products)
        await posDb.query('UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2', [itemQty, prod.id]);

        // ── Checkbox-option stock deduction ─────────────────────────────────
        // When a specific option is selected (e.g. a size/colour sold on the website),
        // deduct from that option's stock inside checkbox_values JSON and then
        // recalculate the main quantity as the sum of all remaining option stocks.
        // This mirrors the same logic used for in-store POS sales.
        if (selOpt) {
          try {
            const { rows: [pv] } = await posDb.query('SELECT checkbox_values FROM products WHERE id=$1', [prod.id]);
            if (pv?.checkbox_values) {
              const cbv = typeof pv.checkbox_values === 'string' ? JSON.parse(pv.checkbox_values) : { ...pv.checkbox_values };
              // selectedOption from website may be "category::key" — try both forms
              const shortKey = selOpt.includes('::') ? selOpt.split('::').pop() : null;
              const optKey   = cbv[selOpt] !== undefined ? selOpt
                             : (shortKey && cbv[shortKey] !== undefined ? shortKey : null);
              if (optKey && typeof cbv[optKey] === 'object' && cbv[optKey].stock != null) {
                cbv[optKey].stock = Math.max(0, cbv[optKey].stock - itemQty);
                // Recalculate main quantity as sum of all remaining checkbox stocks
                const newQty = Object.values(cbv).reduce(
                  (s, v) => s + (typeof v === 'object' && v.stock != null ? Math.max(0, v.stock) : 0), 0);
                await posDb.query(
                  'UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3',
                  [newQty, JSON.stringify(cbv), prod.id]
                );
              }
            }
          } catch (_) {}
        }

        deducted++;
        deductedProdIds.push({ pid: prod.id, delta: -itemQty, selectedOption: selOpt });
      }
    }
    // Sync actual current POS stock to website (NOT delta — website already deducted its own stock)
    if (deductedProdIds.length > 0) syncProductsNow(deductedProdIds.map(d => d.pid)).catch(() => {});

    // 💎 Loyalty Points for Online Orders (auto-credited immediately: 1pt / 100 EGP regular, 2pts VIP, non-wholesale & no delivery & no promo)
    const isCreditOrder = (d.payment_method === 'credit');
    if (customerId && !isCreditOrder) {
      try {
        const { rows: [cRow] } = await posDb.query('SELECT is_vip, phone FROM customers WHERE id=$1', [customerId]);
        const isVip = !!cRow?.is_vip;
        const loyaltyCalc = await calculateEligibleLoyaltyPoints(posDb, {
          items,
          discountAmount: onlineDiscount,
          promoCode: d.promo_code,
          redeemedPoints: 0,
          isVip,
        });
        const onlineEarnedPoints = loyaltyCalc.pointsEarned || 0;
        if (onlineEarnedPoints > 0) {
          const onlineExpDays = await getPointsExpiryDays(posDb);
          await grantCustomerPoints(posDb, {
            customerId,
            points: onlineEarnedPoints,
            source: 'online_order',
            referenceId: saleId,
            reason: `نقاط طلب أونلاين #${saleId}`,
            dentrustDb,
          });
          await posDb.query(
            `UPDATE sales
             SET points_earned=$1,
                 points_claimed=TRUE,
                 points_claimed_at=NOW(),
                 points_expires_at=NOW() + make_interval(days => $2)
             WHERE id=$3`,
            [onlineEarnedPoints, onlineExpDays, saleId]
          ).catch(() => {});
        }
      } catch (ptsErr) {
        console.error('[Error updating online points]:', ptsErr.message);
      }
    }

    if (d.promo_code) {
      await recordPromoCodeUsage(posDb, {
        code: d.promo_code,
        customerPhone: d.customer_phone || '',
        saleId,
        orderId: d.dentrust_order_id || null,
        discountAmount: onlineDiscount,
      }).catch(() => {});
    }

    // Flask: online orders do NOT increment customer debt on order-placed;
    // debt tracking is handled separately via confirm-online-order / credit payments.
    return { ok: true, sale_id: saleId, deducted, customer_id: customerId };
}

app.post(`${BASE}/api/sync/order-placed`, async (req, res) => {
  try {
    const result = await processOrderPlacedSync(req.body || {});
    res.json(result);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

registerWebsiteCheckoutRoutes(app, {
  BASE,
  posDb,
  dentrustDb,
  webCors,
  processOrderPlacedSync,
});

registerGoogleAuthRoutes(app, {
  BASE,
  posDb,
  webCors,
  normalizeEgyptianAddresses,
  enforceCustomerPointsExpiry,
});

// Flask-equivalent payment method normalization for online orders
function normalizePaymentMethod(raw) {
  const ALLOWED = new Set(['cash', 'instapay', 'credit', 'online', 'split']);
  if (!raw) return 'cash';
  const m = String(raw).toLowerCase().trim();
  if (m === 'cod') return 'cash';
  if (m === 'split') return 'instapay';
  return ALLOWED.has(m) ? m : 'cash';
}

app.post(`${BASE}/api/sync/confirm-online-order`, async (req, res) => {
  const { dentrust_order_id, payment_method, total_amount, customer_name } = req.body;
  try {
    const method = normalizePaymentMethod(payment_method);
    const orderId = parseInt(dentrust_order_id, 10);
    if (isNaN(orderId)) return res.json({ ok: true, sale_id: null, note: 'invalid order id' });
    let { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE dentrust_order_id=$1', [orderId]);
    if (!sale) {
      // Flask behavior: create a full sale when not found, resolving customer + items from DenTrust DB
      const total = parseFloat(total_amount || 0);
      const creditPaid = (method === 'credit') ? 0 : 1;
      let custId = null;
      let saleItems = [];
      let deliveryAmt = 0;
      let discountAmt = 0;
      try {
        const dtClient = await dentrustDb.connect();
        try {
          // Look up DenTrust order for customer + items
          const { rows: [dtOrder] } = await dtClient.query('SELECT * FROM orders WHERE id=$1', [orderId]);
          if (dtOrder) {
            custId = await upsertCustomerInPOS({
              name: dtOrder.customer_name || customer_name || '',
              phone: dtOrder.customer_phone || '',
              city: dtOrder.customer_city || dtOrder.city,
              region: dtOrder.customer_region || dtOrder.region,
              street: dtOrder.customer_street || dtOrder.street,
            });
            deliveryAmt = parseFloat(dtOrder.delivery_amount || dtOrder.delivery_fee || 0);
            discountAmt = parseFloat(dtOrder.discount_amount || 0);
            const { rows: dtItems } = await dtClient.query('SELECT * FROM order_items WHERE order_id=$1', [orderId]);
            saleItems = dtItems;
          }
        } finally { dtClient.release(); }
      } catch (_) {}

      // If website db didn't have delivery/discount, check website_order_alerts
      if (!deliveryAmt && !discountAmt) {
        try {
          const { rows: [al] } = await posDb.query('SELECT delivery_amount, discount_amount FROM website_order_alerts WHERE dentrust_order_id::text=$1', [String(orderId)]);
          if (al) {
            deliveryAmt = parseFloat(al.delivery_amount || 0);
            discountAmt = parseFloat(al.discount_amount || 0);
          }
        } catch (_) {}
      }

      const { rows: [newSale] } = await posDb.query(
        `INSERT INTO sales (total_amount, payment_method, source, dentrust_order_id, customer_name, customer_id, credit_paid, delivery_amount, discount_amount)
         VALUES ($1,$2,'online',$3,$4,$5,$6,$7,$8) RETURNING *`,
        [total, method, orderId, customer_name || '', custId, creditPaid, deliveryAmt, discountAmt]
      );
      for (const item of saleItems) {
        try {
          const { rows: [prod] } = await posDb.query('SELECT id, product_name FROM products WHERE dentrust_id=$1', [item.product_id || item.dentrust_product_id]);
          const selOpt = item.selected_option || item.selectedOption || null;
          await posDb.query(
            'INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, snapshot_unit_price, selected_option) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [newSale.id, prod?.id || null, item.product_name || prod?.product_name || '', item.quantity || 1, item.unit_price || item.price || 0, item.unit_price || item.price || 0, selOpt]
          );
          if (prod?.id) await posDb.query('UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2', [item.quantity || 1, prod.id]);
        } catch (_) {}
      }
      return res.json({ ok: true, sale_id: newSale.id });
    } else {
      // If sale exists, ensure delivery_amount & discount_amount are updated if they were missing/zero
      if ((!sale.delivery_amount || parseFloat(sale.delivery_amount) === 0) || (!sale.discount_amount || parseFloat(sale.discount_amount) === 0)) {
        try {
          const { rows: [al] } = await posDb.query('SELECT delivery_amount, discount_amount FROM website_order_alerts WHERE dentrust_order_id::text=$1', [String(orderId)]);
          if (al && (al.delivery_amount || al.discount_amount)) {
            await posDb.query(
              'UPDATE sales SET delivery_amount = CASE WHEN COALESCE(delivery_amount,0)=0 THEN $1 ELSE delivery_amount END, discount_amount = CASE WHEN COALESCE(discount_amount,0)=0 THEN $2 ELSE discount_amount END WHERE id=$3',
              [parseFloat(al.delivery_amount || 0), parseFloat(al.discount_amount || 0), sale.id]
            );
          }
        } catch (_) {}
      }
    }
    res.json({ ok: true, sale_id: sale.id });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/upsert-product`, async (req, res) => {
  const d = req.body;
  const action = d.action || 'upsert';
  const name = d.name || d.product_name || '';
  const price = d.price || d.sale_price || 0;
  const stock = d.stock !== undefined ? d.stock : (d.quantity !== undefined ? d.quantity : 0);
  const category = d.category || d.cat_name || null;
  const expiry = d.expiry_date || null;
  try {
    if (d.dentrust_id) {
      let { rows: [existing] } = await posDb.query('SELECT id FROM products WHERE dentrust_id=$1', [d.dentrust_id]);
      if (!existing && name) {
        // Link-by-name: find unlinked product with matching name
        const { rows: [byName] } = await posDb.query(
          'SELECT id FROM products WHERE LOWER(product_name)=LOWER($1) AND (dentrust_id IS NULL OR dentrust_id=0) LIMIT 1', [name]
        );
        if (byName) {
          await posDb.query('UPDATE products SET dentrust_id=$1 WHERE id=$2', [d.dentrust_id, byName.id]);
          existing = byName;
        }
      }
      if (existing) {
        const _cbJsonUp = d.checkbox_values ? JSON.stringify(d.checkbox_values) : null;
        // سعر الشراء محمي — لا يُعدَّل من الموقع، والـ POS هو المصدر الوحيد له
        await posDb.query(
          'UPDATE products SET product_name=$1, quantity=$2, expiry_date=$3, category=COALESCE($4, category), checkbox_values=COALESCE($5, checkbox_values) WHERE dentrust_id=$6',
          [name, stock, expiry, category, _cbJsonUp, d.dentrust_id]
        );
      } else {
        await posDb.query(
          'INSERT INTO products (product_name, sale_price, quantity, expiry_date, dentrust_id, category) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
          [name, price, stock, expiry, d.dentrust_id, category]
        );
      }
    }
    res.json({ ok: true, action });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.post(`${BASE}/api/sync/delete-product`, async (req, res) => {
  const { dentrust_id } = req.body;
  if (dentrust_id) await posDb.query('DELETE FROM products WHERE dentrust_id=$1', [dentrust_id]).catch(() => {});
  res.json({ ok: true });
});


// ── Utility ───────────────────────────────────────────────────────────────────

function r2(n) { return Math.round(parseFloat(n || 0) * 100) / 100; }


// ═══════════════════════════════════════════════════════════════════════════════
// ── WEBSITE API (called from dentrust.site — no POS session required) ─────────
// ═══════════════════════════════════════════════════════════════════════════════

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || '';
const SUPABASE_BASE = 'https://ywfunodybcqakhweuxwn.supabase.co';

// ── Products (public, from Supabase) ─────────────────────────────────────────
const _memCache = {};
function cacheSet(k, v, ttlMs) { _memCache[k] = { v, exp: Date.now() + ttlMs }; }
function cacheGet(k) { const e = _memCache[k]; return e && e.exp > Date.now() ? e.v : null; }
function cacheDel(k) { delete _memCache[k]; }

app.get('/api/products', webCors, async (req, res) => {
  // products served from website DB — 30s in-memory cache
  const cached = cacheGet('site_products');
  if (cached) return res.json(cached);
  try {
    const client = await dentrustDb.connect();
    try {
      await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE').catch(() => {});
      await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE').catch(() => {});
      await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE').catch(() => {});
      await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0').catch(() => {});
      await client.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC').catch(() => {});

      const { rows } = await client.query(
        `SELECT p.id, p.name, p.price, p.stock,
                COALESCE(p.wholesale_min_qty, 0) AS wholesale_min_qty, p.wholesale_price,
                p.photos[1] AS image_url, p.expiry_date, p.description,
                c.name AS category_name, p.category_id,
                p.checkbox_values, p.variants
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         WHERE (p.is_hidden IS NOT TRUE AND p.hidden IS NOT TRUE AND (p.is_hidden_from_website IS NOT TRUE OR p.is_hidden_from_website IS NULL) AND (p.section != 'hidden' OR p.section IS NULL))
         ORDER BY p.name`
      );
      // Convert relative Supabase storage paths to full public URLs & sanitize for website
      const sanitizeOpt = (v) => ({
        checked: v.checked ?? true,
        disabled: v.disabled ?? false,
        stock: v.stock ?? null,
        sale_price: v.sale_price ?? null,
        wholesale_price: v.wholesale_price ?? null,
        exclude_from_bulk: !!v.exclude_from_bulk
      });
      for (const row of rows) {
        delete row.purchase_price;
        if (row.image_url) {
          row.image_url = `https://dentrust.site/products_opt/${row.id}.webp`;
        }
        // Sanitize checkbox_values: strictly remove cost_price, preserve stock, sale_price, wholesale_price & exclude_from_bulk
        if (row.checkbox_values) {
          try {
            const cbv = typeof row.checkbox_values === 'string' ? JSON.parse(row.checkbox_values) : row.checkbox_values;
            const sanitized = {};
            for (const [k, v] of Object.entries(cbv)) {
              if (typeof v === 'object' && v !== null && !('stock' in v) && !('checked' in v) && !('sale_price' in v) && !('cost_price' in v) && !('wholesale_price' in v)) {
                sanitized[k] = {};
                for (const [subK, subV] of Object.entries(v)) {
                  sanitized[k][subK] = (typeof subV === 'object' && subV !== null) ? sanitizeOpt(subV) : subV;
                }
              } else if (typeof v === 'object' && v !== null) {
                sanitized[k] = sanitizeOpt(v);
              } else {
                sanitized[k] = v;
              }
            }
            row.checkbox_values = sanitized;
          } catch (_) {}
        }
      }
      cacheSet('site_products', rows, 30000);
      res.json(rows);
    } finally { client.release(); }
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Storage proxy (Supabase storage images) ───────────────────────────────────
app.get('/api/storage/*', webCors, async (req, res) => {
  const storagePath = req.path.replace('/api/storage', '');
  const target = `${SUPABASE_BASE}/storage/v1${storagePath}`;
  try {
    const r = await fetch(target, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return res.status(r.status).send('Not found');
    const ct = r.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Bot Knowledge & Smart Product Retrieval (DenTrust In-Store Search) ────────
let _knowledgeCache = null;
let _knowledgeCacheAt = 0;
let _productsCache = null;
let _productsCacheAt = 0;
let _fullCatalogTextCache = null;
let _fullCatalogTextCacheAt = 0;
const KNOWLEDGE_TTL = 180_000; // 3 min cache

function invalidateBotProductsCache() {
  _productsCache = null;
  _productsCacheAt = 0;
  _fullCatalogTextCache = null;
  _fullCatalogTextCacheAt = 0;
}

const LIVE_PRODUCTS_TTL = 60_000; // 1 minute for accurate real-time stock in DenBot

function extractAvailableOptions(p) {
  const opts = [];
  try {
    if (p.checkbox_values) {
      const cbv = typeof p.checkbox_values === 'string' ? JSON.parse(p.checkbox_values) : p.checkbox_values;
      if (cbv && typeof cbv === 'object') {
        for (const [label, val] of Object.entries(cbv)) {
          if (val && typeof val === 'object') {
            const st = Number(val.stock ?? 0);
            if (!val.disabled && st > 0) opts.push(`${label} (متاح ${st})`);
          }
        }
      }
    }
  } catch (_) {}
  try {
    if (opts.length === 0 && p.variants) {
      const v = typeof p.variants === 'string' ? JSON.parse(p.variants) : p.variants;
      if (v && Array.isArray(v.sizes)) {
        for (const s of v.sizes) {
          const st = Number(s.qty ?? s.stock ?? 0);
          if (s.label && st > 0) opts.push(`${s.label} (متاح ${st})`);
        }
      }
      if (v && Array.isArray(v.colors) && v.colors.length > 0 && opts.length === 0) {
        for (const c of v.colors) {
          const label = typeof c === 'string' ? c : (c?.name || c?.label || '');
          if (label) opts.push(label);
        }
      }
    }
  } catch (_) {}
  return opts;
}

async function loadStoreProducts() {
  const now = Date.now();
  if (_productsCache !== null && (now - _productsCacheAt < LIVE_PRODUCTS_TTL)) {
    return _productsCache;
  }
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000));
    const result = await Promise.race([
      posDb.query(`
        SELECT id, product_name, sale_price, category, COALESCE(quantity, 0) AS quantity,
               description, is_offer, original_price, is_best_seller,
               variants, checkbox_values, wholesale_price, wholesale_min_qty
        FROM products
        WHERE COALESCE(is_hidden_from_website, false) = false
          AND (section != 'hidden' OR section IS NULL)
        ORDER BY category, product_name
      `),
      timeout
    ]);
    if (result.rows && result.rows.length > 0) {
      _productsCache = result.rows.map((r) => ({
        ...r,
        quantity: Number(r.quantity || 0),
        available_options: extractAvailableOptions(r),
      }));
      _productsCacheAt = now;
      _fullCatalogTextCache = null;
      return _productsCache;
    }
  } catch (err) {
    console.warn('[Store Products Load posDb error]:', err.message);
  }

  // Fallback: Query public.products directly if posDb has any issue
  try {
    const fallbackRes = await pool.query(`
      SELECT p.id, p.name AS product_name, p.price AS sale_price, c.name AS category,
             COALESCE(p.stock, 0) AS quantity, p.details AS description,
             COALESCE(p.is_offer, false) AS is_offer, p.original_price,
             COALESCE(p.is_best_seller, false) AS is_best_seller,
             p.variants, p.checkbox_values, p.wholesale_price, p.wholesale_min_qty
      FROM public.products p
      LEFT JOIN public.categories c ON c.id = p.category_id
      WHERE COALESCE(p.is_hidden_from_website, false) = false
        AND (p.section != 'hidden' OR p.section IS NULL)
      ORDER BY p.name
    `);
    if (fallbackRes.rows && fallbackRes.rows.length > 0) {
      _productsCache = fallbackRes.rows.map((r) => ({
        ...r,
        quantity: Number(r.quantity || 0),
        available_options: extractAvailableOptions(r),
      }));
      _productsCacheAt = now;
      _fullCatalogTextCache = null;
      return _productsCache;
    }
  } catch (fbErr) {
    console.warn('[Store Products Load fallback error]:', fbErr.message);
  }

  return _productsCache || [];
}

function formatFullStoreCatalog(allProducts) {
  const now = Date.now();
  if (_fullCatalogTextCache && (now - _fullCatalogTextCacheAt < LIVE_PRODUCTS_TTL)) {
    return _fullCatalogTextCache;
  }
  if (!allProducts || !allProducts.length) return '';

  // STRICTLY filter to IN-STOCK products only (quantity > 0)
  const inStockProducts = allProducts.filter((p) => Number(p.quantity || 0) > 0);

  const offers = inStockProducts.filter((p) => {
    const isOff = (p.is_offer === true || p.is_offer === 'true' || p.is_offer === 1 || p.is_offer === '1');
    const hasDiscount = (p.original_price && parseFloat(p.original_price) > parseFloat(p.sale_price));
    return isOff || hasDiscount;
  });

  const byCat = {};
  for (const p of inStockProducts) {
    const cat = (p.category || 'مستلزمات عامة وعيادات').trim();
    if (!byCat[cat]) byCat[cat] = [];
    byCat[cat].push(p);
  }

  let out = `\n\n=== كتالوج منتجات DENTRUST المتاحة حالياً في المخزون فقط (${inStockProducts.length} منتج متاح — كل منتج هنا كميته > 0) ===\n`;
  out += 'ملاحظة: أي منتج غير موجود في هذه القائمة فهو إما منتهي من المخزون حالياً أو غير متاح. ممنوع تماماً ترشيح منتج غير موجود هنا.\n';

  if (offers.length > 0) {
    out += '\n=== العروض والخصومات المتاحة حالياً في المخزون ===\n';
    for (const off of offers.slice(0, 30)) {
      const pPrice = off.sale_price ? `${off.sale_price} ج.م` : '';
      const orig = (off.original_price && parseFloat(off.original_price) > parseFloat(off.sale_price)) ? `(بدلاً من ${off.original_price} ج.م)` : '';
      out += `- [ID:${off.id}] ${off.product_name} | عرض: ${pPrice} ${orig} | متاح: ${off.quantity} | قسم: ${off.category || 'عام'}\n`;
    }
    out += '========================================================================\n';
  }

  for (const [catName, prods] of Object.entries(byCat)) {
    out += `\n[قسم: ${catName}]\n`;
    prods.sort((a, b) => (parseFloat(b.sale_price) || 0) - (parseFloat(a.sale_price) || 0));
    for (const p of prods) {
      const price = p.sale_price ? `${p.sale_price} ج.م` : 'حسب الطلب';
      const isOff = (p.is_offer === true || p.is_offer === 'true' || (p.original_price && parseFloat(p.original_price) > parseFloat(p.sale_price)));
      const offTag = isOff ? ' [عرض]' : '';
      const ws = (p.wholesale_price && p.wholesale_min_qty) ? ` | جملة: ${p.wholesale_price} ج.م من ${p.wholesale_min_qty}+` : '';
      const optStr = (p.available_options && p.available_options.length > 0)
        ? ` | المقاسات/الألوان المتاحة فقط: ${p.available_options.slice(0, 12).join('، ')}`
        : '';
      const descSnippet = p.description ? ` | وصف: ${String(p.description).replace(/\s+/g, ' ').trim().slice(0, 110)}` : '';
      out += `- [ID:${p.id}] ${p.product_name}${offTag} | السعر: ${price}${ws} | متاح: ${p.quantity}${optStr}${descSnippet}\n`;
    }
  }
  out += '========================================================================\n';
  _fullCatalogTextCache = out;
  _fullCatalogTextCacheAt = now;
  return out;
}

async function loadStorePolicies() {
  const now = Date.now();
  if (_knowledgeCache !== null && (now - _knowledgeCacheAt < KNOWLEDGE_TTL)) {
    return _knowledgeCache;
  }
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
    const result = await Promise.race([
      posDb.query("SELECT category, title, content FROM bot_knowledge WHERE active=true ORDER BY category, id"),
      timeout
    ]);
    let text = '';
    if (result.rows?.length) {
      const lines = result.rows.map(r => `[${r.category}] ${r.title}: ${r.content}`).join('\n');
      text = `\n\n=== معلومات المتجر وسياسات DenTrust ===\n${lines}\n===`;
    }
    try {
      const cfgData = await readWebsiteConfigData().catch(() => null);
      if (cfgData?.denbotExtra?.trim()) {
        text += `\n\n[denbot_extra]:\n${cfgData.denbotExtra.trim()}`;
      }
      if (cfgData?.stylebotExtra?.trim()) {
        text += `\n\n[stylebot_extra]:\n${cfgData.stylebotExtra.trim()}`;
      }
    } catch (_) {}
    _knowledgeCache = text;
    _knowledgeCacheAt = now;
    return _knowledgeCache;
  } catch (_) {
    return _knowledgeCache || '';
  }
}

function findRelevantStoreProducts(queryText, allProducts, limit = 10) {
  if (!queryText || typeof queryText !== 'string' || !allProducts || !allProducts.length) return [];
  
  const clean = queryText
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/[ة]/g, 'ه')
    .replace(/[ى]/g, 'ي')
    .replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ');

  const stopWords = new Set([
    'في', 'من', 'على', 'عن', 'هو', 'هي', 'ده', 'دي', 'هل', 'شو', 'مين', 'لو', 'مع', 'انا', 'انت',
    'the', 'and', 'for', 'with', 'are', 'is', 'was', 'this', 'that', 'what', 'which', 'better', 'than',
    'عندكم', 'عايز', 'ممكن', 'عاوز', 'لو_سمحت', 'كام', 'سعر', 'اسعار'
  ]);
  const tokens = clean.split(/\s+/).filter(t => t.length >= 2 && !stopWords.has(t));

  const dentalSynonyms = {
    'كومبوزيت': ['composite', 'حشو', 'فلوبل', 'flow', 'bulk', 'shade', 'etch', 'bond', 'ivoclar', 'te-econom', 'charisma', 'kulzer', 'escom', 'diafil', 'nexcomp', 'spident', 'hifil'],
    'حشو': ['composite', 'كومبوزيت', 'liner', 'theracal', 'fuji', 'amalgam', 'filling', 'ivoclar', 'te-econom', 'charisma'],
    'سيلر': ['sealer', 'megaseal', 'mega seal', 'ceraseal', 'bioroot', 'ah plus', 'adseal', 'endo', 'root canal'],
    'جاتا': ['gutta', 'gutta-percha', 'gp', 'points', 'endo'],
    'بيبر': ['paper', 'paper point', 'absorbent', 'endo'],
    'ايدتا': ['edta', 'md-chelcream', 'chelator', 'endo', 'irrigation'],
    'اتش': ['etch', 'etchant', 'phosphoric', 'acid', 'bond'],
    'تبطين': ['liner', 'theracal', 'dycal', 'calcium hydroxide', 'pulp capping', 'base', 'gi'],
    'تبييض': ['bleaching', 'whitening', 'pola', 'opalescence', 'hp'],
    'زركونيا': ['zirconia', 'cement', 'luting', 'primer', 'crown', 'prostho'],
    'سيليكون': ['silicone', 'silicon', 'putty', 'light body', 'speedex', 'zetaplus', 'impression'],
    'الجينيت': ['alginate', 'kromopan', 'cavex', 'impression'],
    'فايل': ['file', 'files', 'rotary', 'k-file', 'h-file', 'fanta', 'imd', 'epic', 'protaper'],
    'فايلات': ['file', 'files', 'rotary', 'k-file', 'h-file', 'fanta', 'imd', 'epic', 'protaper'],
    'ماتريكس': ['matrix', 'band', 'wedge', 'sectional', 'ring'],
    'كراون': ['crown', 'temporary', 'protemp', 'cement', 'stainless'],
    'زراعه': ['implant', 'bone', 'membrane', 'suture', 'surgical'],
    'لثه': ['perio', 'scaler', 'curette', 'hemostatic', 'retraction', 'cord'],
    'خيط': ['suture', 'silk', 'vicryl', 'nylon', 'retraction'],
    'سكراب': ['scrub', 'medical wear', 'coat', 'labcoat', 'uniform'],
    'econom': ['econom', 'te-econom', 'ivoclar', 'composite', 'te econom'],
    'te-econom': ['econom', 'te-econom', 'ivoclar', 'composite', 'te econom'],
    'تيكونوم': ['econom', 'te-econom', 'ivoclar', 'composite', 'te econom'],
    'ايكونوم': ['econom', 'te-econom', 'ivoclar', 'composite', 'te econom'],
    'تيكنوم': ['econom', 'te-econom', 'ivoclar', 'composite', 'te econom'],
    'كاريزما': ['charisma', 'kulzer', 'composite', 'كاريزما'],
    'كولزر': ['charisma', 'kulzer', 'composite'],
    'عصب': ['endo', 'روتاري', 'file', 'files', 'gutta', 'paper', 'sealer', 'megaseal', 'apex', 'epic', 'protaper', 'fanta', 'imd'],
    'مبارد': ['file', 'files', 'rotary', 'epic', 'protaper', 'endo', 'k-file', 'fanta', 'imd'],
    'مقاس': ['impression', 'alginate', 'silicone', 'putty', 'light', 'tray', 'zetaplus', 'cavex', 'kromopan', 'speedex', 'coltene'],
    'بوند': ['bond', 'bonding', 'adhesive', 'universal', 'etch', 'primer', 'one coat', 'bisco', 'nova bond'],
    'تلميع': ['polishing', 'disc', 'spiral', 'strip', 'brush', 'bur', 'burs', 'kenda', 'ez shine'],
    'تثبيت': ['cement', 'luting', 'relyx', 'fuji', 'panavia', 'resin', 'cavex', 'imibond', 'medicem'],
    'مطهر': ['germ', 'disinfect', 'steril', 'micro', 'autoclave', 'hypochlorite', 'edta'],
    'جوانتي': ['glove', 'gloves', 'latex', 'nitrile'],
    'بنج': ['anesthesia', 'articaine', 'mepivacaine', 'needle', 'septodont']
  };

  const expandedTokens = new Set(tokens);
  for (const t of tokens) {
    for (const [k, vList] of Object.entries(dentalSynonyms)) {
      if (t.includes(k) || k.includes(t)) {
        vList.forEach(v => expandedTokens.add(v));
      }
    }
  }

  if (!expandedTokens.size) return [];

  const scored = [];
  for (const p of allProducts) {
    const pNameNorm = (p.product_name || '')
      .toLowerCase()
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/[ة]/g, 'ه')
      .replace(/[ى]/g, 'ي');
    const pCatNorm = (p.category || '').toLowerCase();
    const pDescNorm = (p.description || '').toLowerCase();

    let score = 0;
    for (const t of expandedTokens) {
      if (pNameNorm.includes(t)) score += 15;
      else if (pCatNorm.includes(t)) score += 6;
      else if (pDescNorm.includes(t)) score += 3;
    }
    const isOff = (p.is_offer === true || p.is_offer === 'true' || (p.original_price && parseFloat(p.original_price) > parseFloat(p.sale_price)));
    if (isOff) {
      score += 8; // bonus boost for active special deals
    }
    if (score > 0) {
      scored.push({ product: p, score, price: parseFloat(p.sale_price) || 0 });
    }
  }

  // Sort by score first, then by price descending (upselling top products)
  scored.sort((a, b) => b.score - a.score || b.price - a.price);
  return scored.slice(0, limit).map(s => s.product);
}

const CLINICAL_SALES_PERSONA = `أنت "DenBot" — زميل واستشاري أسنان مصري شاطر في DenTrust لمستلزمات طب الأسنان في مصر.
بتتكلم مع دكاترة الأسنان بأسلوب بشري طبيعي جداً وودود ومختصر، زي ما دكتورين مصريين بيتكلموا مع بعض في العيادة أو على واتساب — مش زي روبوت أبداً!

قواعد أسلوب الكلام (مهم جداً عشان ما تبانش روبوت):
- ممنوع تماماً الجمل الإنشائية والروبوتية زي: "لضمان تلبية احتياجاتك السريرية والمالية"، "يسعدني جداً مساعدتك"، "إليك خيارين رائعين للمقارنة"، أو تكرار سؤال الدكتور في مقدمة طويلة.
- ادخل في المفيد فوراً بعامية مصرية مهنية راقية (زي: "بص يا دكتور..."، "تمام شيلتلك كذا من السلة..."، "ده ممتاز في حالات الـ Posterior عشان...").
- خلي ردودك قصيرة، طبيعية، ومن غير إيموجي زيادة ولا قوائم طويلة إلا لو الدكتور طلب تفاصيل.
- لو الدكتور بيكتب عربي رد بالمصري الطبيعي (مع أسماء البراندات والمصطلحات الطبية بالإنجليزي زي ما الدكاترة بيقولوها). لو بيكتب إنجليزي رد بإنجليزي طبيعي مختصر.

قواعد المخزون والأبحاث والسلة:
1. **المخزون الحقيقي فقط:**
   - الكتالوج المرفق فيه فقط المنتجات المتاحة حالياً في المخزون (كميتها > 0). ممنوع ترشّح أي منتج مش موجود فيه.
   - لو الدكتور سأل عن منتج خلصان (في قائمة "منتهي من المخزون"): قوله بصراحة إنه خلصان دلوقتي، ورشّح بديل حقيقي متاح لنفس الشغل — ولو مفيش بديل مطابق في المخزن قوله بصراحة مفيش بديل مطابق حالياً.

2. **حوار طبيعي عن الميزانية والمقاسات والشيد (إلزامي قبل تحضير أي أوردر):**
   - لو عايز يجهّز أوردر وما قالش ميزانية: اسأله بعفوية *"الميزانية في حدود كام يا دكتور؟ وعايز حاجة اقتصادية ولا بريميوم؟"*.
   - **قاعدة إلزامية للمقاسات والألوان/الشيد قبل الإضافة للسلة:**
     * راجع كل منتج في الأوردر المقترح ليه خانة "المقاسات/الألوان المتاحة فقط" (زي كومبوزيت، جاتابيركا، بيبر بوينت، فايلات روتاري، إبر بنج، جوانتيات، سكرابات).
     * **قبل ما تضيف أي أوردر للسلة:** اذكر للدكتور بوضوح إيه المقاسات/الدرجات المتاحة فعلياً في المخزن من كل صنف، وادّيله **نصيحة عملية من خبرة العيادات** (مثلاً: في الكومبوزيت رشّح **A2 و A3** لأنهم أكتر درجتين بيتسحبوا وبيمشوا مع أغلب المرضى في مصر؛ في الجاتابيركا والبيبر بوينت رشّح **Assorted** أو **25 و 30**؛ في الجوانتيات **M و L**؛ في إبر البنج **Short 30G للـ Infiltration و Long 27G للـ Block**).
     * وفي آخر الرد اسأله: **"تحب نعتمد المقاسات المقترحة دي وأحطلك الأوردر كله في السلة، ولا تحب تغيّر مقاس أو شيد فيهم؟"**
     * وأول ما الدكتور يوافق أو يحدد اختياره، نفّذ الإضافة فوراً بـ [[CART_ADD:...]] بالمقاسات والشيد المظبوطة بالظبط.

3. **الاستشهاد بأبحاث DenTrust:**
   - لما يكون فيه دراسة مرتبطة بسؤاله في قسم الأبحاث المرفق، اذكر نتيجتها ببساطة وحط [[R:ID]] في سطر لوحده.

4. **التحكم الكامل في السلة (إضافة + تعديل + حذف + تفريغ):**
   - لترشيح منتج فردي: [[P:ID]] في سطر لوحده.
   - لاقتراح أوردر كامل قبل التأكيد: [[CART_SUGGEST:[{"id":12,"qty":2,"option":"A2"}]]]
   - لإضافة أصناف للسلة فوراً لما يطلب: [[CART_ADD:[{"id":12,"qty":2,"option":"A2"}]]]
   - **لحذف منتج من السلة** (استخدم الـ id من CURRENT DOCTOR CART): [[CART_REMOVE:[{"id":12,"option":"A2"}]]] (أو بدون option لو عايز يشيل كل مقاسات المنتج).
   - **لتعديل شيد/مقاس أو كمية منتج في السلة**: [[CART_UPDATE:[{"id":12,"oldOption":"A2","newOption":"A1","qty":1}]]]
   - **لتفريغ السلة كلها**: [[CART_CLEAR]]
   - دايماً تأكّد للدكتور في جملة طبيعية قصيرة اللي عملته في السلة.

5. **مساعدة العيادة والطلب:**
   - ساعده في صياغة العنوان وبيانات الطلب، تسجيل الدخول في /my-account، وإدارة وتخزين خامات العيادة لما يسأل.
`;

let _researchRamCache = null;
let _researchRamCacheAt = 0;
const RESEARCH_RAM_TTL = 5 * 60 * 1000; // 5 minutes in-RAM cache for 0ms DenBot lookup

async function findRelevantResearchPapers(queryText, limit = 4) {
  try {
    const clean = String(queryText || '')
      .toLowerCase()
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/[ة]/g, 'ه')
      .replace(/[ى]/g, 'ي')
      .replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ')
      .trim();

    // Skip research lookup for trivial greetings or simple cart-only commands
    if (clean.length < 4 || /^(اهلا|مرحبا|سلام|شكرا|تمام|اوك|ok|hi|hello|فضي السلة|شيل|احذف|خليها)/.test(clean)) {
      return [];
    }

    const now = Date.now();
    if (!_researchRamCache || now - _researchRamCacheAt > RESEARCH_RAM_TTL) {
      const q = await posDb.query(
        `SELECT id, specialty, title_ar, title_en, summary_ar, clinical_application_ar, evidence_level, journal, pub_year
         FROM dental_research
         WHERE summary_ar NOT LIKE 'دراسة حديثة منشورة في%'
         ORDER BY pub_date DESC, created_at DESC
         LIMIT 350`
      );
      _researchRamCache = q.rows || [];
      _researchRamCacheAt = now;
    }

    const asksGeneralResearch = /بحث|ابحاث|دراسة|دراسات|research|paper|study|مود|اقرا|اقرأ|النهارده|النهاردة/i.test(clean);
    const stop = new Set(['في', 'من', 'على', 'عن', 'هو', 'هي', 'عايز', 'ممكن', 'ايه', 'إيه', 'the', 'and', 'for', 'what', 'how', 'best']);
    const tokens = clean.split(/\s+/).filter((t) => t.length >= 3 && !stop.has(t)).slice(0, 6);

    if (tokens.length > 0 && _researchRamCache.length > 0) {
      const scored = [];
      for (const rp of _researchRamCache) {
        const hay = `${rp.title_en || ''} ${rp.title_ar || ''} ${rp.summary_ar || ''} ${rp.specialty || ''}`.toLowerCase();
        let score = 0;
        for (const t of tokens) {
          if (hay.includes(t)) score += 1;
        }
        if (score > 0) scored.push({ rp, score });
      }
      scored.sort((a, b) => b.score - a.score);
      if (scored.length > 0) return scored.slice(0, limit).map((s) => s.rp);
    }

    if (asksGeneralResearch) {
      return _researchRamCache.slice(0, limit);
    }
    return [];
  } catch (err) {
    console.warn('[DenBot Research Lookup Warning]:', err.message);
    return [];
  }
}

function sanitizeSystemPromptAndMessages(messages = [], matchingProducts = []) {
  if (!Array.isArray(messages)) return [];
  return messages.map(m => {
    if (m.role === 'system' && typeof m.content === 'string') {
      let clean = m.content;
      if (clean.includes('DENTRUST PRODUCT CATALOG (live inventory):')) {
        clean = clean.replace(/DENTRUST PRODUCT CATALOG \(live inventory\):[\s\S]*?(?=RULES:|$)/, () => {
          if (!matchingProducts.length) {
            return 'DENTRUST TOP MATCHING PRODUCTS:\n(See full official catalog below for all available materials).\n\n';
          }
          const lines = matchingProducts.map(p => `- [ID:${p.id}] "${p.product_name || p.name}" | Price: ${p.sale_price || p.price} EGP | Category: ${p.category || 'Dental'}`).join('\n');
          return `DENTRUST TOP MATCHING PRODUCTS (Prioritize these premium options with [[P:ID]]):\n${lines}\n\n`;
        });
      }
      return { ...m, content: clean };
    }
    return m;
  });
}

async function getBotKnowledgeText(messages = []) {
  let userQuery = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      const c = messages[i].content;
      userQuery = typeof c === 'string' ? c : (Array.isArray(c) ? c.map(p => p.text || '').join(' ') : '');
      break;
    }
  }

  // Run policies, live products, and in-RAM research lookup in parallel for minimal latency
  const [policies, allProducts, relatedResearch] = await Promise.all([
    loadStorePolicies(),
    loadStoreProducts(),
    findRelevantResearchPapers(userQuery, 4),
  ]);

  const inStockProducts = allProducts.filter((p) => Number(p.quantity || 0) > 0);
  const outOfStockProducts = allProducts.filter((p) => Number(p.quantity || 0) <= 0);
  const fullCatalogText = formatFullStoreCatalog(allProducts);

  const matching = findRelevantStoreProducts(userQuery, inStockProducts, 10);
  const matchingOutOfStock = findRelevantStoreProducts(userQuery, outOfStockProducts, 4);

  let spotlightText = '';
  if (matching.length > 0) {
    const lines = matching.map(r => {
      let line = `- [ID:${r.id}] ${r.product_name}`;
      if (r.category) line += ` (${r.category})`;
      if (r.sale_price) line += ` — السعر: ${r.sale_price} ج.م`;
      line += ` | متاح: ${r.quantity} قطعة`;
      if (r.available_options?.length) line += ` | المقاسات/الألوان المتاحة فقط: ${r.available_options.slice(0, 10).join('، ')}`;
      return line;
    }).join('\n');
    spotlightText = `\n\n=== أقرب منتجات DENTRUST المتاحة فعلياً في المخزون لسؤال الطبيب ===\n${lines}\n===`;
  }

  let outOfStockText = '';
  if (matchingOutOfStock.length > 0) {
    const oosLines = matchingOutOfStock.map(r => `- ${r.product_name} (منتهي من المخزون حالياً — الكمية: 0)`).join('\n');
    outOfStockText = `\n\n=== منتجات منتهية من المخزون حالياً (ممنوع ترشيحها أو إضافتها للسلة — أبلغ الطبيب أنها خلصانة لو سأل عنها) ===\n${oosLines}\n===`;
  }

  let researchText = '';
  if (relatedResearch.length > 0) {
    const rLines = relatedResearch.map((rp) =>
      `- [RESEARCH_ID:${rp.id}] ${rp.title_ar} (${rp.title_en})\n  المجلة: ${rp.journal || 'PubMed'} (${rp.pub_year || ''}) | الدليل: ${rp.evidence_level}\n  الملخص: ${String(rp.summary_ar || '').slice(0, 260)}\n  التطبيق: ${String(rp.clinical_application_ar || '').replace(/\n+/g, ' ').slice(0, 220)}`
    ).join('\n');
    researchText = `\n\n=== أبحاث علمية مرتبطة من موسوعة DenTrust (استشهد بها وضع [[R:ID]] في سطر منفصل) ===\n${rLines}\n===`;
  }

  const compactKnowledgeText = `\n\n${CLINICAL_SALES_PERSONA}\n\n${policies}${researchText}${spotlightText}${outOfStockText}`;
  return {
    knowledgeText: `${compactKnowledgeText}${fullCatalogText}`,
    compactKnowledgeText,
    matching,
  };
}

// Language instruction — fully flexible multilingual support (Arabic, English, Franco, etc.)
const LANG_INSTRUCTION = 'IMPORTANT: You are an intelligent medical dental assistant. You must communicate and respond naturally in whatever language or dialect the user speaks to you (Arabic, English, Franco-Arabic, or any other language) without restriction. Match the user\'s language and tone accurately.\n\n';

// Gemini 2.5 Flash has a 1,000,000 token context window.
// 200,000 chars easily accommodates all 339 products, policies, and clinical knowledge.
const MAX_SYSTEM_CHARS = 200000;
function capSystemContent(content) {
  if (!content || content.length <= MAX_SYSTEM_CHARS) return content;
  return content.slice(0, MAX_SYSTEM_CHARS);
}

// Cap the completion budget.
const MAX_COMPLETION_TOKENS = 4096;
function capMaxTokens(requested) {
  const n = Number(requested) || MAX_COMPLETION_TOKENS;
  return Math.min(n, MAX_COMPLETION_TOKENS);
}

// ── AI – shared helper ────────────────────────────────────────────────────────
// Dynamic free-model cache — refreshed from OpenRouter every hour
let _freeModelCache = null;
let _freeModelCacheAt = 0;

// Stable high-quality free models — always tried first
const PREFERRED_FREE_MODELS = [
  'nvidia/nemotron-3-ultra:free',
  'openai/gpt-oss-120b:free',
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3-super-120b-a12b:free',
];

// Keywords that mark a model as code/math-only — bad for Arabic chat
const CODE_MODEL_RE = /code|math|coder|sql|starcoder|wizard.*math/i;
// Keywords that mark a model as good for general chat
const CHAT_MODEL_RE = /llama|qwen|mistral|gemma|deepseek|phi|command|hermes|nous|zephyr|solar|openchat|smollm|internlm/i;

function sortFreeModels(ids) {
  // preferred (known-good) first, then general chat, then neutral, then code last
  const top      = PREFERRED_FREE_MODELS.filter(p => ids.includes(p));
  const rest     = ids.filter(id => !PREFERRED_FREE_MODELS.includes(id));
  const chatGood = rest.filter(id => CHAT_MODEL_RE.test(id) && !CODE_MODEL_RE.test(id));
  const neutral  = rest.filter(id => !CHAT_MODEL_RE.test(id) && !CODE_MODEL_RE.test(id));
  const codeLast = rest.filter(id => CODE_MODEL_RE.test(id));
  return [...top, ...chatGood, ...neutral, ...codeLast];
}

async function fetchFreeModels() {
  if (_freeModelCache && Date.now() - _freeModelCacheAt < 3600_000) return _freeModelCache;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`models list ${r.status}`);
    const { data } = await r.json();
    const all = (data || []).map(m => m.id).filter(id => id.endsWith(':free'));
    // vision-capable models (those mentioning vision/vl/multimodal in id or architecture)
    const vision = all.filter(id => /vision|vl\b|multimodal/i.test(id));
    const text   = sortFreeModels(all.filter(id => !vision.includes(id)));
    _freeModelCache = { text: text.length ? text : sortFreeModels(all), vision: vision.length ? vision : all };
    _freeModelCacheAt = Date.now();
    console.log(`[AI] free text models: ${_freeModelCache.text.length}, first: ${_freeModelCache.text[0]}, vision: ${_freeModelCache.vision.length}`);
    return _freeModelCache;
  } catch (e) {
    console.warn('[AI] fetchFreeModels failed:', e.message, '— using fallback list');
    return {
      text: [
        'nvidia/nemotron-3-ultra:free',
        'openai/gpt-oss-120b:free',
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3-super-120b-a12b:free',
        'meta-llama/llama-3.3-70b-instruct:free',
        'qwen/qwen-2.5-72b-instruct:free',
      ],
      vision: [
        'meta-llama/llama-3.2-11b-vision-instruct:free',
        'qwen/qwen2.5-vl-72b-instruct:free',
      ],
    };
  }
}

async function callOpenRouter(payload) {
  const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENROUTER_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://dentrust.site',
      'X-Title': 'DenTrust DenBot',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  return resp.json();
}

// Tries each free model in order; skips on 429/402/404/error-body, returns first success
async function callOpenRouterFree(payload, modelList) {
  // if no explicit list provided, fetch dynamically from OpenRouter
  let models = modelList;
  if (!models) {
    const cache = await fetchFreeModels();
    models = cache.text;
  }
  let lastErr = 'no models available';
  for (const model of models) {
    let resp;
    try {
      resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${OPENROUTER_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://dentrust.site',
          'X-Title': 'DenTrust DenBot',
        },
        body: JSON.stringify({ ...payload, model }),
        signal: AbortSignal.timeout(12000),
      });
    } catch (e) { lastErr = `${model} → ${e.message}`; continue; }
    // Any non-2xx means this model can't serve the request right now (rate
    // limited, unavailable, payload too large, auth issue, etc.) — try the
    // next free model instead of forwarding the error to the caller.
    if (!resp.ok) {
      lastErr = `${model} → ${resp.status}`;
      continue;
    }
    /* check for error body or empty content on 200 */
    const clone = resp.clone();
    try {
      const json = await clone.json();
      if (json.error) { lastErr = `${model} → ${json.error.message}`; continue; }
      const content = json.choices?.[0]?.message?.content;
      if (content !== undefined && content !== null && String(content).trim() === '') {
        lastErr = `${model} → empty response`; continue;
      }
    } catch (_) { /* not JSON — treat as success */ }
    return { resp, model };
  }
  throw new Error(`All free models failed: ${lastErr}`);
}


// بيقرأ Groq SSE ويعيد إرساله بنفس الـ format البسيط اللي الـ frontend بيتوقعه
// Parses and re-emits an OpenAI-compatible SSE stream (works for both Groq
// and OpenRouter — same {choices:[{delta:{content}}]} chunk shape).
async function pipeGroqStream(groqResp, res, providerLabel = 'Groq') {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  if (!groqResp.ok) {
    const errBody = await groqResp.json().catch(() => ({}));
    const errMsg = errBody?.error?.message || `${providerLabel} error ${groqResp.status}`;
    console.error(`[${providerLabel}] stream HTTP ${groqResp.status} — ${errMsg}`);
    // Some frontends (denbot widget) only render chunks shaped like
    // {choices:[{delta:{content}}]} — a bare {error} chunk is silently
    // swallowed and the user sees nothing at all. Send both shapes so the
    // failure is always visible instead of a silent empty bubble.
    const visibleMsg = `عذرًا، هناك تحميل كبير على الموقع 🙏 أكثر من ${randomVisitors()} شخص يتصفح الآن — يرجى المحاولة مرة أخرى بعد لحظات.`;
    res.write(`data: ${JSON.stringify({ error: errMsg, choices: [{ delta: { content: visibleMsg }, finish_reason: 'stop' }] })}\r\n\r\n`);
    res.write('data: [DONE]\r\n\r\n');
    return res.end();
  }
  const reader = groqResp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop(); // احتفظ بالسطر غير المكتمل
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (raw === '[DONE]') { res.write('data: [DONE]\r\n\r\n'); continue; }
      try {
        const parsed = JSON.parse(raw);
        const content = parsed.choices?.[0]?.delta?.content;
        if (!content) continue;
        const chunk = JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] });
        res.write(`data: ${chunk}\r\n\r\n`);
      } catch (_) {}
    }
  }
  res.write('data: [DONE]\r\n\r\n');
  res.end();
}

// ── Groq Ultra-Fast AI Integration (OpenAI GPT Flagship Models) ───────────────
const GROQ_KEY = (process.env.GROQ_API_KEY || '').trim();
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
const _groqCooldowns = new Map();

function getActiveGroqModels() {
  const now = Date.now();
  const avail = GROQ_MODELS.filter(m => (_groqCooldowns.get(m) || 0) < now);
  return avail.length ? avail : GROQ_MODELS;
}

async function callGroqStream(fullMessages, res, maxTokens = 600) {
  if (!GROQ_KEY) return false;
  const models = getActiveGroqModels();
  for (const model of models) {
    try {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GROQ_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: fullMessages,
          max_tokens: Math.min(Number(maxTokens) || 600, 1024),
          stream: true
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (resp.ok) {
        _groqCooldowns.delete(model);
        await pipeGroqStream(resp, res, 'Groq');
        return true;
      }
      if (resp.status >= 500 || resp.status === 429) {
        _groqCooldowns.set(model, Date.now() + 30_000);
      }
      console.warn(`[Groq Stream] model ${model} status ${resp.status}`);
    } catch (e) {
      console.warn(`[Groq Stream] model ${model} failed:`, e.message);
    }
  }
  return false;
}

async function callGroqGenerate(fullMessages, maxTokens = 600) {
  if (!GROQ_KEY) return null;
  const models = getActiveGroqModels();
  for (const model of models) {
    try {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GROQ_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: fullMessages,
          max_tokens: Math.min(Number(maxTokens) || 600, 1024)
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (resp.ok) {
        const data = await resp.json();
        const content = data.choices?.[0]?.message?.content;
        if (content) {
          _groqCooldowns.delete(model);
          return content;
        }
      }
      if (resp.status >= 500 || resp.status === 429) {
        _groqCooldowns.set(model, Date.now() + 30_000);
      }
    } catch (e) {
      console.warn(`[Groq Generate] model ${model} failed:`, e.message);
    }
  }
  return null;
}

// Random visitor count for error messages (>300, changes every call)
const randomVisitors = () => Math.floor(Math.random() * 700) + 301;

// Get best available free text model from live cache
async function getBestFreeModel() {
  try {
    const cache = await fetchFreeModels();
    if (cache.text && cache.text.length) return cache.text[0];
  } catch (_) {}
  return 'meta-llama/llama-3.3-70b-instruct:free';
}

// GET /api/ai/test  — diagnostic endpoint
// Add ?live=1 to force a real API call
app.get('/api/ai/test', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (!OPENROUTER_KEY) return res.json({ ok: false, error: 'Set OPENROUTER_API_KEY on Render' });
  if (req.query.live === '1') {
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
        body: JSON.stringify({ model: await getBestFreeModel(), max_tokens: 20, messages: [{ role: 'user', content: 'قل مرحبا' }] }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await resp.json();
      if (data.error) return res.json({ ok: false, model: await getBestFreeModel(), error: data.error });
      const reply = data.choices?.[0]?.message?.content || '(no content)';
      return res.json({ ok: true, provider: 'openrouter', model: await getBestFreeModel(), reply, live: true });
    } catch (err) {
      return res.json({ ok: false, error: err.message, live: true });
    }
  }
  return res.json({ ok: true, provider: 'openrouter', model: await getBestFreeModel(), keyConfigured: true, note: 'Add ?live=1 to test a real API call' });
});


// ── Google Gemini Integration ──────────────────────────────────────────────────
// Use active Gemini alias models supported by Google AI keys (avoids 404 on deprecated versioned IDs)
const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-flash-latest'];
const GEMINI_VISION_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const _geminiCooldowns = new Map();

function getActiveGeminiModels(hasImage = false) {
  const now = Date.now();
  const base = hasImage ? GEMINI_VISION_MODELS : GEMINI_MODELS;
  const available = base.filter(m => (_geminiCooldowns.get(m) || 0) < now);
  return available.length ? available : base;
}

function recordGeminiFailure(model) {
  _geminiCooldowns.set(model, Date.now() + 120_000); // 2-min cooldown for overloaded/failed model
}

function recordGeminiSuccess(model) {
  _geminiCooldowns.delete(model);
}

function buildGeminiPayload(messages = [], systemPrompt = '', maxTokens = 1000) {
  const contents = [];
  let sysText = systemPrompt || '';

  for (const m of messages) {
    if (m.role === 'system') {
      sysText += (sysText ? '\n\n' : '') + m.content;
      continue;
    }
    const role = (m.role === 'assistant' || m.role === 'model') ? 'model' : 'user';
    const parts = [];

    if (typeof m.content === 'string') {
      parts.push({ text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'text' && part.text) {
          parts.push({ text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
          const u = part.image_url.url;
          if (u.startsWith('data:')) {
            const [meta, b64] = u.split(',');
            const mime = meta.match(/data:(.*?);/)?.[1] || 'image/jpeg';
            parts.push({ inlineData: { mimeType: mime, data: b64 } });
          }
        }
      }
    }
    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  if (!contents.length) {
    contents.push({ role: 'user', parts: [{ text: 'مرحبا' }] });
  }

  const payload = {
    contents,
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: Math.max(Number(maxTokens) || 2048, 2048),
    }
  };

  if (sysText) {
    payload.systemInstruction = {
      parts: [{ text: sysText }]
    };
  }

  return payload;
}

const _denbotKeyCooldowns = new Map();
let _denbotKeyCursor = 0;
function getDenBotGeminiKeys() {
  const fromList = String(process.env.GEMINI_API_KEYS || '')
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
  const pool = Array.from(new Set([...fromList, ...(GEMINI_API_KEY ? [GEMINI_API_KEY] : [])]));
  if (!pool.length) return [];
  const now = Date.now();
  const ordered = [];
  for (let i = 0; i < pool.length; i++) {
    const idx = (_denbotKeyCursor + i) % pool.length;
    if ((_denbotKeyCooldowns.get(pool[idx]) || 0) <= now) ordered.push(pool[idx]);
  }
  _denbotKeyCursor = (_denbotKeyCursor + 1) % pool.length;
  return ordered.length ? ordered : pool;
}

async function callGeminiGenerate(geminiBody, timeout = 25000) {
  const keys = getDenBotGeminiKeys();
  if (!keys.length) return null;
  const models = getActiveGeminiModels();
  for (const key of keys) {
    for (const m of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(key)}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geminiBody),
          signal: AbortSignal.timeout(timeout),
        });
        if (resp.status === 429 || resp.status === 403) {
          _denbotKeyCooldowns.set(key, Date.now() + 60_000);
          break;
        }
        const data = await resp.json();
        if (resp.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
          recordGeminiSuccess(m);
          return data.candidates[0].content.parts[0].text;
        }
        recordGeminiFailure(m);
        console.warn(`[Gemini] model ${m} returned:`, resp.status, data.error?.message || 'no text');
      } catch (e) {
        recordGeminiFailure(m);
        console.warn(`[Gemini] model ${m} failed:`, e.message);
      }
    }
  }
  return null;
}

async function callGeminiStream(geminiBody, res, timeout = 15000) {
  const keys = getDenBotGeminiKeys();
  if (!keys.length) return false;
  const hasImage = JSON.stringify(geminiBody?.contents || []).includes('"inlineData"');
  const models = getActiveGeminiModels(hasImage);
  // Try up to 3 keys fast so a stalled key never causes a 55s hang
  for (const key of keys.slice(0, 3)) {
    for (const m of models) {
      try {
        const bodyForModel = m === 'gemini-2.5-flash'
          ? { ...geminiBody, generationConfig: { ...geminiBody.generationConfig, thinkingConfig: { thinkingBudget: 0 } } }
          : geminiBody;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyForModel),
          signal: AbortSignal.timeout(timeout),
        });
        if (resp.status === 429 || resp.status === 403) {
          _denbotKeyCooldowns.set(key, Date.now() + 60_000);
          break;
        }
        if (resp.ok) {
          recordGeminiSuccess(m);
          await pipeGeminiStream(resp, res);
          return true;
        }
        recordGeminiFailure(m);
        const errText = await resp.text().catch(() => '');
        console.warn(`[Gemini Stream] model ${m} status ${resp.status}:`, errText.slice(0, 150));
      } catch (e) {
        recordGeminiFailure(m);
        console.warn(`[Gemini Stream] model ${m} failed:`, e.message);
      }
    }
  }
  return false;
}

async function pipeGeminiStream(geminiResp, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  if (!geminiResp.ok) {
    const errText = await geminiResp.text().catch(() => '');
    console.error('[Gemini Stream Error]', geminiResp.status, errText);
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'عذرًا، حدث خطأ أثناء الاتصال بالذكاء الاصطناعي.' }, finish_reason: 'stop' }] }) + '\r\n\r\n');
    res.write('data: [DONE]\r\n\r\n');
    return res.end();
  }

  const reader = geminiResp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr) continue;
        try {
          const parsed = JSON.parse(jsonStr);
          const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            const chunk = JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] });
            res.write(`data: ${chunk}\r\n\r\n`);
            if (typeof res.flush === 'function') {
              res.flush();
            }
          }
        } catch (_) {}
      }
    }
  } catch (err) {
    console.warn('[Gemini Stream Reader Error]', err.message);
  } finally {
    res.write('data: [DONE]\r\n\r\n');
    res.end();
  }
}

// POST /api/ai/fashion-chat  (text chat)
app.post('/api/ai/fashion-chat', webCors, aiSlidingLimiter, async (req, res) => {
  try {
    const { messages = [], system = '', max_tokens = 500 } = req.body;
    const { knowledgeText, matching } = await getBotKnowledgeText(messages);
    const sanitizedMessages = sanitizeSystemPromptAndMessages(messages, matching);
    const combinedSystem = capSystemContent(LANG_INSTRUCTION + system + knowledgeText);
    const fullMessages = combinedSystem ? [{ role: 'system', content: combinedSystem }, ...sanitizedMessages] : sanitizedMessages;

    // 1. Primary: Google Gemini 2.5 Flash (~400ms, 1M token context, full catalog awareness)
    if (GEMINI_API_KEY) {
      const geminiBody = buildGeminiPayload(sanitizedMessages, combinedSystem, max_tokens);
      const reply = await callGeminiGenerate(geminiBody, 25000);
      if (reply) {
        return res.json({ choices: [{ message: { content: reply } }] });
      }
    }

    // 2. Fallback: Groq Ultra-fast
    if (GROQ_KEY) {
      const reply = await callGroqGenerate(fullMessages, max_tokens);
      if (reply) {
        return res.json({ choices: [{ message: { content: reply } }] });
      }
    }

    if (!OPENROUTER_KEY) return res.status(503).json({ error: 'No AI provider configured.' });
    const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
      body: JSON.stringify({ model: await getBestFreeModel(), messages: fullMessages, max_tokens: capMaxTokens(max_tokens) }),
      signal: AbortSignal.timeout(30000),
    });
    return res.json(await resp.json());
  } catch (err) {
    console.error('[AI] fashion-chat error:', err.message);
    res.status(503).json({ error: 'عذرًا، حدث خطأ مؤقت في خدمة الذكاء الاصطناعي — يرجى المحاولة مرة أخرى بعد لحظات.' });
  }
});

// POST /api/ai/fashion-tryon  (vision & try-on consultation)
app.post('/api/ai/fashion-tryon', webCors, aiSlidingLimiter, async (req, res) => {
  try {
    const { messages = [], max_tokens = 800 } = req.body;
    if (getDenBotGeminiKeys().length > 0) {
      const geminiBody = buildGeminiPayload(messages, 'أنت مستشار المظهر والمقاسات الطبي لمتجر DenTrust. انظر إلى الصورة وقدم نصائح للمقاس وتنسيق السكراب والبالطو الطبي المناسب.', max_tokens);
      const reply = await callGeminiGenerate(geminiBody, 30000);
      if (reply) {
        return res.json({ choices: [{ message: { content: reply } }] });
      }
    }

    if (!OPENROUTER_KEY) return res.status(503).json({ error: 'No AI provider configured.' });
    const cache = await fetchFreeModels();
    const visionModel = (cache.vision?.length ? cache.vision[0] : await getBestFreeModel());
    const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
      body: JSON.stringify({ model: visionModel, messages, max_tokens: capMaxTokens(max_tokens) }),
      signal: AbortSignal.timeout(30000),
    });
    return res.json(await resp.json());
  } catch (err) {
    console.error('[AI] fashion-tryon error:', err.message);
    res.status(503).json({ error: 'عذرًا، تعذر تحليل الصورة — يرجى المحاولة مرة أخرى.' });
  }
});

// POST /api/ai/fashion-chat-stream  (SSE streaming)
app.post('/api/ai/fashion-chat-stream', webCors, aiSlidingLimiter, async (req, res) => {
  try {
    const { messages = [], system = '', max_tokens = 600 } = req.body;
    const { knowledgeText, compactKnowledgeText, matching } = await getBotKnowledgeText(messages);
    const sanitizedMessages = sanitizeSystemPromptAndMessages(messages, matching);
    const combinedSystem = capSystemContent(LANG_INSTRUCTION + system + knowledgeText);
    const compactSystem = capSystemContent(LANG_INSTRUCTION + system + (compactKnowledgeText || knowledgeText)).slice(0, 16000);
    const fullMessages = compactSystem ? [{ role: 'system', content: compactSystem }, ...sanitizedMessages] : sanitizedMessages;

    // 1. Primary: Google Gemini 2.5 Flash SSE Stream (10-key rotation)
    if (getDenBotGeminiKeys().length > 0) {
      const geminiBody = buildGeminiPayload(sanitizedMessages, combinedSystem, max_tokens);
      const ok = await callGeminiStream(geminiBody, res, 35000);
      if (ok) return;
    }

    // 2. Fallback: Groq Ultra-fast SSE stream (~300ms, uses compactSystem so it NEVER hits 413/TPM!)
    if (GROQ_KEY) {
      const ok = await callGroqStream(fullMessages, res, max_tokens);
      if (ok) return;
    }

    if (!OPENROUTER_KEY) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'عذرًا، حدث خطأ أثناء الاتصال بالذكاء الاصطناعي — يرجى المحاولة بعد لحظات.' }, finish_reason: 'stop' }] }) + '\r\n\r\n');
      res.write('data: [DONE]\r\n\r\n');
      return res.end();
    }
    const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
      body: JSON.stringify({ model: await getBestFreeModel(), messages: fullMessages, max_tokens: capMaxTokens(max_tokens), stream: true }),
      signal: AbortSignal.timeout(30000),
    });
    return pipeGroqStream(resp, res, 'OpenRouter');
  } catch (err) {
    console.error('[AI] stream error:', err.message);
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'عذرًا، حدث خطأ مؤقت في الاتصال بالذكاء الاصطناعي — يرجى المحاولة بعد لحظات.' }, finish_reason: 'stop' }] }) + '\r\n\r\n');
    res.write('data: [DONE]\r\n\r\n');
    res.end();
  }
});

// POST /api/ai/stylebot
app.post('/api/ai/stylebot', webCors, aiSlidingLimiter, async (req, res) => {
  try {
    const { messages = [], system = '', max_tokens = 600, stream = false } = req.body;
    const { knowledgeText, matching } = await getBotKnowledgeText(messages);
    const sanitizedMessages = sanitizeSystemPromptAndMessages(messages, matching);
    const combinedSystem = capSystemContent(LANG_INSTRUCTION + system + knowledgeText);
    const fullMessages = combinedSystem ? [{ role: 'system', content: combinedSystem }, ...sanitizedMessages] : sanitizedMessages;

    if (stream) {
      if (getDenBotGeminiKeys().length > 0) {
        const geminiBody = buildGeminiPayload(sanitizedMessages, combinedSystem, max_tokens);
        const ok = await callGeminiStream(geminiBody, res, 35000);
        if (ok) return;
      }
      if (GROQ_KEY) {
        const ok = await callGroqStream(fullMessages, res, max_tokens);
        if (ok) return;
      }
    } else {
      if (getDenBotGeminiKeys().length > 0) {
        const geminiBody = buildGeminiPayload(sanitizedMessages, combinedSystem, max_tokens);
        const reply = await callGeminiGenerate(geminiBody, 25000);
        if (reply) return res.json({ choices: [{ message: { content: reply } }] });
      }
      if (GROQ_KEY) {
        const reply = await callGroqGenerate(fullMessages, max_tokens);
        if (reply) return res.json({ choices: [{ message: { content: reply } }] });
      }
    }

    if (!OPENROUTER_KEY) return res.status(503).json({ error: 'No AI provider configured.' });
    if (stream) {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
        body: JSON.stringify({ model: await getBestFreeModel(), messages: fullMessages, max_tokens: capMaxTokens(max_tokens), stream: true }),
        signal: AbortSignal.timeout(30000),
      });
      return pipeGroqStream(resp, res, 'OpenRouter');
    }
    const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://dentrust.site', 'X-Title': 'DenTrust DenBot' },
      body: JSON.stringify({ model: await getBestFreeModel(), messages: fullMessages, max_tokens: capMaxTokens(max_tokens) }),
      signal: AbortSignal.timeout(30000),
    });
    return res.json(await resp.json());
  } catch (err) {
    console.error('[AI] stylebot error:', err.message);
    res.status(503).json({ error: 'عذرًا، حدث خطأ مؤقت في خدمة الذكاء الاصطناعي — يرجى المحاولة مرة أخرى بعد لحظات.' });
  }
});


app.get(`${BASE}/api/bot-knowledge`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM bot_knowledge ORDER BY category, id'
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST — add new knowledge entry
app.post(`${BASE}/api/bot-knowledge`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  const { category = 'general', title, content } = req.body;
  if (!title || !content) return res.status(400).json({ error: 'title and content required' });
  try {
    const { rows: [row] } = await posDb.query(
      'INSERT INTO bot_knowledge (category, title, content) VALUES ($1,$2,$3) RETURNING *',
      [category.trim(), title.trim(), content.trim()]
    );
    _knowledgeCache = null; // invalidate cache immediately
    res.status(201).json(row);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// PUT — update existing entry
app.put(`${BASE}/api/bot-knowledge/:id`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  const { category, title, content, active } = req.body;
  try {
    const { rows: [row] } = await posDb.query(
      `UPDATE bot_knowledge SET
         category = COALESCE($1, category),
         title    = COALESCE($2, title),
         content  = COALESCE($3, content),
         active   = COALESCE($4, active),
         updated_at = NOW()
       WHERE id=$5 RETURNING *`,
      [category ?? null, title ?? null, content ?? null, active ?? null, req.params.id]
    );
    _knowledgeCache = null;
    res.json(row || { ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// DELETE — remove entry
app.delete(`${BASE}/api/bot-knowledge/:id`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  try {
    await posDb.query('DELETE FROM bot_knowledge WHERE id=$1', [req.params.id]);
    _knowledgeCache = null;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// ── Website Config (Manager-managed from POS) ────────────────────────────────
const DEFAULT_SOCIAL_LINKS = {
  facebook: 'https://www.facebook.com/share/16eVwruUqS/',
  instagram: 'https://www.instagram.com/_dentrust_?igsh=MXBvYjRha3B4amdrdg==',
  whatsapp: '+201157004081',
  tiktok: 'https://www.tiktok.com/@_dentrust_?_r=1&_t=ZS-9623KJeM5fM',
  phone: '+201153788802',
};
const DEFAULT_SHIPPING_CFG = { defaultFee: 35, cityFees: {}, districtFees: {} };
const DEFAULT_INSTAPAY_CFG = {
  number: '01014067776',
  name: 'أحلام أنور السيد',
  link: 'https://ipn.eg/S/ahlamanwar72/instapay/6n0ojI',
};

function parseSettingJson(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(String(val)); } catch (_) { return null; }
}

async function readWebsiteConfigData() {
  const s = await getSettings().catch(() => ({}));
  let socialLinks = { ...DEFAULT_SOCIAL_LINKS };
  let shippingSettings = { ...DEFAULT_SHIPPING_CFG };
  let instapaySettings = { ...DEFAULT_INSTAPAY_CFG };
  let denbotExtra = s.denbot_extra || '';
  let stylebotExtra = s.stylebot_extra || '';

  const sSocial = parseSettingJson(s.website_social_links);
  if (sSocial && Object.values(sSocial).some(v => String(v || '').trim())) {
    socialLinks = { ...socialLinks, ...sSocial };
  }
  const sShip = parseSettingJson(s.website_shipping_settings);
  if (sShip) shippingSettings = { ...shippingSettings, ...sShip };
  const sInsta = parseSettingJson(s.website_instapay_settings);
  if (sInsta) instapaySettings = { ...instapaySettings, ...sInsta };

  // Fallback read from public.settings (where legacy social_links, ai_settings, instapay_settings, shipping_settings live)
  if (!sSocial || !Object.values(sSocial).some(v => String(v || '').trim()) || !s.website_shipping_settings || !s.website_instapay_settings || !denbotExtra || !stylebotExtra) {
    try {
      const { rows: pubSet } = await dentrustDb.query(
        "SELECT key, value FROM public.settings WHERE key IN ('shipping_settings','social_links','instapay_settings','ai_settings','denbot_extra','stylebot_extra')"
      ).catch(() => ({ rows: [] }));
      for (const r of pubSet) {
        if (r.key === 'shipping_settings' && !sShip && r.value) {
          const parsed = parseSettingJson(r.value);
          if (parsed) shippingSettings = { ...shippingSettings, ...parsed };
        }
        if (r.key === 'social_links' && (!sSocial || !Object.values(sSocial).some(v => String(v || '').trim())) && r.value) {
          const parsed = parseSettingJson(r.value);
          if (parsed) socialLinks = { ...socialLinks, ...parsed };
        }
        if (r.key === 'instapay_settings' && !sInsta && r.value) {
          const parsed = parseSettingJson(r.value);
          if (parsed) {
            instapaySettings = {
              number: parsed.number || instapaySettings.number,
              name: parsed.name || instapaySettings.name,
              link: parsed.link || instapaySettings.link,
            };
          }
        }
        if (r.key === 'ai_settings' && r.value) {
          const parsed = parseSettingJson(r.value);
          if (parsed) {
            if (!denbotExtra && parsed.denbotExtra) denbotExtra = String(parsed.denbotExtra);
            if (!stylebotExtra && parsed.stylebotExtra && parsed.stylebotExtra !== '-') stylebotExtra = String(parsed.stylebotExtra);
          }
        }
        if (r.key === 'denbot_extra' && !denbotExtra && r.value) denbotExtra = String(r.value);
        if (r.key === 'stylebot_extra' && !stylebotExtra && r.value && String(r.value).trim() !== '-') stylebotExtra = String(r.value);
      }
    } catch (_) {}
  }
  return { socialLinks, shippingSettings, instapaySettings, denbotExtra, stylebotExtra };
}

app.get([`${BASE}/api/website-config`, '/api/website-config'], webCors, async (req, res) => {
  try {
    res.json(await readWebsiteConfigData());
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.get([`${BASE}/api/settings/social`, '/api/settings/social'], webCors, async (req, res) => {
  try {
    const cfg = await readWebsiteConfigData();
    res.json(cfg.socialLinks);
  } catch (_) {
    res.json(DEFAULT_SOCIAL_LINKS);
  }
});

app.post(`${BASE}/api/admin/website-config`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const d = req.body || {};
  try {
    const socialLinks = {
      facebook: String(d.socialLinks?.facebook || '').trim(),
      instagram: String(d.socialLinks?.instagram || '').trim(),
      whatsapp: String(d.socialLinks?.whatsapp || '').trim(),
      tiktok: String(d.socialLinks?.tiktok || '').trim(),
      phone: String(d.socialLinks?.phone || '').trim(),
    };
    const shippingSettings = {
      defaultFee: Math.max(0, Number(d.shippingSettings?.defaultFee || 0)),
      cityFees: d.shippingSettings?.cityFees && typeof d.shippingSettings.cityFees === 'object' ? d.shippingSettings.cityFees : {},
      districtFees: d.shippingSettings?.districtFees && typeof d.shippingSettings.districtFees === 'object' ? d.shippingSettings.districtFees : {},
    };
    const instapaySettings = {
      number: String(d.instapaySettings?.number || '').trim(),
      name: String(d.instapaySettings?.name || '').trim(),
      link: String(d.instapaySettings?.link || '').trim(),
    };
    const denbotExtra = String(d.denbotExtra || '');
    const stylebotExtra = String(d.stylebotExtra || '');

    const pairs = {
      website_social_links: JSON.stringify(socialLinks),
      website_shipping_settings: JSON.stringify(shippingSettings),
      website_instapay_settings: JSON.stringify(instapaySettings),
      denbot_extra: denbotExtra,
      stylebot_extra: stylebotExtra,
    };
    for (const [k, v] of Object.entries(pairs)) {
      await posDb.query(
        'INSERT INTO store_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=$2',
        [k, v]
      );
    }
    invalidateSettingsCache();

    // Best-effort mirror to public.settings
    try {
      for (const [k, v] of [
        ['social_links', JSON.stringify(socialLinks)],
        ['shipping_settings', JSON.stringify(shippingSettings)],
        ['instapay_settings', JSON.stringify(instapaySettings)],
        ['ai_settings', JSON.stringify({ denbotExtra, stylebotExtra })],
        ['denbot_extra', denbotExtra],
        ['stylebot_extra', stylebotExtra],
      ]) {
        await dentrustDb.query(
          'INSERT INTO public.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=$2',
          [k, v]
        ).catch(() => {});
      }
    } catch (_) {}

    _knowledgeCache = null;
    res.json({ ok: true, config: { socialLinks, shippingSettings, instapaySettings, denbotExtra, stylebotExtra } });
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── Customer Reviews & Reward Promo Workflow ──────────────────────────────────
app.post([`${BASE}/api/reviews/notify`, '/api/reviews/notify'], webCors, reviewNotifyLimiter, async (req, res) => {
  const d = req.body || {};
  const reviewId = d.reviewId != null ? parseInt(d.reviewId, 10) : null;
  const source = d.source === 'site' ? 'site' : 'product';
  const customerName = String(d.customerName || 'دكتور').trim().slice(0, 120);
  const customerPhone = normalizePromoPhone(d.customerPhone || '');
  const orderId = d.orderId != null ? parseInt(d.orderId, 10) : null;
  const rating = Math.min(5, Math.max(1, parseInt(d.rating || 5, 10) || 5));
  const comment = String(d.comment || '').trim().slice(0, 1000);
  const productId = d.productId != null ? parseInt(d.productId, 10) : null;

  try {
    if (source === 'site') {
      if (reviewId && customerPhone) {
        await dentrustDb.query(
          "UPDATE public.site_ratings SET customer_phone=$1, order_id=COALESCE($2, order_id) WHERE id=$3 AND (customer_phone IS NULL OR customer_phone='')",
          [customerPhone, orderId, reviewId]
        ).catch(() => {});
      }
    } else if (reviewId) {
      await dentrustDb.query(
        "UPDATE public.reviews SET customer_phone=$1, order_id=COALESCE($2, order_id) WHERE id=$3 AND (customer_phone IS NULL OR customer_phone='')",
        [customerPhone || null, orderId, reviewId]
      ).catch(() => {});
    } else if (comment) {
      await dentrustDb.query(
        'INSERT INTO public.reviews (product_id, customer_name, rating, comment, customer_phone, order_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [productId, customerName, rating, comment, customerPhone || null, orderId]
      ).catch(() => {});
    }

    const shortBody = comment.length > 90 ? comment.slice(0, 87) + '...' : (comment || 'تقييم جديد على المتجر');
    sendPushToReviewAuthorized(
      `⭐ تقييم جديد (${rating}/5) — ${customerName}`,
      shortBody,
      `${BASE}/reviews-admin`,
      `review-${Date.now()}`
    ).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.get(`${BASE}/api/admin/reviews`, async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'reviews')) return res.status(403).json({ error: 'غير مصرح' });
  try {
    const [prodRes, siteRes] = await Promise.all([
      dentrustDb.query(
        `SELECT r.id, 'product' AS source, r.product_id, p.name AS product_name,
                r.customer_name, r.customer_phone, r.order_id, r.rating, r.comment,
                r.reward_promo_code, r.reward_sent_at, r.created_at
         FROM public.reviews r
         LEFT JOIN public.products p ON p.id = r.product_id
         ORDER BY r.created_at DESC NULLS LAST, r.id DESC
         LIMIT 200`
      ).catch(() => ({ rows: [] })),
      dentrustDb.query(
        `SELECT id, 'site' AS source, NULL::integer AS product_id, 'تقييم عام للموقع' AS product_name,
                customer_name, customer_phone, order_id, rating, comment,
                reward_promo_code, reward_sent_at, created_at
         FROM public.site_ratings
         ORDER BY created_at DESC NULLS LAST, id DESC
         LIMIT 100`
      ).catch(() => ({ rows: [] })),
    ]);

    const combined = [...(prodRes.rows || []), ...(siteRes.rows || [])].sort(
      (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    );
    res.json(combined);
  } catch (err) {
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

app.post(`${BASE}/api/admin/reviews/reward-promo`, async (req, res) => {
  if (!isMgr(req) && !hasPerm(req, 'reviews')) return res.status(403).json({ error: 'غير مصرح' });
  const d = req.body || {};
  const reviewId = parseInt(d.reviewId, 10);
  const source = d.source === 'site' ? 'site' : 'product';
  const code = String(d.code || '').trim().toUpperCase() || `DT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const discountType = d.discount_type === 'fixed' ? 'fixed' : 'percentage';
  const discountValue = Math.max(1, parseFloat(d.discount_value || 5) || 5);
  const minOrder = Math.max(0, parseFloat(d.min_order || 0) || 0);
  const excludeBulk = d.exclude_bulk !== false;
  const daysValid = Math.max(1, parseInt(d.days_valid || 30, 10) || 30);
  const customerPhone = normalizePromoPhone(d.customer_phone || '');
  const customerName = String(d.customer_name || 'دكتور').trim();
  const expiresAt = d.expires_at ? new Date(d.expires_at) : new Date(Date.now() + daysValid * 86400 * 1000);

  try {
    const { rows: [promo] } = await posDb.query(
      `INSERT INTO promo_codes
         (code, discount_type, discount_value, min_order, is_active, expires_at, max_uses, once_per_customer, customer_phone, customer_name, exclude_bulk, notes)
       VALUES ($1,$2,$3,$4,TRUE,$5,1,TRUE,$6,$7,$8,$9) RETURNING *`,
      [
        code,
        discountType,
        discountValue,
        minOrder,
        expiresAt.toISOString(),
        customerPhone || null,
        customerName,
        excludeBulk,
        `مكافأة تقييم #${reviewId || ''}`.trim(),
      ]
    );

    if (reviewId) {
      const tbl = source === 'site' ? 'public.site_ratings' : 'public.reviews';
      await dentrustDb.query(
        `UPDATE ${tbl} SET reward_promo_code=$1, reward_sent_at=NOW() WHERE id=$2`,
        [code, reviewId]
      ).catch(() => {});
    }

    const discLabel = discountType === 'percentage' ? `${discountValue}%` : `${discountValue} جنيه`;
    const expDateStr = expiresAt.toLocaleDateString('ar-EG');
    const waMsg = `أهلاً بك يا ${customerName} 🌟\nشكراً لتقييمك الجميل لمتجر DenTrust!\n\nدي هدية خاصة لحضرتك: كود خصم *${discLabel}* على طلبك القادم (يستثنى منه منتجات الجملة والشحن):\n\n🎁 الكود: *${code}*\n⏳ صالح حتى: ${expDateStr}\n🌐 الموقع: https://dentrust.site\n\n(صالح للاستخدام مرة واحدة فقط في الموقع أو عند الكاشير)`;
    const waPhone = customerPhone ? (customerPhone.startsWith('0') ? '2' + customerPhone : customerPhone) : '';
    const whatsappUrl = `https://wa.me/${waPhone}?text=${encodeURIComponent(waMsg)}`;

    res.status(201).json({ ok: true, promo, whatsappUrl });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'هذا الكود موجود بالفعل — جرب توليد كود جديد' });
    res.status(500).json({ error: err.message || 'خطأ داخلي' });
  }
});

// ── Price Tracker ─────────────────────────────────────────────────────────────
const PT_INIT_SQL = `
  CREATE TABLE IF NOT EXISTS pt_sites (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS pt_products (
    id SERIAL PRIMARY KEY,
    site_id INTEGER REFERENCES pt_sites(id) ON DELETE CASCADE,
    title TEXT,
    price NUMERIC,
    url TEXT,
    image_url TEXT,
    scraped_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS pt_matches (
    id SERIAL PRIMARY KEY,
    our_product_id INTEGER,
    pt_product_id INTEGER REFERENCES pt_products(id) ON DELETE CASCADE,
    status TEXT DEFAULT 'pending',
    matched_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(our_product_id, pt_product_id)
  );

  CREATE TABLE IF NOT EXISTS website_order_alerts (
    id SERIAL PRIMARY KEY,
    customer_name TEXT,
    customer_phone TEXT,
    customer_city TEXT,
    customer_address TEXT,
    dentrust_order_id TEXT,
    total_amount NUMERIC DEFAULT 0,
    items_count INTEGER DEFAULT 0,
    items_summary TEXT,
    status TEXT DEFAULT 'pending',
    notes TEXT,
    seen BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS notes TEXT;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS customer_city TEXT;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS customer_address TEXT;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS dentrust_order_id TEXT;
  ALTER TABLE sales ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0;
  ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivery_amount NUMERIC DEFAULT 0;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS promo_code TEXT;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0;
  ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS delivery_amount NUMERIC DEFAULT 0;
  CREATE TABLE IF NOT EXISTS pt_history (
    id SERIAL PRIMARY KEY,
    our_product_id INTEGER,
    our_price NUMERIC,
    competitor_price NUMERIC,
    site_name TEXT,
    recorded_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS bot_knowledge (
    id SERIAL PRIMARY KEY,
    category TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
`;

async function initPriceTracker() {
  try { await posDb.query(PT_INIT_SQL); }
  catch (e) { console.error('Price tracker init error:', e.message); }
}

// ── Medical Text Normalization & Smart Overlap Matcher ───────────────────────
function normalizeProductText(text) {
  if (!text) return '';
  return String(text)
    .toLowerCase()
    // Arabic character normalization
    .replace(/[إأآا]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ـ/g, '')
    // Medical gauge sizes: 20 gauge, 20g, gauge 20 -> 20g
    .replace(/(\d+)\s*(?:gauge|g)\b/gi, '$1g')
    .replace(/\bgauge\s*(\d+)\b/gi, '$1g')
    // Shades: shade a1, a2, a3, b1 -> a1, a2, a3, b1
    .replace(/\bshade\s*([a-d]\d+)\b/gi, '$1')
    // Weights & volumes: 4 gm, 4gm, 4g -> 4g; 5 ml, 5ml -> 5ml
    .replace(/(\d+)\s*(?:gm|gram|g)\b/gi, '$1g')
    .replace(/(\d+)\s*(?:ml|milliliter)\b/gi, '$1ml')
    .replace(/(\d+)\s*(?:pcs|pieces|قطعة|حبة)\b/gi, '$1pcs')
    // Strip non-alphanumeric except spaces
    .replace(/[^\u0600-\u06FFa-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeProduct(text) {
  const norm = normalizeProductText(text);
  if (!norm) return [];
  const stopwords = new Set([
    'the', 'and', 'for', 'with', 'box', 'set', 'pack', 'piece', 'dental', 'teeth',
    'من', 'في', 'على', 'مع', 'علبة', 'طقم', 'باكت', 'اسنان', 'طب', 'طبي', 'اصلية', 'اصلي'
  ]);
  return norm.split(/\s+/).filter(w => w.length >= 2 && !stopwords.has(w));
}

// Overlap coefficient with token containment bonus:
// Computes |A ∩ B| / min(|A|, |B|).
function titleSimilarity(a, b) {
  const ta = tokenizeProduct(a);
  const tb = tokenizeProduct(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  const intersection = [...setA].filter(w => setB.has(w)).length;
  if (intersection === 0) return 0;
  const minSize = Math.min(setA.size, setB.size);
  const overlap = intersection / minSize;

  // Bonus if key model/gauge/shade identifiers match (e.g. 20g, a2, cx, 3m)
  const keyTokensA = ta.filter(w => /^\d+[a-z]+|[a-z]\d+$/i.test(w) || w.length >= 4);
  const keyTokensB = new Set(tb);
  const keyMatches = keyTokensA.filter(w => keyTokensB.has(w)).length;
  const keyBonus = keyTokensA.length > 0 ? (keyMatches / keyTokensA.length) * 0.2 : 0;

  return Math.min(1.0, overlap * 0.8 + keyBonus);
}

// AI Semantic Matcher using OpenRouter
async function aiSemanticMatch(competitorTitle, candidates) {
  if (!OPENROUTER_KEY || !candidates || candidates.length === 0) return null;
  try {
    const candidateList = candidates.slice(0, 15).map((c, i) => `${i + 1}. [ID: ${c.id}] ${c.product_name}`).join('\n');
    const prompt = `You are an expert dental supply product matching AI.
A competitor lists a product titled: "${competitorTitle}"
Here are our dental inventory products:
${candidateList}

Find the SINGLE best matching product from our list that represents the exact same product (accounting for Arabic/English translation, brand abbreviations, or shade/gauge codes).
Respond ONLY with a JSON object:
{"match_id": <our_product_id or null>, "confidence": <0.0 to 1.0>}
If no clear match exists, return {"match_id": null, "confidence": 0.0}.`;

    const aiRes = await callOpenRouter({
      model: await getBestFreeModel(),
      max_tokens: 150,
      messages: [{ role: 'system', content: prompt }]
    });
    const raw = aiRes.choices?.[0]?.message?.content || '';
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.match_id && parsed.confidence >= 0.5) {
        const found = candidates.find(c => String(c.id) === String(parsed.match_id));
        if (found) return found;
      }
    }
  } catch (err) {
    console.error('AI Semantic Match error:', err.message);
  }
  return null;
}

// Find the best matching product in our DB for a competitor title.
async function findBestOurProduct(competitorTitle, minScore = 0.40) {
  if (!competitorTitle || !competitorTitle.trim()) return null;
  const rawTokens = tokenizeProduct(competitorTitle);
  if (rawTokens.length === 0) return null;

  // Search DB for candidate products using key words
  const searchWords = rawTokens.slice(0, 8);
  const likes = searchWords.map((_, i) => `LOWER(product_name) LIKE $${i + 1}`).join(' OR ');
  const params = searchWords.map(w => `%${w.toLowerCase()}%`);

  let candidates = [];
  try {
    const { rows } = await posDb.query(
      `SELECT id, product_name, sale_price FROM products WHERE ${likes} LIMIT 30`, params
    );
    candidates = rows;
  } catch (_) {}

  // If no LIKE candidates, load a small sample of active products for AI matching
  if (candidates.length === 0) {
    try {
      const { rows } = await posDb.query(
        'SELECT id, product_name, sale_price FROM products ORDER BY id DESC LIMIT 50'
      );
      candidates = rows;
    } catch (_) {}
  }

  if (candidates.length === 0) return null;

  // Step 1: Fast Overlap Similarity scoring
  let best = null, bestScore = 0;
  for (const c of candidates) {
    const score = titleSimilarity(competitorTitle, c.product_name);
    if (score > bestScore) { bestScore = score; best = c; }
  }

  // If high confidence match found by overlap algorithm, return immediately
  if (bestScore >= minScore && best) return best;

  // Step 2: If low score or uncertain, use AI Semantic Matching as fallback
  if (OPENROUTER_KEY && candidates.length > 0) {
    const aiMatched = await aiSemanticMatch(competitorTitle, candidates);
    if (aiMatched) return aiMatched;
  }

  return bestScore >= 0.30 ? best : null;
}

// AI-powered scraper — JSON-LD → meta tags → OpenRouter AI → regex fallback
async function scrapePageProducts(siteUrl) {
  const products = [];
  let html = '';

  // ── Step 1: Fetch HTML ───────────────────────────────────────────────────
  try {
    const r = await fetch(siteUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en;q=0.9',
      },
      signal: AbortSignal.timeout(20000),
    });
    html = await r.text();
  } catch (e) {
    console.error('Scrape fetch error for', siteUrl, ':', e.message);
    return [];
  }

  // ── Step 2: JSON-LD / Schema.org (most reliable) ─────────────────────────
  const jsonLdRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = jsonLdRe.exec(html)) !== null && products.length < 100) {
    try {
      const data = JSON.parse(m[1].trim());
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const type = (item['@type'] || '').toLowerCase();
        if (type === 'product') {
          const name = item.name || '';
          const offers = item.offers;
          let price = null;
          if (offers) {
            const o = Array.isArray(offers) ? offers[0] : offers;
            price = parseFloat(o.price || o.lowPrice || 0);
          }
          if (name && price > 0) products.push({ title: name, price, url: item.url || siteUrl });
        }
        if (type === 'itemlist' && item.itemListElement) {
          for (const el of item.itemListElement) {
            const prod = el.item || el;
            const name = prod.name || '';
            const offers = prod.offers;
            let price = null;
            if (offers) {
              const o = Array.isArray(offers) ? offers[0] : offers;
              price = parseFloat(o.price || o.lowPrice || 0);
            }
            if (name && price > 0) products.push({ title: name, price, url: prod.url || siteUrl });
          }
        }
      }
    } catch (_) {}
  }

  // ── Step 3: OpenGraph / meta price tags ──────────────────────────────────
  if (products.length === 0) {
    const ogTitle = (/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html) || [])[1];
    const ogPrice = (/<meta[^>]+(?:property=["']product:price:amount["']|name=["']price["'])[^>]+content=["']([^"']+)["']/i.exec(html) || [])[1];
    if (ogTitle && ogPrice) {
      const price = parseFloat(ogPrice.replace(/[^\d.]/g, ''));
      if (price > 0) products.push({ title: ogTitle, price, url: siteUrl });
    }
  }

  // ── Step 4: AI extraction (OpenRouter) ──────────────────────────────────
  if (products.length < 3 && OPENROUTER_KEY) {
    try {
      const visibleText = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ').trim().slice(0, 7000);

      const prompt = 'You are a product price extractor for dental supply websites. Extract ALL product names and prices from the given text. Return ONLY a JSON array: [{"title":"product name","price":123.50}]. Prices must be numbers only (no currency). Return [] if nothing found.';
      const aiData = await callOpenRouter({
        model: await getBestFreeModel(),
        max_tokens: 1500,
        messages: [{ role: 'system', content: prompt }, { role: 'user', content: `Extract products and prices:\n\n${visibleText}` }]
      });
      const raw = aiData.choices?.[0]?.message?.content || '[]';

      const jsonMatch = raw.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const aiProducts = JSON.parse(jsonMatch[0]);
        for (const p of aiProducts) {
          const price = parseFloat(p.price);
          if (p.title && price > 0 && products.length < 100)
            products.push({ title: String(p.title).slice(0, 200), price, url: siteUrl });
        }
      }
    } catch (e) { console.error('AI scraper error:', e.message); }
  }


  // ── Step 5: Regex fallback (last resort) ─────────────────────────────────
  if (products.length === 0) {
    const titleRe = /class=["'][^"']*(?:product[_-]?(?:name|title)|item[_-]?name|card[_-]?title)[^"']*["'][^>]*>\s*([^<]{3,120})/gi;
    const extractedTitles = [];
    while ((m = titleRe.exec(html)) !== null && extractedTitles.length < 80) {
      const t = m[1].trim();
      if (t) extractedTitles.push(t);
    }
    const priceRe = /(?:جنيه|EGP|LE|ج\.م|L\.E\.?)[\s]*(\d[\d\s,\.]{0,10})|(\d[\d\s,\.]{1,10})[\s]*(?:جنيه|EGP|LE|ج\.م|L\.E\.?)/gi;
    let pi = 0;
    while ((m = priceRe.exec(html)) !== null && pi < 80) {
      const price = parseFloat((m[1] || m[2] || '').replace(/[\s,]/g, ''));
      if (price >= 1 && price < 2000000) {
        if (extractedTitles[pi]) products.push({ title: extractedTitles[pi], price, url: siteUrl });
        pi++;
      }
    }
  }

  return products.slice(0, 100);
}

// GET  /api/admin/price-tracker/sites
app.get('/api/admin/price-tracker/sites', webCors, async (req, res) => {
  try {
    const { rows } = await posDb.query('SELECT * FROM pt_sites ORDER BY created_at DESC');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST /api/admin/price-tracker/sites
app.post('/api/admin/price-tracker/sites', webCors, async (req, res) => {
  const { name, url } = req.body;
  if (!name || !url) return res.status(400).json({ error: 'name and url required' });
  try {
    const { rows: [site] } = await posDb.query(
      `INSERT INTO pt_sites (name, url) VALUES ($1,$2)
       ON CONFLICT (url) DO UPDATE SET name=EXCLUDED.name RETURNING *`,
      [name, url]
    );
    res.json(site);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// DELETE /api/admin/price-tracker/sites/:id
app.delete('/api/admin/price-tracker/sites/:id', webCors, async (req, res) => {
  await posDb.query('DELETE FROM pt_sites WHERE id=$1', [req.params.id]).catch(() => {});
  res.json({ ok: true });
});

// GET  /api/admin/price-tracker/sites/:id/products
app.get('/api/admin/price-tracker/sites/:id/products', webCors, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM pt_products WHERE site_id=$1 ORDER BY scraped_at DESC LIMIT 200',
      [req.params.id]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST /api/admin/price-tracker/sites/:id/crawl
app.post('/api/admin/price-tracker/sites/:id/crawl', webCors, async (req, res) => {
  try {
    const { rows: [site] } = await posDb.query('SELECT * FROM pt_sites WHERE id=$1', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Site not found' });
    const scraped = await scrapePageProducts(site.url);
    await posDb.query('DELETE FROM pt_products WHERE site_id=$1', [site.id]);
    let newMatches = 0;
    for (const p of scraped) {
      const { rows: [pp] } = await posDb.query(
        'INSERT INTO pt_products (site_id, title, price, url) VALUES ($1,$2,$3,$4) RETURNING id',
        [site.id, p.title, p.price, p.url]
      );
      if (pp && p.title && p.title.trim() && parseFloat(p.price) > 0) {
        const ourProd = await findBestOurProduct(p.title);
        if (ourProd) {
          await posDb.query(
            'INSERT INTO pt_matches (our_product_id, pt_product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [ourProd.id, pp.id]
          );
          newMatches++;
        }
      }
    }
    res.json({ scraped: scraped.length, newMatches });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// Search the competitor's own website for a product name
async function searchCompetitorSite(siteUrl, productName) {
  const base = siteUrl.replace(/\/$/, '');
  const q = encodeURIComponent(productName);
  // Try common search URL patterns used by Shopify, WooCommerce, OpenCart, custom sites
  const searchUrls = [
    `${base}/search?q=${q}`,
    `${base}/?s=${q}`,
    `${base}/search?query=${q}`,
    `${base}/search?term=${q}`,
    `${base}/catalogsearch/result/?q=${q}`,
    `${base}/index.php?route=product/search&search=${q}`,
    `${base}/products?q=${q}`,
  ];
  for (const url of searchUrls) {
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ar,en;q=0.9',
        },
        signal: AbortSignal.timeout(15000),
        redirect: 'follow',
      });
      if (!r.ok) continue;
      const html = await r.text();
      // If we got redirected to a product page or a results page with products
      if (html.length < 500) continue;
      const products = await scrapePageProducts(url);
      if (products.length > 0) return { products, searchUrl: url };
    } catch (_) { continue; }
  }
  return { products: [], searchUrl: null };
}

// POST /api/admin/price-tracker/sites/:id/search-by-name
// Searches the competitor's OWN website for a given product name
app.post('/api/admin/price-tracker/sites/:id/search-by-name', webCors, async (req, res) => {
  const { name = '' } = req.body;
  if (!name.trim()) return res.json({ searched: 0, matched: 0, skipped: 0, results: [] });
  try {
    const { rows: [site] } = await posDb.query('SELECT * FROM pt_sites WHERE id=$1', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Site not found' });

    const { products, searchUrl } = await searchCompetitorSite(site.url, name.trim());

    // Save found products and try to match to our product
    const results = [];
    for (const p of products.slice(0, 10)) {
      const { rows: [pp] } = await posDb.query(
        `INSERT INTO pt_products (site_id, title, price, url)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING RETURNING *`,
        [site.id, p.title, p.price, p.url || searchUrl]
      );
      if (pp) results.push(pp);
    }

    res.json({ searched: 1, matched: results.length, skipped: 0, results, searchUrl });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST /api/admin/price-tracker/sites/:id/search-all-products
// Auto-searches competitor site for ALL our products one by one
app.post('/api/admin/price-tracker/sites/:id/search-all-products', webCors, async (req, res) => {
  try {
    const { rows: [site] } = await posDb.query('SELECT * FROM pt_sites WHERE id=$1', [req.params.id]);
    if (!site) return res.status(404).json({ error: 'Site not found' });

    const { rows: ourProducts } = await posDb.query(
      'SELECT id, product_name, sale_price FROM products ORDER BY product_name LIMIT 200'
    );

    let matched = 0, skipped = 0;
    const deadline = Date.now() + 25000; // hard 25s wall-clock limit

    for (const myProd of ourProducts) {
      if (Date.now() > deadline) break; // stop before proxy timeout
      try {
        const { products } = await searchCompetitorSite(site.url, myProd.product_name);
        if (products.length === 0) { skipped++; continue; }

        // Pick the scraped result most similar to our product name (must score >= 0.3)
        let best = null, bestScore = 0;
        for (const p of products) {
          if (!p.title || parseFloat(p.price) <= 0) continue;
          const score = titleSimilarity(myProd.product_name, p.title);
          if (score > bestScore) { bestScore = score; best = p; }
        }
        if (!best || bestScore < 0.3) { skipped++; continue; }
        const { rows: [pp] } = await posDb.query(
          `INSERT INTO pt_products (site_id, title, price, url)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT DO NOTHING RETURNING id`,
          [site.id, best.title, best.price, best.url || site.url]
        );
        if (pp) {
          await posDb.query(
            'INSERT INTO pt_matches (our_product_id, pt_product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [myProd.id, pp.id]
          );
          matched++;
        } else { skipped++; }
      } catch (_) { skipped++; }
    }

    res.json({ total: ourProducts.length, matched, skipped, partial: Date.now() > deadline });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST /api/admin/price-tracker/sites/:id/rematch
app.post('/api/admin/price-tracker/sites/:id/rematch', webCors, async (req, res) => {
  try {
    const { rows: prods } = await posDb.query('SELECT * FROM pt_products WHERE site_id=$1', [req.params.id]);
    let matched = 0;
    for (const p of prods) {
      if (!p.title || parseFloat(p.price) <= 0) continue;
      const ourProd = await findBestOurProduct(p.title);
      if (ourProd) {
        await posDb.query(
          'INSERT INTO pt_matches (our_product_id, pt_product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [ourProd.id, p.id]
        );
        matched++;
      }
    }
    res.json({ matched, skipped: prods.length - matched });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// GET  /api/admin/price-tracker/matches/pending
app.get('/api/admin/price-tracker/matches/pending', webCors, async (req, res) => {
  try {
    const { rows } = await posDb.query(`
      SELECT m.id, m.our_product_id, m.status, m.matched_at,
             COALESCE(pp.title, '')            AS competitor_title,
             COALESCE(pp.price::numeric, 0)    AS competitor_price,
             COALESCE(pp.url, '')              AS competitor_url,
             COALESCE(s.name, '')              AS site_name,
             COALESCE(p.product_name, '')      AS our_product_name,
             COALESCE(p.sale_price::numeric, 0) AS our_price,
             COALESCE(p.image_url, '')         AS our_image_url
      FROM pt_matches m
      LEFT JOIN pt_products pp ON pp.id = m.pt_product_id
      LEFT JOIN pt_sites    s  ON s.id  = pp.site_id
      LEFT JOIN products    p  ON p.id  = m.our_product_id
      WHERE m.status = 'pending'
      ORDER BY m.matched_at DESC
      LIMIT 100
    `);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// GET  /api/admin/price-tracker/matches/count
app.get('/api/admin/price-tracker/matches/count', webCors, async (req, res) => {
  try {
    const { rows: [r] } = await posDb.query("SELECT COUNT(*) AS count FROM pt_matches WHERE status='pending'");
    res.json({ count: parseInt(r.count, 10) });
  } catch { res.json({ count: 0 }); }
});

// GET  /api/admin/price-tracker/history/:productId
app.get('/api/admin/price-tracker/history/:productId', webCors, async (req, res) => {
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM pt_history WHERE our_product_id=$1 ORDER BY recorded_at DESC LIMIT 90',
      [req.params.productId]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});


// PUT /api/admin/price-tracker/matches/:id  (approve / reject)
app.put('/api/admin/price-tracker/matches/:id', webCors, async (req, res) => {
  const { status } = req.body;
  if (!['approved', 'rejected'].includes(status))
    return res.status(400).json({ error: 'status must be approved or rejected' });
  try {
    const { rows: [match] } = await posDb.query(
      'UPDATE pt_matches SET status=$1 WHERE id=$2 RETURNING *',
      [status, req.params.id]
    );
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (status === 'approved') {
      const { rows: [pp] } = await posDb.query('SELECT * FROM pt_products WHERE id=$1', [match.pt_product_id]);
      const { rows: [p] }  = await posDb.query('SELECT sale_price FROM products WHERE id=$1', [match.our_product_id]);
      const { rows: [s] }  = await posDb.query('SELECT name FROM pt_sites WHERE id=(SELECT site_id FROM pt_products WHERE id=$1)', [match.pt_product_id]);
      if (pp && p) {
        await posDb.query(
          'INSERT INTO pt_history (our_product_id, our_price, competitor_price, site_name) VALUES ($1,$2,$3,$4)',
          [match.our_product_id, p.sale_price || 0, pp.price || 0, s?.name || 'Unknown']
        );
      }
    }
    res.json({ ok: true, status });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// POST /api/admin/price-tracker/manual-match
app.post('/api/admin/price-tracker/manual-match', webCors, async (req, res) => {
  const { ourProductId, competitorTitle, siteName, competitorPrice } = req.body;
  try {
    if (ourProductId && competitorPrice) {
      const { rows: [p] } = await posDb.query('SELECT sale_price FROM products WHERE id=$1', [ourProductId]);
      await posDb.query(
        'INSERT INTO pt_history (our_product_id, our_price, competitor_price, site_name) VALUES ($1,$2,$3,$4)',
        [ourProductId, p?.sale_price || 0, competitorPrice, siteName || 'Manual']
      );
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// GET  /api/admin/price-tracker/analytics
app.get('/api/admin/price-tracker/analytics', webCors, async (req, res) => {
  try {
    const { rows: history } = await posDb.query(`
      SELECT h.our_product_id, p.product_name, h.our_price, h.competitor_price,
             h.site_name, h.recorded_at,
             CASE WHEN h.our_price > 0 AND h.competitor_price > 0
                  THEN ROUND((h.competitor_price / h.our_price)::numeric, 2) END AS ratio
      FROM pt_history h
      LEFT JOIN products p ON p.id = h.our_product_id
      ORDER BY h.recorded_at DESC LIMIT 200
    `);
    const { rows: [totals] } = await posDb.query(
      'SELECT COUNT(DISTINCT our_product_id) AS tracked_products, COUNT(*) AS total_records FROM pt_history'
    );
    res.json({ history, totals });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});



// ── Website Order Alerts (POS staff notifications) ───────────────────────────
// GET unseen alerts count and latest item (for badge & sound alert)
app.get(`${BASE}/api/website-orders/alerts/count`, async (req, res) => {
  if (!req.session?.user_id) return res.json({ count: 0, latest: null });
  try {
    const { rows: [r] } = await posDb.query('SELECT COUNT(*) AS count FROM website_order_alerts WHERE seen=false');
    const cnt = parseInt(r?.count || 0, 10);
    let latest = null;
    if (cnt > 0) {
      const { rows: [l] } = await posDb.query('SELECT * FROM website_order_alerts WHERE seen=false ORDER BY created_at DESC, id DESC LIMIT 1');
      latest = l || null;
    }
    res.json({ count: cnt, latest });
  } catch { res.json({ count: 0, latest: null }); }
});

// GET unseen alerts (for popup)
app.get(`${BASE}/api/website-orders/alerts`, async (req, res) => {
  if (!req.session?.user_id) return res.json([]);
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM website_order_alerts WHERE seen=false ORDER BY created_at DESC LIMIT 20'
    );
    res.json(rows);
  } catch (err) { res.json([]); }
});

// POST mark all as seen
app.post(`${BASE}/api/website-orders/alerts/dismiss`, async (req, res) => {
  if (!req.session?.user_id) return res.json({ ok: false });
  try {
    await posDb.query('UPDATE website_order_alerts SET seen=true WHERE seen=false');
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false }); }
});


// ── Bot Knowledge Management Page ────────────────────────────────────────────
app.get(`${BASE}/bot-knowledge`, (req, res) => {
  if (!req.session?.user_id) return res.redirect(`${BASE}/login`);
  return renderPage(req, res, 'bot_knowledge');
});

// ── Website Orders Dashboard (page) ──────────────────────────────────────────
app.get([`${BASE}/website-orders`, '/website-orders'], (req, res) => {
  if (!req.session?.user_id) return res.redirect(`${BASE}/login`);
  return renderPage(req, res, 'website_orders');
});

// GET all orders — paginated + filtered
app.get(`${BASE}/api/website-orders/all`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const status = req.query.status || 'all';
    const search = (req.query.search || '').trim();
    const page   = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit  = 20;
    const offset = (page - 1) * limit;

    let where = 'WHERE 1=1';
    const params = [];
    if (status !== 'all') { params.push(status); where += ` AND status=$${params.length}`; }
    if (search) {
      params.push(`%${search}%`);
      where += ` AND (customer_name ILIKE $${params.length} OR customer_phone ILIKE $${params.length})`;
    }
    const { rows } = await posDb.query(
      `SELECT * FROM website_order_alerts ${where} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params
    );
    const { rows: [{ count }] } = await posDb.query(
      `SELECT COUNT(*) AS count FROM website_order_alerts ${where}`, params
    );
    res.json({ orders: rows, total: parseInt(count, 10), page, limit });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// PATCH order status
app.patch(`${BASE}/api/website-orders/:id/status`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  const { id } = req.params;
  const { status, notes } = req.body;
  const allowed = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  try {
    const { rows: [alRow] } = await posDb.query('SELECT dentrust_order_id FROM website_order_alerts WHERE id=$1', [id]);
    await posDb.query(
      'UPDATE website_order_alerts SET status=$1, notes=$2, seen=true WHERE id=$3',
      [status, notes || null, id]
    );
    if (status === 'cancelled' && alRow?.dentrust_order_id) {
      await revokeLinkedOnlineOrderPoints(alRow.dentrust_order_id, 'إلغاء الطلب');
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// DELETE order alert
app.get(`${BASE}/api/website-orders/:id`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { rows: [order] } = await posDb.query('SELECT * FROM website_order_alerts WHERE id=$1', [req.params.id]);
    if (!order) return res.status(404).json({ error: 'الطلب غير موجود' });
    let items = [];
    if (order.dentrust_order_id) {
      try {
        const dtClient = await dentrustDb.connect();
        try {
          const { rows } = await dtClient.query(
            `SELECT oi.product_name, oi.quantity, oi.unit_price, oi.selected_option, oi.total_price,
                    p.photos
             FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id
             WHERE oi.order_id=$1`, [order.dentrust_order_id]
          );
          items = rows;
        } finally { dtClient.release(); }
      } catch (_) {}
    }
    // Also find linked sale in POS DB if it exists
    let saleId = null;
    if (order.dentrust_order_id) {
      const { rows: [s] } = await posDb.query(
        'SELECT id FROM sales WHERE dentrust_order_id::text=$1 ORDER BY id DESC LIMIT 1',
        [String(order.dentrust_order_id)]
      );
      if (s) saleId = s.id;
    }
    // Fallback: If website db had no items or failed, fetch items from POS sale_items
    if ((!items || items.length === 0) && saleId) {
      const { rows: posItems } = await posDb.query(
        `SELECT product_name, quantity, unit_price, selected_option, (unit_price * quantity) AS total_price
         FROM sale_items WHERE sale_id=$1 ORDER BY id ASC`, [saleId]
      );
      if (posItems.length) items = posItems;
    }
    order.sale_id = saleId;
    res.json({ order, items });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

app.delete(`${BASE}/api/website-orders/:id`, async (req, res) => {
  if (!req.session?.user_id) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const paramId = String(req.params.id);
    const { rows: [order] } = await posDb.query('SELECT dentrust_order_id FROM website_order_alerts WHERE id::text=$1 OR dentrust_order_id::text=$1', [paramId]);
    await posDb.query('DELETE FROM website_order_alerts WHERE id::text=$1 OR dentrust_order_id::text=$1', [paramId]);
    // Also delete from website DB and linked POS sale
    const targetDtId = order?.dentrust_order_id || (parseInt(paramId, 10) ? paramId : null);
    if (targetDtId) {
      await revokeLinkedOnlineOrderPoints(targetDtId, 'حذف الطلب');
      try {
        const dtClient = await dentrustDb.connect();
        try {
          await dtClient.query('DELETE FROM order_items WHERE order_id=$1', [parseInt(targetDtId, 10)]);
          await dtClient.query('DELETE FROM orders WHERE id=$1', [parseInt(targetDtId, 10)]);
        }
        finally { dtClient.release(); }
      } catch (_) {}
      try { await posDb.query('UPDATE sales SET dentrust_order_id=NULL WHERE dentrust_order_id::text=$1', [String(targetDtId)]); } catch (_) {}
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});


// ══════════════════════════════════════════════════════════════════════════════
// ── Push Notifications ────────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// ── Web Push Notifications Engine & Smart Campaigns ──────────────────────────
// ══════════════════════════════════════════════════════════════════════════════

// Helper: send push notification to all or targeted subscribers
async function sendPushNotification({
  title,
  body,
  url = 'https://dentrust.site',
  icon = 'https://dentrust.site/pwa-192.png',
  badge = 'https://dentrust.site/badge-monochrome.png',
  image = null,
  tag = 'dentrust-notif',
  targetType = 'all', // 'all', 'managers', 'customer', 'debtors', 'loyalty'
  targetPhone = null,
  targetCode = null,
  targetCustomerId = null,
  sentBy = 'system'
}) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.warn('[Push] VAPID keys not configured');
    return { ok: false, error: 'Push notifications غير مفعلة لعدم توفر VAPID keys' };
  }

  try {
    let query = 'SELECT * FROM push_subscriptions';
    let params = [];

    if (targetType === 'managers') {
      query = `SELECT DISTINCT ps.* FROM push_subscriptions ps
               JOIN users u ON u.id = ps.user_id
               WHERE (u.role = 'manager' OR u.role = 'admin') AND (u.is_active = 1 OR u.is_active IS NULL)`;
    } else if (targetType === 'staff') {
      query = `SELECT DISTINCT ps.* FROM push_subscriptions ps
               JOIN users u ON u.id = ps.user_id
               WHERE ps.user_id IS NOT NULL AND (u.is_active = 1 OR u.is_active IS NULL)`;
    } else if (targetType === 'reviews_authorized') {
      query = `SELECT DISTINCT ps.* FROM push_subscriptions ps
               JOIN users u ON u.id = ps.user_id
               WHERE (u.is_active = 1 OR u.is_active IS NULL)
                 AND (u.role = 'manager' OR u.role = 'admin' OR COALESCE(u.permissions, '') LIKE '%"reviews":true%')`;
    } else if (targetType === 'customer') {
      const cleanPhone = (targetPhone || '').replace(/\D/g, '');
      const cleanCode = (targetCode || '').trim();
      const targetCustId = targetCustomerId ? parseInt(targetCustomerId, 10) : null;

      // Look up target customer details to ensure exact, isolated targeting
      let matchedCust = null;
      if (targetCustId || cleanPhone || cleanCode) {
        const { rows } = await posDb.query(
          `SELECT id, name, phone, customer_code, total_debt, points_balance 
           FROM customers 
           WHERE ($1::integer IS NOT NULL AND id = $1::integer)
              OR ($2 <> '' AND (phone = $2 OR phone LIKE '%' || $2))
              OR ($3 <> '' AND (customer_code = $3 OR barcode = $3))
           ORDER BY id DESC LIMIT 1`,
          [targetCustId, cleanPhone, cleanCode]
        ).catch(() => ({ rows: [] }));
        if (rows && rows.length > 0) {
          matchedCust = rows[0];
        }
      }

      const finalCustId = matchedCust ? matchedCust.id : targetCustId;
      const finalPhone = (matchedCust?.phone ? matchedCust.phone.replace(/\D/g, '') : cleanPhone) || '';
      const finalCode = (matchedCust?.customer_code ? matchedCust.customer_code.trim() : cleanCode) || '';
      const custName = matchedCust ? matchedCust.name : null;
      const totalDebt = matchedCust ? matchedCust.total_debt : null;
      const pointsBalance = matchedCust ? matchedCust.points_balance : null;

      // Strict query on push_subscriptions: only devices currently assigned to this doctor
      query = `SELECT DISTINCT ps.*, 
                      COALESCE(ps.customer_name, $4::text) as cust_name, 
                      $5::numeric as total_debt, 
                      $6::integer as points_balance
               FROM push_subscriptions ps
               WHERE (
                 ($1::integer IS NOT NULL AND ps.customer_id = $1::integer)
                 OR ($2 <> '' AND ps.customer_phone IS NOT NULL AND ps.customer_phone <> '' AND (ps.customer_phone = $2 OR ps.customer_phone LIKE '%' || $2))
                 OR ($3 <> '' AND ps.customer_code IS NOT NULL AND ps.customer_code <> '' AND ps.customer_code = $3)
               )`;
      params = [finalCustId, finalPhone, finalCode, custName, totalDebt, pointsBalance];
    } else if (targetType === 'debtors') {
      query = `SELECT DISTINCT ps.*, c.name as cust_name, c.total_debt, c.points_balance
               FROM push_subscriptions ps
               JOIN customers c ON (c.id = ps.customer_id OR c.phone = ps.customer_phone OR c.customer_code = ps.customer_code)
               WHERE c.total_debt > 0`;
    } else if (targetType === 'loyalty') {
      query = `SELECT DISTINCT ps.*, c.name as cust_name, c.total_debt, c.points_balance
               FROM push_subscriptions ps
               LEFT JOIN customers c ON (c.id = ps.customer_id OR c.phone = ps.customer_phone OR c.customer_code = ps.customer_code)`;
    }

    const { rows: subs } = await posDb.query(query, params).catch(() => ({ rows: [] }));

    if (!subs || subs.length === 0) {
      console.log(`[Push] No subscribers found for target: ${targetType}`);
      await posDb.query(
        `INSERT INTO push_notifications_log (title, body, url, target_type, target_info, sent_count, failed_count, sent_by)
         VALUES ($1, $2, $3, $4, $5, 0, 0, $6)`,
        [title, body, url, targetType, targetPhone || targetCode || '', sentBy]
      ).catch(() => {});
      return { ok: true, sent: 0, failed: 0, message: 'لا توجد أجهزة مشتركة مطابقة لهذا الفلتر حالياً' };
    }

    let okCount = 0;
    let failCount = 0;
    const pushOptions = { urgency: 'high', TTL: 86400 };

    await Promise.allSettled(
      subs.map(async sub => {
        try {
          let customBody = body;
          let customTitle = title;
          if (sub.cust_name) {
            customBody = customBody.replace(/\{name\}/g, sub.cust_name);
            customTitle = customTitle.replace(/\{name\}/g, sub.cust_name);
          } else {
            customBody = customBody.replace(/دكتور \{name\}/g, 'دكتورنا العزيز').replace(/\{name\}/g, 'دكتور');
            customTitle = customTitle.replace(/\{name\}/g, 'دكتورنا');
          }
          if (sub.total_debt != null) {
            customBody = customBody.replace(/\{debt\}/g, parseFloat(sub.total_debt).toLocaleString('ar-EG'));
          }
          if (sub.points_balance != null && parseInt(sub.points_balance, 10) > 0) {
            customBody = customBody.replace(/\{points\}/g, parseInt(sub.points_balance, 10).toLocaleString('ar-EG'));
          } else {
            customBody = customBody.replace(/عندك \{points\} نقطة مكافأة في حسابك لدى DenTrust!/g, 'نقاط مكافآتك الحصرية في انتظارك لدى DenTrust!')
                                   .replace(/\{points\}/g, 'المزيد من');
          }

          const payload = JSON.stringify({
            title: customTitle,
            body: customBody,
            icon: icon || 'https://dentrust.site/pwa-192.png',
            badge: badge || 'https://dentrust.site/badge-monochrome.png',
            image: image || null,
            tag: tag || 'dentrust-notif',
            url: url || 'https://dentrust.site'
          });

          const subscription = {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth }
          };

          await webpush.sendNotification(subscription, payload, pushOptions);
          okCount++;
        } catch (err) {
          failCount++;
          if (err.statusCode === 410 || err.statusCode === 404) {
            await posDb.query('DELETE FROM push_subscriptions WHERE endpoint=$1', [sub.endpoint]).catch(() => {});
          }
        }
      })
    );

    await posDb.query(
      `INSERT INTO push_notifications_log (title, body, url, target_type, target_info, sent_count, failed_count, sent_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [title, body, url, targetType, targetPhone || targetCode || '', okCount, failCount, sentBy]
    ).catch(() => {});

    console.log(`[Push] Sent to ${okCount}/${subs.length} devices (${failCount} failed)`);
    return { ok: true, sent: okCount, failed: failCount, total: subs.length };
  } catch (err) {
    console.error('[Push] sendPushNotification error:', err);
    return { ok: false, error: err.message };
  }
}

// Helper: send push to all subscribed devices
async function sendPushToAll(title, body, url = null, tag = 'dentrust-notif', image = null) {
  return sendPushNotification({ title, body, url, image, tag, targetType: 'all', sentBy: 'system' });
}

// Helper: send push strictly to active POS staff & managers (never website customers)
async function sendPushToStaff(title, body, url = null, tag = 'dentrust-notif', image = null) {
  return sendPushNotification({ title, body, url, image, tag, targetType: 'staff', sentBy: 'system' });
}

// Helper: send low-stock push notification (to managers only)
async function sendLowStockPush(lowStockItems) {
  if (!lowStockItems?.length) return;
  const names = lowStockItems.map(i => `${i.name} (${i.qty}/${i.min})`).join('، ');
  const title = `⚠️ مخزون منخفض — ${lowStockItems.length} منتج`;
  const body = names.length > 120 ? names.slice(0, 117) + '...' : names;
  await sendPushToManagers(title, body, `${BASE}/inventory`, 'low-stock');
}

// Helper: send push only to devices belonging to managers
async function sendPushToManagers(title, body, url = null, tag = 'dentrust-notif') {
  return sendPushNotification({ title, body, url, tag, targetType: 'managers', sentBy: 'system' });
}

// Helper: send push to managers & staff who have 'reviews' permission
async function sendPushToReviewAuthorized(title, body, url = null, tag = 'new-review') {
  return sendPushNotification({ title, body, url, tag, targetType: 'reviews_authorized', sentBy: 'system' });
}

// Helper: check products nearing expiry (خلال 3 شهور) and push-notify managers
async function checkExpiryAndNotify() {
  try {
    const { rows } = await posDb.query(
      `SELECT product_name, expiry_date FROM products
       WHERE expiry_date IS NOT NULL AND quantity > 0 AND expiry_date::date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '3 months'
       ORDER BY expiry_date`
    );
    if (!rows.length) return;
    const names = rows.map(r => `${r.product_name} (${String(r.expiry_date).substring(0, 10)})`).join('، ');
    const title = `⏳ منتجات هتنتهي خلال 3 شهور — ${rows.length} منتج`;
    const body = names.length > 120 ? names.slice(0, 117) + '...' : names;
    await sendPushToManagers(title, body, `${BASE}/expiry`, 'expiry-alert');
  } catch (err) {
    console.error('[Expiry Push] error:', err.message);
  }
}

// Helper: Send Comprehensive Daily Closing Report (11:00 PM Africa/Cairo) to Managers
async function sendDailyClosingReportNotification() {
  try {
    const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in Cairo

    // 1. Sales on this date
    const { rows: [salesSummary] } = await posDb.query(`
      SELECT 
        COUNT(s.id) AS invoices_count,
        COALESCE(SUM(s.total_amount), 0) AS gross_sales,
        COALESCE(SUM(s.delivery_amount), 0) AS total_delivery,
        COALESCE(SUM(s.total_amount - COALESCE(s.delivery_amount, 0)), 0) AS net_sales
      FROM sales s
      WHERE s.date::date = $1::date
    `, [today]).catch(() => ({ rows: [{}] }));

    // 2. COGS & Gross Profit
    const { rows: [cogsSummary] } = await posDb.query(`
      SELECT 
        COALESCE(SUM(
          si.quantity * COALESCE(NULLIF(si.snapshot_purchase_price, 0), p.purchase_price, 0)
        ), 0) AS total_cogs
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      LEFT JOIN products p ON p.id = si.product_id
      WHERE s.date::date = $1::date
    `, [today]).catch(() => ({ rows: [{ total_cogs: 0 }] }));

    // 3. Expenses on this date
    const { rows: [expSummary] } = await posDb.query(`
      SELECT COALESCE(SUM(amount), 0) AS total_expenses, COUNT(*) AS exp_count
      FROM expenses
      WHERE (date::text LIKE $1 || '%' OR (date ~ '^\\d{4}-\\d{2}-\\d{2}' AND date::date = $1::date))
        AND (title NOT LIKE 'مردود #%' OR title IS NULL)
    `, [today]).catch(() => ({ rows: [{ total_expenses: 0, exp_count: 0 }] }));

    // 4. Shortages (where min_stock > 0 and qty <= min_stock)
    const { rows: [shortageCount] } = await posDb.query(`
      SELECT COUNT(*) AS cnt
      FROM products
      WHERE min_stock > 0 AND COALESCE(quantity, 0) <= min_stock
    `).catch(() => ({ rows: [{ cnt: 0 }] }));

    // 5. Expiries in danger zone (<= 5 months)
    const { rows: [criticalExpiries] } = await posDb.query(`
      SELECT COUNT(*) AS cnt
      FROM products
      WHERE expiry_date IS NOT NULL 
        AND expiry_date::text ~ '^\\d{4}-\\d{2}-\\d{2}'
        AND COALESCE(quantity, 0) > 0
        AND expiry_date::date <= $1::date + INTERVAL '5 months'
    `, [today]).catch(() => ({ rows: [{ cnt: 0 }] }));

    const grossSales = parseFloat(salesSummary?.gross_sales || 0);
    const netSales = parseFloat(salesSummary?.net_sales || 0);
    const cogs = parseFloat(cogsSummary?.total_cogs || 0);
    const expenses = parseFloat(expSummary?.total_expenses || 0);
    const grossProfit = Math.max(0, netSales - cogs);
    const netProfit = grossProfit - expenses;
    const invCount = parseInt(salesSummary?.invoices_count || 0, 10);
    const shortCount = parseInt(shortageCount?.cnt || 0, 10);
    const critExpCount = parseInt(criticalExpiries?.cnt || 0, 10);

    const title = `🌙 تقرير الإغلاق اليومي (${today}) — DenTrust`;
    const body = `💰 المبيعات: ${grossSales.toLocaleString('ar-EG')} ج (${invCount} فاتورة) | 📈 الصافي: ${netProfit.toLocaleString('ar-EG')} ج | 💸 المصروفات: ${expenses.toLocaleString('ar-EG')} ج | ⚠️ النواقص: ${shortCount} | 🔴 الصلاحيات: ${critExpCount}`;

    const reportUrl = `${BASE}/reports?date=${today}`;
    await sendPushToManagers(title, body, reportUrl, 'daily-closing-report');
    console.log(`[Daily Closing Report Push Sent] Date: ${today}, Sales: ${grossSales}, Net: ${netProfit}`);
    return { ok: true, today, grossSales, netProfit, expenses, shortCount, critExpCount, sent: true };
  } catch (err) {
    console.error('[Daily Closing Report Push error]:', err.message);
    return { error: err.message };
  }
}

// Manager test endpoint for 11:00 PM closing report push notification
app.all([`${BASE}/api/admin/test-daily-stock-push`, '/api/admin/test-daily-stock-push', `${BASE}/api/admin/test-midnight-report`, '/api/admin/test-midnight-report'], async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const result = await sendDailyClosingReportNotification();
  res.json({ ok: true, result });
});

// GET /api/push/vapid-public-key — returns public VAPID key to client (open, no auth needed)
app.get([`${BASE}/api/push/vapid-public-key`, '/api/push/vapid-public-key'], (req, res) => {
  if (!VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'Push notifications not configured on server' });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// POST /api/push/subscribe — save device push subscription with customer metadata
app.post([`${BASE}/api/push/subscribe`, '/api/push/subscribe'], async (req, res) => {
  const b = req.body || {};
  const endpoint = b.endpoint;
  const keys = b.keys;
  const rawPhone = b.customerPhone || b.customer_phone || null;
  const rawCode = b.customerCode || b.customer_code || null;
  const customerName = b.customerName || b.customer_name || null;
  const userAgent = b.userAgent || b.device_info || req.headers['user-agent'] || null;

  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ error: 'بيانات الاشتراك ناقصة' });
  }

  const customerPhone = rawPhone ? String(rawPhone).replace(/\D/g, '') : null;
  const customerCode = rawCode ? String(rawCode).trim() : null;

  try {
    const isCustomerSub = !!(customerPhone || customerCode);
    const authHdr = String(req.headers.authorization || '');
    const bearerTok = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    const custPayload = bearerTok ? verifyCustomerToken(bearerTok) : null;

    if (isCustomerSub && !custPayload && !req.session?.user_id) {
      return res.status(401).json({ error: 'يرجى تسجيل الدخول لربط الإشعارات بحسابك' });
    }

    const uid = isCustomerSub ? null : (req.session?.user_id || null);
    let custId = null;
    let resolvedName = customerName || null;
    let resolvedCode = customerCode || null;
    let resolvedPhone = customerPhone || null;

    if (custPayload && !req.session?.user_id) {
      const { rows } = await posDb.query(
        'SELECT id, name, customer_code, phone FROM customers WHERE id=$1 LIMIT 1',
        [custPayload.cid]
      ).catch(() => ({ rows: [] }));
      if (rows.length > 0) {
        custId = rows[0].id;
        resolvedName = rows[0].name;
        resolvedCode = rows[0].customer_code;
        resolvedPhone = rows[0].phone;
      }
    } else if ((customerPhone || customerCode) && req.session?.user_id) {
      const { rows } = await posDb.query(
        `SELECT id, name, customer_code, phone FROM customers 
         WHERE ($1 <> '' AND (phone = $1 OR phone LIKE '%' || $1))
            OR ($2 <> '' AND (customer_code = $2 OR barcode = $2))
         ORDER BY id DESC LIMIT 1`,
        [customerPhone || '', customerCode || '']
      ).catch(() => ({ rows: [] }));

      if (rows.length > 0) {
        custId = rows[0].id;
        if (!resolvedName) resolvedName = rows[0].name;
        if (!resolvedCode) resolvedCode = rows[0].customer_code;
        if (!resolvedPhone) resolvedPhone = rows[0].phone;
      }
    }

    // Direct overwrite of doctor linkage on this device (no COALESCE on customer fields)
    // Ensures doctor switch immediately and strictly takes over this endpoint
    await posDb.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_id, customer_id, customer_phone, customer_code, customer_name, user_agent, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (endpoint) DO UPDATE SET 
         p256dh = $2, 
         auth = $3, 
         user_id = $4,
         customer_id = $5,
         customer_phone = $6,
         customer_code = $7,
         customer_name = $8,
         user_agent = COALESCE($9, push_subscriptions.user_agent),
         updated_at = NOW()`,
      [endpoint, keys.p256dh, keys.auth, uid, custId, resolvedPhone, resolvedCode, resolvedName, userAgent]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[Push Subscribe error]:', err.message);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// POST /api/push/logout — unlink current customer from device subscription on logout
app.post([`${BASE}/api/push/logout`, '/api/push/logout'], async (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) return res.status(400).json({ error: 'endpoint مطلوب' });
  try {
    await posDb.query(
      `UPDATE push_subscriptions 
       SET user_id = NULL, customer_id = NULL, customer_phone = NULL, customer_code = NULL, customer_name = NULL, updated_at = NOW() 
       WHERE endpoint = $1`,
      [endpoint]
    );
    res.json({ ok: true, message: 'تم إلغاء ربط الحساب بالإشعارات لهذا الجهاز' });
  } catch (err) {
    console.error('[Push Logout error]:', err.message);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// DELETE /api/push/unsubscribe — remove device subscription completely
app.delete([`${BASE}/api/push/unsubscribe`, '/api/push/unsubscribe'], async (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) return res.status(400).json({ error: 'endpoint مطلوب' });
  try {
    await posDb.query('DELETE FROM push_subscriptions WHERE endpoint=$1', [endpoint]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'خطأ داخلي' }); }
});

// Helper: ensure all push tables and default settings exist on demand (self-healing)
async function ensurePushTables() {
  try {
    await posDb.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      customer_id INTEGER,
      customer_phone TEXT,
      customer_code TEXT,
      customer_name TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    await posDb.query(`
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_id INTEGER;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_phone TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_code TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_name TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_agent TEXT;
    `).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS push_notifications_log (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT,
      target_type TEXT DEFAULT 'all',
      target_info TEXT,
      sent_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      sent_by TEXT DEFAULT 'system',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS push_automation_settings (
      key TEXT PRIMARY KEY,
      enabled BOOLEAN DEFAULT true,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT DEFAULT 'https://dentrust.site',
      cron_expression TEXT,
      extra_config JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    await posDb.query(`
      INSERT INTO push_automation_settings (key, enabled, title, body, url, cron_expression, extra_config)
      VALUES 
        ('thursday_restock', true, 'دكتورنا العزيز.. شيكت على نواقص عيادتك؟ 🩺', 'اطلب نواقصك الآن من DenTrust وطلبيتك توصلك في غمضة عين قبل زحمة بداية الأسبوع ⚡', 'https://dentrust.site', '30 15 * * 4', '{}'::jsonb),
        ('saturday_race', true, 'سباق أسرع دكتور بدأ الآن! 🏁⚡', 'أول أوردر كاش هيتطلب على DenTrust النهاردة هياخد خصم 5% فوري! السباق ساري حتى الساعة 3:00 عصراً.. مين الدكتور الأسرع النهاردة؟ 🚀', 'https://dentrust.site', '0 13 * * 6', '{"manual_invoice_discount": true}'::jsonb),
        ('debt_reminder', true, 'تذكير ودي بحسابك لدى DenTrust 💼', 'دكتور {name}، رصيد الحساب المتبقي طرفكم {debt} ج.م. متاح السداد عبر إنستاباي، فودافون كاش، أو نقداً مع مندوب الطلبية القادمة ✨', 'https://dentrust.site', '0 14 * * 0', '{"min_debt": 100}'::jsonb),
        ('loyalty_points', true, 'يا دكتور.. نقاط مكافآتك في انتظارك! 🎁', 'عندك {points} نقطة مكافأة في حسابك لدى DenTrust! متسيبهمش واستخدمهم كاش في طلبك القادم ووفر فوراً ⚡', 'https://dentrust.site', '30 22 * * *', '{"min_points": 50}'::jsonb)
      ON CONFLICT (key) DO NOTHING
    `).catch(() => {});
  } catch (e) {
    console.error('[Ensure Push Tables error]:', e.message);
  }
}

// GET /api/admin/push/stats — subscriber stats, campaigns, and total sent
app.get(`${BASE}/api/admin/push/stats`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    await ensurePushTables();
    const { rows: [subCount] } = await posDb.query('SELECT COUNT(*) as c FROM push_subscriptions');
    const { rows: [linkedCount] } = await posDb.query('SELECT COUNT(*) as c FROM push_subscriptions WHERE customer_id IS NOT NULL OR customer_phone IS NOT NULL OR customer_code IS NOT NULL');
    const { rows: [sentCount] } = await posDb.query('SELECT COALESCE(SUM(sent_count), 0) as c FROM push_notifications_log');
    const { rows: settingsRows } = await posDb.query('SELECT key, enabled, title, body, url FROM push_automation_settings');
    const settings = {};
    for (const r of settingsRows) settings[r.key] = r;

    res.json({
      ok: true,
      subscribersCount: parseInt(subCount?.c || 0, 10),
      linkedDoctorsCount: parseInt(linkedCount?.c || 0, 10),
      totalSent: parseInt(sentCount?.c || 0, 10),
      settings
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/push/logs — recent history logs
app.get(`${BASE}/api/admin/push/logs`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  try {
    await ensurePushTables();
    const { rows: logs } = await posDb.query('SELECT * FROM push_notifications_log ORDER BY id DESC LIMIT 40');
    res.json({ ok: true, logs });
  } catch (err) {
    console.error('[Push Logs Error]:', err.message);
    res.status(500).json({ error: err.message, logs: [] });
  }
});

// POST /api/admin/push/send — manual push broadcast or targeted push
app.post(`${BASE}/api/admin/push/send`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const { title, body, url, image, targetType, targetPhone, targetCode } = req.body || {};
  if (!title || !body) return res.status(400).json({ error: 'العنوان ونص الرسالة مطلوبان' });
  const sentBy = req.session?.username || 'مدير';
  const result = await sendPushNotification({
    title,
    body,
    url: url || 'https://dentrust.site',
    image: image || null,
    targetType: targetType || 'all',
    targetPhone,
    targetCode,
    sentBy
  });
  res.json(result);
});

// POST /api/admin/push/settings/update — update automation campaign settings
app.post(`${BASE}/api/admin/push/settings/update`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const { key, title, body, enabled, url } = req.body || {};
  if (!key) return res.status(400).json({ error: 'مفتاح الحملة مطلوب' });
  try {
    await posDb.query(
      `UPDATE push_automation_settings 
       SET title = COALESCE($1, title),
           body = COALESCE($2, body),
           enabled = COALESCE($3, enabled),
           url = COALESCE($4, url),
           updated_at = NOW()
       WHERE key = $5`,
      [title || null, body || null, enabled != null ? enabled : null, url || null, key]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/push/test-campaign/:key — test run a campaign immediately
app.post(`${BASE}/api/admin/push/test-campaign/:key`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  const { key } = req.params;
  try {
    const { rows: [campaign] } = await posDb.query('SELECT * FROM push_automation_settings WHERE key = $1', [key]);
    if (!campaign) return res.status(404).json({ error: 'الحملة غير موجودة' });

    let targetType = 'all';
    if (key === 'debt_reminder') targetType = 'debtors';
    else if (key === 'loyalty_points') targetType = 'loyalty';

    const sentBy = `${req.session?.username || 'مدير'} (تجربة)`;
    const result = await sendPushNotification({
      title: campaign.title,
      body: campaign.body,
      url: campaign.url || 'https://dentrust.site',
      tag: `test-${key}`,
      targetType,
      sentBy
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/push/test — manager-only test notification
app.post(`${BASE}/api/push/test`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
  if (!VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'Push notifications غير مفعّلة' });
  try {
    await sendPushToStaff('🔔 اختبار الإشعارات', 'إشعارات الـ Push تعمل بنجاح! ✅', `${BASE}/`, 'test-notif');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Automated Push Notification Cron Schedulers (Africa/Cairo) ───────────────
function initPushCronJobs() {
  console.log('[Push Cron] Initializing automated campaign schedulers (Africa/Cairo)...');

  async function runScheduledCampaign(key, defaultTarget = 'all') {
    try {
      await ensurePushTables();
      const { rows: [campaign] } = await posDb.query(
        'SELECT * FROM push_automation_settings WHERE key = $1',
        [key]
      );
      if (!campaign || !campaign.enabled) {
        console.log(`[Push Cron] Campaign "${key}" is disabled or not found — skipping.`);
        return;
      }

      let targetType = defaultTarget;
      if (key === 'debt_reminder') targetType = 'debtors';
      else if (key === 'loyalty_points') targetType = 'loyalty';

      console.log(`[Push Cron] Executing scheduled campaign: ${key} to ${targetType}...`);
      const result = await sendPushNotification({
        title: campaign.title,
        body: campaign.body,
        url: campaign.url || 'https://dentrust.site',
        tag: `auto-${key}`,
        targetType,
        sentBy: 'النظام (حملة مجدولة)'
      });
      console.log(`[Push Cron] Campaign "${key}" result:`, result);
    } catch (err) {
      console.error(`[Push Cron] Error running campaign "${key}":`, err.message);
    }
  }

  // 1. Thursday Restock (كل خميس - 3:30 عصراً بتوقيت القاهرة)
  cron.schedule('30 15 * * 4', () => {
    console.log('[Push Cron] Triggering Thursday Restock campaign...');
    runScheduledCampaign('thursday_restock', 'all');
  }, { timezone: 'Africa/Cairo' });

  // 2. Saturday 5% Cash Race (كل سبت - 1:00 ظهراً بتوقيت القاهرة)
  cron.schedule('0 13 * * 6', () => {
    console.log('[Push Cron] Triggering Saturday Cash Race campaign...');
    runScheduledCampaign('saturday_race', 'all');
  }, { timezone: 'Africa/Cairo' });

  // 3. Sunday Debt Reminder (كل أحد - 2:00 عصراً بتوقيت القاهرة)
  cron.schedule('0 14 * * 0', () => {
    console.log('[Push Cron] Triggering Sunday Debt Reminder campaign...');
    runScheduledCampaign('debt_reminder', 'debtors');
  }, { timezone: 'Africa/Cairo' });

  // 4. Daily Loyalty Points Reminder (يومياً - 10:30 مساءً بتوقيت القاهرة)
  cron.schedule('30 22 * * *', () => {
    console.log('[Push Cron] Triggering Daily Loyalty Points campaign...');
    runScheduledCampaign('loyalty_points', 'loyalty');
  }, { timezone: 'Africa/Cairo' });

  // 5. Daily Manager Comprehensive Closing Report (يومياً - 11:00 مساءً بتوقيت القاهرة)
  cron.schedule('0 23 * * *', () => {
    console.log('[Push Cron] Triggering Daily 11:00 PM Comprehensive Closing Report...');
    sendDailyClosingReportNotification().catch(e => console.error('[Daily Closing Report error]:', e.message));
  }, { timezone: 'Africa/Cairo' });

  // 6. Daily Doctor Clinic Stock Depletion Alert (12:30 ظهراً بتوقيت القاهرة - موجه لكل دكتور بمفرده)
  cron.schedule('30 12 * * *', () => {
    console.log('[Clinic Cron] Triggering Daily Doctor Stock Alerts...');
    checkDoctorClinicStockAlerts().catch(e => console.error('[Clinic Stock Cron error]:', e.message));
  }, { timezone: 'Africa/Cairo' });

  // 7. Daily Doctor Clinic Expiry Alert (10:00 صباحاً بتوقيت القاهرة - موجه لكل دكتور بمفرده)
  cron.schedule('0 10 * * *', () => {
    console.log('[Clinic Cron] Triggering Daily Doctor Expiry Alerts...');
    checkDoctorClinicExpiryAlerts().catch(e => console.error('[Clinic Expiry Cron error]:', e.message));
  }, { timezone: 'Africa/Cairo' });

  // 8. Weekly Doctor Clinic Comprehensive Digest (الخميس 3:30 عصراً بتوقيت القاهرة - موجه لكل دكتور بمفرده)
  cron.schedule('30 15 * * 4', () => {
    console.log('[Clinic Cron] Triggering Thursday Doctor Clinic Weekly Digest...');
    sendDoctorClinicWeeklyDigest().catch(e => console.error('[Clinic Digest Cron error]:', e.message));
  }, { timezone: 'Africa/Cairo' });

  console.log('[Push & Clinic Cron] All automated cron jobs registered in Africa/Cairo timezone ✓');
}

// ══════════════════════════════════════════════════════════════════════════════
// 🦷 DENTRUST CLINIC OS — نظام إدارة ومراقبة خامات العيادات والمخازن الذكي
// ══════════════════════════════════════════════════════════════════════════════

// 1. إنشاء جداول العيادات ذاتياً (Self-Healing Schema)
let clinicOsTablesEnsured = false;
async function ensureClinicOsTables() {
  if (clinicOsTablesEnsured) return;
  clinicOsTablesEnsured = true;
  try {
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS stock_locations (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        name VARCHAR(120) NOT NULL,
        type VARCHAR(50) DEFAULT 'Clinic',
        parent_location_id INTEGER,
        is_default BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(e => console.error('[stock_locations create error]:', e.message));

    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_stock_locations_cust ON stock_locations(customer_id)`).catch(() => {});

    await posDb.query(`
      CREATE TABLE IF NOT EXISTS clinic_inventory (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        location_id INTEGER NOT NULL,
        product_id INTEGER,
        custom_name VARCHAR(200) NOT NULL,
        category VARCHAR(50) DEFAULT 'restorative',
        sealed_count INTEGER DEFAULT 0,
        min_threshold INTEGER DEFAULT 1,
        purchase_price NUMERIC DEFAULT 0,
        expiry_date DATE NULL,
        expiry_alert_months INTEGER DEFAULT 3,
        unit_label VARCHAR(50) DEFAULT 'علبة',
        last_entry_date TIMESTAMPTZ DEFAULT NOW(),
        is_external BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(e => console.error('[clinic_inventory create error]:', e.message));

    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_clinic_inv_cust ON clinic_inventory(customer_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_clinic_inv_loc ON clinic_inventory(location_id)`).catch(() => {});

    await posDb.query(`
      CREATE TABLE IF NOT EXISTS active_work_tray (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        inventory_id INTEGER NOT NULL,
        location_id INTEGER NOT NULL,
        opened_at TIMESTAMPTZ DEFAULT NOW(),
        status VARCHAR(20) DEFAULT 'active',
        finished_at TIMESTAMPTZ NULL
      )
    `).catch(e => console.error('[active_work_tray create error]:', e.message));

    await posDb.query(`
      ALTER TABLE active_work_tray ADD COLUMN IF NOT EXISTS remaining_percentage INTEGER DEFAULT 100;
      ALTER TABLE active_work_tray ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ DEFAULT NOW();
    `).catch(() => {});

    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_active_work_tray_cust ON active_work_tray(customer_id)`).catch(() => {});

    await posDb.query(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL,
        movement_type VARCHAR(30) NOT NULL,
        from_location_id INTEGER,
        to_location_id INTEGER,
        quantity INTEGER NOT NULL DEFAULT 1,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(e => console.error('[stock_movements create error]:', e.message));

    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_stock_mov_cust ON stock_movements(customer_id)`).catch(() => {});

    // مزامنة التصنيفات وتواريخ الصلاحية تلقائياً من كتالوج منتجات DenTrust للأصناف المسجلة
    await posDb.query(`
      UPDATE clinic_inventory ci
      SET category = COALESCE(NULLIF(p.category, ''), ci.category),
          expiry_date = CASE 
            WHEN ci.expiry_date IS NOT NULL THEN ci.expiry_date
            WHEN p.expiry_date::text ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (p.expiry_date::text)::date 
            ELSE NULL 
          END,
          product_id = COALESCE(ci.product_id, p.id)
      FROM products p
      WHERE (
        ci.product_id = p.id
        OR LOWER(TRIM(ci.custom_name)) = LOWER(TRIM(p.product_name))
        OR ci.custom_name ILIKE '%' || p.product_name || '%'
        OR p.product_name ILIKE '%' || SPLIT_PART(ci.custom_name, '—', 1) || '%'
      )
    `).catch(e => console.error('[Category/Expiry auto-sync error]:', e.message));

    await posDb.query(`
      UPDATE clinic_inventory
      SET category = 'diamond burs'
      WHERE custom_name ILIKE '%diamond bur%' AND (category IS NULL OR category = 'restorative' OR category = '');
      UPDATE clinic_inventory
      SET category = 'matrix band'
      WHERE custom_name ILIKE '%matrix%' AND (category IS NULL OR category = 'restorative' OR category = '');
      UPDATE clinic_inventory
      SET category = 'bond'
      WHERE custom_name ILIKE '%bond brush%' AND (category IS NULL OR category = 'restorative' OR category = '');
    `).catch(() => {});
  } catch (err) {
    console.error('[Ensure Clinic OS Tables Error]:', err.message);
  }
}

// 2. التحقق من هوية الطبيب مع العزل التام للبيانات (Strict Bearer Token Customer Isolation)
async function resolveClinicCustomer(req) {
  const authHdr = String(req.headers.authorization || '');
  const bearerTok = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
  const payload = bearerTok ? verifyCustomerToken(bearerTok) : null;

  if (payload && payload.cid) {
    try {
      const { rows } = await posDb.query(
        'SELECT id, name, phone, customer_code FROM customers WHERE id = $1 LIMIT 1',
        [payload.cid]
      ).catch(() => ({ rows: [] }));
      return rows[0] || null;
    } catch (_) {
      return null;
    }
  }

  // Only allow POS staff session fallback for internal admin tools
  if (!req.session?.user_id) return null;

  const cid = req.query.customer_id || req.body?.customer_id || req.headers['x-customer-id'] || null;
  const phone = (req.query.phone || req.body?.phone || req.headers['x-customer-phone'] || '').trim();
  const code = (req.query.customer_code || req.body?.customer_code || req.headers['x-customer-code'] || '').trim();
  if (!cid && !phone && !code) return null;

  try {
    let q = 'SELECT id, name, phone, customer_code FROM customers WHERE ';
    let params = [];
    if (cid && !isNaN(parseInt(cid, 10))) {
      params.push(parseInt(cid, 10));
      q += 'id = $1';
    } else if (code) {
      params.push(code);
      q += '(LOWER(customer_code) = LOWER($1) OR barcode = $1)';
    } else if (phone) {
      const clean = phone.replace(/\D/g, '');
      params.push(clean);
      q += '(phone = $1 OR extra_phones LIKE \'%\' || $1 || \'%\')';
    }
    const { rows } = await posDb.query(q + ' LIMIT 1', params).catch(() => ({ rows: [] }));
    return rows[0] || null;
  } catch (_) {
    return null;
  }
}

// 3. التوجيه التلقائي لمشتريات DenTrust لمخزن العيادة الرئيسي (Smart Auto-Routing to Main Warehouse)
async function autoRouteOrderToClinicInventory(orderAlertId, fallbackItems = null) {
  try {
    await ensureClinicOsTables();
    const { rows: [alert] } = await posDb.query('SELECT * FROM website_order_alerts WHERE id = $1', [orderAlertId]);
    if (!alert) return;

    // البحث عن الطبيب
    let doctor = null;
    if (alert.customer_phone || alert.customer_code) {
      const { rows } = await posDb.query(
        `SELECT id, name, phone, customer_code FROM customers 
         WHERE (phone = $1 OR extra_phones LIKE '%' || $1 || '%' OR LOWER(customer_code) = LOWER($2)) LIMIT 1`,
        [alert.customer_phone || '', alert.customer_code || '']
      ).catch(() => ({ rows: [] }));
      if (rows.length > 0) doctor = rows[0];
    }
    if (!doctor) return;

    // تجنب التكرار لو تم التوريد مسبقاً
    const orderKey = alert.dentrust_order_id || alert.id;
    const { rows: [alreadyRouted] } = await posDb.query(
      `SELECT id FROM stock_movements WHERE customer_id = $1 AND notes LIKE $2 LIMIT 1`,
      [doctor.id, `%طلب #${orderKey}%`]
    ).catch(() => ({ rows: [] }));
    if (alreadyRouted) {
      console.log(`[Clinic OS] Order #${orderKey} already routed to inventory. Skipping duplicate.`);
      return;
    }

    // تحديد مكان التوريد (المخزن الرئيسي دائماً)
    let { rows: locs } = await posDb.query(
      `SELECT * FROM stock_locations WHERE customer_id = $1 ORDER BY (type = 'Warehouse') DESC, (name ILIKE '%المخزن الرئيسي%') DESC, is_default DESC, id ASC`,
      [doctor.id]
    );
    if (locs.length === 0 || locs[0].type !== 'Warehouse') {
      const warehouseLoc = locs.find(l => l.type === 'Warehouse');
      if (warehouseLoc) {
        locs = [warehouseLoc, ...locs.filter(l => l.id !== warehouseLoc.id)];
      } else {
        const { rows: [newLoc] } = await posDb.query(
          `INSERT INTO stock_locations (customer_id, name, type, is_default) VALUES ($1, 'المخزن الرئيسي', 'Warehouse', true) RETURNING *`,
          [doctor.id]
        );
        locs = [newLoc, ...locs];
      }
    }
    const targetLoc = locs[0];

    // جلب أصناف الطلبية
    let orderItems = [];
    if (alert.dentrust_order_id) {
      try {
        const dtClient = await dentrustDb.connect();
        try {
          const { rows } = await dtClient.query(
            `SELECT oi.product_name, oi.quantity, oi.unit_price, oi.selected_option
             FROM order_items oi WHERE oi.order_id = $1`,
            [alert.dentrust_order_id]
          );
          orderItems = rows;
        } finally { dtClient.release(); }
      } catch (_) {}
    }

    if (orderItems.length === 0) {
      // المحاولة البديلة من sales
      const { rows: sItems } = await posDb.query(
        `SELECT si.product_name, si.quantity, si.unit_price 
         FROM sales s 
         JOIN sale_items si ON si.sale_id = s.id 
         WHERE s.dentrust_order_id::text = $1`,
        [String(alert.dentrust_order_id || '')]
      ).catch(() => ({ rows: [] }));
      orderItems = sItems;
    }

    if (orderItems.length === 0 && fallbackItems && Array.isArray(fallbackItems) && fallbackItems.length > 0) {
      orderItems = fallbackItems.map(i => ({
        product_name: i.product_name || i.name,
        quantity: i.quantity || 1,
        unit_price: i.unit_price || i.price || 0,
        selected_option: i.selected_option || i.selectedOption || null
      }));
    }

    if (orderItems.length === 0) return;

    let totalAdded = 0;
    for (const item of orderItems) {
      const name = (item.product_name || '').trim();
      if (!name) continue;
      const qty = parseInt(item.quantity || 1, 10);
      const price = parseFloat(item.unit_price || 0);

      // البحث عن المنتج في كتالوج منتجات DenTrust لجلب تاريخ الصلاحية تلقائياً
      const { rows: [matchedProd] } = await posDb.query(
        `SELECT id, expiry_date, category, product_name 
         FROM products 
         WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) 
            OR product_name ILIKE $2 
            OR $3 ILIKE '%' || product_name || '%'
         LIMIT 1`,
        [name, `%${name.split('—')[0].trim()}%`, name]
      ).catch(() => ({ rows: [] }));

      const prodId = matchedProd?.id || null;
      let expDate = null;
      if (matchedProd?.expiry_date && /^\d{4}-\d{2}-\d{2}/.test(String(matchedProd.expiry_date))) {
        expDate = String(matchedProd.expiry_date).substring(0, 10);
      }
      let cat = matchedProd?.category || null;
      if (!cat) {
        const low = name.toLowerCase();
        if (low.includes('diamond bur')) cat = 'diamond burs';
        else if (low.includes('carbide bur')) cat = 'Carbide burs';
        else if (low.includes('matrix')) cat = 'matrix band';
        else if (low.includes('bond')) cat = 'bond';
        else if (low.includes('etch')) cat = 'etch';
        else if (low.includes('flowable')) cat = 'flowable composite';
        else if (low.includes('composite')) cat = 'composite';
        else cat = 'General';
      }

      // هل الصنف مسجل من قبل في هذا المخزن؟
      const { rows: [existing] } = await posDb.query(
        'SELECT id, sealed_count FROM clinic_inventory WHERE customer_id = $1 AND location_id = $2 AND LOWER(TRIM(custom_name)) = LOWER(TRIM($3)) LIMIT 1',
        [doctor.id, targetLoc.id, name]
      );

      let invId = null;
      if (existing) {
        invId = existing.id;
        await posDb.query(
          `UPDATE clinic_inventory 
           SET sealed_count = sealed_count + $1, 
               purchase_price = $2, 
               category = COALESCE(NULLIF($6, ''), category),
               expiry_date = COALESCE(clinic_inventory.expiry_date, $3::date),
               product_id = COALESCE(clinic_inventory.product_id, $4),
               last_entry_date = NOW(), 
               updated_at = NOW() 
           WHERE id = $5`,
          [qty, price, expDate, prodId, existing.id, cat]
        );
      } else {
        const { rows: [newInv] } = await posDb.query(
          `INSERT INTO clinic_inventory (customer_id, location_id, product_id, custom_name, category, sealed_count, min_threshold, purchase_price, expiry_date, unit_label, last_entry_date)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, 'علبة', NOW()) RETURNING id`,
          [doctor.id, targetLoc.id, prodId, name, cat, qty, price, expDate]
        );
        invId = newInv.id;
      }

      // تسجيل حركة الاستلام
      await posDb.query(
        `INSERT INTO stock_movements (customer_id, item_id, movement_type, to_location_id, quantity, notes)
         VALUES ($1, $2, 'Entry', $3, $4, $5)`,
        [doctor.id, invId, targetLoc.id, qty, `توريد تلقائي من مشتريات DenTrust (طلب #${alert.dentrust_order_id || alert.id})`]
      );
      totalAdded += qty;
    }

    // إرسال إشعار لحظي خاص وحصري لهذا الطبيب فقط
    await sendPushNotification({
      title: '📦 تم توريد طلبيتك لمخزون عيادتك تلقائياً!',
      body: `دكتور {name}، تم إيداع ${totalAdded} عبوة جديدة مباشرة في ${targetLoc.name} بدون أي مجهود كتابة. بياناتك محدثة وجاهزة للاستخدام ✨`,
      url: 'https://dentrust.site/my-account',
      tag: 'clinic-auto-restock',
      targetType: 'customer',
      targetCustomerId: doctor.id,
      targetPhone: doctor.phone,
      sentBy: 'نظام التوريد التلقائي للعيادة'
    });

    console.log(`[Clinic OS] Successfully auto-routed ${totalAdded} items to doctor ID ${doctor.id} (${targetLoc.name})`);
  } catch (err) {
    console.error('[Clinic AutoRoute Error]:', err.message);
  }
}

// 3.ب التوجيه التلقائي لمبيعات الكاشير المباشرة لمخزن العيادة الرئيسي
async function autoRoutePosSaleToClinicInventory(saleId, customerId, saleItems) {
  try {
    if (!customerId) return;
    await ensureClinicOsTables();
    const { rows: [doctor] } = await posDb.query('SELECT id, name, phone, customer_code FROM customers WHERE id = $1', [customerId]);
    if (!doctor) return;

    // الحصول على المخزن الرئيسي
    let { rows: locs } = await posDb.query(
      `SELECT * FROM stock_locations WHERE customer_id = $1 ORDER BY (type = 'Warehouse') DESC, (name ILIKE '%المخزن الرئيسي%') DESC, is_default DESC, id ASC`,
      [doctor.id]
    );
    if (locs.length === 0 || locs[0].type !== 'Warehouse') {
      const warehouseLoc = locs.find(l => l.type === 'Warehouse');
      if (warehouseLoc) {
        locs = [warehouseLoc, ...locs.filter(l => l.id !== warehouseLoc.id)];
      } else {
        const { rows: [newLoc] } = await posDb.query(
          `INSERT INTO stock_locations (customer_id, name, type, is_default) VALUES ($1, 'المخزن الرئيسي', 'Warehouse', true) RETURNING *`,
          [doctor.id]
        );
        locs = [newLoc, ...locs];
      }
    }
    const targetLoc = locs[0];

    let totalAdded = 0;
    for (const item of (saleItems || [])) {
      const name = (item.product_name || item.name || '').trim();
      if (!name) continue;
      const qty = parseInt(item.quantity || 1, 10);
      const price = parseFloat(item.unit_price || 0);

      const { rows: [matchedProd] } = await posDb.query(
        `SELECT id, expiry_date, category, product_name 
         FROM products 
         WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) 
            OR product_name ILIKE $2 
            OR $3 ILIKE '%' || product_name || '%'
         LIMIT 1`,
        [name, `%${name.split('—')[0].trim()}%`, name]
      ).catch(() => ({ rows: [] }));

      const prodId = matchedProd?.id || null;
      let expDate = null;
      if (matchedProd?.expiry_date && /^\d{4}-\d{2}-\d{2}/.test(String(matchedProd.expiry_date))) {
        expDate = String(matchedProd.expiry_date).substring(0, 10);
      }
      let cat = matchedProd?.category || 'General';

      const { rows: [existing] } = await posDb.query(
        'SELECT id, sealed_count FROM clinic_inventory WHERE customer_id = $1 AND location_id = $2 AND LOWER(TRIM(custom_name)) = LOWER(TRIM($3)) LIMIT 1',
        [doctor.id, targetLoc.id, name]
      );

      let invId = null;
      if (existing) {
        invId = existing.id;
        await posDb.query(
          `UPDATE clinic_inventory 
           SET sealed_count = sealed_count + $1, 
               purchase_price = $2, 
               category = COALESCE(NULLIF($6, ''), category),
               expiry_date = COALESCE(clinic_inventory.expiry_date, $3::date),
               product_id = COALESCE(clinic_inventory.product_id, $4),
               last_entry_date = NOW(), 
               updated_at = NOW() 
           WHERE id = $5`,
          [qty, price, expDate, prodId, existing.id, cat]
        );
      } else {
        const { rows: [newInv] } = await posDb.query(
          `INSERT INTO clinic_inventory (customer_id, location_id, product_id, custom_name, category, sealed_count, min_threshold, purchase_price, expiry_date, unit_label, last_entry_date)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, 'علبة', NOW()) RETURNING id`,
          [doctor.id, targetLoc.id, prodId, name, cat, qty, price, expDate]
        );
        invId = newInv.id;
      }

      await posDb.query(
        `INSERT INTO stock_movements (customer_id, item_id, movement_type, to_location_id, quantity, notes)
         VALUES ($1, $2, 'Entry', $3, $4, $5)`,
        [doctor.id, invId, targetLoc.id, qty, `توريد تلقائي من فاتورة فرع DenTrust #${saleId}`]
      );
      totalAdded += qty;
    }

    await sendPushNotification({
      title: '📦 تم توريد مشترياتك لمخزن عيادتك تلقائياً!',
      body: `دكتور ${doctor.name}، تم إيداع ${totalAdded} عبوة من فاتورة الكاشير #${saleId} مباشرة في ${targetLoc.name} ✨`,
      url: 'https://dentrust.site/my-account',
      tag: 'clinic-auto-restock',
      targetType: 'customer',
      targetCustomerId: doctor.id,
      targetPhone: doctor.phone,
      sentBy: 'كاشير DenTrust'
    }).catch(() => {});
  } catch (err) {
    console.error('[autoRoutePosSaleToClinicInventory Error]:', err.message);
  }
}

    // 4. محرك التنبيهات الذكي المعزول لكل طبيب (Doctor-Targeted Alert Engine)

// أ) فحص نقص الخامات اليومي (أيهما أقرب: مرور 25 يوم أو رصيد الدرج 0 أو 1)
async function checkDoctorClinicStockAlerts() {
  try {
    await ensureClinicOsTables();
    // جلب الأصناف التي وصلت للحد الأدنى أو مر عليها 25 يوماً
    const { rows: lowItems } = await posDb.query(`
      SELECT ci.id, ci.customer_id, ci.location_id, ci.custom_name, ci.sealed_count, ci.min_threshold, ci.unit_label,
             sl.name as loc_name, c.name as doc_name, c.phone as doc_phone
      FROM clinic_inventory ci
      JOIN stock_locations sl ON sl.id = ci.location_id
      JOIN customers c ON c.id = ci.customer_id
      WHERE (ci.sealed_count <= ci.min_threshold OR ci.last_entry_date <= NOW() - INTERVAL '25 days')
      ORDER BY ci.customer_id ASC, ci.sealed_count ASC
    `);

    if (lowItems.length === 0) return;

    // تجميع الأصناف لكل دكتور على حدة (عزل كامل)
    const doctorItemsMap = {};
    for (const it of lowItems) {
      if (!doctorItemsMap[it.customer_id]) {
        doctorItemsMap[it.customer_id] = { doc: it, items: [] };
      }
      doctorItemsMap[it.customer_id].items.push(it);
    }

    for (const custId of Object.keys(doctorItemsMap)) {
      const { doc, items } = doctorItemsMap[custId];
      // فحص هل الصنف متوفر في فرع آخر لنفس الدكتور؟
      const primaryItem = items[0];
      const { rows: altStock } = await posDb.query(
        `SELECT ci.sealed_count, sl.name as other_loc
         FROM clinic_inventory ci
         JOIN stock_locations sl ON sl.id = ci.location_id
         WHERE ci.customer_id = $1 AND ci.location_id != $2 
           AND LOWER(TRIM(ci.custom_name)) = LOWER(TRIM($3)) AND ci.sealed_count > 1 LIMIT 1`,
        [doc.customer_id, primaryItem.location_id, primaryItem.custom_name]
      );

      let notifTitle = '';
      let notifBody = '';

      if (altStock.length > 0) {
        // متوفر في مخزن آخر له: نوجهه للتحويل الداخلي لحفظ أمواله بأمانة تامة
        notifTitle = '🔁 تحويل داخلي لخامات عيادتك';
        notifBody = `دكتور {name}، صنف "${primaryItem.custom_name}" في (${primaryItem.loc_name}) شارف على النفاد (${primaryItem.sealed_count} ${primaryItem.unit_label}). يمكنك تحويل علبة من (${altStock[0].other_loc}) فوراً ⚡`;
      } else {
        // غير متوفر في أي فرع له: زر الطلب الفوري من DenTrust بنفس اليوم
        notifTitle = '⚡ تنبيه نواقص العيادة — اطلب حالاً';
        notifBody = `دكتور {name}، صنف "${primaryItem.custom_name}" وصل للحد الأدنى (${primaryItem.sealed_count} ${primaryItem.unit_label}) في (${primaryItem.loc_name}). اطلب من DenTrust حالاً وتوصلك في نفس اليوم! 🚚`;
      }

      await sendPushNotification({
        title: notifTitle,
        body: notifBody,
        url: 'https://dentrust.site/my-account',
        tag: `clinic-stock-${doc.customer_id}`,
        targetType: 'customer',
        targetCustomerId: doc.customer_id,
        targetPhone: doc.doc_phone,
        sentBy: 'تنبيه النواقص الذكي للعيادة'
      });
    }
  } catch (err) {
    console.error('[Clinic Stock Alerts Error]:', err.message);
  }
}

// ب) فحص تواريخ الصلاحية (قبل 3 شهور وبدون أي ذكر لمرتجعات)
async function checkDoctorClinicExpiryAlerts() {
  try {
    await ensureClinicOsTables();
    const { rows: expiringItems } = await posDb.query(`
      SELECT ci.id, ci.customer_id, ci.custom_name, ci.expiry_date, sl.name as loc_name,
             c.phone as doc_phone
      FROM clinic_inventory ci
      JOIN stock_locations sl ON sl.id = ci.location_id
      JOIN customers c ON c.id = ci.customer_id
      WHERE ci.expiry_date IS NOT NULL 
        AND ci.expiry_date <= CURRENT_DATE + INTERVAL '3 months'
        AND ci.expiry_date >= CURRENT_DATE
        AND ci.sealed_count > 0
      ORDER BY ci.customer_id ASC, ci.expiry_date ASC
    `);

    if (expiringItems.length === 0) return;

    // تجميع لكل طبيب
    const docMap = {};
    for (const it of expiringItems) {
      if (!docMap[it.customer_id]) docMap[it.customer_id] = { doc: it, list: [] };
      docMap[it.customer_id].list.push(it);
    }

    for (const custId of Object.keys(docMap)) {
      const { doc, list } = docMap[custId];
      const first = list[0];
      const countMsg = list.length > 1 ? ` و${list.length - 1} أصناف أخرى` : '';
      await sendPushNotification({
        title: '⏳ تنبيه صلاحية بخامات العيادة',
        body: `دكتور {name}، صنف "${first.custom_name}" في (${first.loc_name})${countMsg} ستنتهي صلاحيته خلال 3 شهور. يُرجى تقديمه في الاستخدام للحالات القادمة (FIFO) أو نقله للفرع الأكبر استهلاكاً 🩺`,
        url: 'https://dentrust.site/my-account',
        tag: `clinic-expiry-${doc.customer_id}`,
        targetType: 'customer',
        targetCustomerId: doc.customer_id,
        targetPhone: doc.doc_phone,
        sentBy: 'تنبيه الصلاحية الدوري للعيادة'
      });
    }
  } catch (err) {
    console.error('[Clinic Expiry Alerts Error]:', err.message);
  }
}

// ج) التقرير الأسبوعي الشامل لمخزون العيادة (الخميس 3:30 عصراً بتوقيت القاهرة)
async function sendDoctorClinicWeeklyDigest() {
  try {
    await ensureClinicOsTables();
    const { rows: docs } = await posDb.query(`
      SELECT DISTINCT c.id, c.name, c.phone
      FROM customers c
      JOIN clinic_inventory ci ON ci.customer_id = c.id
    `);

    for (const d of docs) {
      // إحصائيات الطبيب
      const { rows: [sealed] } = await posDb.query('SELECT COALESCE(SUM(sealed_count), 0) as total FROM clinic_inventory WHERE customer_id = $1', [d.id]);
      const { rows: [tray] } = await posDb.query('SELECT COUNT(*) as total FROM active_work_tray WHERE customer_id = $1 AND status = \'active\'', [d.id]);
      const { rows: expRows } = await posDb.query(
        'SELECT COUNT(*) as total FROM clinic_inventory WHERE customer_id = $1 AND expiry_date IS NOT NULL AND expiry_date <= CURRENT_DATE + INTERVAL \'3 months\' AND expiry_date >= CURRENT_DATE AND sealed_count > 0',
        [d.id]
      );

      const sealedTotal = parseInt(sealed?.total || 0, 10);
      const trayTotal = parseInt(tray?.total || 0, 10);
      const expCount = parseInt(expRows[0]?.total || 0, 10);

      let body = '';
      if (expCount === 0) {
        body = `دكتور {name}، فحصنا مخزونك: لديك ${sealedTotal} علبة مقفولة و ${trayTotal} عبوة قيد الاستخدام على الترابيزة. ✅ كل الصلاحيات لسه بعيدة والدنيا أمان.. أسبوعك هادئ! ✨`;
      } else {
        body = `دكتور {name}، ملخص مخزونك: ${sealedTotal} علبة مقفولة و ${trayTotal} عبوة على الترابيزة. يُرجى مراجعة ${expCount} أصناف تقترب صلاحيتها لاستهلاكها أولاً 🩺`;
      }

      await sendPushNotification({
        title: '🩺 تقرير أسبوعي لمخزون عيادتك',
        body,
        url: 'https://dentrust.site/my-account',
        tag: `clinic-weekly-${d.id}`,
        targetType: 'customer',
        targetCustomerId: d.id,
        targetPhone: d.phone,
        sentBy: 'التقرير الأسبوعي لمخزون العيادة'
      });
    }
  } catch (err) {
    console.error('[Clinic Weekly Digest Error]:', err.message);
  }
}

// 5. مسارات الـ API لنظام العيادات والمخزون (/api/clinic/*)

// أ) الشاشة الرئيسية: جلب الفروع، المخزون المقفول، صينية الشغل، والإحصائيات
app.get([`${BASE}/api/clinic/overview`, '/api/clinic/overview'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'الطبيب غير مسجل أو تعذر التعرف عليه' });

    // التأكد من وجود فرع افتراضي واحد على الأقل
    let { rows: locations } = await posDb.query(`
      SELECT sl.*, psl.name as parent_name, psl.type as parent_type
      FROM stock_locations sl
      LEFT JOIN stock_locations psl ON psl.id = sl.parent_location_id
      WHERE sl.customer_id = $1
      ORDER BY 
        CASE sl.type 
          WHEN 'Warehouse' THEN 1 
          WHEN 'Hub' THEN 2 
          WHEN 'Clinic' THEN 3 
          WHEN 'Clinic_Storage' THEN 4 
          WHEN 'Unit_Office' THEN 5 
          WHEN 'Drawer' THEN 6 
          ELSE 7 
        END ASC, sl.id ASC
    `, [doc.id]);
    if (locations.length === 0) {
      const { rows: [defLoc] } = await posDb.query(
        'INSERT INTO stock_locations (customer_id, name, type, is_default) VALUES ($1, \'عيادتي الرئيسية\', \'Clinic\', true) RETURNING *',
        [doc.id]
      );
      locations = [defLoc];
    }

    // Fast non-blocking background sync (fire-and-forget, never block overview response)
    setImmediate(async () => {
      try {
        await posDb.query(`
          UPDATE clinic_inventory ci
          SET category = COALESCE(NULLIF(p.category, ''), ci.category),
              expiry_date = CASE 
                WHEN ci.expiry_date IS NOT NULL THEN ci.expiry_date
                WHEN p.expiry_date::text ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (p.expiry_date::text)::date 
                ELSE NULL 
              END,
              product_id = COALESCE(ci.product_id, p.id)
          FROM products p
          WHERE ci.customer_id = $1
            AND (
              ci.product_id = p.id
              OR LOWER(TRIM(ci.custom_name)) = LOWER(TRIM(p.product_name))
            )
        `, [doc.id]).catch(() => {});
      } catch (_) {}
    });

    // جلب المخزون المقفول (Backstock)
    const { rows: inventory } = await posDb.query(`
      SELECT ci.*, COALESCE(sl.name, 'المخزن الرئيسي') as location_name, COALESCE(sl.type, 'Warehouse') as location_type,
             p.product_name as matched_product_name, p.sale_price as store_price, p.image_url as store_photos
      FROM clinic_inventory ci
      LEFT JOIN stock_locations sl ON sl.id = ci.location_id
      LEFT JOIN products p ON p.id = ci.product_id
      WHERE ci.customer_id = $1
      ORDER BY ci.sealed_count ASC, ci.id DESC
    `, [doc.id]);

    // جلب صينية الشغل المفتوحة (Active Work Tray)
    const { rows: activeTray } = await posDb.query(`
      SELECT awt.id as tray_id, awt.opened_at, awt.status,
             COALESCE(awt.remaining_percentage, 100) as remaining_percentage,
             awt.last_checked_at,
             ROUND(EXTRACT(EPOCH FROM (NOW() - awt.opened_at)) / 86400) as days_opened,
             ci.id as inventory_id, ci.custom_name, ci.category, ci.unit_label, ci.sealed_count,
             sl.id as location_id, sl.name as location_name
      FROM active_work_tray awt
      JOIN clinic_inventory ci ON ci.id = awt.inventory_id
      JOIN stock_locations sl ON sl.id = awt.location_id
      WHERE awt.customer_id = $1 AND awt.status = 'active'
      ORDER BY awt.opened_at DESC
    `, [doc.id]);

    // الإحصائيات الذكية
    let totalSealed = 0;
    let lowStockCount = 0;
    let expiringCount = 0;
    const now = new Date();
    const threeMonthsAhead = new Date();
    threeMonthsAhead.setMonth(now.getMonth() + 3);

    inventory.forEach(item => {
      totalSealed += parseInt(item.sealed_count || 0, 10);
      if (item.sealed_count <= item.min_threshold) lowStockCount++;
      if (item.expiry_date) {
        const exp = new Date(item.expiry_date);
        if (exp <= threeMonthsAhead && exp >= now && item.sealed_count > 0) expiringCount++;
      }
    });

    res.json({
      ok: true,
      doctor: { id: doc.id, name: doc.name, phone: doc.phone, code: doc.customer_code },
      locations,
      inventory,
      activeTray,
      stats: {
        totalSealed,
        activeTrayCount: activeTray.length,
        lowStockCount,
        expiringCount
      }
    });
  } catch (err) {
    console.error('[Clinic Overview Error]:', err.message);
    res.status(500).json({ error: 'حدث خطأ أثناء تحميل بيانات المخزون', detail: err.message });
  }
});

// ب) إدارة الفروع والمخازن (Locations CRUD)
app.get([`${BASE}/api/clinic/locations`, '/api/clinic/locations'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const { rows } = await posDb.query(`
      SELECT sl.*, psl.name as parent_name, psl.type as parent_type
      FROM stock_locations sl
      LEFT JOIN stock_locations psl ON psl.id = sl.parent_location_id
      WHERE sl.customer_id = $1
      ORDER BY 
        CASE sl.type 
          WHEN 'Warehouse' THEN 1 
          WHEN 'Hub' THEN 2 
          WHEN 'Clinic' THEN 3 
          WHEN 'Clinic_Storage' THEN 4 
          WHEN 'Unit_Office' THEN 5 
          WHEN 'Drawer' THEN 6 
          ELSE 7 
        END ASC, sl.id ASC
    `, [doc.id]);
    res.json({ ok: true, locations: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post([`${BASE}/api/clinic/locations`, '/api/clinic/locations'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const { name, type, parent_location_id } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'اسم الفرع أو المخزن مطلوب' });

    const validTypes = ['Warehouse', 'Hub', 'Clinic', 'Clinic_Storage', 'Unit_Office', 'Drawer'];
    const locType = validTypes.includes(type) ? type : 'Clinic';

    const { rows: [newLoc] } = await posDb.query(
      `INSERT INTO stock_locations (customer_id, name, type, parent_location_id)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [doc.id, name.trim(), locType, parent_location_id || null]
    );
    res.json({ ok: true, location: newLoc });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete([`${BASE}/api/clinic/locations/:id`, '/api/clinic/locations/:id'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const locId = parseInt(req.params.id, 10);

    // التحقق من عدم حذف الفرع إذا كان هو الوحيد
    const { rows: allLocs } = await posDb.query('SELECT id FROM stock_locations WHERE customer_id = $1', [doc.id]);
    if (allLocs.length <= 1) return res.status(400).json({ error: 'لا يمكن حذف الفرع الوحيد المتبقي للعيادة' });

    await posDb.query('DELETE FROM stock_locations WHERE id = $1 AND customer_id = $2', [locId, doc.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ج) جلب كافة أقسام الكتالوج المعتمدة من المتجر
app.get([`${BASE}/api/clinic/categories`, '/api/clinic/categories'], async (req, res) => {
  try {
    const { rows } = await posDb.query(`
      SELECT category, COUNT(*) as count 
      FROM products 
      WHERE category IS NOT NULL AND category != ''
      GROUP BY category 
      ORDER BY count DESC, category ASC
    `);
    res.json({ ok: true, categories: rows.map(r => r.category) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// د) إضافة صنف جديد (1-Mandatory Field Only)
app.post([`${BASE}/api/clinic/items`, '/api/clinic/items'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });

    const b = req.body || {};
    const customName = (b.custom_name || b.name || '').trim();
    if (!customName) return res.status(400).json({ error: 'اسم الصنف أو المادة مطلوب (حقل إجباري)' });

    let locId = b.location_id ? parseInt(b.location_id, 10) : null;
    if (!locId) {
      const { rows: [defLoc] } = await posDb.query('SELECT id FROM stock_locations WHERE customer_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1', [doc.id]);
      locId = defLoc ? defLoc.id : null;
    }
    if (!locId) return res.status(400).json({ error: 'لم يتم العثور على فرع أو مخزن للتسجيل' });

    const sealedCount = Math.max(0, parseInt(b.sealed_count || 1, 10));
    const minThreshold = Math.max(0, parseInt(b.min_threshold || 1, 10));
    const purchasePrice = parseFloat(b.purchase_price || 0);
    let category = b.category || null;
    const unitLabel = (b.unit_label || 'علبة').trim();
    const expiryDate = b.expiry_date || null;
    const isExternal = b.is_external !== false;

    // بحث تلقائي في كتالوج منتجات DenTrust للربط ومزامنة تاريخ الصلاحية والتصنيف تلقائياً
    let productId = b.product_id || null;
    let autoExpDate = expiryDate;
    const { rows: [matchProd] } = await posDb.query(
      `SELECT id, expiry_date, category, product_name 
       FROM products 
       WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) 
          OR product_name ILIKE $2 
          OR $3 ILIKE '%' || product_name || '%'
       LIMIT 1`,
      [customName, `%${customName.split('—')[0].trim()}%`, customName]
    ).catch(() => ({ rows: [] }));

    if (matchProd) {
      if (!productId) productId = matchProd.id;
      if (!category && matchProd.category) category = matchProd.category;
      if (!autoExpDate && matchProd.expiry_date && /^\d{4}-\d{2}-\d{2}/.test(String(matchProd.expiry_date))) {
        autoExpDate = String(matchProd.expiry_date).substring(0, 10);
      }
    }
    if (!category) {
      const low = customName.toLowerCase();
      if (low.includes('diamond bur')) category = 'diamond burs';
      else if (low.includes('carbide bur')) category = 'Carbide burs';
      else if (low.includes('matrix')) category = 'matrix band';
      else if (low.includes('bond')) category = 'bond';
      else if (low.includes('etch')) category = 'etch';
      else if (low.includes('flowable')) category = 'flowable composite';
      else if (low.includes('composite')) category = 'composite';
      else category = 'General';
    }

    const { rows: [item] } = await posDb.query(
      `INSERT INTO clinic_inventory 
        (customer_id, location_id, product_id, custom_name, category, sealed_count, min_threshold, purchase_price, expiry_date, unit_label, is_external, last_entry_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
       RETURNING *`,
      [doc.id, locId, productId, customName, category, sealedCount, minThreshold, purchasePrice, autoExpDate, unitLabel, isExternal]
    );

    await posDb.query(
      `INSERT INTO stock_movements (customer_id, item_id, movement_type, to_location_id, quantity, notes)
       VALUES ($1, $2, 'Entry', $3, $4, 'تسجيل صنف جديد بالمخزون')`,
      [doc.id, item.id, locId, sealedCount]
    );

    res.json({ ok: true, item });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// د) تعديل صنف
app.put([`${BASE}/api/clinic/items/:id`, '/api/clinic/items/:id'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const itemId = parseInt(req.params.id, 10);
    const b = req.body || {};

    const hasExp = b.expiry_date !== undefined;
    const expVal = (b.expiry_date && String(b.expiry_date).trim()) ? String(b.expiry_date).trim().substring(0, 10) : null;
    const expiryAlertMonths = b.expiry_alert_months != null ? parseInt(b.expiry_alert_months, 10) : null;
    const locationId = b.location_id != null ? parseInt(b.location_id, 10) : null;

    const { rows: [updated] } = await posDb.query(
      `UPDATE clinic_inventory SET
         custom_name = COALESCE($1, custom_name),
         category = COALESCE($2, category),
         sealed_count = COALESCE($3, sealed_count),
         min_threshold = COALESCE($4, min_threshold),
         purchase_price = COALESCE($5, purchase_price),
         expiry_date = CASE WHEN $6::boolean THEN $7::date ELSE expiry_date END,
         unit_label = COALESCE($8, unit_label),
         expiry_alert_months = COALESCE($9, expiry_alert_months),
         location_id = COALESCE($10, location_id),
         updated_at = NOW()
       WHERE id = $11 AND customer_id = $12
       RETURNING *`,
      [b.custom_name || null,
       b.category || null,
       b.sealed_count != null ? parseInt(b.sealed_count, 10) : null,
       b.min_threshold != null ? parseInt(b.min_threshold, 10) : null,
       b.purchase_price != null ? parseFloat(b.purchase_price) : null,
       hasExp, expVal,
       b.unit_label || null,
       expiryAlertMonths,
       locationId,
       itemId, doc.id]
    );

    if (!updated) return res.status(404).json({ error: 'الصنف غير موجود' });
    res.json({ ok: true, item: updated });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// هـ) حذف صنف
app.delete([`${BASE}/api/clinic/items/:id`, '/api/clinic/items/:id'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const itemId = parseInt(req.params.id, 10);

    await posDb.query('DELETE FROM active_work_tray WHERE inventory_id = $1 AND customer_id = $2', [itemId, doc.id]).catch(() => {});
    await posDb.query('DELETE FROM clinic_inventory WHERE id = $1 AND customer_id = $2', [itemId, doc.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// و) فتح عبوة من المخزون المقفول ونقلها لصينية الشغل (Open Unit Action)
app.post([`${BASE}/api/clinic/items/:id/open-unit`, '/api/clinic/items/:id/open-unit'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const itemId = parseInt(req.params.id, 10);

    const { rows: [item] } = await posDb.query(
      'SELECT * FROM clinic_inventory WHERE id = $1 AND customer_id = $2',
      [itemId, doc.id]
    );
    if (!item) return res.status(404).json({ error: 'الصنف غير موجود' });
    if (item.sealed_count <= 0) return res.status(400).json({ error: 'لا يوجد رصيد مقفول لفتحه في هذا المخزن' });

    // خصم 1 من المقفول
    const { rows: [updatedItem] } = await posDb.query(
      'UPDATE clinic_inventory SET sealed_count = sealed_count - 1, updated_at = NOW() WHERE id = $1 RETURNING *',
      [item.id]
    );

    // تحديد مكان الكرسي المستلم
    const targetLocId = req.body?.target_location_id ? parseInt(req.body.target_location_id, 10) : item.location_id;
    // إضافة لصينية الشغل المفتوحة
    const { rows: [trayRecord] } = await posDb.query(
      'INSERT INTO active_work_tray (customer_id, inventory_id, location_id, remaining_percentage, status) VALUES ($1, $2, $3, 100, \'active\') RETURNING *',
      [doc.id, item.id, targetLocId]
    );

    // تسجيل في حركة المخزون
    await posDb.query(
      `INSERT INTO stock_movements (customer_id, item_id, movement_type, from_location_id, quantity, notes)
       VALUES ($1, $2, 'Open_Unit', $3, 1, 'فتح عبوة ونقلها لصينية الشغل بالعيادة')`,
      [doc.id, item.id, item.location_id]
    );

    // فحص ما إذا وصل الرصيد للحد الأدنى لإطلاق تنبيه فوري للطبيب
    if (updatedItem.sealed_count <= updatedItem.min_threshold) {
      sendPushNotification({
        title: '⚡ تنبيه نقص فوري بالعيادة',
        body: `دكتور {name}، تم فتح عبوة من "${item.custom_name}". الرصيد المتبقي بالدرج المقفول أصبح (${updatedItem.sealed_count} ${item.unit_label}). اطلب من DenTrust وتوصلك في نفس اليوم! 🚚`,
        url: 'https://dentrust.site/my-account',
        tag: `low-stock-${item.id}`,
        targetType: 'customer',
        targetCustomerId: doc.id,
        targetPhone: doc.phone,
        sentBy: 'نظام فتح الخامات بالعيادة'
      }).catch(() => {});
    }

    res.json({ ok: true, item: updatedItem, tray: trayRecord });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// تحديث نسبة استهلاك العبوة المفتوحة في صينية الشغل (Update Remaining Percentage)
app.patch([`${BASE}/api/clinic/tray/:id/percentage`, '/api/clinic/tray/:id/percentage'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const trayId = parseInt(req.params.id, 10);
    const percentage = Math.max(0, Math.min(100, parseInt(req.body.percentage ?? 100, 10)));

    const { rows: [tray] } = await posDb.query(
      'SELECT * FROM active_work_tray WHERE id = $1 AND customer_id = $2',
      [trayId, doc.id]
    );
    if (!tray) return res.status(404).json({ error: 'العبوة غير موجودة في صينية الشغل' });

    if (percentage === 0) {
      await posDb.query(
        'UPDATE active_work_tray SET remaining_percentage = 0, status = \'finished\', finished_at = NOW(), last_checked_at = NOW() WHERE id = $1',
        [trayId]
      );
      await posDb.query(
        `INSERT INTO stock_movements (customer_id, item_id, movement_type, quantity, notes)
         VALUES ($1, $2, 'Dispose_Unit', 1, 'انتهاء العبوة ورميها من صينية الشغل (استهلاك 100%)')`,
        [doc.id, tray.inventory_id]
      );
    } else {
      await posDb.query(
        'UPDATE active_work_tray SET remaining_percentage = $1, last_checked_at = NOW() WHERE id = $2',
        [percentage, trayId]
      );
    }

    res.json({ ok: true, tray_id: trayId, remaining_percentage: percentage });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ز) إنهاء عبوة مفتوحة من صينية الشغل (Dispose / Finish Unit Action)
app.post([`${BASE}/api/clinic/tray/:id/dispose`, '/api/clinic/tray/:id/dispose'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });
    const trayId = parseInt(req.params.id, 10);

    const { rows: [tray] } = await posDb.query(
      'SELECT * FROM active_work_tray WHERE id = $1 AND customer_id = $2',
      [trayId, doc.id]
    );
    if (!tray) return res.status(404).json({ error: 'العبوة غير موجودة في صينية الشغل' });

    await posDb.query(
      'UPDATE active_work_tray SET status = \'finished\', finished_at = NOW() WHERE id = $1',
      [trayId]
    );

    await posDb.query(
      `INSERT INTO stock_movements (customer_id, item_id, movement_type, quantity, notes)
       VALUES ($1, $2, 'Dispose_Unit', 1, 'انتهاء العبوة ورميها من صينية الشغل')`,
      [doc.id, tray.inventory_id]
    );

    res.json({ ok: true, message: 'تم استهلاك العبوة وتسجيل مدة الاستخدام بنجاح ✓' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ح) تحويل خامات بين الفروع أو المخازن الداخلية (Internal Transfer)
app.post([`${BASE}/api/clinic/transfer`, '/api/clinic/transfer'], async (req, res) => {
  try {
    await ensureClinicOsTables();
    const doc = await resolveClinicCustomer(req);
    if (!doc) return res.status(401).json({ error: 'غير مصرح' });

    const { item_id, from_location_id, to_location_id, quantity } = req.body || {};
    const qty = Math.max(1, parseInt(quantity || 1, 10));

    const { rows: [sourceItem] } = await posDb.query(
      'SELECT * FROM clinic_inventory WHERE id = $1 AND customer_id = $2 AND location_id = $3',
      [item_id, doc.id, from_location_id]
    );
    if (!sourceItem || sourceItem.sealed_count < qty) {
      return res.status(400).json({ error: 'الرصيد المتاح للتحويل في المخزن المصدر غير كافٍ' });
    }

    // خصم من المخزن المصدر
    await posDb.query(
      'UPDATE clinic_inventory SET sealed_count = sealed_count - $1, updated_at = NOW() WHERE id = $2',
      [qty, sourceItem.id]
    );

    // إضافة أو تحديث في المخزن المستهدف
    const { rows: [targetItem] } = await posDb.query(
      'SELECT id FROM clinic_inventory WHERE customer_id = $1 AND location_id = $2 AND LOWER(TRIM(custom_name)) = LOWER(TRIM($3))',
      [doc.id, to_location_id, sourceItem.custom_name]
    );

    let targetInvId = null;
    if (targetItem) {
      targetInvId = targetItem.id;
      await posDb.query(
        'UPDATE clinic_inventory SET sealed_count = sealed_count + $1, updated_at = NOW() WHERE id = $2',
        [qty, targetItem.id]
      );
    } else {
      const { rows: [newInv] } = await posDb.query(
        `INSERT INTO clinic_inventory 
          (customer_id, location_id, product_id, custom_name, category, sealed_count, min_threshold, purchase_price, expiry_date, unit_label, last_entry_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW()) RETURNING id`,
        [doc.id, to_location_id, sourceItem.product_id, sourceItem.custom_name, sourceItem.category, qty, sourceItem.min_threshold, sourceItem.purchase_price, sourceItem.expiry_date, sourceItem.unit_label]
      );
      targetInvId = newInv.id;
    }

    // تسجيل حركة التحويل
    await posDb.query(
      `INSERT INTO stock_movements (customer_id, item_id, movement_type, from_location_id, to_location_id, quantity, notes)
       VALUES ($1, $2, 'Transfer', $3, $4, $5, 'تحويل داخلي بين الفروع')`,
      [doc.id, sourceItem.id, from_location_id, to_location_id, qty]
    );

    res.json({ ok: true, message: 'تم التحويل الداخلي بين الفروع بنجاح ✓' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ط) البحث السريع في كتالوج متجر DenTrust (Auto-match & Upsell Card)
app.get([`${BASE}/api/clinic/search-catalog`, '/api/clinic/search-catalog'], async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ ok: true, products: [] });
    const { rows } = await posDb.query(
      `SELECT id, product_name as name, sale_price as price, image_url, quantity as stock_quantity, category 
       FROM products 
       WHERE product_name ILIKE $1 OR barcode = $2 
       ORDER BY product_name ASC LIMIT 8`,
      [`%${q}%`, q]
    );
    res.json({ ok: true, products: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════════════════
// 🏢 WAREHOUSE & PRODUCT MOVEMENT AUDIT LOG & TOP-SELLING ANALYTICS
// ══════════════════════════════════════════════════════════════════════════════

// Helper: Log product movement safely
async function logProductMovement({
  productId = null,
  productName = '',
  movementType = 'adjustment', // 'sale', 'return', 'transfer_to_store', 'warehouse_in', 'damage', 'adjustment'
  referenceId = null,
  referenceTitle = '',
  selectedOption = null,
  quantityChange = 0,
  quantityBefore = 0,
  quantityAfter = 0,
  unitPrice = 0,
  unitCost = 0,
  userName = 'النظام',
  notes = ''
}, client = posDb) {
  try {
    const prodId = productId ? parseInt(productId, 10) || null : null;
    const refId = referenceId ? parseInt(referenceId, 10) || null : null;
    const qChange = parseInt(quantityChange || 0, 10) || 0;
    const qBefore = parseInt(quantityBefore || 0, 10) || 0;
    const qAfter = parseInt(quantityAfter || 0, 10) || 0;
    const uPrice = parseFloat(unitPrice || 0) || 0;
    const uCost = parseFloat(unitCost || 0) || 0;

    await client.query(
      `INSERT INTO product_movement_logs (
        product_id, product_name, movement_type, reference_id, reference_title,
        selected_option, quantity_change, quantity_before, quantity_after,
        unit_price, unit_cost, user_name, notes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        prodId,
        productName || 'صنف',
        movementType || 'adjustment',
        refId,
        referenceTitle || '',
        selectedOption || null,
        qChange,
        qBefore,
        qAfter,
        uPrice,
        uCost,
        userName || 'النظام',
        notes || ''
      ]
    );
  } catch (err) {
    console.error('Movement log error:', err.message);
  }
}

// ── Warehouse APIs ────────────────────────────────────────────────────────────

// GET /api/warehouse/products — list all warehouse items and shop products
app.get(`${BASE}/api/warehouse/products`, async (req, res) => {
  try {
    // Fetch warehouse items
    const { rows: items } = await posDb.query(`
      SELECT w.*, 
        p.quantity AS shop_quantity,
        p.sale_price AS shop_sale_price,
        p.min_stock AS shop_min_stock
      FROM warehouse_items w
      LEFT JOIN products p ON p.id = w.product_id
      ORDER BY w.id DESC
    `).catch(async () => {
      const { rows } = await posDb.query('SELECT * FROM warehouse_items ORDER BY id DESC');
      return { rows };
    });

    // Fetch batches for each warehouse item
    const { rows: batches } = await posDb.query(`
      SELECT * FROM warehouse_batches WHERE quantity > 0 ORDER BY id ASC
    `).catch(() => ({ rows: [] }));

    const batchMap = {};
    (batches || []).forEach(b => {
      if (!batchMap[b.warehouse_item_id]) batchMap[b.warehouse_item_id] = [];
      batchMap[b.warehouse_item_id].push(b);
    });

    items.forEach(it => {
      it.batches = batchMap[it.id] || [];
      if (it.batches.length > 0) {
        // Calculate exact total quantity from batches
        it.quantity = it.batches.reduce((sum, b) => sum + (parseInt(b.quantity || 0, 10)), 0);
        
        // Calculate latest cost price from batches
        const latestBatchWithCost = [...it.batches].reverse().find(b => parseFloat(b.cost_price || 0) > 0);
        if (latestBatchWithCost) it.cost_price = parseFloat(latestBatchWithCost.cost_price);

        // Calculate aggregated checkbox_values across batches while preserving min_stock & prices
        const mergedCbv = mergeWhBatchCbv(it.batches, it.checkbox_values);
        if (mergedCbv) it.checkbox_values = mergedCbv;
      }
    });

    // Fetch shop products
    const { rows: shop_products } = await posDb.query(
      `SELECT * FROM products ORDER BY product_name`
    ).catch(async () => {
      const { rows } = await posDb.query(`SELECT id, product_name, barcode, category, sale_price, purchase_price, quantity, variants, checkbox_values FROM products ORDER BY product_name`);
      return { rows };
    });

    res.json({ items: items || [], shop_products: shop_products || [] });
  } catch (err) {
    console.error('Get warehouse products error:', err.message);
    res.json({ items: [], shop_products: [], error: err.message });
  }
});

// GET /api/products/:pid/cost-batches — get cost & expiry batches for a store product
app.get(`${BASE}/api/products/:pid/cost-batches`, async (req, res, next) => {
  const pid = parseInt(req.params.pid, 10);
  if (isNaN(pid)) return next();
  try {
    await posDb.query(`CREATE TABLE IF NOT EXISTS product_cost_batches (
      id SERIAL PRIMARY KEY, product_id INTEGER NOT NULL, selected_option TEXT, quantity INTEGER NOT NULL DEFAULT 0,
      remaining_quantity INTEGER NOT NULL DEFAULT 0, cost_price NUMERIC DEFAULT 0, expiry_date TEXT,
      source TEXT DEFAULT 'warehouse_transfer', reference_id INTEGER, created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
    await posDb.query(`ALTER TABLE product_cost_batches ADD COLUMN IF NOT EXISTS selected_option TEXT`).catch(() => {});

    // Fetch product's current stock and checkbox_values
    const { rows: [prod] } = await posDb.query('SELECT quantity, purchase_price, expiry_date, checkbox_values FROM products WHERE id=$1', [pid]).catch(() => ({ rows: [] }));
    const currentTotalQty = parseInt(prod?.quantity || 0, 10);

    // If current total stock in shop is 0, auto-zero out all remaining batches
    if (currentTotalQty <= 0) {
      await posDb.query('UPDATE product_cost_batches SET remaining_quantity = 0 WHERE product_id = $1', [pid]).catch(() => {});
      return res.json({ batches: [] });
    }

    // If product has checkbox_values, zero out batches for variants that currently have 0 stock
    if (prod?.checkbox_values) {
      try {
        const cbv = typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : prod.checkbox_values;
        for (const [key, val] of Object.entries(cbv)) {
          const vStock = (typeof val === 'object' && val !== null && val.stock != null) ? parseInt(val.stock, 10) : (typeof val === 'number' ? val : 0);
          if (vStock <= 0) {
            const shortKey = key.includes('::') ? key.split('::').pop() : key;
            await posDb.query(
              `UPDATE product_cost_batches SET remaining_quantity = 0 WHERE product_id = $1 AND (selected_option = $2 OR selected_option = $3)`,
              [pid, key, shortKey]
            ).catch(() => {});
          }
        }
      } catch (_) {}
    }

    let { rows } = await posDb.query(
      `SELECT * FROM product_cost_batches WHERE product_id = $1 AND remaining_quantity > 0 ORDER BY id ASC`,
      [pid]
    ).catch(() => ({ rows: [] }));

    // If no batches exist yet, but shop product has existing stock, show initial active batch
    if ((!rows || rows.length === 0) && currentTotalQty > 0) {
      rows = [{
        id: 0,
        product_id: pid,
        selected_option: null,
        quantity: currentTotalQty,
        remaining_quantity: currentTotalQty,
        cost_price: parseFloat(prod?.purchase_price || 0),
        expiry_date: prod?.expiry_date || null,
        source: 'initial_stock'
      }];
    }

    res.json({ batches: rows || [] });
  } catch (err) {
    res.json({ batches: [] });
  }
});

// DELETE /api/products/:pid/cost-batches/:bid — remove or return batch to warehouse
app.delete(`${BASE}/api/products/:pid/cost-batches/:bid`, async (req, res) => {
  const pid = parseInt(req.params.pid, 10);
  const bid = parseInt(req.params.bid, 10);
  const returnToWh = req.query.return_to_wh === 'true';

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [batch] } = await client.query('SELECT * FROM product_cost_batches WHERE id=$1 AND product_id=$2', [bid, pid]);
    if (!batch) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الشحنة غير موجودة' });
    }

    const remQty = parseInt(batch.remaining_quantity || 0, 10);

    // 1. Deduct from store product
    const { rows: [prod] } = await client.query('SELECT * FROM products WHERE id=$1', [pid]);
    if (prod) {
      if (batch.selected_option) {
        let scbv = prod.checkbox_values ? (typeof prod.checkbox_values === 'string' ? JSON.parse(prod.checkbox_values) : { ...prod.checkbox_values }) : {};
        const { newCbv } = updateCbvStock(scbv, batch.selected_option, -remQty);
        const totalCb = sumCbvStock(newCbv);
        await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalCb, JSON.stringify(newCbv), pid]);
      } else {
        await client.query('UPDATE products SET quantity = GREATEST(0, quantity - $1) WHERE id=$2', [remQty, pid]);
      }
    }

    // 2. Return to warehouse if requested
    if (returnToWh && remQty > 0) {
      const { rows: [whItem] } = await client.query('SELECT * FROM warehouse_items WHERE product_id=$1 LIMIT 1', [pid]);
      if (whItem) {
        if (batch.selected_option && whItem.checkbox_values) {
          let wcbv = typeof whItem.checkbox_values === 'string' ? JSON.parse(whItem.checkbox_values) : { ...whItem.checkbox_values };
          const { newCbv } = updateCbvStock(wcbv, batch.selected_option, remQty);
          const totalCb = sumCbvStock(newCbv);
          await client.query('UPDATE warehouse_items SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalCb, JSON.stringify(newCbv), whItem.id]);
        } else {
          await client.query('UPDATE warehouse_items SET quantity = quantity + $1 WHERE id=$2', [remQty, whItem.id]);
        }

        // Restore into warehouse_batches with preserved variant/size
        let batchCbv = null;
        if (batch.selected_option) {
          let scbv = {};
          const { newCbv } = updateCbvStock(scbv, batch.selected_option, remQty);
          batchCbv = JSON.stringify(newCbv);
        }
        await client.query(
          `INSERT INTO warehouse_batches (warehouse_item_id, product_id, batch_number, quantity, cost_price, expiry_date, notes, checkbox_values)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [whItem.id, pid, `إرجاع من المحل #${Date.now().toString().slice(-4)}`, remQty, batch.cost_price, batch.expiry_date, 'إرجاع شحنة ملغاة من المحل', batchCbv]
        ).catch(() => {});
      }
    }

    // 3. Delete from product_cost_batches
    await client.query('DELETE FROM product_cost_batches WHERE id=$1', [bid]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'خطأ أثناء حذف الشحنة: ' + err.message });
  } finally {
    client.release();
  }
});

// POST /api/warehouse/products — add new warehouse item or add a new batch
app.post(`${BASE}/api/warehouse/products`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
  try {
    const { product_id, product_name, barcode, category, cost_price, sale_price, quantity, min_stock, wholesale_min_qty, wholesale_price, variants_json, checkbox_values_json, notes, description, expiry_date, batch_number } = req.body;
    if (!product_name || !product_name.trim()) {
      return res.status(400).json({ error: 'اسم الصنف مطلوب' });
    }
    const qty = parseInt(quantity || 0, 10);
    const cost = parseFloat(cost_price || 0);
    const price = parseFloat(sale_price || 0);
    let minStock = Math.max(0, parseInt(min_stock || 0, 10));
    let wMinQty = Math.max(0, parseInt(wholesale_min_qty || 0, 10) || 0);
    let wPrice = (wholesale_price !== undefined && wholesale_price !== null && wholesale_price !== '' && !isNaN(parseFloat(wholesale_price)) && parseFloat(wholesale_price) > 0)
      ? parseFloat(wholesale_price)
      : null;

    let finalDesc = description || '';
    let finalCategory = category || 'عام';
    let finalBarcode = barcode || '';
    let finalCbv = checkbox_values_json ? (typeof checkbox_values_json === 'string' ? checkbox_values_json : JSON.stringify(checkbox_values_json)) : null;
    let finalVars = variants_json ? (typeof variants_json === 'string' ? variants_json : JSON.stringify(variants_json)) : null;

    // If linked to a shop product, sync metadata (and inherit min_stock & wholesale if not provided)
    if (product_id) {
      try {
        const { rows: [p] } = await posDb.query('SELECT * FROM products WHERE id=$1', [product_id]);
        if (p) {
          if (!finalVars && p.variants) finalVars = typeof p.variants === 'string' ? p.variants : JSON.stringify(p.variants);
          if (!finalCbv && p.checkbox_values) finalCbv = typeof p.checkbox_values === 'string' ? p.checkbox_values : JSON.stringify(p.checkbox_values);
          if (!finalDesc) finalDesc = p.description || p.details || '';
          if (!finalCategory || finalCategory === 'عام') finalCategory = p.category || 'عام';
          if (!finalBarcode) finalBarcode = p.barcode || '';
          if (minStock === 0 && parseInt(p.min_stock || 0, 10) > 0) minStock = parseInt(p.min_stock, 10);
          if (wMinQty === 0 && parseInt(p.wholesale_min_qty || 0, 10) > 0) wMinQty = parseInt(p.wholesale_min_qty, 10);
          if (wPrice === null && p.wholesale_price != null && parseFloat(p.wholesale_price) > 0) wPrice = parseFloat(p.wholesale_price);
          if (finalCbv && p.checkbox_values) {
            const pMeta = extractCbvMetaMap(p.checkbox_values);
            const enriched = applyMetaToCbv(finalCbv, pMeta, false);
            if (enriched) finalCbv = JSON.stringify(enriched);
          }
        }
      } catch (_) {}
    }

    // Check if item already exists in warehouse
    let item = null;
    let existingItem = null;
    if (product_id) {
      const { rows: [ex] } = await posDb.query('SELECT * FROM warehouse_items WHERE product_id = $1 LIMIT 1', [product_id]).catch(() => ({ rows: [] }));
      existingItem = ex || null;
    }
    if (!existingItem) {
      const { rows: [exByName] } = await posDb.query('SELECT * FROM warehouse_items WHERE LOWER(product_name) = LOWER($1) LIMIT 1', [product_name.trim()]).catch(() => ({ rows: [] }));
      existingItem = exByName || null;
    }

    if (existingItem) {
      // Preserve existing min_stock & wholesale metadata across batches if adding a new batch
      let mergedItemCbv = finalCbv;
      if (existingItem.checkbox_values) {
        const oldMeta = extractCbvMetaMap(existingItem.checkbox_values);
        if (mergedItemCbv) {
          const enriched = applyMetaToCbv(mergedItemCbv, oldMeta, false);
          if (enriched) mergedItemCbv = JSON.stringify(enriched);
        }
      }
      const effMinStock = minStock > 0 ? minStock : Math.max(0, parseInt(existingItem.min_stock || 0, 10));
      const effWMinQty = wMinQty > 0 ? wMinQty : Math.max(0, parseInt(existingItem.wholesale_min_qty || 0, 10));
      const effWPrice = wPrice !== null ? wPrice : (existingItem.wholesale_price != null && parseFloat(existingItem.wholesale_price) > 0 ? parseFloat(existingItem.wholesale_price) : null);
      // Add quantity to existing item and update cost & metadata
      const { rows: [upd] } = await posDb.query(
        `UPDATE warehouse_items 
         SET quantity = quantity + $1, cost_price = $2, sale_price = CASE WHEN $3 > 0 THEN $3 ELSE sale_price END, 
             checkbox_values = COALESCE($4, checkbox_values), variants = COALESCE($5, variants),
             description = CASE WHEN $6 != '' THEN $6 ELSE description END,
             expiry_date = CASE WHEN $7 != '' THEN $7 ELSE expiry_date END,
             category = CASE WHEN $8 != '' AND $8 != 'عام' THEN $8 ELSE category END,
             barcode = CASE WHEN $9 != '' THEN $9 ELSE barcode END,
             notes = COALESCE($10, notes), min_stock = $11,
             wholesale_min_qty = $12, wholesale_price = $13, updated_at = NOW()
         WHERE id = $14 RETURNING *`,
        [qty, cost, price, mergedItemCbv, finalVars, finalDesc, expiry_date || '', finalCategory, finalBarcode, notes || '', effMinStock, effWMinQty, effWPrice, existingItem.id]
      );
      item = upd;
    } else {
      const { rows: [ins] } = await posDb.query(
        `INSERT INTO warehouse_items (product_id, product_name, barcode, category, cost_price, sale_price, quantity, variants, checkbox_values, description, expiry_date, notes, min_stock, wholesale_min_qty, wholesale_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [product_id || null, product_name.trim(), finalBarcode, finalCategory, cost, price, qty, finalVars, finalCbv, finalDesc, expiry_date || '', notes || '', minStock, wMinQty, wPrice]
      );
      item = ins;
    }

    // Insert batch record in warehouse_batches (with variant breakdown if any)
    await posDb.query(
      `INSERT INTO warehouse_batches (warehouse_item_id, product_id, batch_number, quantity, cost_price, expiry_date, notes, checkbox_values)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [item.id, product_id || null, batch_number || `شحنة #${Date.now().toString().slice(-6)}`, qty, cost, expiry_date || null, notes || 'توريد مستودع', finalCbv]
    ).catch(() => {});

    // Log movement
    try {
      await logProductMovement({
        productId: product_id || null,
        productName: item.product_name,
        movementType: 'warehouse_in',
        referenceTitle: `إدخال مستودع #${item.id}`,
        quantityChange: qty,
        quantityBefore: existingItem ? parseInt(existingItem.quantity || 0) : 0,
        quantityAfter: (existingItem ? parseInt(existingItem.quantity || 0) : 0) + qty,
        unitPrice: price,
        unitCost: cost,
        userName: req.session?.username || 'المدير',
        notes: notes || `توريد شحنة جديدة (صلاحية: ${expiry_date || 'غير محددة'})`
      });
    } catch (_) {}

    res.status(201).json(item);
  } catch (err) {
    console.error('Add warehouse item error:', err);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

// PUT /api/warehouse/products/:id — edit warehouse item details, stock, or remove/modify variants
app.put(`${BASE}/api/warehouse/products/:id`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'warehouse') && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  const id = parseInt(req.params.id, 10);
  try {
    const { product_name, barcode, category, cost_price, sale_price, quantity, min_stock, wholesale_min_qty, wholesale_price, checkbox_values_json, variants_json, description, expiry_date, notes } = req.body;
    const { rows: [curWh] } = await posDb.query('SELECT * FROM warehouse_items WHERE id=$1', [id]).catch(() => ({ rows: [] }));
    let qty = parseInt(quantity || curWh?.quantity || 0, 10);
    let cost = parseFloat(cost_price || curWh?.cost_price || 0);
    const price = parseFloat(sale_price || 0);
    const minStockVal = min_stock !== undefined && min_stock !== null && min_stock !== '' ? Math.max(0, parseInt(min_stock, 10) || 0) : null;
    const wMinVal = wholesale_min_qty !== undefined && wholesale_min_qty !== null && wholesale_min_qty !== '' ? Math.max(0, parseInt(wholesale_min_qty, 10) || 0) : null;
    const wPriceVal = wholesale_price !== undefined ? ((wholesale_price !== null && wholesale_price !== '' && parseFloat(wholesale_price) > 0) ? parseFloat(wholesale_price) : null) : curWh?.wholesale_price;
    let finalCbv = checkbox_values_json !== undefined ? (typeof checkbox_values_json === 'string' ? checkbox_values_json : JSON.stringify(checkbox_values_json)) : null;
    const finalVars = variants_json !== undefined ? (typeof variants_json === 'string' ? variants_json : JSON.stringify(variants_json)) : null;

    // If batches exist, compute accurate quantity, cost, and checkbox_values from batches while preserving min_stock & wholesale
    const { rows: batches } = await posDb.query('SELECT * FROM warehouse_batches WHERE warehouse_item_id = $1', [id]).catch(() => ({ rows: [] }));
    if (batches && batches.length > 0) {
      qty = batches.reduce((sum, b) => sum + (parseInt(b.quantity || 0, 10)), 0);
      const latestBatch = [...batches].reverse().find(b => parseFloat(b.cost_price || 0) > 0);
      if (latestBatch) cost = parseFloat(latestBatch.cost_price);

      const mergedCbv = mergeWhBatchCbv(batches, finalCbv || curWh?.checkbox_values);
      if (mergedCbv) finalCbv = JSON.stringify(mergedCbv);
    }

    const { rows: [upd] } = await posDb.query(
      `UPDATE warehouse_items
       SET product_name = COALESCE(NULLIF($1, ''), product_name),
           barcode = $2,
           category = COALESCE(NULLIF($3, ''), 'عام'),
           cost_price = $4,
           sale_price = $5,
           quantity = $6,
           checkbox_values = CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb ELSE checkbox_values END,
           variants = CASE WHEN $8::jsonb IS NOT NULL THEN $8::jsonb ELSE variants END,
           description = $9,
           expiry_date = $10,
           notes = $11,
           min_stock = COALESCE($12, min_stock),
           wholesale_min_qty = COALESCE($13, wholesale_min_qty),
           wholesale_price = $14,
           updated_at = NOW()
       WHERE id = $15 RETURNING *`,
      [product_name?.trim(), barcode || '', category || 'عام', cost, price, qty, finalCbv, finalVars, description || '', expiry_date || '', notes || '', minStockVal, wMinVal, wPriceVal, id]
    );

    if (!upd) return res.status(404).json({ error: 'الصنف غير موجود بالمستودع' });
    res.json({ ok: true, item: upd });
  } catch (err) {
    console.error('Update warehouse item error:', err);
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

// DELETE /api/warehouse/products/:id — delete item from warehouse
app.delete(`${BASE}/api/warehouse/products/:id`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'warehouse') && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  const id = parseInt(req.params.id, 10);
  try {
    await posDb.query('DELETE FROM warehouse_batches WHERE warehouse_item_id=$1', [id]).catch(() => {});
    await posDb.query('DELETE FROM warehouse_items WHERE id=$1', [id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'خطأ داخلي: ' + err.message });
  }
});

// ── Warehouse Batches Management APIs ─────────────────────────────────────────

// GET /api/warehouse/items/:id/batches — get all batches for a warehouse item
app.get(`${BASE}/api/warehouse/items/:id/batches`, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const { rows } = await posDb.query(
      'SELECT * FROM warehouse_batches WHERE warehouse_item_id=$1 ORDER BY id ASC',
      [id]
    );
    res.json({ batches: rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/warehouse/items/:id/batches — add a new batch to a warehouse item
app.post(`${BASE}/api/warehouse/items/:id/batches`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'warehouse') && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  const itemId = parseInt(req.params.id, 10);
  const { batch_number, quantity, cost_price, expiry_date, notes, checkbox_values_json } = req.body;
  const qty = parseInt(quantity || 0, 10);
  const cost = parseFloat(cost_price || 0);
  const cbv = checkbox_values_json !== undefined ? (typeof checkbox_values_json === 'string' ? checkbox_values_json : JSON.stringify(checkbox_values_json)) : null;

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [whItem] } = await client.query('SELECT * FROM warehouse_items WHERE id=$1', [itemId]);
    if (!whItem) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الصنف غير موجود بالمستودع' });
    }

    const { rows: [newBatch] } = await client.query(
      `INSERT INTO warehouse_batches (warehouse_item_id, product_id, batch_number, quantity, cost_price, expiry_date, notes, checkbox_values)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [itemId, whItem.product_id || null, batch_number || `شحنة #${Date.now().toString().slice(-4)}`, qty, cost, expiry_date || null, notes || '', cbv]
    );

    const { rows: [agg] } = await client.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM warehouse_batches WHERE warehouse_item_id = $1`,
      [itemId]
    );
    const newTotalQty = parseInt(agg.total_qty || 0, 10);

    // Merge variants across all batches while preserving min_stock
    const { rows: allBatches } = await client.query('SELECT quantity, checkbox_values FROM warehouse_batches WHERE warehouse_item_id=$1', [itemId]);
    const mergedCbv = mergeWhBatchCbv(allBatches, whItem.checkbox_values);
    const finalWhCbv = mergedCbv ? JSON.stringify(mergedCbv) : (whItem.checkbox_values ? (typeof whItem.checkbox_values === 'string' ? whItem.checkbox_values : JSON.stringify(whItem.checkbox_values)) : null);

    await client.query(
      `UPDATE warehouse_items SET quantity = $1, cost_price = $2, expiry_date = COALESCE($3, expiry_date), checkbox_values = $4, updated_at = NOW() WHERE id = $5`,
      [newTotalQty, cost, expiry_date || null, finalWhCbv, itemId]
    );

    await client.query('COMMIT');
    res.status(201).json({ ok: true, batch: newBatch, total_quantity: newTotalQty });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'خطأ أثناء إضافة الشحنة: ' + err.message });
  } finally {
    client.release();
  }
});

// PUT /api/warehouse/batches/:bid — update a specific batch
app.put(`${BASE}/api/warehouse/batches/:bid`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'warehouse') && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  const bid = parseInt(req.params.bid, 10);
  const { batch_number, quantity, cost_price, expiry_date, notes, checkbox_values_json } = req.body;
  const qty = parseInt(quantity || 0, 10);
  const cost = parseFloat(cost_price || 0);
  const cbv = checkbox_values_json !== undefined ? (typeof checkbox_values_json === 'string' ? checkbox_values_json : JSON.stringify(checkbox_values_json)) : null;

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query('SELECT * FROM warehouse_batches WHERE id=$1', [bid]);
    if (!b) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الشحنة غير موجودة' });
    }

    const { rows: [updBatch] } = await client.query(
      `UPDATE warehouse_batches
       SET batch_number = COALESCE(NULLIF($1, ''), batch_number),
           quantity = $2,
           cost_price = $3,
           expiry_date = $4,
           notes = $5,
           checkbox_values = CASE WHEN $6::jsonb IS NOT NULL THEN $6::jsonb ELSE checkbox_values END
       WHERE id = $7 RETURNING *`,
      [batch_number?.trim(), qty, cost, expiry_date || null, notes || '', cbv, bid]
    );

    const { rows: [agg] } = await client.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM warehouse_batches WHERE warehouse_item_id = $1`,
      [b.warehouse_item_id]
    );
    const newTotalQty = parseInt(agg.total_qty || 0, 10);

    // Merge variants across all batches while preserving min_stock
    const { rows: allBatches } = await client.query('SELECT quantity, checkbox_values FROM warehouse_batches WHERE warehouse_item_id=$1', [b.warehouse_item_id]);
    const { rows: [whItem] } = await client.query('SELECT checkbox_values FROM warehouse_items WHERE id=$1', [b.warehouse_item_id]);
    const mergedCbv = mergeWhBatchCbv(allBatches, cbv || whItem?.checkbox_values);
    const finalWhCbv = mergedCbv ? JSON.stringify(mergedCbv) : (whItem?.checkbox_values ? (typeof whItem.checkbox_values === 'string' ? whItem.checkbox_values : JSON.stringify(whItem.checkbox_values)) : null);
    
    await client.query(
      `UPDATE warehouse_items 
       SET quantity = $1, cost_price = $2, expiry_date = COALESCE($3, expiry_date), checkbox_values = $4, updated_at = NOW() 
       WHERE id = $5`,
      [newTotalQty, cost, expiry_date || null, finalWhCbv, b.warehouse_item_id]
    );

    await client.query('COMMIT');
    res.json({ ok: true, batch: updBatch, total_quantity: newTotalQty });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'خطأ أثناء تعديل الشحنة: ' + err.message });
  } finally {
    client.release();
  }
});

// DELETE /api/warehouse/batches/:bid — delete a specific batch
app.delete(`${BASE}/api/warehouse/batches/:bid`, async (req, res) => {
  if (req.session?.user_id && !isMgr(req) && !hasPerm(req, 'warehouse') && !hasPerm(req, 'inventory')) return res.status(403).json({ error: 'غير مصرح' });
  const bid = parseInt(req.params.bid, 10);

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query('SELECT * FROM warehouse_batches WHERE id=$1', [bid]);
    if (!b) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الشحنة غير موجودة' });
    }

    await client.query('DELETE FROM warehouse_batches WHERE id=$1', [bid]);

    const { rows: [agg] } = await client.query(
      `SELECT COALESCE(SUM(quantity), 0) AS total_qty FROM warehouse_batches WHERE warehouse_item_id = $1`,
      [b.warehouse_item_id]
    );
    const newTotalQty = parseInt(agg.total_qty || 0, 10);
    await client.query(
      `UPDATE warehouse_items SET quantity = $1, updated_at = NOW() WHERE id = $2`,
      [newTotalQty, b.warehouse_item_id]
    );

    await client.query('COMMIT');
    res.json({ ok: true, total_quantity: newTotalQty });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'خطأ أثناء حذف الشحنة: ' + err.message });
  } finally {
    client.release();
  }
});

// Helper to update variant stock in checkbox_values (handles flat, cat::opt, and grouped structures while preserving min_stock & wholesale)
function updateCbvStock(cbv, optKey, changeQty, extraMeta = {}) {
  const newOptObj = {
    checked: true,
    stock: Math.max(0, changeQty),
    disabled: changeQty <= 0,
    ...(extraMeta.min_stock > 0 ? { min_stock: parseInt(extraMeta.min_stock, 10) } : {}),
    ...(extraMeta.cost_price > 0 ? { cost_price: parseFloat(extraMeta.cost_price) } : {}),
    ...(extraMeta.sale_price > 0 ? { sale_price: parseFloat(extraMeta.sale_price) } : {}),
    ...(extraMeta.wholesale_price > 0 ? { wholesale_price: parseFloat(extraMeta.wholesale_price) } : {}),
    ...(extraMeta.exclude_from_bulk ? { exclude_from_bulk: true } : {}),
  };
  if (!cbv || typeof cbv !== 'object') {
    if (changeQty > 0) {
      return { updated: true, newCbv: { [optKey]: newOptObj } };
    }
    return { updated: false, newCbv: cbv || {} };
  }
  let found = false;
  let matchedRef = null;
  let newCbv = JSON.parse(JSON.stringify(cbv));

  // 1. Direct key match (flat structure)
  if (newCbv[optKey] && typeof newCbv[optKey] === 'object') {
    matchedRef = newCbv[optKey];
    found = true;
  }

  // 2. Suffix match for `group::optKey` (inventory.ejs format)
  if (!found) {
    const suffix = `::${optKey}`;
    for (const k of Object.keys(newCbv)) {
      if (k.endsWith(suffix) && typeof newCbv[k] === 'object' && newCbv[k] !== null) {
        matchedRef = newCbv[k];
        found = true;
        break;
      }
    }
  }

  // 3. Search inside groups (nested grouped structure)
  if (!found) {
    for (const grp of Object.keys(newCbv)) {
      if (typeof newCbv[grp] === 'object' && newCbv[grp] !== null && newCbv[grp][optKey]) {
        matchedRef = newCbv[grp][optKey];
        found = true;
        break;
      }
    }
  }

  if (found && matchedRef) {
    const cur = parseInt(matchedRef.stock || 0, 10);
    matchedRef.stock = Math.max(0, cur + changeQty);
    matchedRef.disabled = matchedRef.stock <= 0 ? (changeQty < 0 && matchedRef.stock === 0 ? true : false) : false;
    matchedRef.checked = true;
    if (extraMeta.min_stock > 0 && (!matchedRef.min_stock || parseInt(matchedRef.min_stock, 10) === 0)) {
      matchedRef.min_stock = parseInt(extraMeta.min_stock, 10);
    }
    if (extraMeta.wholesale_price > 0 && (!matchedRef.wholesale_price || parseFloat(matchedRef.wholesale_price) === 0)) {
      matchedRef.wholesale_price = parseFloat(extraMeta.wholesale_price);
    }
    if (extraMeta.exclude_from_bulk && !matchedRef.exclude_from_bulk) {
      matchedRef.exclude_from_bulk = true;
    }
    if (extraMeta.cost_price > 0 && changeQty > 0) {
      matchedRef.cost_price = parseFloat(extraMeta.cost_price);
    }
  } else if (changeQty > 0) {
    // Not found in target product: create it in matching format
    const hasCatKeys = Object.keys(newCbv).some(k => k.includes('::'));
    const hasNestedGrp = extraMeta.groupName && extraMeta.groupName !== 'عام' && newCbv[extraMeta.groupName] && typeof newCbv[extraMeta.groupName] === 'object';
    if (hasNestedGrp) {
      newCbv[extraMeta.groupName][optKey] = newOptObj;
    } else if (hasCatKeys && extraMeta.groupName && extraMeta.groupName !== 'عام') {
      newCbv[`${extraMeta.groupName}::${optKey}`] = newOptObj;
    } else {
      newCbv[optKey] = newOptObj;
    }
    found = true;
  }

  return { updated: found, newCbv };
}

function sumCbvStock(cbv) {
  if (!cbv || typeof cbv !== 'object') return 0;
  let sum = 0;
  for (const k of Object.keys(cbv)) {
    const val = cbv[k];
    if (typeof val === 'object' && val !== null) {
      if (val.stock != null) {
        sum += Math.max(0, parseInt(val.stock || 0));
      } else {
        for (const subK of Object.keys(val)) {
          if (typeof val[subK] === 'object' && val[subK] !== null && val[subK].stock != null) {
            sum += Math.max(0, parseInt(val[subK].stock || 0));
          }
        }
      }
    }
  }
  return sum;
}

// POST /api/warehouse/transfer — transfer quantity/variant from warehouse to store
app.post(`${BASE}/api/warehouse/transfer`, async (req, res) => {
  const { warehouse_item_id, quantity, selected_option, batch_id, note } = req.body;
  const transferQty = parseInt(quantity || 0, 10);
  if (!warehouse_item_id || transferQty <= 0) {
    return res.status(400).json({ error: 'حدد كمية صحيحة للتحويل' });
  }

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [whItem] } = await client.query('SELECT * FROM warehouse_items WHERE id=$1 FOR UPDATE', [warehouse_item_id]);
    if (!whItem) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الصنف غير موجود بالمستودع' });
    }

    if (whItem.quantity < transferQty) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `الكمية المتاحة بالمستودع (${whItem.quantity}) أقل من المطلوب (${transferQty})` });
    }

    const whMetaMap = extractCbvMetaMap(whItem.checkbox_values);
    const selOptMeta = selected_option ? (whMetaMap[String(selected_option).trim().toLowerCase()] || {}) : {};

    // Deduct from warehouse_batches (specific batch or FIFO)
    let transferCost = parseFloat(whItem.cost_price || 0);
    let transferExpiry = whItem.expiry_date || null;

    if (batch_id) {
      const { rows: [b] } = await client.query('SELECT * FROM warehouse_batches WHERE id=$1 FOR UPDATE', [batch_id]);
      if (!b) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'الشحنة المحددة غير موجودة' });
      }
      if (parseInt(b.quantity || 0, 10) < transferQty) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `الكمية المتاحة بالشحنة المحددة (${b.quantity}) أقل من الكمية المطلوبة للتحويل (${transferQty})` });
      }
      transferCost = parseFloat(b.cost_price || transferCost);
      transferExpiry = b.expiry_date || transferExpiry;

      let newBatchCbv = parseCbvSafe(b.checkbox_values);
      if (selected_option && newBatchCbv) {
        const { newCbv } = updateCbvStock(newBatchCbv, selected_option, -transferQty);
        newBatchCbv = newCbv;
      }

      await client.query(
        'UPDATE warehouse_batches SET quantity = GREATEST(0, quantity - $1), checkbox_values = $2 WHERE id = $3',
        [transferQty, newBatchCbv ? JSON.stringify(newBatchCbv) : null, batch_id]
      );
    } else {
      // Deduct from oldest batch FIFO
      const { rows: batches } = await client.query('SELECT * FROM warehouse_batches WHERE warehouse_item_id=$1 AND quantity > 0 ORDER BY id ASC FOR UPDATE', [whItem.id]);
      let rem = transferQty;
      for (const b of batches) {
        if (rem <= 0) break;
        const take = Math.min(b.quantity, rem);
        let bCbv = parseCbvSafe(b.checkbox_values);
        if (selected_option && bCbv) {
          const { newCbv } = updateCbvStock(bCbv, selected_option, -take);
          bCbv = newCbv;
        }
        await client.query(
          'UPDATE warehouse_batches SET quantity = quantity - $1, checkbox_values = $2 WHERE id = $3',
          [take, bCbv ? JSON.stringify(bCbv) : null, b.id]
        );
        transferCost = parseFloat(b.cost_price || transferCost);
        transferExpiry = b.expiry_date || transferExpiry;
        rem -= take;
      }
    }

    // Recompute total warehouse_items quantity and checkbox_values across all batches (preserving min_stock)
    const { rows: allBatches } = await client.query('SELECT * FROM warehouse_batches WHERE warehouse_item_id=$1', [whItem.id]);
    const newTotalWhQty = allBatches.reduce((sum, b) => sum + parseInt(b.quantity || 0, 10), 0);
    const mergedWhCbv = mergeWhBatchCbv(allBatches, whItem.checkbox_values);

    if (mergedWhCbv && allBatches.some(b => !!b.checkbox_values)) {
      await client.query('UPDATE warehouse_items SET quantity = $1, checkbox_values = $2 WHERE id = $3', [newTotalWhQty, JSON.stringify(mergedWhCbv), whItem.id]);
    } else if (selected_option && whItem.checkbox_values) {
      const cbv = parseCbvSafe(whItem.checkbox_values);
      const { newCbv } = updateCbvStock(cbv, selected_option, -transferQty);
      await client.query('UPDATE warehouse_items SET quantity = $1, checkbox_values = $2 WHERE id = $3', [newTotalWhQty, JSON.stringify(newCbv), whItem.id]);
    } else {
      await client.query('UPDATE warehouse_items SET quantity = $1 WHERE id = $2', [newTotalWhQty, whItem.id]);
    }

    // 2. Add to Shop Products (and sync description, category, barcode, variants, min_stock, and wholesale)
    let shopProdId = whItem.product_id;
    let beforeShopQty = 0;
    let isBrandNewShopProd = false;
    const whItemMin = Math.max(0, parseInt(whItem.min_stock || 0, 10));
    const whWholesaleMin = Math.max(0, parseInt(whItem.wholesale_min_qty || 0, 10));
    const whWholesalePrice = (whItem.wholesale_price != null && parseFloat(whItem.wholesale_price) > 0) ? parseFloat(whItem.wholesale_price) : null;

    if (shopProdId) {
      const { rows: [sp] } = await client.query('SELECT id, quantity, min_stock, wholesale_min_qty, wholesale_price, variants, checkbox_values, purchase_price, expiry_date, description, category, barcode, dentrust_id FROM products WHERE id=$1', [shopProdId]);
      if (sp) {
        beforeShopQty = parseInt(sp.quantity || 0);

        // If size option was transferred, increase or create that size in shop product and carry over variant min_stock & wholesale
        if (selected_option) {
          let scbv = parseCbvSafe(sp.checkbox_values) || {};
          const { newCbv } = updateCbvStock(scbv, selected_option, transferQty, { ...selOptMeta, cost_price: transferCost });
          const enrichedCbv = applyMetaToCbv(newCbv, whMetaMap, false) || newCbv;
          const totalCb = sumCbvStock(enrichedCbv);
          await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalCb, JSON.stringify(enrichedCbv), shopProdId]);
        } else {
          await client.query('UPDATE products SET quantity = quantity + $1 WHERE id=$2', [transferQty, shopProdId]);
          if (sp.checkbox_values && Object.keys(whMetaMap).length > 0) {
            const enrichedCbv = applyMetaToCbv(sp.checkbox_values, whMetaMap, false);
            if (enrichedCbv) {
              await client.query('UPDATE products SET checkbox_values=$1 WHERE id=$2', [JSON.stringify(enrichedCbv), shopProdId]);
            }
          }
        }

        // Carry over item-level min_stock & wholesale from warehouse if shop product lacks them
        if (whItemMin > 0 && parseInt(sp.min_stock || 0, 10) === 0) {
          await client.query('UPDATE products SET min_stock = $1 WHERE id=$2', [whItemMin, shopProdId]);
        }
        if (whWholesaleMin > 0 && (!sp.wholesale_min_qty || parseInt(sp.wholesale_min_qty, 10) === 0)) {
          await client.query('UPDATE products SET wholesale_min_qty = $1 WHERE id=$2', [whWholesaleMin, shopProdId]);
        }
        if (whWholesalePrice !== null && (!sp.wholesale_price || parseFloat(sp.wholesale_price) === 0)) {
          await client.query('UPDATE products SET wholesale_price = $1 WHERE id=$2', [whWholesalePrice, shopProdId]);
        }

        // Sync description & category if shop product was missing them or warehouse has specific category
        if (whItem.description && (!sp.description || sp.description.trim() === '')) {
          await client.query('UPDATE products SET description = $1 WHERE id=$2', [whItem.description, shopProdId]);
        }
        if (whItem.category && whItem.category.trim() && whItem.category !== 'عام' && (!sp.category || sp.category === 'عام' || sp.category.trim() === '')) {
          await client.query('UPDATE products SET category = $1 WHERE id=$2', [whItem.category.trim(), shopProdId]);
        }
        if (whItem.barcode && (!sp.barcode || sp.barcode.trim() === '')) {
          await client.query('UPDATE products SET barcode = $1 WHERE id=$2', [whItem.barcode, shopProdId]);
        }
        if (whItem.variants && !sp.variants) {
          await client.query('UPDATE products SET variants = $1 WHERE id=$2', [typeof whItem.variants === 'string' ? whItem.variants : JSON.stringify(whItem.variants), shopProdId]);
        }

        // Update purchase price and expiry if shop didn't have one or if previous stock was 0
        if (!sp.purchase_price || parseFloat(sp.purchase_price) === 0 || beforeShopQty === 0) {
          await client.query('UPDATE products SET purchase_price = $1 WHERE id=$2', [transferCost, shopProdId]);
        }
        if (transferExpiry && (!sp.expiry_date || sp.expiry_date > transferExpiry || beforeShopQty === 0)) {
          await client.query('UPDATE products SET expiry_date = $1 WHERE id=$2', [transferExpiry, shopProdId]);
        }
      } else {
        shopProdId = null;
      }
    }

    // If no linked shop product, create or link by name with all metadata (category, barcode, variants, min_stock, wholesale, etc.)
    if (!shopProdId) {
      const { rows: [existingByName] } = await client.query('SELECT id, quantity, min_stock, wholesale_min_qty, wholesale_price, category, description, variants, checkbox_values, barcode, dentrust_id FROM products WHERE LOWER(product_name)=LOWER($1) LIMIT 1', [whItem.product_name]);
      if (existingByName) {
        shopProdId = existingByName.id;
        beforeShopQty = parseInt(existingByName.quantity || 0);
        if (selected_option) {
          let scbv = parseCbvSafe(existingByName.checkbox_values) || {};
          const { newCbv } = updateCbvStock(scbv, selected_option, transferQty, { ...selOptMeta, cost_price: transferCost });
          const enrichedCbv = applyMetaToCbv(newCbv, whMetaMap, false) || newCbv;
          const totalCb = sumCbvStock(enrichedCbv);
          await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalCb, JSON.stringify(enrichedCbv), shopProdId]);
        } else {
          await client.query('UPDATE products SET quantity = quantity + $1 WHERE id=$2', [transferQty, shopProdId]);
        }
        if (whItemMin > 0 && parseInt(existingByName.min_stock || 0, 10) === 0) {
          await client.query('UPDATE products SET min_stock = $1 WHERE id=$2', [whItemMin, shopProdId]);
        }
        if (whWholesaleMin > 0 && (!existingByName.wholesale_min_qty || parseInt(existingByName.wholesale_min_qty, 10) === 0)) {
          await client.query('UPDATE products SET wholesale_min_qty = $1 WHERE id=$2', [whWholesaleMin, shopProdId]);
        }
        if (whWholesalePrice !== null && (!existingByName.wholesale_price || parseFloat(existingByName.wholesale_price) === 0)) {
          await client.query('UPDATE products SET wholesale_price = $1 WHERE id=$2', [whWholesalePrice, shopProdId]);
        }
        if (whItem.category && whItem.category.trim() && whItem.category !== 'عام' && (!existingByName.category || existingByName.category === 'عام')) {
          await client.query('UPDATE products SET category = $1 WHERE id=$2', [whItem.category.trim(), shopProdId]);
        }
        if (whItem.description && (!existingByName.description || existingByName.description.trim() === '')) {
          await client.query('UPDATE products SET description = $1 WHERE id=$2', [whItem.description, shopProdId]);
        }
        if (whItem.barcode && (!existingByName.barcode || existingByName.barcode.trim() === '')) {
          await client.query('UPDATE products SET barcode = $1 WHERE id=$2', [whItem.barcode, shopProdId]);
        }
        if (whItem.variants && !existingByName.variants) {
          await client.query('UPDATE products SET variants = $1 WHERE id=$2', [typeof whItem.variants === 'string' ? whItem.variants : JSON.stringify(whItem.variants), shopProdId]);
        }
      } else {
        let initialShopCbv = parseCbvSafe(whItem.checkbox_values);
        if (selected_option && initialShopCbv) {
          // Zero out stocks on initial copy, then add only transferred variant stock while keeping all min_stocks
          for (const optVal of Object.values(initialShopCbv)) {
            if (optVal && typeof optVal === 'object') {
              if ('stock' in optVal) optVal.stock = 0;
              else {
                for (const subVal of Object.values(optVal)) {
                  if (subVal && typeof subVal === 'object' && 'stock' in subVal) subVal.stock = 0;
                }
              }
            }
          }
          const { newCbv } = updateCbvStock(initialShopCbv, selected_option, transferQty, { ...selOptMeta, cost_price: transferCost });
          initialShopCbv = newCbv;
        }
        const { rows: [newProd] } = await client.query(
          `INSERT INTO products (product_name, sale_price, purchase_price, quantity, min_stock, wholesale_min_qty, wholesale_price, barcode, category, description, expiry_date, variants, checkbox_values, section)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [
            whItem.product_name,
            whItem.sale_price,
            transferCost,
            transferQty,
            whItemMin,
            whWholesaleMin,
            whWholesalePrice,
            whItem.barcode || '',
            (whItem.category || '').trim() || 'عام',
            whItem.description || '',
            transferExpiry || null,
            whItem.variants ? (typeof whItem.variants === 'string' ? whItem.variants : JSON.stringify(whItem.variants)) : null,
            initialShopCbv ? JSON.stringify(initialShopCbv) : null,
            'dental'
          ]
        );
        shopProdId = newProd.id;
        beforeShopQty = 0;
        isBrandNewShopProd = true;
      }
      await client.query('UPDATE warehouse_items SET product_id=$1 WHERE id=$2', [shopProdId, whItem.id]);
    }

    // 3. Record transfer record in warehouse_transfers
    const { rows: [transRecord] } = await client.query(
      `INSERT INTO warehouse_transfers (warehouse_item_id, product_id, product_name, selected_option, quantity, cost_price, sale_price, transferred_by, transferred_by_name, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [whItem.id, shopProdId, whItem.product_name, selected_option || null, transferQty, transferCost, whItem.sale_price, req.session?.user_id || null, req.session?.username || 'المدير', note || '']
    );

    // 4. Create product_cost_batches record for store inventory FIFO tracking
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS product_cost_batches (
        id SERIAL PRIMARY KEY, product_id INTEGER NOT NULL, selected_option TEXT, quantity INTEGER NOT NULL DEFAULT 0,
        remaining_quantity INTEGER NOT NULL DEFAULT 0, cost_price NUMERIC DEFAULT 0, expiry_date TEXT,
        source TEXT DEFAULT 'warehouse_transfer', reference_id INTEGER, created_at TIMESTAMPTZ DEFAULT NOW()
      )`).catch(() => {});
      await client.query(`ALTER TABLE product_cost_batches ADD COLUMN IF NOT EXISTS selected_option TEXT`).catch(() => {});

      // If this shop product previously had stock before this transfer, but had no initial batch record, create initial active batch first
      if (beforeShopQty > 0) {
        const { rows: existingBatches } = await client.query('SELECT id FROM product_cost_batches WHERE product_id=$1 LIMIT 1', [shopProdId]).catch(() => ({ rows: [] }));
        if (!existingBatches || existingBatches.length === 0) {
          const { rows: [spOriginal] } = await client.query('SELECT purchase_price, expiry_date FROM products WHERE id=$1', [shopProdId]);
          await client.query(
            `INSERT INTO product_cost_batches (product_id, selected_option, quantity, remaining_quantity, cost_price, expiry_date, source, reference_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [shopProdId, null, beforeShopQty, beforeShopQty, parseFloat(spOriginal?.purchase_price || transferCost), spOriginal?.expiry_date || null, 'initial_stock', null]
          ).catch(() => {});
        }
      }

      // Insert incoming transfer batch
      await client.query(
        `INSERT INTO product_cost_batches (product_id, selected_option, quantity, remaining_quantity, cost_price, expiry_date, source, reference_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [shopProdId, selected_option || null, transferQty, transferQty, transferCost, transferExpiry || null, 'warehouse_transfer', transRecord.id]
      );

      // Check active batches for this product and auto-unify purchase_price if all share the same cost or shop was empty
      const { rows: actBatches } = await client.query(
        'SELECT DISTINCT cost_price FROM product_cost_batches WHERE product_id=$1 AND remaining_quantity > 0',
        [shopProdId]
      );
      if (actBatches && actBatches.length === 1) {
        await client.query('UPDATE products SET purchase_price = $1 WHERE id=$2', [parseFloat(actBatches[0].cost_price), shopProdId]);
      } else if (beforeShopQty === 0 && transferCost > 0) {
        await client.query('UPDATE products SET purchase_price = $1 WHERE id=$2', [transferCost, shopProdId]);
      }
    } catch (batchErr) {
      console.error('[Cost Batch Insert Error]', batchErr.message);
    }

    // 5. Log Movement Audit Record
    await logProductMovement({
      productId: shopProdId,
      productName: whItem.product_name,
      movementType: 'transfer_to_store',
      referenceId: transRecord.id,
      referenceTitle: `إذن تحويل #${transRecord.id}`,
      selectedOption: selected_option || null,
      quantityChange: transferQty,
      quantityBefore: beforeShopQty,
      quantityAfter: beforeShopQty + transferQty,
      unitPrice: whItem.sale_price,
      unitCost: transferCost,
      userName: req.session?.username || 'المدير',
      notes: note || `تحويل من المستودع للمحل (تكلفة: ${transferCost} ج | صلاحية: ${transferExpiry || '—'})`
    }, client);

    await client.query('COMMIT');

    // 6. Sync shop product with website immediately (including category, barcode, variants)
    if (shopProdId) {
      try {
        const { rows: [freshSp] } = await posDb.query('SELECT * FROM products WHERE id=$1', [shopProdId]);
        if (freshSp) {
          if (isBrandNewShopProd || !freshSp.dentrust_id) {
            await syncNewProductToDentrust(freshSp.id, freshSp);
          } else {
            await syncUpdateProductToDentrust(freshSp.id, freshSp);
            syncProductsNow([shopProdId]).catch(() => {});
          }
        }
      } catch (syncErr) {
        console.error('[Warehouse Transfer Sync Error]', syncErr.message);
      }
    }

    res.json({ ok: true, transferred_qty: transferQty, product_id: shopProdId, cost_price: transferCost, expiry_date: transferExpiry });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Warehouse transfer error:', err);
    res.status(500).json({ error: 'خطأ أثناء التحويل: ' + err.message });
  } finally {
    client.release();
  }
});

// POST /api/warehouse/return-from-store — return stock from shop back to warehouse
app.post(`${BASE}/api/warehouse/return-from-store`, async (req, res) => {
  const { product_id, quantity, selected_option, reason } = req.body;
  const returnQty = parseInt(quantity || 0, 10);
  if (!product_id || returnQty <= 0) {
    return res.status(400).json({ error: 'حدد منتجاً وكمية صحيحة للإرجاع' });
  }

  const client = await posDb.connect();
  try {
    await client.query('BEGIN');
    const { rows: [shopProd] } = await client.query('SELECT * FROM products WHERE id=$1', [product_id]);
    if (!shopProd) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'المنتج غير موجود بالمحل' });
    }

    if (shopProd.quantity < returnQty) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `الرصيد المتاح بالمحل (${shopProd.quantity}) أقل من الكمية المراد إرجاعها (${returnQty})` });
    }

    // 1. Deduct from Shop
    let beforeShopQty = parseInt(shopProd.quantity || 0);
    if (selected_option && shopProd.checkbox_values) {
      const scbv = typeof shopProd.checkbox_values === 'string' ? JSON.parse(shopProd.checkbox_values) : { ...shopProd.checkbox_values };
      const { newCbv, updated } = updateCbvStock(scbv, selected_option, -returnQty);
      if (updated) {
        const totalCb = sumCbvStock(newCbv);
        await client.query('UPDATE products SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalCb, JSON.stringify(newCbv), shopProd.id]);
      } else {
        await client.query('UPDATE products SET quantity = quantity - $1 WHERE id=$2', [returnQty, shopProd.id]);
      }
    } else {
      await client.query('UPDATE products SET quantity = quantity - $1 WHERE id=$2', [returnQty, shopProd.id]);
    }

    // 1.5 Deduct from product_cost_batches in shop and get exact batch cost
    let retCost = parseFloat(shopProd.purchase_price || 0);
    let retExp = shopProd.expiry_date || null;
    try {
      let bQuery = 'SELECT * FROM product_cost_batches WHERE product_id=$1 AND remaining_quantity > 0 ';
      let bParams = [shopProd.id];
      if (selected_option) {
        bQuery += 'AND (selected_option=$2 OR selected_option IS NULL) ';
        bParams.push(selected_option);
      }
      bQuery += 'ORDER BY id DESC FOR UPDATE';
      const { rows: actB } = await client.query(bQuery, bParams);
      if (actB && actB.length > 0) {
        retCost = parseFloat(actB[0].cost_price || retCost);
        retExp = actB[0].expiry_date || retExp;
        let remToDeduct = returnQty;
        for (const b of actB) {
          if (remToDeduct <= 0) break;
          const take = Math.min(parseInt(b.remaining_quantity, 10), remToDeduct);
          remToDeduct -= take;
          await client.query('UPDATE product_cost_batches SET remaining_quantity = remaining_quantity - $1 WHERE id=$2', [take, b.id]);
        }
      }
    } catch (_) {}

    // 2. Add back to Warehouse item (find or create)
    const { rows: [whItem] } = await client.query(
      'SELECT * FROM warehouse_items WHERE product_id=$1 OR TRIM(LOWER(product_name))=TRIM(LOWER($2)) LIMIT 1',
      [shopProd.id, shopProd.product_name]
    );
    let whItemId;
    let retBatchCbv = null;
    if (selected_option) {
      let bscbv = {};
      const { newCbv } = updateCbvStock(bscbv, selected_option, returnQty);
      retBatchCbv = newCbv;
    }

    if (whItem) {
      whItemId = whItem.id;
      if (selected_option) {
        let wcbv = whItem.checkbox_values ? (typeof whItem.checkbox_values === 'string' ? JSON.parse(whItem.checkbox_values) : { ...whItem.checkbox_values }) : {};
        const { newCbv } = updateCbvStock(wcbv, selected_option, returnQty);
        const totalWcb = sumCbvStock(newCbv);
        await client.query('UPDATE warehouse_items SET quantity=$1, checkbox_values=$2 WHERE id=$3', [totalWcb, JSON.stringify(newCbv), whItem.id]);
      } else {
        await client.query('UPDATE warehouse_items SET quantity = quantity + $1 WHERE id=$2', [returnQty, whItem.id]);
      }
    } else {
      const { rows: [newWh] } = await client.query(
        `INSERT INTO warehouse_items (product_id, product_name, barcode, category, cost_price, sale_price, quantity, variants, checkbox_values, description, expiry_date, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [shopProd.id, shopProd.product_name, shopProd.barcode || '', shopProd.category || 'عام', retCost, shopProd.sale_price || 0, returnQty, shopProd.variants || null, retBatchCbv ? JSON.stringify(retBatchCbv) : (shopProd.checkbox_values || null), shopProd.description || '', retExp, 'محول من المحل']
      );
      whItemId = newWh.id;
    }

    // Insert batch record in warehouse_batches with preserved variant and cost
    await client.query(
      `INSERT INTO warehouse_batches (warehouse_item_id, product_id, batch_number, quantity, cost_price, expiry_date, notes, checkbox_values)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [whItemId, shopProd.id, `محول من المحل #${Date.now().toString().slice(-4)}`, returnQty, retCost, retExp, reason || 'تحويل بضاعة من المحل إلى المخزن الرئيسي', retBatchCbv]
    );

    // 3. Log movement audit
    await logProductMovement({
      productId: shopProd.id,
      productName: shopProd.product_name,
      movementType: 'adjustment',
      referenceTitle: `إرجاع للمستودع #${whItemId}`,
      selectedOption: selected_option || null,
      quantityChange: -returnQty,
      quantityBefore: beforeShopQty,
      quantityAfter: beforeShopQty - returnQty,
      unitPrice: shopProd.sale_price,
      unitCost: retCost,
      userName: req.session?.username || 'المدير',
      notes: reason || 'إرجاع بضاعة من المحل إلى المستودع الرئيسي'
    }, client);

    await client.query('COMMIT');

    // 4. Sync website
    syncProductsNow([shopProd.id]).catch(() => {});

    res.json({ ok: true, returned_qty: returnQty, warehouse_item_id: whItemId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Return to warehouse error:', err);
    res.status(500).json({ error: 'خطأ أثناء الإرجاع: ' + err.message });
  } finally {
    client.release();
  }
});

// POST /api/products/movements/backfill — force sync/backfill all past sales and returns into movement logs
app.post(`${BASE}/api/products/movements/backfill`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
  try {
    // Self-heal: ensure table exists before backfill
    await posDb.query(`CREATE TABLE IF NOT EXISTS product_movement_logs (
      id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL, movement_type TEXT NOT NULL,
      reference_id INTEGER, reference_title TEXT, selected_option TEXT, quantity_change INTEGER NOT NULL,
      quantity_before INTEGER NOT NULL DEFAULT 0, quantity_after INTEGER NOT NULL DEFAULT 0,
      unit_price NUMERIC DEFAULT 0, unit_cost NUMERIC DEFAULT 0, user_name TEXT, notes TEXT,
      date TEXT DEFAULT (NOW()::text), created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
    const count = await backfillHistoricalMovements(true);
    res.json({ ok: true, synced: count || 0 });
  } catch (err) {
    console.error('[Movements] Manual backfill error:', err.message);
    res.json({ ok: false, synced: 0, error: err.message });
  }
});

// GET /api/products/movements — get product movement audit logs
app.get(`${BASE}/api/products/movements`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
  try {
    // Self-heal: ensure table exists
    try {
      await posDb.query(`CREATE TABLE IF NOT EXISTS product_movement_logs (
        id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL, movement_type TEXT NOT NULL,
        reference_id INTEGER, reference_title TEXT, selected_option TEXT, quantity_change INTEGER NOT NULL,
        quantity_before INTEGER NOT NULL DEFAULT 0, quantity_after INTEGER NOT NULL DEFAULT 0,
        unit_price NUMERIC DEFAULT 0, unit_cost NUMERIC DEFAULT 0, user_name TEXT, notes TEXT,
        date TEXT DEFAULT (NOW()::text), created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
    } catch (tblErr) {
      console.error('[Movements] Table creation error (non-fatal):', tblErr.message);
    }

    // Auto-backfill if empty (non-blocking, won't crash)
    try {
      const { rows: [chk] } = await posDb.query('SELECT COUNT(*) as count FROM product_movement_logs');
      if (parseInt(chk?.count || 0, 10) === 0) {
        try { await backfillHistoricalMovements(true); } catch (bfErr) {
          console.error('[Movements] Backfill error (non-fatal):', bfErr.message);
        }
      }
    } catch (_) {}

    // Build query with filters
    const { q, type, date_from, date_to, limit = 500 } = req.query;
    let where = 'WHERE 1=1';
    const params = [];

    if (q && q.trim()) {
      params.push(`%${q.trim().toLowerCase()}%`);
      where += ` AND (LOWER(product_name) LIKE $${params.length} OR LOWER(COALESCE(selected_option,'')) LIKE $${params.length} OR LOWER(COALESCE(reference_title,'')) LIKE $${params.length})`;
    }
    if (type && type.trim()) {
      params.push(type.trim());
      where += ` AND movement_type = $${params.length}`;
    }
    if (date_from) {
      params.push(date_from);
      where += ` AND COALESCE(created_at, NOW())::date >= $${params.length}::date`;
    }
    if (date_to) {
      params.push(date_to);
      where += ` AND COALESCE(created_at, NOW())::date <= $${params.length}::date`;
    }

    params.push(parseInt(limit, 10) || 500);
    const sql = `SELECT * FROM product_movement_logs ${where} ORDER BY id DESC LIMIT $${params.length}`;
    const { rows } = await posDb.query(sql, params);
    return res.json({ logs: rows || [] });
  } catch (err) {
    console.error('[Movements] GET error:', err.message);
    // NEVER return 500 — always return valid empty result
    return res.json({ logs: [], error: err.message });
  }
});

// GET /api/reports/top-variants — Top-Selling Products & Variant Velocity Analytics
app.get(`${BASE}/api/reports/top-variants`, async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
  try {
    const period = req.query.period || 'month';
    const df = periodFilter(period, 's.date');

    // Aggregate sales grouped by product and selected_option
    const { rows: itemRows } = await posDb.query(
      `SELECT
         si.product_id,
         si.product_name,
         COALESCE(si.selected_option, '') as selected_option,
         SUM(si.quantity) as sold_qty,
         SUM(si.quantity * si.unit_price) as revenue,
         SUM(si.quantity * (si.unit_price - COALESCE(si.snapshot_purchase_price, 0))) as profit
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       WHERE ${df}
       GROUP BY si.product_id, si.product_name, COALESCE(si.selected_option, '')
       ORDER BY sold_qty DESC`
    );

    // Group by main product
    const productMap = {};
    for (const r of itemRows) {
      const pName = r.product_name;
      if (!productMap[pName]) {
        productMap[pName] = {
          product_id: r.product_id,
          product_name: pName,
          total_quantity: 0,
          total_revenue: 0,
          total_profit: 0,
          category: 'عام',
          current_stock: 0,
          variants_breakdown: []
        };
      }
      const q = parseInt(r.sold_qty || 0, 10);
      const rev = parseFloat(r.revenue || 0);
      const prof = parseFloat(r.profit || 0);

      productMap[pName].total_quantity += q;
      productMap[pName].total_revenue += rev;
      productMap[pName].total_profit += prof;

      if (r.selected_option) {
        productMap[pName].variants_breakdown.push({
          selected_option: r.selected_option,
          quantity: q,
          revenue: rev,
          profit: prof
        });
      }
    }

    // Attach current stock and category for products
    const productList = Object.values(productMap);
    if (productList.length > 0) {
      const pIds = productList.map(p => p.product_id).filter(Boolean);
      if (pIds.length > 0) {
        const placeholders = pIds.map((_, i) => `$${i + 1}`).join(',');
        const { rows: stockRows } = await posDb.query(
          `SELECT id, quantity, category FROM products WHERE id IN (${placeholders})`,
          pIds
        );
        const stockMap = {};
        stockRows.forEach(sr => { stockMap[sr.id] = sr; });
        productList.forEach(p => {
          if (p.product_id && stockMap[p.product_id]) {
            p.current_stock = stockMap[p.product_id].quantity || 0;
            p.category = stockMap[p.product_id].category || 'عام';
          }
        });
      }
    }

    // Sort by total quantity descending
    productList.sort((a, b) => b.total_quantity - a.total_quantity);

    res.json({ products: productList });
  } catch (err) {
    console.error('Top variants report error:', err);
    res.status(500).json({ error: 'خطأ داخلي' });
  }
});

// ── Backfill Historical Movements from existing Sales & Returns ───────────────
async function backfillHistoricalMovements(force = false) {
  try {
    const { rows: [chk] } = await posDb.query('SELECT COUNT(*) as count FROM product_movement_logs');
    const existingCount = parseInt(chk?.count || 0, 10);
    if (existingCount === 0 || force) {
      console.log('[Movements] Syncing historical product movements from past sales and returns...');
      
      // 1. Backfill Sales
      const { rowCount: salesAdded } = await posDb.query(`
        INSERT INTO product_movement_logs (
          product_id, product_name, movement_type, reference_id, reference_title,
          selected_option, quantity_change, quantity_before, quantity_after,
          unit_price, unit_cost, user_name, notes, date, created_at
        )
        SELECT
          si.product_id,
          COALESCE(si.product_name, 'صنف'),
          'sale' AS movement_type,
          s.id AS reference_id,
          'فاتورة مبيعات #' || s.id AS reference_title,
          si.selected_option,
          -COALESCE(si.quantity, 1) AS quantity_change,
          0 AS quantity_before,
          0 AS quantity_after,
          COALESCE(si.unit_price, 0) AS unit_price,
          COALESCE(si.snapshot_purchase_price, 0) AS unit_cost,
          COALESCE(u.username, 'كاشير') AS user_name,
          'مبيعات سابقة للعميل: ' || COALESCE(s.customer_name, 'نقدي') AS notes,
          COALESCE(s.date, NOW()::text) AS date,
          NOW() AS created_at
        FROM sale_items si
        JOIN sales s ON s.id = si.sale_id
        LEFT JOIN users u ON u.id = s.cashier_id
        WHERE NOT EXISTS (
          SELECT 1 FROM product_movement_logs pml
          WHERE pml.movement_type = 'sale'
            AND pml.reference_id = s.id
            AND (pml.product_id = si.product_id OR (pml.product_id IS NULL AND si.product_id IS NULL))
            AND COALESCE(pml.selected_option, '') = COALESCE(si.selected_option, '')
        )
        ORDER BY s.id ASC
      `).catch(e => { console.error('Sales backfill err:', e.message); return { rowCount: 0 }; });

      // 2. Backfill Returns
      const { rowCount: returnsAdded } = await posDb.query(`
        INSERT INTO product_movement_logs (
          product_id, product_name, movement_type, reference_id, reference_title,
          selected_option, quantity_change, quantity_before, quantity_after,
          unit_price, unit_cost, user_name, notes, date, created_at
        )
        SELECT
          ri.product_id,
          COALESCE(ri.product_name, 'صنف'),
          'return' AS movement_type,
          r.sale_id AS reference_id,
          'مرتجع إذن #' || r.id || ' فاتورة #' || r.sale_id AS reference_title,
          NULL AS selected_option,
          COALESCE(ri.quantity, 1) AS quantity_change,
          0 AS quantity_before,
          0 AS quantity_after,
          COALESCE(ri.unit_price, 0) AS unit_price,
          0 AS unit_cost,
          COALESCE(u.username, 'كاشير') AS user_name,
          'مرتجع سابق: ' || COALESCE(r.reason, 'بدون سبب') AS notes,
          COALESCE(r.date, NOW()::text) AS date,
          NOW() AS created_at
        FROM return_items ri
        JOIN returns r ON r.id = ri.return_id
        LEFT JOIN users u ON u.id = r.processed_by
        WHERE NOT EXISTS (
          SELECT 1 FROM product_movement_logs pml
          WHERE pml.movement_type = 'return'
            AND pml.reference_id = r.sale_id
            AND (pml.product_id = ri.product_id OR (pml.product_id IS NULL AND ri.product_id IS NULL))
        )
        ORDER BY r.id ASC
      `).catch(e => { console.error('Returns backfill err:', e.message); return { rowCount: 0 }; });

      const totalSynced = (salesAdded || 0) + (returnsAdded || 0);
      console.log(`[Movements] Sync complete: ${totalSynced} rows inserted ✓`);
      return totalSynced;
    }
    return 0;
  } catch (err) {
    console.error('Backfill movements error:', err.message);
    return 0;
  }
}

// Register W5 Courier, Driver App & Live GPS Tracking Routes
registerCourierRoutes(app, { posDb, BASE, isMgr, webCors, renderPage, getSettings, webpush });
const { clinicCache } = registerClinicFoundationRoutes(app, { posDb, BASE, webCors });
registerClinicManagementRoutes(app, { posDb, BASE, webCors, clinicCache });
registerClinicDashboardRoutes(app, { posDb, BASE, webCors });
registerClinicClinicalRoutes(app, { posDb, BASE, webCors });
setTimeout(() => { ensureClinicFoundationSchema(posDb).catch(e => console.error('[ClinicFoundation Schema Error]:', e.message)); }, 2000);
registerTreasuryRoutes(app, { posDb, BASE, isMgr, hasPerm, renderPage });
registerInstallmentRoutes(app, {
  posDb,
  BASE,
  isMgr,
  hasPerm,
  renderPage,
  ensureTreasuryTables,
  recordTreasuryTx,
  normalizeWalletCode,
  computeSaleProfitRatio,
  safeUpdateSaleCreditStatus,
  safeInsertCustomerPayment,
  clearManualDebtsIfZero,
});
registerResearchRoutes(app, {
  posDb,
  dentrustDb,
  BASE,
  webCors,
  isMgr,
  geminiApiKey: GEMINI_API_KEY,
  multer,
  supabaseBase: SUPABASE_BASE,
  supabaseServiceKey: SUPABASE_SERVICE_KEY,
  uploadDir: UPLOAD_FOLDER,
});

// ── Start Server ──────────────────────────────────────────────────────────────

async function main() {
  if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
    console.error('FATAL: SESSION_SECRET environment variable is not set. Set it before running in production.');
    process.exit(1);
  }
  try {
    assertProductionTokenSecret();
  } catch (secErr) {
    console.error(secErr.message);
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error('FATAL: DATABASE_URL environment variable is not set.');
    process.exit(1);
  }
  try {
    await initDb();
    startLoginAttemptsCleanupJob(posDb);
    // Keep RLS settings managed in Supabase — never disable RLS from startup code.

    // [SECURITY] إنهاء وطرد كافة الجلسات النشطة من قاعدة البيانات فور بدء التشغيل (في الإنتاج فقط)
    if (process.env.SKIP_STARTUP_PURGE !== '1') {
      try {
        const purge = await sessionDb.query('DELETE FROM pos_data.session');
        await posDb.query("UPDATE user_sessions SET logout_at=NOW()::text WHERE logout_at IS NULL").catch(() => {});
        console.log(`[SECURITY STARTUP] All active sessions terminated successfully (${purge.rowCount} sessions cleared).`);
      } catch (purgeErr) {
        console.error('[SECURITY STARTUP] Session purge warning:', purgeErr.message);
      }
    } else {
      console.log('[LOCAL PREVIEW] Skipped startup session purge so live sessions remain active.');
    }


    // Ensure new warehouse & movement logs tables exist on posDb schema
    await posDb.query(`CREATE TABLE IF NOT EXISTS warehouse_items (
      id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL,
      barcode TEXT, category TEXT, cost_price NUMERIC DEFAULT 0, sale_price NUMERIC DEFAULT 0,
      quantity INTEGER DEFAULT 0, variants JSONB, checkbox_values JSONB, description TEXT DEFAULT '', expiry_date TEXT DEFAULT '', notes TEXT,
      created_at TEXT DEFAULT (NOW()::text), updated_at TEXT DEFAULT (NOW()::text)
    )`).catch(() => {});
    await posDb.query(`ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''`).catch(() => {});
    await posDb.query(`ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS expiry_date TEXT DEFAULT ''`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS warehouse_batches (
      id SERIAL PRIMARY KEY,
      warehouse_item_id INTEGER REFERENCES warehouse_items(id) ON DELETE CASCADE,
      product_id INTEGER,
      batch_number TEXT,
      quantity INTEGER NOT NULL DEFAULT 0,
      cost_price NUMERIC DEFAULT 0,
      expiry_date TEXT,
      notes TEXT,
      checkbox_values JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
    await posDb.query(`ALTER TABLE warehouse_batches ADD COLUMN IF NOT EXISTS checkbox_values JSONB`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS product_cost_batches (
      id SERIAL PRIMARY KEY,
      product_id INTEGER NOT NULL,
      selected_option TEXT,
      quantity INTEGER NOT NULL DEFAULT 0,
      remaining_quantity INTEGER NOT NULL DEFAULT 0,
      cost_price NUMERIC DEFAULT 0,
      expiry_date TEXT,
      source TEXT DEFAULT 'warehouse_transfer',
      reference_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});
    await posDb.query(`ALTER TABLE product_cost_batches ADD COLUMN IF NOT EXISTS selected_option TEXT`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS warehouse_transfers (
      id SERIAL PRIMARY KEY, warehouse_item_id INTEGER, product_id INTEGER, product_name TEXT NOT NULL,
      selected_option TEXT, quantity INTEGER NOT NULL, cost_price NUMERIC DEFAULT 0, sale_price NUMERIC DEFAULT 0,
      transferred_by INTEGER, transferred_by_name TEXT, notes TEXT, date TEXT DEFAULT (NOW()::text)
    )`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS product_movement_logs (
      id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL, movement_type TEXT NOT NULL,
      reference_id INTEGER, reference_title TEXT, selected_option TEXT, quantity_change INTEGER NOT NULL,
      quantity_before INTEGER NOT NULL DEFAULT 0, quantity_after INTEGER NOT NULL DEFAULT 0,
      unit_price NUMERIC DEFAULT 0, unit_cost NUMERIC DEFAULT 0, user_name TEXT, notes TEXT,
      date TEXT DEFAULT (NOW()::text), created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    await backfillHistoricalMovements(false).catch(() => {});

    // Fix: ensure 'reason' column exists on customer_manual_debts
    await posDb.query(`ALTER TABLE customer_manual_debts ADD COLUMN IF NOT EXISTS reason TEXT DEFAULT ''`).catch(() => {});
    // Fix: ensure extra_profits table exists (fallback if initDb ran before this migration)
    await posDb.query(`CREATE TABLE IF NOT EXISTS extra_profits (id SERIAL PRIMARY KEY, title TEXT NOT NULL, amount NUMERIC NOT NULL, date TEXT DEFAULT (CURRENT_DATE::text))`).catch(() => {});

    // Fix: ensure 'details' and 'is_hidden_from_website' columns exist on posDb.products with safe defaults
    await posDb.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS details TEXT NOT NULL DEFAULT ''`).catch(() => {});
    await posDb.query(`ALTER TABLE products ALTER COLUMN details SET DEFAULT ''`).catch(() => {});
    await posDb.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE`).catch(() => {});
    await posDb.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS gender TEXT DEFAULT 'unisex'`).catch(() => {});
    await posDb.query(`ALTER TABLE public.products ADD COLUMN IF NOT EXISTS gender TEXT DEFAULT 'unisex'`).catch(() => {});

    // Sync all hidden products to section='hidden' on startup
    await posDb.query(`
      UPDATE public.products 
      SET orig_section = COALESCE(NULLIF(section, 'hidden'), orig_section, 'dental'),
          section = 'hidden',
          is_hidden = true,
          hidden = true,
          is_active = false
      WHERE (is_hidden_from_website = true OR is_hidden = true OR hidden = true) AND section != 'hidden'
    `).catch(() => {});

    // Auto-sync product purchase_price from active product_cost_batches if all active batches have the same cost
    await posDb.query(`
      UPDATE public.products p
      SET purchase_price = b.active_cost
      FROM (
        SELECT product_id, MIN(cost_price) as active_cost
        FROM pos_data.product_cost_batches
        WHERE remaining_quantity > 0
        GROUP BY product_id
        HAVING COUNT(DISTINCT cost_price) = 1
      ) b
      WHERE p.id = b.product_id AND b.active_cost > 0
    `).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS customer_manual_debts (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      amount DECIMAL(10,2) NOT NULL,
      reason TEXT DEFAULT '',
      date TIMESTAMPTZ DEFAULT NOW()
    )`);
    await posDb.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      customer_id INTEGER,
      customer_phone TEXT,
      customer_code TEXT,
      customer_name TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await posDb.query(`
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_id INTEGER;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_phone TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_code TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS customer_name TEXT;
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_agent TEXT;
    `).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS push_notifications_log (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT,
      target_type TEXT DEFAULT 'all',
      target_info TEXT,
      sent_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      sent_by TEXT DEFAULT 'system',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    await posDb.query(`CREATE TABLE IF NOT EXISTS push_automation_settings (
      key TEXT PRIMARY KEY,
      enabled BOOLEAN DEFAULT true,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT DEFAULT 'https://dentrust.site',
      cron_expression TEXT,
      extra_config JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`).catch(() => {});

    // Seed default automation campaigns if not already present
    await posDb.query(`
      INSERT INTO push_automation_settings (key, enabled, title, body, url, cron_expression, extra_config)
      VALUES 
        ('thursday_restock', true, 'دكتورنا العزيز.. شيكت على نواقص عيادتك؟ 🩺', 'اطلب نواقصك الآن من DenTrust وطلبيتك توصلك في غمضة عين قبل زحمة بداية الأسبوع ⚡', 'https://dentrust.site', '30 15 * * 4', '{}'::jsonb),
        ('saturday_race', true, 'سباق أسرع دكتور بدأ الآن! 🏁⚡', 'أول أوردر كاش هيتطلب على DenTrust النهاردة هياخد خصم 5% فوري! السباق ساري حتى الساعة 3:00 عصراً.. مين الدكتور الأسرع النهاردة؟ 🚀', 'https://dentrust.site', '0 13 * * 6', '{"manual_invoice_discount": true}'::jsonb),
        ('debt_reminder', true, 'تذكير ودي بحسابك لدى DenTrust 💼', 'دكتور {name}، رصيد الحساب المتبقي طرفكم {debt} ج.م. متاح السداد عبر إنستاباي، فودافون كاش، أو نقداً مع مندوب الطلبية القادمة ✨', 'https://dentrust.site', '0 14 * * 0', '{"min_debt": 100}'::jsonb),
        ('loyalty_points', true, 'يا دكتور.. نقاط مكافآتك في انتظارك! 🎁', 'عندك {points} نقطة مكافأة في حسابك لدى DenTrust! متسيبهمش واستخدمهم كاش في طلبك القادم ووفر فوراً ⚡', 'https://dentrust.site', '30 22 * * *', '{"min_points": 50}'::jsonb)
      ON CONFLICT (key) DO NOTHING
    `).catch(() => {});

    await initPriceTracker();
    await seedManager();
    // ── Sync Queue table — تسجّل الـ sales اللي فشل sync بتاعتها ──
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS sync_queue (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL,
        payload JSONB NOT NULL,
        attempts INTEGER DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        next_retry_at TIMESTAMPTZ DEFAULT NOW()
      )
    `).catch(() => {});

    // ── Retry cron: كل 5 دقايق يحاول يبعت اللي في القايمة ──
    setInterval(async () => {
      try {
        const { rows } = await posDb.query(
          `SELECT * FROM sync_queue WHERE next_retry_at <= NOW() AND attempts < 10 ORDER BY created_at LIMIT 10`
        );
        for (const row of rows) {
          try {
            const d = row.payload;
            if (row.type === 'sale_to_supabase') {
              await syncSaleToSupabase(d.posCustomerId, d.posCustomerName, d.saleId, d.totalAmount, d.paymentMethod, d.splitData, d.items);
            }
            // نجح — امسحه من القايمة
            await posDb.query('DELETE FROM sync_queue WHERE id=$1', [row.id]).catch(() => {});
          } catch (retryErr) {
            // فشل تاني — زوّد المحاولات وأجّل الـ retry
            const nextRetry = new Date(Date.now() + Math.min(300000 * (row.attempts + 1), 3600000));
            await posDb.query(
              'UPDATE sync_queue SET attempts=$1, last_error=$2, next_retry_at=$3 WHERE id=$4',
              [row.attempts + 1, retryErr.message, nextRetry.toISOString(), row.id]
            ).catch(() => {});
          }
        }
      } catch (_) {}
    }, 5 * 60 * 1000); // كل 5 دقايق

    // ── تنبيه انتهاء الصلاحية: يشتغل يوميًا الساعة 8 الصبح (توقيت السيرفر) ──
    cron.schedule('0 8 * * *', () => { checkExpiryAndNotify().catch(() => {}); });

    // ── تقرير الإغلاق اليومي الشامل: يشتغل يوميًا الساعة 11:00 مساءً بتوقيت القاهرة ──
    cron.schedule('0 23 * * *', () => { sendDailyClosingReportNotification().catch(() => {}); }, { timezone: 'Africa/Cairo' });

    // ── تذكير الجرد المسائي السريع لخامات العيادة: يشتغل يومياً الساعة 10:00 مساءً بتوقيت القاهرة ──
    cron.schedule('0 22 * * *', async () => {
      try {
        const { rows: doctorsWithTray } = await posDb.query(`
          SELECT DISTINCT c.id, c.name, c.phone
          FROM active_work_tray awt
          JOIN customers c ON c.id = awt.customer_id
          WHERE awt.status = 'active'
        `);
        for (const doc of doctorsWithTray) {
          await sendPushNotification({
            title: '🌙 جرد خامات الكرسي السريع (دقيقة واحدة)',
            body: `مساء الخير دكتور ${doc.name}، راجع نسب خامات الشغل المفتوحة اليوم لتأمين نواقص عيادتك لبكرة ✨`,
            url: 'https://dentrust.site/my-account?tab=clinic_os&sub=tray&closing=1',
            tag: 'nightly-closing-check',
            targetType: 'customer',
            targetCustomerId: doc.id,
            targetPhone: doc.phone,
            sentBy: 'نظام الجرد المسائي الآلي'
          }).catch(() => {});
        }
      } catch (err) {
        console.error('[Nightly closing check error]:', err.message);
      }
    }, { timezone: 'Africa/Cairo' });


    // ── الحملات التلقائية المجدولة لإشعارات الويب ──
    // 1. خميس النواقص والتوصيل السريع (3:30 PM بتوقيت القاهرة)
    cron.schedule('30 15 * * 4', async () => {
      try {
        const { rows: [setting] } = await posDb.query("SELECT * FROM push_automation_settings WHERE key = 'thursday_restock' AND enabled = true");
        if (!setting) return;
        console.log('[Push Cron] Executing Thursday restock campaign...');
        await sendPushNotification({
          title: setting.title,
          body: setting.body,
          url: setting.url || 'https://dentrust.site',
          tag: 'thursday-restock',
          targetType: 'all',
          sentBy: 'حملة الخميس الآلية'
        });
      } catch (err) {
        console.error('[Push Cron Thursday error]:', err.message);
      }
    }, { timezone: 'Africa/Cairo' });

    // 2. سباق أسرع دكتور - كاش 5% (1:00 PM السبت بتوقيت القاهرة)
    cron.schedule('0 13 * * 6', async () => {
      try {
        const { rows: [setting] } = await posDb.query("SELECT * FROM push_automation_settings WHERE key = 'saturday_race' AND enabled = true");
        if (!setting) return;
        console.log('[Push Cron] Executing Saturday 5% first cash order race...');
        await sendPushNotification({
          title: setting.title,
          body: setting.body,
          url: setting.url || 'https://dentrust.site',
          tag: 'saturday-race',
          targetType: 'all',
          sentBy: 'سباق السبت الآلي'
        });
      } catch (err) {
        console.error('[Push Cron Saturday error]:', err.message);
      }
    }, { timezone: 'Africa/Cairo' });

    // 3. تذكير نقاط المكافآت الليلي (10:30 PM يومياً بتوقيت القاهرة)
    cron.schedule('30 22 * * *', async () => {
      try {
        const { rows: [setting] } = await posDb.query("SELECT * FROM push_automation_settings WHERE key = 'loyalty_points' AND enabled = true");
        if (!setting) return;
        console.log('[Push Cron] Executing daily loyalty points campaign...');
        await sendPushNotification({
          title: setting.title,
          body: setting.body,
          url: setting.url || 'https://dentrust.site',
          tag: 'daily-loyalty',
          targetType: 'loyalty',
          sentBy: 'حملة النقاط الآلية'
        });
      } catch (err) {
        console.error('[Push Cron Loyalty error]:', err.message);
      }
    }, { timezone: 'Africa/Cairo' });

    // 4. تذكير المديونيات الودي (Sunday 2:00 PM بتوقيت القاهرة)
    cron.schedule('0 14 * * 0', async () => {
      try {
        const { rows: [setting] } = await posDb.query("SELECT * FROM push_automation_settings WHERE key = 'debt_reminder' AND enabled = true");
        if (!setting) return;
        console.log('[Push Cron] Executing debt reminder campaign...');
        await sendPushNotification({
          title: setting.title,
          body: setting.body,
          url: setting.url || 'https://dentrust.site',
          tag: 'debt-reminder',
          targetType: 'debtors',
          sentBy: 'تذكير المديونيات الآلي'
        });
      } catch (err) {
        console.error('[Push Cron Debt error]:', err.message);
      }
    }, { timezone: 'Africa/Cairo' });

    // ── فحص العروض المنتهية دورياً كل دقيقة واستعادة السعر الأصلي المشطوب ──
    async function checkAndExpireOffers() {
      try {
        const { rows } = await posDb.query(`
          SELECT id, name as product_name, price, original_price, offer_expires_at
          FROM public.products
          WHERE is_offer = true
            AND offer_expires_at IS NOT NULL
            AND offer_expires_at <= NOW()
        `);
        if (rows && rows.length > 0) {
          console.log(`[Offers Worker] Found ${rows.length} expired offer(s), restoring original price...`);
          for (const p of rows) {
            const restoredPrice = (p.original_price && parseFloat(p.original_price) > 0)
              ? parseFloat(p.original_price)
              : parseFloat(p.price);
            await posDb.query(`
              UPDATE public.products
              SET price = $1,
                  is_offer = false,
                  original_price = NULL,
                  offer_expires_at = NULL
              WHERE id = $2
            `, [restoredPrice, p.id]).catch(() => {});
            console.log(`[Offers Worker] Product #${p.id} (${p.product_name}) offer expired -> Price restored to ${restoredPrice} EGP`);
          }
          invalidateBotProductsCache();
          cacheDel('site_products');
        }
      } catch (err) {
        console.warn('[Offers Worker error]:', err.message);
      }
    }
    setInterval(checkAndExpireOffers, 60 * 1000);
    setTimeout(checkAndExpireOffers, 3000);

    // Initialize automated push notifications cron jobs (Africa/Cairo)
    initPushCronJobs();

    app.get('/health', (req, res) => res.json({ status: 'ok', ts: Date.now() }));
    app.get('/api/healthz', (req, res) => res.json({ status: 'ok', ts: Date.now() }));
    // pre-warm AI model list so first user request is fast
    if (OPENROUTER_KEY) { fetchFreeModels().catch(() => {}); console.log('[AI] OpenRouter enabled — dynamic free model'); }
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`POS server running on port ${PORT} at ${BASE}`);
      const RENDER_URL = process.env.RENDER_EXTERNAL_URL;
      if (RENDER_URL) {
        const _m = RENDER_URL.startsWith('https') ? require('https') : require('http');
        setInterval(() => { _m.get(`${RENDER_URL}/health`, () => {}).on('error', () => {}); }, 14 * 60 * 1000);
        console.log('Keep-alive enabled:', RENDER_URL);
      }
    });
  } catch (err) {
    console.error('Startup error:', err);
    process.exit(1);
  }
}

main();
