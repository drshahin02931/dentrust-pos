'use strict';
const {
  signCourierToken,
  requireCourierAuth,
  verifyCustomerToken,
} = require('./customer-auth');
const { v4: uuidv4 } = require('uuid');

const DEFAULT_STORE_LAT = 31.111417; // العجمي - شارع فضة / مول عجمي ستار
const DEFAULT_STORE_LNG = 29.787056;
const DEFAULT_STORE_LABEL = 'العجمي - شارع فضة / مول عجمي ستار';

// Fallback area coordinates in Alexandria & major Egypt regions so even text-only addresses plot cleanly on the map
const AREA_COORDS_LOOKUP = [
  { keys: ['فضة', 'عجمي ستار', 'بوابة 8', 'agamy star', 'fadda'], lat: 31.111417, lng: 29.787056, area: 'العجمي - شارع فضة / عجمي ستار' },
  { keys: ['الحديد والصلب', 'حديد وصلب', 'الحديد و الصلب', 'iron and steel'], lat: 31.1060, lng: 29.7540, area: 'العجمي - الحديد والصلب' },
  { keys: ['الكيلو 21', 'كيلو 21', 'kilo 21', '21'], lat: 31.0890, lng: 29.7405, area: 'العجمي - الكيلو 21' },
  { keys: ['شهر العسل', 'shahr el asal'], lat: 31.1190, lng: 29.7955, area: 'العجمي - شهر العسل' },
  { keys: ['بيطاش', 'البيطاش', 'beitash', 'bitash'], lat: 31.1182, lng: 29.7945, area: 'العجمي - البيطاش' },
  { keys: ['بيانكي', 'bianki'], lat: 31.1235, lng: 29.7990, area: 'العجمي - بيانكي' },
  { keys: ['هانوفيل', 'الهانوفيل', 'hanoville'], lat: 31.1045, lng: 29.7768, area: 'العجمي - الهانوفيل' },
  { keys: ['ابو يوسف', 'أبو يوسف'], lat: 31.0955, lng: 29.7662, area: 'العجمي - أبو يوسف' },
  { keys: ['ابو تلات', 'أبو تلات'], lat: 31.0772, lng: 29.7340, area: 'العجمي - أبو تلات' },
  { keys: ['أكتوبر', 'اكتوبر', 'شاطئ النخيل', 'النخيل'], lat: 31.0695, lng: 29.7235, area: 'العجمي - 6 أكتوبر / النخيل' },
  { keys: ['العجمي', 'عجمي', 'agamy'], lat: 31.111417, lng: 29.787056, area: 'العجمي - الإسكندرية' },
  { keys: ['الدخيلة', 'دخيلة'], lat: 31.1408, lng: 29.8185, area: 'الدخيلة' },
  { keys: ['الورديان', 'ورديان', 'المكس'], lat: 31.1610, lng: 29.8555, area: 'المكس / الورديان' },
  { keys: ['محطة الرمل', 'رمل', 'المنشية', 'بحري'], lat: 31.2015, lng: 29.9010, area: 'محطة الرمل / المنشية' },
  { keys: ['الأزاريطة', 'الازاريطة', 'الشاطبي', 'كلية طب الأسنان', 'السلطان حسين'], lat: 31.2068, lng: 29.9145, area: 'الأزاريطة / الشاطبي' },
  { keys: ['سموحة', 'smouha'], lat: 31.2136, lng: 29.9462, area: 'سموحة' },
  { keys: ['سيدي جابر', 'sidi gaber'], lat: 31.2198, lng: 29.9422, area: 'سيدي جابر' },
  { keys: ['كليوباترا', 'سبورتنج', 'الابراهيمية', 'الإبراهيمية'], lat: 31.2165, lng: 29.9325, area: 'الإبراهيمية / سبورتنج' },
  { keys: ['محرم بك'], lat: 31.1895, lng: 29.9212, area: 'محرم بك' },
  { keys: ['رشدي', 'مصطفى كامل', 'كفر عبده', 'ستانلي', 'سابا باشا'], lat: 31.2292, lng: 29.9515, area: 'رشدي / كفر عبده' },
  { keys: ['جليم', 'زيزينيا', 'سان ستيفانو', 'جناكليس', 'لوران'], lat: 31.2422, lng: 29.9690, area: 'جليم / سان ستيفانو' },
  { keys: ['سيدي بشر', 'فيكتوريا', 'فكتوريا', 'السيوف'], lat: 31.2570, lng: 29.9885, area: 'سيدي بشر / السيوف' },
  { keys: ['ميامي', 'العصافرة'], lat: 31.2688, lng: 30.0020, area: 'ميامي / العصافرة' },
  { keys: ['المندرة', 'المنتزه', 'المعمورة'], lat: 31.2815, lng: 30.0178, area: 'المندرة / المنتزه' },
  { keys: ['مدينة نصر', 'nasr city'], lat: 30.0511, lng: 31.3656, area: 'القاهرة - مدينة نصر' },
  { keys: ['المعادي', 'maadi'], lat: 29.9602, lng: 31.2569, area: 'القاهرة - المعادي' },
  { keys: ['المهندسين', 'الدقي'], lat: 30.0561, lng: 31.2015, area: 'الجيزة - الدقي / المهندسين' },
  { keys: ['الاسكندرية', 'الإسكندرية', 'alexandria'], lat: 31.2001, lng: 29.9187, area: 'الإسكندرية' },
];

function haversineKm(lat1, lng1, lat2, lng2) {
  const a1 = parseFloat(lat1), o1 = parseFloat(lng1), a2 = parseFloat(lat2), o2 = parseFloat(lng2);
  if ([a1, o1, a2, o2].some(x => Number.isNaN(x))) return null;
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(a2 - a1);
  const dLon = toRad(o2 - o1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 100) / 100;
}

function toYmd(val) {
  if (!val) return '';
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? '' : val.toISOString().slice(0, 10);
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

// Driver commission for one order: fixed per-order fee if set on the courier,
// otherwise 100% of the invoice delivery fee. Excluded orders pay nothing.
function orderFee(courier, order) {
  if (order && order.courier_fee_excluded) return 0;
  const fixed = courier && courier.fixed_fee != null && courier.fixed_fee !== '' ? parseFloat(courier.fixed_fee) : null;
  if (fixed != null && !Number.isNaN(fixed)) return Math.max(0, fixed);
  return Math.max(0, parseFloat(order?.delivery_amount || 0));
}

function estimateEtaMinutes(distanceKm) {
  if (distanceKm == null || Number.isNaN(distanceKm)) return null;
  // Average urban speed in Alexandria ~24 km/h (2.5 min/km) + 2 min prep buffer
  return Math.max(2, Math.round(distanceKm * 2.5 + 2));
}

function resolveCoordsFromAddressText(addrText, cityText, offsetSeed = 0) {
  const hay = `${addrText || ''} ${cityText || ''}`.toLowerCase();
  for (const entry of AREA_COORDS_LOOKUP) {
    if (entry.keys.some(k => hay.includes(k.toLowerCase()))) {
      // Tiny deterministic offset so multiple stops in the same district don't stack on identical pixels
      const jitter = ((offsetSeed % 5) - 2) * 0.0012;
      return { lat: entry.lat + jitter, lng: entry.lng - jitter, area: entry.area, matched: true };
    }
  }
  const jitter = ((offsetSeed % 7) - 3) * 0.0025;
  return {
    lat: DEFAULT_STORE_LAT + 0.0065 + jitter,
    lng: DEFAULT_STORE_LNG + 0.0085 - jitter,
    area: (cityText || 'العجمي - الإسكندرية').trim(),
    matched: false,
  };
}

function extractAreaLabel(addrText, cityText) {
  const hay = `${addrText || ''} ${cityText || ''}`.toLowerCase();
  for (const entry of AREA_COORDS_LOOKUP) {
    if (entry.keys.some(k => hay.includes(k.toLowerCase()))) {
      return entry.area;
    }
  }
  if (addrText && addrText.includes(' - ')) {
    const parts = addrText.split(' - ').map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) return `${parts[0]} - ${parts[1]}`;
  }
  return (cityText || 'منطقة توصيل').trim();
}

async function getStoreLocation(posDb, getSettings) {
  const st = await getSettings().catch(() => ({}));
  const lat = parseFloat(st.store_lat);
  const lng = parseFloat(st.store_lng);
  return {
    lat: !Number.isNaN(lat) && lat !== 0 ? lat : DEFAULT_STORE_LAT,
    lng: !Number.isNaN(lng) && lng !== 0 ? lng : DEFAULT_STORE_LNG,
    label: st.store_location_label || DEFAULT_STORE_LABEL,
  };
}

async function ensureCourierSchemaAndSeed(posDb) {
  await posDb.query(`
    CREATE TABLE IF NOT EXISTS couriers (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      username TEXT,
      pin_code TEXT NOT NULL DEFAULT '1234',
      vehicle_info TEXT DEFAULT 'موتوسيكل',
      is_active BOOLEAN DEFAULT TRUE,
      is_online BOOLEAN DEFAULT FALSE,
      current_lat NUMERIC,
      current_lng NUMERIC,
      last_ping_at TIMESTAMPTZ,
      push_subscription JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `).catch(() => {});

  const alterCols = [
    "ALTER TABLE couriers ADD COLUMN IF NOT EXISTS username TEXT",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS courier_id INTEGER",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivery_status TEXT DEFAULT 'none'",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS tracking_token TEXT",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS driver_collected_cash NUMERIC DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS driver_collected_instapay NUMERIC DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS driver_collected_vodafone NUMERIC DEFAULT 0",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS driver_collection_notes TEXT",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS custody_settled BOOLEAN DEFAULT FALSE",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS custody_settled_at TIMESTAMPTZ",
    "ALTER TABLE sales ADD COLUMN IF NOT EXISTS route_order INTEGER DEFAULT 0",
    "ALTER TABLE couriers ADD COLUMN IF NOT EXISTS last_moved_at TIMESTAMPTZ",
    "ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
    "ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
    "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
    "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
  ];
  for (const sql of alterCols) {
    await posDb.query(sql).catch(() => {});
  }

  // Seed official store HQ location in Agamy if missing
  await posDb.query(
    `INSERT INTO store_settings (key, value) VALUES ('store_lat', $1), ('store_lng', $2), ('store_location_label', $3) ON CONFLICT (key) DO NOTHING`,
    [String(DEFAULT_STORE_LAT), String(DEFAULT_STORE_LNG), DEFAULT_STORE_LABEL]
  ).catch(() => {});

  // Earnings model: optional fixed fee per delivered order + per-order exclusion flag
  await posDb.query("ALTER TABLE couriers ADD COLUMN IF NOT EXISTS fixed_fee NUMERIC").catch(() => {});
  await posDb.query("ALTER TABLE sales ADD COLUMN IF NOT EXISTS courier_fee_excluded BOOLEAN DEFAULT FALSE").catch(() => {});

  // One-time cleanup: remove any demo couriers that were auto-seeded earlier
  await posDb.query(
    `DELETE FROM sales WHERE id IN (9901, 9902) AND tracking_token IN ('demo-bitash','demo-hanoville')`
  ).catch(() => {});
  await posDb.query(
    `DELETE FROM couriers
     WHERE username IN ('ahmed','mahmoud') AND pin_code IN ('1111','2222')
       AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.courier_id = couriers.id)`
  ).catch(() => {});
  await posDb.query("UPDATE couriers SET username=COALESCE(NULLIF(username,''), phone) WHERE username IS NULL OR username=''").catch(() => {});

  // Idempotent DB repair for edited Vodafone Cash invoices where amount_received/payment_split stayed larger than total_amount (e.g. #529)
  await posDb.query(
    `UPDATE sales
     SET amount_received = total_amount,
         change_due = 0,
         vodafone_fee = CEIL(total_amount * 0.01),
         payment_split = json_build_object(
           'cash', 0,
           'instapay', 0,
           'vodafone', total_amount,
           'vodafone_gross', total_amount + CEIL(total_amount * 0.01),
           'vodafone_fee', CEIL(total_amount * 0.01),
           'credit', 0
         )::text
     WHERE payment_method = 'vodafone'
       AND COALESCE(amount_received, 0) > total_amount`
  ).catch(() => {});

  // Upsert real driver: د. تقي الدين ابراهيم (username: takey, pin: 2555, fixed_fee: 35 EGP/order)
  let { rows: [takeyRow] } = await posDb.query(
    `SELECT * FROM couriers WHERE LOWER(COALESCE(username,''))='takey' OR name LIKE '%تقي الدين%' ORDER BY id ASC LIMIT 1`
  ).catch(() => ({ rows: [] }));

  if (takeyRow) {
    const upd = await posDb.query(
      `UPDATE couriers
       SET name='د. تقي الدين ابراهيم',
           username='takey',
           pin_code='2555',
           vehicle_info=COALESCE(NULLIF(vehicle_info,''), 'موتوسيكل'),
           fixed_fee=35,
           is_active=TRUE
       WHERE id=$1 RETURNING *`,
      [takeyRow.id]
    ).catch(() => ({ rows: [takeyRow] }));
    takeyRow = upd.rows[0] || takeyRow;
  } else {
    const ins = await posDb.query(
      `INSERT INTO couriers (name, phone, username, pin_code, vehicle_info, fixed_fee, is_active, is_online, current_lat, current_lng, last_ping_at)
       VALUES ('د. تقي الدين ابراهيم', '—', 'takey', '2555', 'موتوسيكل', 35, TRUE, FALSE, $1, $2, NOW()) RETURNING *`,
      [DEFAULT_STORE_LAT, DEFAULT_STORE_LNG]
    ).catch(() => ({ rows: [] }));
    takeyRow = ins.rows[0] || null;
  }

  // Auto-link all delivered orders of this month at 35 EGP except 2 excluded orders (idempotent once per month)
  if (takeyRow) {
    const monthKey = 'takey_backfill_' + new Date().toISOString().slice(0, 7);
    const { rows: [flagRow] } = await posDb.query(
      `SELECT value FROM store_settings WHERE key=$1`,
      [monthKey]
    ).catch(() => ({ rows: [] }));

    if (!flagRow) {
      await posDb.query(
        `UPDATE sales
         SET courier_id=$1,
             delivery_status='delivered',
             delivered_at=COALESCE(delivered_at, date::timestamptz),
             assigned_at=COALESCE(assigned_at, date::timestamptz),
             custody_settled=TRUE,
             courier_fee_excluded=COALESCE(courier_fee_excluded, FALSE)
         WHERE date::date >= DATE_TRUNC('month', CURRENT_DATE)
           AND (delivery_type = 'delivery' OR COALESCE(delivery_amount, 0) > 0)
           AND payment_method <> 'refund'
           AND (courier_id IS NULL OR courier_id = $1)
           AND COALESCE(delivery_status, 'none') NOT IN ('assigned', 'picked_up')`,
        [takeyRow.id]
      ).catch(() => {});

      await posDb.query(
        `INSERT INTO store_settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO UPDATE SET value='1'`,
        [monthKey]
      ).catch(() => {});
    }
  }
}

async function sendCourierPush(posDb, webpush, courierId, title, body, url) {
  if (!webpush || !courierId) return;
  try {
    const { rows: [c] } = await posDb.query('SELECT push_subscription, username FROM couriers WHERE id=$1', [courierId]);
    if (!c || !c.push_subscription) return;
    const sub = typeof c.push_subscription === 'string' ? JSON.parse(c.push_subscription) : c.push_subscription;
    if (!sub || !sub.endpoint) return;
    const payload = JSON.stringify({
      title: title || '🛵 طلبية توصيل جديدة — DenTrust',
      body: body || 'تم تخصيص أوردر توصيل جديد لك الآن',
      url: url || `/driver/${c.username || 'takey'}`,
      icon: '/static/icon-192.png',
    });
    await webpush.sendNotification(sub, payload).catch(async (err) => {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        await posDb.query('UPDATE couriers SET push_subscription=NULL WHERE id=$1', [courierId]).catch(() => {});
      }
    });
  } catch (_) {}
}

async function resolveSaleClinicCoords(posDb, saleRow) {
  if (saleRow.clinic_lat != null && saleRow.clinic_lng != null) {
    const lat = parseFloat(saleRow.clinic_lat);
    const lng = parseFloat(saleRow.clinic_lng);
    if (!Number.isNaN(lat) && !Number.isNaN(lng)) return { lat, lng };
  }
  if (saleRow.customer_id) {
    const { rows: [cust] } = await posDb.query(
      'SELECT clinic_lat, clinic_lng, address, city, region, addresses FROM customers WHERE id=$1',
      [saleRow.customer_id]
    ).catch(() => ({ rows: [] }));
    if (cust) {
      if (cust.clinic_lat != null && cust.clinic_lng != null) {
        return { lat: parseFloat(cust.clinic_lat), lng: parseFloat(cust.clinic_lng) };
      }
      try {
        const addrs = typeof cust.addresses === 'string' ? JSON.parse(cust.addresses) : (cust.addresses || []);
        const matchedAddr = addrs.find(a => a.lat && a.lng && (!saleRow.clinic_address || saleRow.clinic_address.includes(a.title || a.region || '___')))
          || addrs.find(a => a.lat && a.lng);
        if (matchedAddr) return { lat: parseFloat(matchedAddr.lat), lng: parseFloat(matchedAddr.lng) };
      } catch (_) {}
      return { lat: null, lng: null };
    }
  }
  return { lat: null, lng: null };
}

function registerCourierRoutes(app, deps) {
  const { posDb, BASE, isMgr, webCors, renderPage, getSettings, webpush } = deps;

  // Ensure schema & real driver setup on startup
  setTimeout(() => { ensureCourierSchemaAndSeed(posDb).catch(() => {}); }, 1500);

  // ── Page Routes ──────────────────────────────────────────────────────────────
  app.get([`${BASE}/drivers`, '/drivers'], (req, res) => {
    if (!req.session?.user_id) return res.redirect(`${BASE}/login`);
    return renderPage(req, res, 'drivers', { pageTitle: 'الطيارين والتتبع المباشر' });
  });

  // ── Isolated Driver Portal: /driver/<username> (no relation to POS sessions/pages) ──
  const DRIVER_SW = `
const CACHE = 'dentrust-driver-v2';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(req).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(req))
  );
});
self.addEventListener('push', e => {
  let data = { title: '🛵 أوردر توصيل جديد', body: 'تم تخصيص طلبية جديدة لك', url: '/driver/takey' };
  try { if (e.data) data = Object.assign(data, e.data.json()); } catch (_) {}
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon || '/static/icon-192.png',
      badge: '/static/icon-192.png',
      vibrate: [200, 100, 200],
      data: { url: data.url || '/driver/takey' }
    })
  );
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const targetUrl = (e.notification.data && e.notification.data.url) || '/driver/takey';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const client of list) {
        if (client.url.includes('/driver') && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
`;
  app.get([`${BASE}/driver/sw.js`, '/driver/sw.js'], (req, res) => {
    res.set({ 'Content-Type': 'application/javascript; charset=utf-8', 'Service-Worker-Allowed': '/driver/', 'Cache-Control': 'no-cache' });
    res.send(DRIVER_SW);
  });

  app.get([`${BASE}/driver/:slug/manifest.webmanifest`, '/driver/:slug/manifest.webmanifest'], (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    res.set({ 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.json({
      name: 'DenTrust Rider — تطبيق الطيار',
      short_name: 'DenTrust Rider',
      start_url: `/driver/${slug}`,
      scope: '/driver/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#0b1020',
      theme_color: '#0b1020',
      lang: 'ar',
      dir: 'rtl',
      icons: [
        { src: '/static/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: '/static/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    });
  });

  app.get([`${BASE}/driver/:slug`, '/driver/:slug', `${BASE}/driver`, '/driver'], async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    const storeLoc = await getStoreLocation(posDb, getSettings);
    res.render('driver_app', { base: BASE, storeLoc, slug });
  });

  // Old URL kept only as a redirect so no stale demo page remains
  app.get([`${BASE}/driver-app`, '/driver-app'], (req, res) => res.redirect('/driver'));

  app.get([`${BASE}/track-order`, '/track-order'], async (req, res) => {
    const storeLoc = await getStoreLocation(posDb, getSettings);
    res.render('track_order', { base: BASE, token: req.query.token || '', saleId: req.query.sale_id || '', storeLoc });
  });

  // ── POS / Manager APIs: Couriers & Store HQ Location ─────────────────────────
  app.get([`${BASE}/api/couriers`, '/api/couriers'], async (req, res) => {
    try {
      const storeLoc = await getStoreLocation(posDb, getSettings);
      const { rows: couriers } = await posDb.query('SELECT * FROM couriers ORDER BY is_active DESC, id ASC');

      const { rows: salesRows } = await posDb.query(`
        SELECT s.id, s.total_amount, s.delivery_amount, s.payment_method, s.payment_split,
               s.amount_received, s.clinic_address, s.clinic_lat, s.clinic_lng,
               s.courier_id, s.delivery_status, s.tracking_token, s.date,
               s.assigned_at, s.picked_up_at, s.delivered_at,
               s.driver_collected_cash, s.driver_collected_instapay, s.driver_collected_vodafone,
               s.driver_collection_notes, s.custody_settled, s.custody_settled_at, s.courier_fee_excluded,
               COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), 'عميل') AS customer_name,
               COALESCE(c.phone, '') AS customer_phone,
               COALESCE(c.address, '') AS customer_default_address,
               COALESCE(c.city, '') AS customer_city
        FROM sales s
        LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.courier_id IS NOT NULL
          AND (
            s.delivery_status IN ('assigned', 'picked_up')
            OR COALESCE(s.assigned_at, s.date::timestamptz, NOW()) >= DATE_TRUNC('month', CURRENT_DATE)
          )
        ORDER BY s.id DESC
      `);

      const byCourier = {};
      for (const s of salesRows) {
        const cid = s.courier_id;
        if (!byCourier[cid]) byCourier[cid] = [];
        const addr = s.clinic_address || s.customer_default_address || '';
        const coords = (s.clinic_lat != null && s.clinic_lng != null)
          ? { lat: parseFloat(s.clinic_lat), lng: parseFloat(s.clinic_lng) }
          : { lat: null, lng: null };
        byCourier[cid].push({
          ...s,
          clinic_address: addr,
          clinic_lat: coords.lat,
          clinic_lng: coords.lng,
          area_label: extractAreaLabel(addr, s.customer_city),
        });
      }

      const { rows: [dbNow] } = await posDb.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') AS today_str, TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS month_str`).catch(() => ({ rows: [] }));
      const todayStr = dbNow?.today_str || new Date().toISOString().slice(0, 10);
      const monthStr = dbNow?.month_str || todayStr.slice(0, 7);

      const enriched = couriers.map(c => {
        const lat = c.current_lat != null ? parseFloat(c.current_lat) : null;
        const lng = c.current_lng != null ? parseFloat(c.current_lng) : null;
        const distKm = (lat != null && lng != null) ? haversineKm(lat, lng, storeLoc.lat, storeLoc.lng) : null;
        const etaMin = estimateEtaMinutes(distKm);
        const orders = byCourier[c.id] || [];
        const activeOrders = orders.filter(o => o.delivery_status === 'assigned' || o.delivery_status === 'picked_up');

        let todayOrdersCount = 0;
        let todayDeliveryEarnings = 0;
        let todayCollectedCash = 0;
        let todayCollectedInsta = 0;
        let todayCollectedVoda = 0;
        let unsettledCash = 0;
        let monthOrdersCount = 0;
        let monthDeliveryEarnings = 0;

        for (const o of orders) {
          const refDate = toYmd(o.delivered_at || o.assigned_at || o.date);
          const delivFee = orderFee(c, o);
          const cCash = Math.max(0, parseFloat(o.driver_collected_cash || 0));
          const cInsta = Math.max(0, parseFloat(o.driver_collected_instapay || 0));
          const cVoda = Math.max(0, parseFloat(o.driver_collected_vodafone || 0));

          if (refDate === todayStr) {
            todayOrdersCount++;
            if (o.delivery_status === 'delivered') todayDeliveryEarnings += delivFee;
            todayCollectedCash += cCash;
            todayCollectedInsta += cInsta;
            todayCollectedVoda += cVoda;
          }
          if (!o.custody_settled && cCash > 0) {
            unsettledCash += cCash;
          }
          if (refDate.startsWith(monthStr) && o.delivery_status === 'delivered') {
            monthOrdersCount++;
            monthDeliveryEarnings += delivFee;
          }
        }

        return {
          ...c,
          current_lat: lat,
          current_lng: lng,
          distance_to_store_km: distKm,
          eta_to_store_min: etaMin,
          active_orders: activeOrders,
          recent_orders: orders.slice(0, 20),
          today_stats: {
            orders_count: todayOrdersCount,
            delivery_earnings: Math.round(todayDeliveryEarnings * 100) / 100,
            collected_cash: Math.round(todayCollectedCash * 100) / 100,
            collected_instapay: Math.round(todayCollectedInsta * 100) / 100,
            collected_vodafone: Math.round(todayCollectedVoda * 100) / 100,
            unsettled_cash: Math.round(unsettledCash * 100) / 100,
          },
          month_stats: {
            orders_count: monthOrdersCount,
            delivery_earnings: Math.round(monthDeliveryEarnings * 100) / 100,
          },
        };
      });

      // Sort active/online drivers closest to store HQ first
      enriched.sort((a, b) => {
        if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
        const da = a.distance_to_store_km != null ? a.distance_to_store_km : 9999;
        const db = b.distance_to_store_km != null ? b.distance_to_store_km : 9999;
        return da - db;
      });

      // Unassigned delivery invoices today/recent
      const { rows: unassigned } = await posDb.query(`
        SELECT s.id, s.total_amount, s.delivery_amount, s.payment_method, s.clinic_address, s.date,
               COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), 'عميل') AS customer_name,
               COALESCE(c.phone,'') AS customer_phone
        FROM sales s
        LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.courier_id IS NULL
          AND (s.delivery_type = 'delivery' OR COALESCE(s.delivery_amount, 0) > 0)
          AND s.date::date >= CURRENT_DATE - INTERVAL '7 days'
        ORDER BY s.id DESC
        LIMIT 30
      `).catch(() => ({ rows: [] }));

      res.json({ ok: true, store_location: storeLoc, couriers: enriched, unassigned_deliveries: unassigned });
    } catch (err) {
      console.error('[GET /api/couriers Error]:', err);
      res.status(500).json({ error: 'تعذر جلب بيانات الطيارين' });
    }
  });

  app.post([`${BASE}/api/couriers`, '/api/couriers'], async (req, res) => {
    const { name, phone, username, pin_code, password, vehicle_info, fixed_fee } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'اسم الطيار مطلوب' });
    try {
      const storeLoc = await getStoreLocation(posDb, getSettings);
      const pin = String(password || pin_code || Math.floor(1000 + Math.random() * 9000)).trim();
      const phoneClean = String(phone || '').trim();
      let uname = String(username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
      if (!uname) {
        const digits = phoneClean.replace(/[^0-9]/g, '');
        uname = digits ? ('drv_' + digits.slice(-6)) : ('driver_' + Date.now().toString().slice(-4));
      }
      const { rows: [dup] } = await posDb.query('SELECT id FROM couriers WHERE LOWER(username)=$1', [uname]);
      if (dup) return res.status(409).json({ error: `اسم المستخدم "${uname}" مستخدم بالفعل مع طيار تاني — اختار اسم تاني` });
      const ff = fixed_fee !== undefined && fixed_fee !== '' && fixed_fee !== null ? parseFloat(fixed_fee) : null;
      const { rows: [c] } = await posDb.query(
        `INSERT INTO couriers (name, phone, username, pin_code, vehicle_info, fixed_fee, is_active, is_online, current_lat, current_lng, last_ping_at)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, FALSE, $7, $8, NOW()) RETURNING *`,
        [String(name).trim(), phoneClean, uname, pin, (vehicle_info || 'موتوسيكل').trim(), ff, storeLoc.lat, storeLoc.lng]
      );
      res.status(201).json({ ok: true, courier: c });
    } catch (err) {
      res.status(500).json({ error: 'تعذر إضافة الطيار: ' + err.message });
    }
  });

  app.put([`${BASE}/api/couriers/:id`, '/api/couriers/:id'], async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { name, phone, username, pin_code, password, vehicle_info, is_active, fixed_fee } = req.body || {};
    try {
      const hasFee = Object.prototype.hasOwnProperty.call(req.body || {}, 'fixed_fee');
      const ff = hasFee && fixed_fee !== '' && fixed_fee !== null ? parseFloat(fixed_fee) : null;
      const { rows: [c] } = await posDb.query(
        `UPDATE couriers
         SET name = COALESCE(NULLIF($1,''), name),
             phone = COALESCE(NULLIF($2,''), phone),
             username = COALESCE(NULLIF($3,''), username),
             pin_code = COALESCE(NULLIF($4,''), pin_code),
             vehicle_info = COALESCE($5, vehicle_info),
             is_active = COALESCE($6, is_active),
             fixed_fee = CASE WHEN $8::boolean THEN $7::numeric ELSE fixed_fee END
         WHERE id=$9 RETURNING *`,
        [name || '', phone || '', (username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, ''), password || pin_code || '', vehicle_info ?? null, typeof is_active === 'boolean' ? is_active : null, ff, hasFee, id]
      );
      if (!c) return res.status(404).json({ error: 'الطيار غير موجود' });
      res.json({ ok: true, courier: c });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تعديل الطيار' });
    }
  });

  // ── Month backfill: attach already-delivered invoices of this month to a courier ──
  app.get([`${BASE}/api/couriers/month-deliveries`, '/api/couriers/month-deliveries'], async (req, res) => {
    try {
      const { rows } = await posDb.query(`
        SELECT s.id, s.date, s.total_amount, s.delivery_amount, s.courier_id, s.courier_fee_excluded,
               COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), 'عميل') AS customer_name,
               s.clinic_address
        FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
        WHERE s.date::date >= DATE_TRUNC('month', CURRENT_DATE)
          AND (s.delivery_type = 'delivery' OR COALESCE(s.delivery_amount,0) > 0)
          AND s.payment_method <> 'refund'
        ORDER BY s.id DESC
      `);
      res.json({ ok: true, deliveries: rows });
    } catch (err) {
      res.status(500).json({ error: 'تعذر جلب توصيلات الشهر' });
    }
  });

  app.post([`${BASE}/api/couriers/bulk-assign-delivered`, '/api/couriers/bulk-assign-delivered'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
    const courierId = parseInt(req.body?.courier_id, 10);
    const ids = (Array.isArray(req.body?.sale_ids) ? req.body.sale_ids : []).map(n => parseInt(n, 10)).filter(Boolean);
    const excluded = (Array.isArray(req.body?.excluded_ids) ? req.body.excluded_ids : []).map(n => parseInt(n, 10)).filter(Boolean);
    if (!courierId || !ids.length) return res.status(400).json({ error: 'اختار الطيار والفواتير' });
    try {
      const { rowCount } = await posDb.query(
        `UPDATE sales
         SET courier_id=$1,
             delivery_status='delivered',
             delivered_at=COALESCE(delivered_at, date::timestamptz),
             assigned_at=COALESCE(assigned_at, date::timestamptz),
             custody_settled=TRUE,
             courier_fee_excluded = (id = ANY($3::int[]))
         WHERE id = ANY($2::int[])`,
        [courierId, ids, excluded]
      );
      res.json({ ok: true, updated: rowCount, excluded: excluded.length });
    } catch (err) {
      res.status(500).json({ error: 'تعذر الحفظ: ' + err.message });
    }
  });

  app.post([`${BASE}/api/couriers/fee-exclude`, '/api/couriers/fee-exclude'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
    const saleId = parseInt(req.body?.sale_id, 10);
    const excluded = !!req.body?.excluded;
    if (!saleId) return res.status(400).json({ error: 'رقم الفاتورة مطلوب' });
    await posDb.query('UPDATE sales SET courier_fee_excluded=$1 WHERE id=$2', [excluded, saleId]).catch(() => {});
    res.json({ ok: true });
  });

  app.delete([`${BASE}/api/couriers/:id`, '/api/couriers/:id'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'مسموح للمدير فقط' });
    const id = parseInt(req.params.id, 10);
    try {
      await posDb.query('UPDATE couriers SET is_active=FALSE WHERE id=$1', [id]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تعطيل الطيار' });
    }
  });

  app.post([`${BASE}/api/couriers/store-location`, '/api/couriers/store-location'], async (req, res) => {
    const lat = parseFloat(req.body?.lat);
    const lng = parseFloat(req.body?.lng);
    const label = String(req.body?.label || DEFAULT_STORE_LABEL).trim();
    if (Number.isNaN(lat) || Number.isNaN(lng)) return res.status(400).json({ error: 'إحداثيات غير صالحة' });
    try {
      const pairs = [['store_lat', String(lat)], ['store_lng', String(lng)], ['store_location_label', label]];
      for (const [k, v] of pairs) {
        await posDb.query(
          `INSERT INTO store_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=$2`,
          [k, v]
        );
      }
      try { require('./db').invalidateSettingsCache(); } catch (_) {}
      res.json({ ok: true, store_location: { lat, lng, label } });
    } catch (err) {
      res.status(500).json({ error: 'تعذر حفظ موقع المحل' });
    }
  });

  app.post([`${BASE}/api/couriers/assign`, '/api/couriers/assign'], async (req, res) => {
    const saleId = parseInt(req.body?.sale_id, 10);
    const courierId = parseInt(req.body?.courier_id, 10);
    if (!saleId || !courierId) return res.status(400).json({ error: 'رقم الفاتورة والطيار مطلوبان' });
    try {
      const { rows: [sale] } = await posDb.query('SELECT * FROM sales WHERE id=$1', [saleId]);
      if (!sale) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
      const { rows: [courier] } = await posDb.query('SELECT * FROM couriers WHERE id=$1', [courierId]);
      if (!courier) return res.status(404).json({ error: 'الطيار غير موجود' });

      const token = sale.tracking_token || uuidv4().replace(/-/g, '').slice(0, 20);
      const coords = await resolveSaleClinicCoords(posDb, sale);
      const nextStatus = sale.delivery_status === 'picked_up' && sale.courier_id === courierId ? 'picked_up' : 'assigned';

      await posDb.query(
        `UPDATE sales
         SET courier_id=$1,
             delivery_type='delivery',
             delivery_status=$2,
             tracking_token=$3,
             clinic_lat=COALESCE(clinic_lat, $4),
             clinic_lng=COALESCE(clinic_lng, $5),
             assigned_at=COALESCE(assigned_at, NOW())
         WHERE id=$6`,
        [courierId, nextStatus, token, coords.lat, coords.lng, saleId]
      );

      // Push notification to the assigned driver
      sendCourierPush(
        posDb,
        webpush,
        courierId,
        `🛵 طلبية توصيل جديدة #${saleId}`,
        `د. ${sale.customer_name || 'عميل'} — ${sale.clinic_address || 'توصيل للعيادة'} (${parseFloat(sale.total_amount || 0)} ج)`,
        `/driver/${courier.username || 'takey'}`
      ).catch(() => {});

      res.json({
        ok: true,
        sale_id: saleId,
        courier_id: courierId,
        courier_name: courier.name,
        courier_phone: courier.phone,
        delivery_status: nextStatus,
        tracking_token: token,
      });
    } catch (err) {
      console.error('[POST /api/couriers/assign Error]:', err);
      res.status(500).json({ error: 'تعذر تعيين الطيار' });
    }
  });

  app.post([`${BASE}/api/couriers/:id/settle-custody`, '/api/couriers/:id/settle-custody'], async (req, res) => {
    const courierId = parseInt(req.params.id, 10);
    const walletCode = (req.body?.wallet_code || 'cashier_drawer').trim();
    try {
      const { rows: [courierRow] } = await posDb.query('SELECT name FROM couriers WHERE id=$1', [courierId]);
      const { rows } = await posDb.query(
        `UPDATE sales
         SET custody_settled=TRUE, custody_settled_at=NOW()
         WHERE courier_id=$1 AND custody_settled=FALSE AND COALESCE(driver_collected_cash, 0) > 0
         RETURNING id, driver_collected_cash`,
        [courierId]
      );
      const totalSettled = rows.reduce((s, r) => s + parseFloat(r.driver_collected_cash || 0), 0);
      if (totalSettled > 0) {
        try {
          const { recordTreasuryTx, ensureTreasuryTables } = require('./treasury-routes');
          await ensureTreasuryTables(posDb);
          await recordTreasuryTx(posDb, {
            txType: 'courier_settlement',
            toWallet: walletCode,
            amount: totalSettled,
            title: `تصفية عهدة الطيار ${courierRow?.name || '#' + courierId} (${rows.length} أوردرات)`,
            referenceType: 'courier',
            referenceId: courierId,
            courierAmount: -totalSettled,
            userName: req.session?.username || 'المدير',
          });
        } catch (_trErr) {}
      }
      res.json({ ok: true, settled_count: rows.length, total_settled: Math.round(totalSettled * 100) / 100 });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تصفية العهدة' });
    }
  });

  app.post([`${BASE}/api/couriers/emergency-complete`, '/api/couriers/emergency-complete'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'صلاحية إغلاق الطوارئ للمدير فقط' });
    const saleId = parseInt(req.body?.sale_id, 10);
    if (!saleId) return res.status(400).json({ error: 'رقم الفاتورة مطلوب' });
    try {
      await posDb.query(
        `UPDATE sales
         SET delivery_status='delivered',
             delivered_at=NOW(),
             driver_collection_notes = COALESCE(driver_collection_notes, '') || ' [إغلاق طوارئ من المدير]'
         WHERE id=$1`,
        [saleId]
      );
      res.json({ ok: true, sale_id: saleId, delivery_status: 'delivered' });
    } catch (err) {
      res.status(500).json({ error: 'تعذر إغلاق الجلسة' });
    }
  });

  // ── Driver App APIs (PIN / Mobile APK — open with webCors) ───────────────────
  async function loadCourierPayload(courierId) {
    const storeLoc = await getStoreLocation(posDb, getSettings);
    const { rows: [courier] } = await posDb.query('SELECT * FROM couriers WHERE id=$1', [courierId]);
    if (!courier) return null;

    const { rows: orders } = await posDb.query(`
      SELECT s.id, s.total_amount, s.delivery_amount, s.payment_method, s.payment_split,
             s.amount_received, s.clinic_address, s.clinic_lat, s.clinic_lng,
             s.delivery_status, s.tracking_token, s.date, s.assigned_at, s.picked_up_at, s.delivered_at,
             s.driver_collected_cash, s.driver_collected_instapay, s.driver_collected_vodafone,
             s.driver_collection_notes, s.custody_settled, s.courier_fee_excluded,
             COALESCE(s.route_order, 0) AS route_order,
             COALESCE(NULLIF(c.name,''), NULLIF(s.customer_name,''), 'دكتور') AS customer_name,
             COALESCE(c.phone, '') AS customer_phone,
             COALESCE(c.address, '') AS customer_default_address,
             COALESCE(c.city, '') AS customer_city
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      WHERE s.courier_id=$1
        AND (
          s.delivery_status IN ('assigned', 'picked_up')
          OR COALESCE(s.delivered_at, s.assigned_at, s.date::timestamptz, NOW()) >= DATE_TRUNC('month', CURRENT_DATE)
        )
      ORDER BY CASE WHEN s.delivery_status IN ('assigned','picked_up') THEN 0 ELSE 1 END,
               CASE WHEN COALESCE(s.route_order, 0) > 0 THEN s.route_order ELSE 999999 END ASC,
               s.assigned_at ASC,
               s.id ASC
    `, [courierId]);

    const { rows: [dbNow] } = await posDb.query(`SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM-DD') AS today_str, TO_CHAR(CURRENT_DATE, 'YYYY-MM') AS month_str`).catch(() => ({ rows: [] }));
    const todayStr = dbNow?.today_str || new Date().toISOString().slice(0, 10);
    const monthStr = dbNow?.month_str || todayStr.slice(0, 7);

    const activeOrders = [];
    const completedRecent = [];
    let todayCashInHand = 0;
    let todayInsta = 0;
    let todayVoda = 0;
    let todayEarnings = 0;
    let monthOrdersCount = 0;
    let monthEarnings = 0;

    const mergedOrders = [...orders];

    for (const o of mergedOrders) {
      const addr = o.clinic_address || o.customer_default_address || '';
      const coords = (o.clinic_lat != null && o.clinic_lng != null)
        ? { lat: parseFloat(o.clinic_lat), lng: parseFloat(o.clinic_lng) }
        : { lat: null, lng: null };
      const areaLabel = extractAreaLabel(addr, o.customer_city);
      const distFromDriver = (coords.lat != null && coords.lng != null)
        ? ((courier.current_lat != null && courier.current_lng != null)
            ? haversineKm(courier.current_lat, courier.current_lng, coords.lat, coords.lng)
            : haversineKm(storeLoc.lat, storeLoc.lng, coords.lat, coords.lng))
        : null;

      const enrichedOrder = {
        ...o,
        driver_fee: orderFee(courier, o),
        clinic_address: addr,
        clinic_lat: coords.lat,
        clinic_lng: coords.lng,
        area_label: areaLabel,
        distance_km: distFromDriver,
        eta_min: distFromDriver != null ? estimateEtaMinutes(distFromDriver) : null,
      };

      if (o.delivery_status === 'assigned' || o.delivery_status === 'picked_up') {
        activeOrders.push(enrichedOrder);
      } else {
        completedRecent.push(enrichedOrder);
      }

      const refDate = toYmd(o.delivered_at || o.assigned_at || o.date);
      const delivFee = orderFee(courier, o);
      const cCash = Math.max(0, parseFloat(o.driver_collected_cash || 0));
      const cInsta = Math.max(0, parseFloat(o.driver_collected_instapay || 0));
      const cVoda = Math.max(0, parseFloat(o.driver_collected_vodafone || 0));

      if (!o.custody_settled) {
        todayCashInHand += cCash;
      }
      if (refDate === todayStr) {
        todayInsta += cInsta;
        todayVoda += cVoda;
        if (o.delivery_status === 'delivered') todayEarnings += delivFee;
      }
      if (refDate.startsWith(monthStr) && o.delivery_status === 'delivered') {
        monthOrdersCount++;
        monthEarnings += delivFee;
      }
    }

    return {
      courier: {
        id: courier.id,
        name: courier.name,
        username: courier.username,
        phone: courier.phone,
        vehicle_info: courier.vehicle_info,
        fixed_fee: courier.fixed_fee != null ? parseFloat(courier.fixed_fee) : null,
        is_online: courier.is_online,
        current_lat: courier.current_lat != null ? parseFloat(courier.current_lat) : storeLoc.lat,
        current_lng: courier.current_lng != null ? parseFloat(courier.current_lng) : storeLoc.lng,
        last_ping_at: courier.last_ping_at,
      },
      store_location: storeLoc,
      active_orders: activeOrders,
      completed_recent: completedRecent,
      completed_visible: completedRecent.filter(o => !o.courier_fee_excluded),
      stats: {
        unsettled_cash_in_hand: Math.round(todayCashInHand * 100) / 100,
        today_instapay: Math.round(todayInsta * 100) / 100,
        today_vodafone: Math.round(todayVoda * 100) / 100,
        today_earnings: Math.round(todayEarnings * 100) / 100,
        month_orders_count: monthOrdersCount,
        month_paid_count: completedRecent.filter(o => o.delivery_status === 'delivered' && !o.courier_fee_excluded).length,
        month_earnings: Math.round(monthEarnings * 100) / 100,
      },
    };
  }

  app.post([`${BASE}/api/courier/login`, '/api/courier/login'], webCors, async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || req.body?.pin_code || '').trim();
    if (!username && !password) return res.status(400).json({ error: 'أدخل اسم المستخدم وكلمة المرور' });

    try {
      let c = null;
      if (username && password) {
        const { rows: [row] } = await posDb.query(
          `SELECT * FROM couriers
           WHERE is_active=TRUE
             AND (LOWER(COALESCE(username,''))=LOWER($1) OR phone=$1)
             AND pin_code=$2
           LIMIT 1`,
          [username, password]
        );
        c = row;
      } else if (password) {
        const { rows: [row] } = await posDb.query(
          'SELECT * FROM couriers WHERE is_active=TRUE AND (pin_code=$1 OR phone=$1) LIMIT 1',
          [password]
        );
        c = row;
      }
      if (!c) return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      await posDb.query('UPDATE couriers SET is_online=TRUE, last_ping_at=NOW() WHERE id=$1', [c.id]);
      const data = await loadCourierPayload(c.id);
      const courierToken = signCourierToken(c.id);
      res.json({ ok: true, ...(courierToken ? { courier_token: courierToken } : {}), ...data });
    } catch (err) {
      res.status(500).json({ error: 'خطأ في تسجيل دخول الطيار' });
    }
  });

  app.get([`${BASE}/api/courier/me`, '/api/courier/me'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    if (!courierId) return res.status(400).json({ error: 'courier_id مطلوب' });
    try {
      const data = await loadCourierPayload(courierId);
      if (!data) return res.status(404).json({ error: 'الطيار غير موجود' });
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ error: 'خطأ داخلي' });
    }
  });

  app.post([`${BASE}/api/courier/ping`, '/api/courier/ping'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const lat = parseFloat(req.body?.lat);
    const lng = parseFloat(req.body?.lng);
    if (!courierId) return res.status(400).json({ error: 'courier_id مطلوب' });
    try {
      if (!Number.isNaN(lat) && !Number.isNaN(lng)) {
        const { rows: [prev] } = await posDb.query('SELECT current_lat, current_lng FROM couriers WHERE id=$1', [courierId]);
        const movedKm = (prev?.current_lat != null && prev?.current_lng != null)
          ? haversineKm(prev.current_lat, prev.current_lng, lat, lng)
          : 0.1;
        const didMove = movedKm != null && movedKm >= 0.02; // >= 20 meters counts as movement
        await posDb.query(
          `UPDATE couriers
           SET current_lat=$1, current_lng=$2, is_online=TRUE, last_ping_at=NOW(),
               last_moved_at = CASE WHEN $4::boolean THEN NOW() ELSE last_moved_at END
           WHERE id=$3`,
          [lat, lng, courierId, didMove]
        );
      } else {
        await posDb.query('UPDATE couriers SET is_online=TRUE, last_ping_at=NOW() WHERE id=$1', [courierId]);
      }
      const data = await loadCourierPayload(courierId);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تحديث الموقع' });
    }
  });

  app.post([`${BASE}/api/courier/reorder-orders`, '/api/courier/reorder-orders'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const orderIds = Array.isArray(req.body?.order_ids)
      ? req.body.order_ids.map((x) => parseInt(x, 10)).filter((x) => x > 0)
      : [];
    if (!courierId || !orderIds.length) return res.status(400).json({ error: 'بيانات الترتيب ناقصة' });
    try {
      for (let i = 0; i < orderIds.length; i++) {
        await posDb.query(
          `UPDATE sales SET route_order=$1 WHERE id=$2 AND courier_id=$3 AND delivery_status IN ('assigned', 'picked_up')`,
          [i + 1, orderIds[i], courierId]
        );
      }
      const data = await loadCourierPayload(courierId);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ error: 'تعذر حفظ ترتيب الأوردرات' });
    }
  });

  function extractLatLngFromString(str, allowBarePair = false) {
    let s = String(str || '').trim();
    if (!s) return null;
    try { s = decodeURIComponent(s); } catch (_) {}
    try { s = decodeURIComponent(s); } catch (_) {}
    // Priority 1: Exact Google Maps place/pin coordinates (!3dLAT!4dLNG)
    const exactPinPatterns = [
      /!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/,
      /\/search\/(-?\d{1,2}\.\d{3,}),\s*\+?(-?\d{1,3}\.\d{3,})/i,
      /[?&](?:q|ll|destination|daddr|query)=(-?\d{1,2}\.\d{3,})(?:%2C|,|\s+)\+?(-?\d{1,3}\.\d{3,})/i,
      /\/place\/(-?\d{1,2}\.\d{3,}),\s*\+?(-?\d{1,3}\.\d{3,})/i,
    ];
    for (const rx of exactPinPatterns) {
      const m = s.match(rx);
      if (m) {
        const lat = parseFloat(m[1]), lng = parseFloat(m[2]);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
          return { lat, lng };
        }
      }
    }
    // Priority 2: Viewport @lat,lng (only if no exact !3d!4d pin was present)
    const mAt = s.match(/@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/);
    if (mAt) {
      const lat = parseFloat(mAt[1]), lng = parseFloat(mAt[2]);
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
        return { lat, lng };
      }
    }
    // Priority 3: Bare "lat, lng" ONLY when parsing direct user input (never on raw HTML!)
    if (allowBarePair) {
      const mBare = s.match(/^\s*(-?\d{1,2}\.\d{3,})\s*[,\s]+\s*(-?\d{1,3}\.\d{3,})\s*$/);
      if (mBare) {
        const lat = parseFloat(mBare[1]), lng = parseFloat(mBare[2]);
        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
          return { lat, lng };
        }
      }
    }
    return null;
  }

  async function resolveGoogleMapsInput(raw) {
    const direct = extractLatLngFromString(raw, true);
    if (direct) return direct;
    const urlMatch = String(raw || '').match(/https?:\/\/[^\s"'<>]+/i);
    if (!urlMatch) return null;
    let currentUrl = urlMatch[0];
    let bestViewport = null;
    try {
      for (let hop = 0; hop < 6; hop++) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 7000);
        const r = await fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
        clearTimeout(t);
        const loc = r.headers.get('location');
        if (loc) {
          const nextUrl = loc.startsWith('http') ? loc : new URL(loc, currentUrl).toString();
          // Decode & check exact pin first before consent.google.com can interfere
          const exactPin = extractLatLngFromString(nextUrl, false);
          if (exactPin) {
            if (/!3d|\/search\/|[?&](?:q|ll|destination|query)=/i.test(decodeURIComponent(nextUrl))) {
              return exactPin;
            }
            bestViewport = exactPin;
          }
          currentUrl = nextUrl;
          continue;
        }
        // Final non-redirect response: check final URL and strict pin patterns in HTML (never bare numbers!)
        const fromFinal = extractLatLngFromString(currentUrl, false);
        if (fromFinal) return fromFinal;
        const html = await r.text().catch(() => '');
        const fromHtml = extractLatLngFromString(html.slice(0, 100000), false);
        if (fromHtml) return fromHtml;
        break;
      }
      return bestViewport;
    } catch (_) {
      return bestViewport;
    }
  }

  // Universal Google Maps link resolver (expands maps.app.goo.gl / goo.gl/maps short links to exact lat,lng)
  app.post([`${BASE}/api/maps/resolve`, '/api/maps/resolve'], webCors, async (req, res) => {
    const raw = String(req.body?.url || req.body?.maps_link || '').trim();
    if (!raw) return res.status(400).json({ ok: false, error: 'الرابط فارغ' });
    const resolved = await resolveGoogleMapsInput(raw);
    if (!resolved) {
      return res.status(400).json({ ok: false, error: 'تعذر استخراج الإحداثيات من الرابط' });
    }
    res.json({ ok: true, lat: resolved.lat, lng: resolved.lng });
  });

  app.post([`${BASE}/api/courier/update-order-location`, '/api/courier/update-order-location'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const saleId = parseInt(req.body?.sale_id, 10);
    let lat = parseFloat(req.body?.clinic_lat);
    let lng = parseFloat(req.body?.clinic_lng);
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && req.body?.maps_link) {
      const resolved = await resolveGoogleMapsInput(req.body.maps_link);
      if (resolved) { lat = resolved.lat; lng = resolved.lng; }
    }
    if (!courierId || !saleId || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'لم يتم التعرف على الموقع من الرابط — تأكد من نسخ رابط Google Maps كامل' });
    }
    try {
      const { rows: [updated] } = await posDb.query(
        `UPDATE sales SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3 AND courier_id=$4 RETURNING id, customer_id`,
        [lat, lng, saleId, courierId]
      );
      if (updated?.customer_id) {
        await posDb.query('UPDATE customers SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3', [lat, lng, updated.customer_id]).catch(() => {});
      }
      const data = await loadCourierPayload(courierId);
      res.json({ ok: true, lat, lng, ...data });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تحديث موقع العيادة' });
    }
  });

  // POS Admin endpoint: paste ANY Google Maps link (including short maps.app.goo.gl links) on an order
  app.post([`${BASE}/api/drivers/update-order-location`, '/api/drivers/update-order-location'], async (req, res) => {
    const saleId = parseInt(req.body?.sale_id, 10);
    let lat = parseFloat(req.body?.clinic_lat);
    let lng = parseFloat(req.body?.clinic_lng);
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && req.body?.maps_link) {
      const resolved = await resolveGoogleMapsInput(req.body.maps_link);
      if (resolved) { lat = resolved.lat; lng = resolved.lng; }
    }
    if (!saleId || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'تعذر استخراج الإحداثيات من الرابط — تأكد إنه رابط Google Maps صحيح' });
    }
    try {
      const { rows: [updated] } = await posDb.query(
        `UPDATE sales SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3 RETURNING id, customer_id`,
        [lat, lng, saleId]
      );
      if (updated?.customer_id) {
        await posDb.query('UPDATE customers SET clinic_lat=$1, clinic_lng=$2 WHERE id=$3', [lat, lng, updated.customer_id]).catch(() => {});
      }
      res.json({ ok: true, sale_id: saleId, lat, lng });
    } catch (err) {
      res.status(500).json({ error: 'تعذر حفظ موقع العيادة' });
    }
  });

  app.post([`${BASE}/api/courier/pickup-order`, '/api/courier/pickup-order'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const saleId = req.body?.sale_id ? parseInt(req.body.sale_id, 10) : null;
    if (!courierId) return res.status(400).json({ error: 'courier_id مطلوب' });
    try {
      if (saleId) {
        await posDb.query(
          `UPDATE sales SET delivery_status='picked_up', picked_up_at=NOW()
           WHERE id=$1 AND courier_id=$2 AND delivery_status='assigned'`,
          [saleId, courierId]
        );
      } else {
        await posDb.query(
          `UPDATE sales SET delivery_status='picked_up', picked_up_at=NOW()
           WHERE courier_id=$1 AND delivery_status='assigned'`,
          [courierId]
        );
      }
      const data = await loadCourierPayload(courierId);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تحديث حالة الاستلام' });
    }
  });

  app.post([`${BASE}/api/courier/push-subscribe`, '/api/courier/push-subscribe'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const subscription = req.body?.subscription;
    if (!courierId || !subscription || !subscription.endpoint) return res.status(400).json({ error: 'بيانات الاشتراك ناقصة' });
    try {
      await posDb.query('UPDATE couriers SET push_subscription=$1 WHERE id=$2', [JSON.stringify(subscription), courierId]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'تعذر حفظ اشتراك الإشعارات' });
    }
  });

  app.post([`${BASE}/api/courier/record-collection`, '/api/courier/record-collection', `${BASE}/api/courier/deliver-order`, '/api/courier/deliver-order'], webCors, requireCourierAuth, async (req, res) => {
    const courierId = req.authCourierId;
    const saleId = parseInt(req.body?.sale_id, 10);
    const cash = Math.max(0, parseFloat(req.body?.collected_cash || 0) || 0);
    const instapay = Math.max(0, parseFloat(req.body?.collected_instapay || 0) || 0);
    const vodafone = Math.max(0, parseFloat(req.body?.collected_vodafone || 0) || 0);
    const notes = String(req.body?.notes || '').trim();
    const markDelivered = req.body?.mark_delivered !== false; // default true: completing collection marks order delivered immediately
    if (!courierId || !saleId) return res.status(400).json({ error: 'بيانات ناقصة' });
    try {
      const { rows: [updated] } = await posDb.query(
        `UPDATE sales
         SET driver_collected_cash=$1,
             driver_collected_instapay=$2,
             driver_collected_vodafone=$3,
             driver_collection_notes=$4,
             delivery_status = CASE WHEN $7::boolean THEN 'delivered' ELSE delivery_status END,
             delivered_at = CASE WHEN $7::boolean THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END
         WHERE id=$5 AND courier_id=$6
         RETURNING id, dentrust_order_id`,
        [cash, instapay, vodafone, notes, saleId, courierId, markDelivered]
      );
      if (markDelivered && updated?.dentrust_order_id) {
        await posDb.query(
          `UPDATE website_order_alerts SET status='delivered' WHERE dentrust_order_id::text=$1`,
          [String(updated.dentrust_order_id)]
        ).catch(() => {});
      }
      const data = await loadCourierPayload(courierId);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تسجيل التحصيل وتأكيد التوصيل' });
    }
  });

  // ── Public Doctor Live Tracking APIs (open with webCors) ────────────────────
  app.get([`${BASE}/api/delivery/track`, '/api/delivery/track'], webCors, async (req, res) => {
    const token = String(req.query.token || '').trim();
    const saleIdParam = req.query.sale_id ? parseInt(req.query.sale_id, 10) : null;
    if (!token && !saleIdParam) return res.status(400).json({ error: 'رمز التتبع أو رقم الفاتورة مطلوب' });

    try {
      const storeLoc = await getStoreLocation(posDb, getSettings);
      let sale = null;
      if (token) {
        const { rows: [s] } = await posDb.query(
          `SELECT s.*, c.name AS cust_name, c.phone AS cust_phone, c.address AS cust_address, c.city AS cust_city
           FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
           WHERE s.tracking_token=$1 LIMIT 1`,
          [token]
        );
        sale = s;
      } else if (saleIdParam) {
        // Sequential sale_id lookup requires either POS staff session OR authenticated customer owner token
        const isPosStaff = Boolean(req.session?.user_id);
        const authHdr = String(req.headers.authorization || '');
        const bearerTok = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
        const custPayload = bearerTok ? verifyCustomerToken(bearerTok) : null;
        if (!isPosStaff && !custPayload) {
          return res.status(401).json({ error: 'رمز التتبع السري مطلوب لعرض حالة التوصيل' });
        }
        const { rows: [s] } = await posDb.query(
          `SELECT s.*, c.name AS cust_name, c.phone AS cust_phone, c.address AS cust_address, c.city AS cust_city
           FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
           WHERE s.id=$1 OR s.dentrust_order_id=$1 ORDER BY s.id DESC LIMIT 1`,
          [saleIdParam]
        );
        if (s && !isPosStaff && custPayload && Number(s.customer_id) !== Number(custPayload.cid)) {
          return res.status(403).json({ error: 'هذا الطلب لا يخص حسابك' });
        }
        sale = s;
      }

      if (!sale) return res.status(404).json({ error: 'طلب التوصيل غير موجود' });

      // Session Closed / Delivered check — NEVER expose courier GPS coordinates after delivery!
      if (sale.delivery_status === 'delivered') {
        return res.json({
          ok: true,
          expired: true,
          sale_id: sale.id,
          delivery_status: 'delivered',
          delivered_at: sale.delivered_at,
          customer_name: sale.cust_name || sale.customer_name || 'دكتورنا العزيز',
          total_amount: parseFloat(sale.total_amount || 0),
          delivery_amount: parseFloat(sale.delivery_amount || 0),
        });
      }

      if (!sale.courier_id || !['assigned', 'picked_up'].includes(sale.delivery_status || '')) {
        return res.json({
          ok: true,
          expired: false,
          waiting_assignment: true,
          sale_id: sale.id,
          delivery_status: sale.delivery_status || 'none',
          store: storeLoc,
          customer_name: sale.cust_name || sale.customer_name || 'دكتورنا العزيز',
          clinic: {
            address: sale.clinic_address || sale.cust_address || '',
            lat: sale.clinic_lat != null ? parseFloat(sale.clinic_lat) : null,
            lng: sale.clinic_lng != null ? parseFloat(sale.clinic_lng) : null,
          },
        });
      }

      const { rows: [courier] } = await posDb.query('SELECT * FROM couriers WHERE id=$1', [sale.courier_id]);
      const clinicCoords = await resolveSaleClinicCoords(posDb, sale);
      const courierLat = courier?.current_lat != null ? parseFloat(courier.current_lat) : storeLoc.lat;
      const courierLng = courier?.current_lng != null ? parseFloat(courier.current_lng) : storeLoc.lng;

      // Ordered active queue for this driver (privacy-safe: compute queue position without exposing other doctors' addresses/pins)
      const { rows: siblingOrders } = await posDb.query(
        `SELECT s.id, s.delivery_status, COALESCE(s.route_order, 0) AS route_order
         FROM sales s
         WHERE s.courier_id=$1 AND s.delivery_status IN ('assigned', 'picked_up')
         ORDER BY CASE WHEN COALESCE(s.route_order, 0) > 0 THEN s.route_order ELSE 999999 END ASC,
                  s.assigned_at ASC, s.id ASC`,
        [sale.courier_id]
      );

      const queueIdx = siblingOrders.findIndex((sib) => sib.id === sale.id);
      const queuePosition = queueIdx >= 0 ? queueIdx + 1 : 1;
      const totalActiveOrders = Math.max(1, siblingOrders.length);
      const ordersAhead = Math.max(0, queuePosition - 1);

      const lastPingMs = courier?.last_ping_at ? new Date(courier.last_ping_at).getTime() : null;
      const lastMovedMs = courier?.last_moved_at ? new Date(courier.last_moved_at).getTime() : null;
      const lastPingSecondsAgo = lastPingMs ? Math.max(0, Math.round((Date.now() - lastPingMs) / 1000)) : null;
      const driverMoving = lastMovedMs ? (Date.now() - lastMovedMs) <= 150_000 : (lastPingSecondsAgo != null && lastPingSecondsAgo <= 45);

      const multiStops = [
        {
          stop_label: 'عيادتك (وجهتك)',
          area: extractAreaLabel(sale.clinic_address || sale.cust_address || '', sale.cust_city),
          is_current_doctor: true,
          lat: clinicCoords.lat,
          lng: clinicCoords.lng,
          status: sale.delivery_status,
        },
      ];

      // If assigned (heading to store), calculate distance to store -> clinic; if picked_up, distance from courier -> clinic
      const distKm = sale.delivery_status === 'assigned'
        ? haversineKm(courierLat, courierLng, storeLoc.lat, storeLoc.lng)
        : haversineKm(courierLat, courierLng, clinicCoords.lat, clinicCoords.lng);

      res.json({
        ok: true,
        expired: false,
        sale_id: sale.id,
        tracking_token: sale.tracking_token,
        delivery_status: sale.delivery_status,
        assigned_at: sale.assigned_at,
        picked_up_at: sale.picked_up_at,
        customer_name: sale.cust_name || sale.customer_name || 'دكتورنا العزيز',
        total_amount: parseFloat(sale.total_amount || 0),
        delivery_amount: parseFloat(sale.delivery_amount || 0),
        payment_method: sale.payment_method,
        store: storeLoc,
        courier: courier ? {
          id: courier.id,
          name: courier.name,
          phone: courier.phone,
          vehicle_info: courier.vehicle_info,
          lat: courierLat,
          lng: courierLng,
          last_ping_at: courier.last_ping_at,
          last_ping_seconds_ago: lastPingSecondsAgo,
          is_moving: driverMoving,
        } : null,
        clinic: {
          address: sale.clinic_address || sale.cust_address || '',
          area: extractAreaLabel(sale.clinic_address || sale.cust_address || '', sale.cust_city),
          lat: clinicCoords.lat,
          lng: clinicCoords.lng,
        },
        queue_position: queuePosition,
        total_active_orders: totalActiveOrders,
        orders_ahead: ordersAhead,
        driver_moving: driverMoving,
        last_ping_seconds_ago: lastPingSecondsAgo,
        distance_km: distKm,
        eta_minutes: estimateEtaMinutes(distKm),
        multi_stops: multiStops,
      });
    } catch (err) {
      console.error('[GET /api/delivery/track Error]:', err);
      res.status(500).json({ error: 'تعذر تحميل بيانات التتبع' });
    }
  });

  app.post([`${BASE}/api/delivery/confirm-receipt`, '/api/delivery/confirm-receipt'], webCors, async (req, res) => {
    const token = String(req.body?.token || '').trim();
    const saleId = req.body?.sale_id ? parseInt(req.body.sale_id, 10) : null;
    if (!token && !saleId) return res.status(400).json({ error: 'رمز التتبع أو رقم الفاتورة مطلوب' });
    try {
      // Looking up / confirming by sequential sale_id requires POS staff session or authenticated customer owner
      if (!token && saleId) {
        const isPosStaff = Boolean(req.session?.user_id);
        const authHeader = String(req.headers.authorization || '');
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const authPayload = bearer ? verifyCustomerToken(bearer) : null;
        if (!isPosStaff && !authPayload) {
          return res.status(401).json({ error: 'يرجى استخدام رابط التتبع أو تسجيل الدخول لتأكيد الاستلام' });
        }
        if (!isPosStaff && authPayload) {
          const { rows: [saleCheck] } = await posDb.query(
            `SELECT s.customer_id, s.customer_phone, c.phone AS auth_phone
             FROM sales s
             LEFT JOIN customers c ON c.id = $2
             WHERE s.id = $1`,
            [saleId, authPayload.cid]
          );
          if (!saleCheck) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
          const normP = (p) => String(p || '').replace(/\D/g, '').slice(-10);
          const ownsById = Number(saleCheck.customer_id) === Number(authPayload.cid);
          const ownsByPhone = normP(saleCheck.customer_phone) && normP(saleCheck.customer_phone) === normP(saleCheck.auth_phone);
          if (!ownsById && !ownsByPhone) {
            return res.status(403).json({ error: 'غير مصرح بتأكيد استلام هذه الفاتورة' });
          }
        }
      }
      const cond = token ? 'tracking_token=$1' : 'id=$1';
      const arg = token ? token : saleId;
      const { rows: [updated] } = await posDb.query(
        `UPDATE sales
         SET delivery_status='delivered', delivered_at=NOW()
         WHERE ${cond}
         RETURNING id, dentrust_order_id, delivered_at`,
        [arg]
      );
      if (!updated) return res.status(404).json({ error: 'الفاتورة غير موجودة' });
      if (updated.dentrust_order_id) {
        await posDb.query(
          `UPDATE website_order_alerts SET status='delivered' WHERE dentrust_order_id::text=$1`,
          [String(updated.dentrust_order_id)]
        ).catch(() => {});
      }
      res.json({ ok: true, expired: true, sale_id: updated.id, delivered_at: updated.delivered_at });
    } catch (err) {
      res.status(500).json({ error: 'تعذر تأكيد الاستلام' });
    }
  });
}

module.exports = { registerCourierRoutes, sendCourierPush, haversineKm, estimateEtaMinutes, resolveCoordsFromAddressText };
