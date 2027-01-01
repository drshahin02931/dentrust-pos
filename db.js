'use strict';
const { Pool, types } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { normalizeEgyptianAddresses, parseEgyptianAddress } = require('./address-parser');

types.setTypeParser(1700, val => val === null ? null : parseFloat(val));
types.setTypeParser(20, val => val === null ? null : parseInt(val, 10));

const DATABASE_URL = process.env.DATABASE_URL;
// Website/Supabase database. When it is not configured, keep the original
// single-database behavior by falling back to DATABASE_URL.
const WEBSITE_DATABASE_URL = process.env.SUPABASE_DATABASE_URL || DATABASE_URL;
const POS_SCHEMA = 'pos_data';

const sslConfig = process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;

// ── Supabase / PgBouncer fix ──────────────────────────────────────────────────
// بنستخدم طريقتين مع بعض عشان نضمن إن search_path يتطبق صح:
// 1) options=-c search_path=... في الـ connection string نفسه (بيشتغل مع
//    Supabase Session Pooler وDirect Connection)
// 2) on('connect') كـ fallback لأي حالة تانية
// ملاحظة: المسافة بين -c وsearch_path مهمة جداً (-c search_path مش -csearch_path)
function withPgOptions(url, options) {
  if (!url) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}options=${encodeURIComponent(options)}`;
}

function withSearchPath(url, schema) {
  return withPgOptions(url, `-c search_path=${schema},public -c app.pos_source=true`);
}

function withPosSource(url) {
  return withPgOptions(url, '-c app.pos_source=true');
}

// posDb: POS-specific tables under pos_data schema
const posDb = new Pool({ connectionString: withSearchPath(DATABASE_URL, POS_SCHEMA), ssl: sslConfig, max: 3, idleTimeoutMillis: 20000, connectionTimeoutMillis: 15000 });
posDb.on('error', err => { console.error('[posDb Pool Error]', err.message); });
posDb.on('connect', client => {
  client.query(`SET search_path TO ${POS_SCHEMA}, public`)
    .then(() => client.query(`SET app.pos_source = 'true'`))
    .catch(() => {});
});

// dentrustDb: public schema (products, orders, categories…)
// نفس قاعدة البيانات — pool منفصل بدون search_path override
const dentrustDb = new Pool({ connectionString: withPosSource(WEBSITE_DATABASE_URL), ssl: sslConfig, max: 2, idleTimeoutMillis: 20000, connectionTimeoutMillis: 15000 });
dentrustDb.on('error', err => { console.error('[dentrustDb Pool Error]', err.message); });
// Mark this pool as POS-owned so database-level product protections allow
// POS-to-website synchronization while blocking direct website connections.
dentrustDb.on('connect', client => {
  client.query(`SET app.pos_source = 'true'`).catch(() => {});
});

// sessionDb: pool مخصّص لجلسات المستخدمين (تسجيل الدخول) بس، منفصل عن posDb.
// نفس الـ double-fix عشان الجلسة تتحفظ وتتقرأ صح في pos_data schema.
const sessionDb = new Pool({ connectionString: withSearchPath(DATABASE_URL, POS_SCHEMA), ssl: sslConfig, max: 2, idleTimeoutMillis: 20000, connectionTimeoutMillis: 15000 });
sessionDb.on('error', err => { console.error('[sessionDb Pool Error]', err.message); });
sessionDb.on('connect', client => {
  client.query(`SET search_path TO ${POS_SCHEMA}, public`)
    .then(() => client.query(`SET app.pos_source = 'true'`))
    .catch(() => {});
});

const ALL_PERMS = {
  pos: true, inventory: true, expiry: true,
  customers: true, accounting: true, reports: true, doctor_profits: true, invoices: true,
  edit_prices: true, process_returns: true, reviews: true,
  installments: true, installments_manage: true, credit_limit_edit: true,
};
const EMPLOYEE_DEFAULT_PERMS = {
  pos: true, inventory: true, expiry: true,
  customers: true, accounting: false, reports: false, doctor_profits: false, invoices: false,
  edit_prices: false, process_returns: false, reviews: false,
  installments: true, installments_manage: false, credit_limit_edit: false,
};

// NOTE: products table is removed from pos_data schema.
// pos_data.products is now a VIEW pointing to public.products.
// All POS product queries run unchanged — the VIEW + INSTEAD OF triggers handle translation.
const PG_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'employee',
    permissions TEXT NOT NULL DEFAULT '{}',
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS user_sessions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    login_at TEXT DEFAULT (NOW()::text),
    logout_at TEXT,
    ip_address TEXT
  );
  CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    total_debt NUMERIC DEFAULT 0,
    installment_plan TEXT,
    address TEXT,
    city TEXT,
    region TEXT,
    street TEXT,
    building_number TEXT,
    landmark TEXT,
    dentrust_phone TEXT,
    dentrust_id INTEGER,
    created_at TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS sales (
    id SERIAL PRIMARY KEY,
    total_amount NUMERIC NOT NULL,
    payment_method TEXT DEFAULT 'cash',
    customer_id INTEGER REFERENCES customers(id),
    cashier_id INTEGER REFERENCES users(id),
    source TEXT DEFAULT 'pos',
    customer_name TEXT,
    amount_received NUMERIC,
    change_due NUMERIC,
    payment_split TEXT,
    dentrust_order_id INTEGER,
    credit_paid INTEGER DEFAULT 0,
    date TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS sale_items (
    id SERIAL PRIMARY KEY,
    sale_id INTEGER REFERENCES sales(id),
    product_id INTEGER,
    product_name TEXT,
    quantity INTEGER,
    unit_price NUMERIC,
    sale_item_id INTEGER,
    snapshot_purchase_price NUMERIC,
    snapshot_unit_price NUMERIC,
    selected_option TEXT
  );
  CREATE TABLE IF NOT EXISTS expenses (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    date TEXT DEFAULT (CURRENT_DATE::text)
  );
  CREATE TABLE IF NOT EXISTS returns (
    id SERIAL PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    total_refund NUMERIC NOT NULL,
    reason TEXT,
    processed_by INTEGER REFERENCES users(id),
    date TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS return_items (
    id SERIAL PRIMARY KEY,
    return_id INTEGER NOT NULL REFERENCES returns(id),
    sale_item_id INTEGER REFERENCES sale_items(id),
    product_id INTEGER,
    product_name TEXT,
    quantity INTEGER,
    unit_price NUMERIC
  );
  CREATE TABLE IF NOT EXISTS customer_payments (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    amount NUMERIC NOT NULL,
    cash_amount NUMERIC DEFAULT 0,
    instapay_amount NUMERIC DEFAULT 0,
    note TEXT,
    date TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS store_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS suppliers (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    notes TEXT,
    created_at TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS installment_schedules (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER REFERENCES customers(id),
    sale_id INTEGER REFERENCES sales(id),
    installment_number INTEGER NOT NULL DEFAULT 1,
    amount NUMERIC NOT NULL,
    due_date TEXT NOT NULL,
    paid_date TEXT,
    status TEXT DEFAULT 'pending',
    notes TEXT,
    created_at TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS bot_knowledge (
    id SERIAL PRIMARY KEY,
    category TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS website_order_alerts (
    id SERIAL PRIMARY KEY,
    customer_name TEXT,
    customer_phone TEXT,
    customer_city TEXT,
    customer_address TEXT,
    dentrust_order_id INTEGER,
    total_amount NUMERIC,
    items_count INTEGER DEFAULT 0,
    items_summary TEXT,
    promo_code TEXT,
    discount_amount NUMERIC,
    delivery_amount NUMERIC,
    status TEXT DEFAULT 'pending',
    notes TEXT,
    seen BOOLEAN NOT NULL DEFAULT false,
    sale_item_id INTEGER,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS cash_sessions (
    id SERIAL PRIMARY KEY,
    cashier_id INTEGER,
    date TEXT,
    opening_balance NUMERIC NOT NULL DEFAULT 0,
    closing_balance NUMERIC,
    expected_cash NUMERIC,
    discrepancy NUMERIC,
    status TEXT DEFAULT 'open',
    notes TEXT,
    opened_at TEXT,
    closed_at TEXT,
    cash_sales NUMERIC,
    instapay_sales NUMERIC,
    instapay_closing NUMERIC,
    instapay_discrepancy NUMERIC,
    opening_instapay NUMERIC DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS extra_profits (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    date TEXT DEFAULT (CURRENT_DATE::text)
  );
  CREATE TABLE IF NOT EXISTS customer_manual_debts (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    amount DECIMAL(10,2) NOT NULL,
    reason TEXT DEFAULT '',
    date TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS loyalty_rewards (
    id SERIAL PRIMARY KEY,
    product_id INTEGER NOT NULL,
    points_cost INTEGER NOT NULL,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT uq_product_reward UNIQUE (product_id)
  );
  CREATE TABLE IF NOT EXISTS warehouse_items (
    id SERIAL PRIMARY KEY,
    product_id INTEGER,
    product_name TEXT NOT NULL,
    barcode TEXT DEFAULT '',
    category TEXT DEFAULT 'عام',
    cost_price NUMERIC DEFAULT 0,
    sale_price NUMERIC DEFAULT 0,
    quantity INTEGER DEFAULT 0,
    min_stock INTEGER DEFAULT 0,
    wholesale_min_qty INTEGER DEFAULT 0,
    wholesale_price NUMERIC,
    variants JSONB,
    checkbox_values JSONB,
    description TEXT DEFAULT '',
    expiry_date TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (NOW()::text),
    updated_at TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS warehouse_batches (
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
  );
  CREATE TABLE IF NOT EXISTS warehouse_transfers (
    id SERIAL PRIMARY KEY,
    warehouse_item_id INTEGER,
    product_id INTEGER,
    product_name TEXT NOT NULL,
    selected_option TEXT,
    quantity INTEGER NOT NULL,
    cost_price NUMERIC DEFAULT 0,
    sale_price NUMERIC DEFAULT 0,
    transferred_by INTEGER,
    transferred_by_name TEXT,
    notes TEXT,
    date TEXT DEFAULT (NOW()::text)
  );
  CREATE TABLE IF NOT EXISTS product_movement_logs (
    id SERIAL PRIMARY KEY,
    product_id INTEGER,
    product_name TEXT NOT NULL,
    movement_type TEXT NOT NULL,
    reference_id INTEGER,
    reference_title TEXT,
    selected_option TEXT,
    quantity_change INTEGER NOT NULL,
    quantity_before INTEGER NOT NULL DEFAULT 0,
    quantity_after INTEGER NOT NULL DEFAULT 0,
    unit_price NUMERIC DEFAULT 0,
    unit_cost NUMERIC DEFAULT 0,
    user_name TEXT,
    notes TEXT,
    date TEXT DEFAULT (NOW()::text),
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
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
  );
  CREATE TABLE IF NOT EXISTS customer_login_attempts (
    id SERIAL PRIMARY KEY,
    ip_address TEXT NOT NULL,
    identifier_key TEXT NOT NULL,
    success BOOLEAN NOT NULL DEFAULT FALSE,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS customer_password_resets (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    issued_by INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS customer_points_ledger (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    points_earned INTEGER NOT NULL,
    points_remaining INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'order',
    reference_id TEXT,
    reason TEXT DEFAULT '',
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

const MIGRATIONS = [
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS dentrust_id INTEGER",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'pos'",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS customer_name TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS amount_received NUMERIC",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS change_due NUMERIC",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS payment_split TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS dentrust_order_id INTEGER",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS credit_paid INTEGER DEFAULT 0",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS address TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS city TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS region TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS street TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS building_number TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS landmark TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS dentrust_phone TEXT",
  "ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS cash_sales NUMERIC",
  "ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS instapay_sales NUMERIC",
  "ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS instapay_closing NUMERIC",
  "ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS instapay_discrepancy NUMERIC",
  "ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS opening_instapay NUMERIC DEFAULT 0",
  "ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS sale_item_id INTEGER",
  "ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS snapshot_purchase_price NUMERIC",
  "ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS snapshot_unit_price NUMERIC",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS cash_amount NUMERIC DEFAULT 0",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS instapay_amount NUMERIC DEFAULT 0",
  "ALTER TABLE return_items ADD COLUMN IF NOT EXISTS sale_item_id INTEGER",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS promo_code TEXT",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS discount_amount NUMERIC",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS delivery_amount NUMERIC",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS notes TEXT",
  "ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS selected_option TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivery_amount NUMERIC DEFAULT 0",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0",
  "ALTER TABLE pos_data.sales ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0",
  "ALTER TABLE pos_data.sale_items DROP CONSTRAINT IF EXISTS sale_items_product_id_fkey",
  "ALTER TABLE pos_data.return_items DROP CONSTRAINT IF EXISTS return_items_product_id_fkey",
  "ALTER TABLE return_items DROP CONSTRAINT IF EXISTS return_items_product_id_fkey",
  `CREATE TABLE IF NOT EXISTS warehouse_items (
    id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL,
    barcode TEXT, category TEXT, cost_price NUMERIC DEFAULT 0, sale_price NUMERIC DEFAULT 0,
    quantity INTEGER DEFAULT 0, variants JSONB, checkbox_values JSONB, notes TEXT,
    created_at TEXT DEFAULT (NOW()::text), updated_at TEXT DEFAULT (NOW()::text)
  )`,
  `CREATE TABLE IF NOT EXISTS warehouse_transfers (
    id SERIAL PRIMARY KEY, warehouse_item_id INTEGER, product_id INTEGER, product_name TEXT NOT NULL,
    selected_option TEXT, quantity INTEGER NOT NULL, cost_price NUMERIC DEFAULT 0, sale_price NUMERIC DEFAULT 0,
    transferred_by INTEGER, transferred_by_name TEXT, notes TEXT, date TEXT DEFAULT (NOW()::text)
  )`,
  `CREATE TABLE IF NOT EXISTS product_movement_logs (
    id SERIAL PRIMARY KEY, product_id INTEGER, product_name TEXT NOT NULL, movement_type TEXT NOT NULL,
    reference_id INTEGER, reference_title TEXT, selected_option TEXT, quantity_change INTEGER NOT NULL,
    quantity_before INTEGER NOT NULL DEFAULT 0, quantity_after INTEGER NOT NULL DEFAULT 0,
    unit_price NUMERIC DEFAULT 0, unit_cost NUMERIC DEFAULT 0, user_name TEXT, notes TEXT,
    date TEXT DEFAULT (NOW()::text), created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS customer_code TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS password_hash TEXT DEFAULT '1234567'",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS extra_phones TEXT DEFAULT ''",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS addresses JSONB DEFAULT '[]'::jsonb",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS points_balance INTEGER DEFAULT 0",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'pos'",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT FALSE",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS barcode TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS is_vip BOOLEAN DEFAULT FALSE",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS promo_code TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivery_type TEXT DEFAULT 'pickup'",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS clinic_address TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS points_earned INTEGER",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS vodafone_fee NUMERIC DEFAULT 0",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS vodafone_amount NUMERIC DEFAULT 0",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS vodafone_fee NUMERIC DEFAULT 0",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS realized_profit NUMERIC",
  "ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS min_stock INTEGER DEFAULT 0",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS expiry_date TEXT DEFAULT ''",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS notes TEXT DEFAULT ''",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS variants JSONB",
  "ALTER TABLE warehouse_items ADD COLUMN IF NOT EXISTS checkbox_values JSONB",
  `CREATE TABLE IF NOT EXISTS warehouse_batches (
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
  )`,
  "ALTER TABLE warehouse_batches ADD COLUMN IF NOT EXISTS checkbox_values JSONB",
  `CREATE TABLE IF NOT EXISTS company_assets (
    id SERIAL PRIMARY KEY,
    asset_type TEXT NOT NULL,
    karat INTEGER DEFAULT 21,
    weight_grams NUMERIC DEFAULT 0,
    usd_amount NUMERIC DEFAULT 0,
    purchase_total_egp NUMERIC NOT NULL DEFAULT 0,
    notes TEXT,
    purchase_date TEXT DEFAULT (CURRENT_DATE::text),
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS annual_growth_pct NUMERIC DEFAULT 0",
  "ALTER TABLE company_assets ADD COLUMN IF NOT EXISTS manual_current_value_egp NUMERIC DEFAULT 0",
  `CREATE TABLE IF NOT EXISTS capital_snapshots (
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
  )`,
  `CREATE TABLE IF NOT EXISTS customer_audit_logs (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER,
    customer_code TEXT,
    customer_name TEXT,
    action_type TEXT NOT NULL,
    details TEXT,
    current_phones TEXT,
    user_name TEXT DEFAULT 'الموقع',
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS promo_codes (
    id SERIAL PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    discount_type TEXT NOT NULL DEFAULT 'percentage',
    discount_value NUMERIC NOT NULL DEFAULT 0,
    min_order NUMERIC DEFAULT 0,
    is_active BOOLEAN DEFAULT TRUE,
    usage_count INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS max_uses INTEGER DEFAULT 0",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS once_per_customer BOOLEAN DEFAULT TRUE",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS customer_phone TEXT",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS customer_name TEXT",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS exclude_bulk BOOLEAN DEFAULT TRUE",
  "ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS notes TEXT",
  `CREATE TABLE IF NOT EXISTS promo_code_usages (
    id SERIAL PRIMARY KEY,
    promo_id INTEGER,
    code TEXT NOT NULL,
    customer_phone TEXT,
    sale_id INTEGER,
    order_id TEXT,
    discount_amount NUMERIC DEFAULT 0,
    used_at TIMESTAMPTZ DEFAULT NOW()
  )`,
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS qr_claim_token TEXT",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS points_claimed BOOLEAN DEFAULT FALSE",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS points_claimed_at TIMESTAMPTZ",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS points_expires_at TIMESTAMPTZ",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS points_expires_at TIMESTAMPTZ",
  // W5: Courier, Delivery Tracking & GPS Migrations
  `CREATE TABLE IF NOT EXISTS couriers (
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
  )`,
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
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS google_sub TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS email TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS avatar_url TEXT",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
  "ALTER TABLE customers ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
  "ALTER TABLE website_order_alerts ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
  "UPDATE sales SET points_claimed = TRUE WHERE COALESCE(points_earned, 0) > 0 AND qr_claim_token IS NULL",
  "UPDATE customers SET points_expires_at = NOW() + INTERVAL '30 days' WHERE COALESCE(points_balance, 0) > 0 AND points_expires_at IS NULL",
  `UPDATE sales SET payment_method = 'pickup', delivery_type = 'pickup', delivery_amount = 0
   WHERE id = 310 OR delivery_type = 'store_pickup'`,
  `UPDATE sales s SET payment_method = 'pickup', delivery_type = 'pickup', delivery_amount = 0
   FROM website_order_alerts woa
   WHERE s.dentrust_order_id::text = woa.dentrust_order_id::text
     AND (woa.customer_address LIKE '%استلام من مقر الشركة%' OR woa.customer_address LIKE '%الفرع الرئيسي%')`,
  `UPDATE customers
   SET address = CASE WHEN address LIKE '%استلام من مقر الشركة%' OR address LIKE '%الفرع الرئيسي%' THEN '' ELSE address END,
       street = CASE WHEN street LIKE '%استلام من مقر الشركة%' OR street LIKE '%الفرع الرئيسي%' THEN '' ELSE street END
   WHERE address LIKE '%استلام من مقر الشركة%' OR address LIKE '%الفرع الرئيسي%' OR street LIKE '%استلام من مقر الشركة%' OR street LIKE '%الفرع الرئيسي%'`,
];

// Migrations that run on the PUBLIC schema (Supabase website DB) — customers table.
// Adds the "token" column used by syncCustomerToSupabase() to create website-login accounts.
const PUBLIC_CUSTOMERS_MIGRATIONS = [
  "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS token TEXT",
  "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS points_balance INTEGER DEFAULT 0",
  "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS points_expires_at TIMESTAMPTZ",
  "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
  "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
  "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS clinic_lat NUMERIC",
  "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS clinic_lng NUMERIC",
];

// Migrations that run on the PUBLIC schema (Supabase website DB).
// Adds POS-specific columns to public.products so the VIEW can expose them.
const PUBLIC_PRODUCTS_MIGRATIONS = [
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS barcode TEXT",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS min_stock INTEGER DEFAULT 0",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS supplier_id INTEGER",
  // The following are read/written by PRODUCTS_VIEW_SQL and the INSTEAD OF
  // triggers below. In single-DB mode, public.products is the website's own
  // table and may not already have these POS-specific columns — without them
  // the VIEW/trigger creation fails silently and every sale throws "خطأ داخلي".
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS purchase_price NUMERIC DEFAULT 0",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS photos TEXT[]",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS details TEXT DEFAULT ''",
  "ALTER TABLE public.products ALTER COLUMN details DROP NOT NULL",
  "ALTER TABLE public.products ALTER COLUMN details SET DEFAULT ''",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS variants JSONB",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS section TEXT DEFAULT 'dental'",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS checkbox_values JSONB",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_sold_out BOOLEAN DEFAULT false",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_offer BOOLEAN DEFAULT false",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS original_price NUMERIC",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS offer_expires_at TIMESTAMPTZ",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_best_seller BOOLEAN DEFAULT false",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS category_id INTEGER",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS stock INTEGER DEFAULT 0",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS price NUMERIC DEFAULT 0",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS expiry_date TEXT",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden_from_website BOOLEAN DEFAULT FALSE",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS orig_section TEXT",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS gender TEXT DEFAULT 'unisex'",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER DEFAULT 0",
  "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC",
  "ALTER TABLE sales ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0",
  "ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0",
  "ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS customer_phone TEXT",
  "ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS order_id INTEGER",
  "ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS reward_promo_code TEXT",
  "ALTER TABLE public.reviews ADD COLUMN IF NOT EXISTS reward_sent_at TIMESTAMPTZ",
  "ALTER TABLE public.site_ratings ADD COLUMN IF NOT EXISTS customer_phone TEXT",
  "ALTER TABLE public.site_ratings ADD COLUMN IF NOT EXISTS order_id INTEGER",
  "ALTER TABLE public.site_ratings ADD COLUMN IF NOT EXISTS reward_promo_code TEXT",
  "ALTER TABLE public.site_ratings ADD COLUMN IF NOT EXISTS reward_sent_at TIMESTAMPTZ",
];

// Performance indexes on core tables — strictly for columns actively queried
// in WHERE / JOIN / ORDER BY clauses that do not already have an index.
const CORE_INDEXES = [
  // pos_data.customers (login, My Account, barcode/code/phone lookups)
  "CREATE INDEX IF NOT EXISTS idx_customers_phone ON pos_data.customers (phone)",
  "CREATE INDEX IF NOT EXISTS idx_customers_lower_code ON pos_data.customers (LOWER(customer_code))",
  "CREATE INDEX IF NOT EXISTS idx_customers_barcode ON pos_data.customers (barcode)",
  // pos_data.sales (My Orders, daily reports, website order link, QR claim, courier)
  "CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON pos_data.sales (customer_id, id DESC)",
  "CREATE INDEX IF NOT EXISTS idx_sales_date ON pos_data.sales (date DESC)",
  "CREATE INDEX IF NOT EXISTS idx_sales_dentrust_order_id ON pos_data.sales (dentrust_order_id)",
  "CREATE INDEX IF NOT EXISTS idx_sales_qr_claim_token ON pos_data.sales (qr_claim_token) WHERE qr_claim_token IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_sales_courier_id ON pos_data.sales (courier_id) WHERE courier_id IS NOT NULL",
  // pos_data.sale_items (invoice details, My Orders items, profit reports)
  "CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON pos_data.sale_items (sale_id)",
  "CREATE INDEX IF NOT EXISTS idx_sale_items_product_id ON pos_data.sale_items (product_id)",
  // pos_data.customer_payments (customer ledger / statement)
  "CREATE INDEX IF NOT EXISTS idx_customer_payments_customer_id ON pos_data.customer_payments (customer_id, id DESC)",
  // pos_data.returns & pos_data.return_items (refund checks & sale return joins)
  "CREATE INDEX IF NOT EXISTS idx_returns_sale_id ON pos_data.returns (sale_id)",
  "CREATE INDEX IF NOT EXISTS idx_return_items_return_id ON pos_data.return_items (return_id)",
  "CREATE INDEX IF NOT EXISTS idx_return_items_sale_item_id ON pos_data.return_items (sale_item_id)",
  // pos_data.warehouse_batches (warehouse stock & batch lookups)
  "CREATE INDEX IF NOT EXISTS idx_warehouse_batches_item_id ON pos_data.warehouse_batches (warehouse_item_id)",
  // pos_data.website_order_alerts (8-second unseen count poll & order sync)
  "CREATE INDEX IF NOT EXISTS idx_woa_seen_false ON pos_data.website_order_alerts (seen) WHERE seen = false",
  "CREATE INDEX IF NOT EXISTS idx_woa_dentrust_order_id ON pos_data.website_order_alerts (dentrust_order_id)",
  // public.products (pos_data.products VIEW join, hidden/section filter)
  // Note: public.products(barcode) already has indexes in production Supabase
  "CREATE INDEX IF NOT EXISTS idx_public_products_category_id ON public.products (category_id)",
  "CREATE INDEX IF NOT EXISTS idx_public_products_section ON public.products (section)",
  // pos_data.customer_login_attempts & customer_password_resets (Step 1 customer auth)
  "CREATE INDEX IF NOT EXISTS idx_cla_ip_time ON pos_data.customer_login_attempts (ip_address, attempted_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_cla_ident_time ON pos_data.customer_login_attempts (identifier_key, attempted_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_cpr_customer_active ON pos_data.customer_password_resets (customer_id, created_at DESC) WHERE used_at IS NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_google_sub_unique ON pos_data.customers (google_sub) WHERE google_sub IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_cpl_customer_valid ON pos_data.customer_points_ledger (customer_id, expires_at ASC) WHERE points_remaining > 0",
];

// The VIEW that makes pos_data.products a transparent window into public.products.
// Column mapping: product_name=name, sale_price=price, quantity=stock,
//                 image_url=first element of photos[], category=categories.name,
//                 description=details, dentrust_id=id (same DB, id is universal now)
const PRODUCTS_VIEW_SQL = `
CREATE OR REPLACE VIEW pos_data.products AS
SELECT
  p.id,
  p.barcode,
  p.name                                                           AS product_name,
  COALESCE(p.stock, 0)                                            AS quantity,
  COALESCE(p.purchase_price, 0)                                   AS purchase_price,
  COALESCE(p.price, 0)                                            AS sale_price,
  p.expiry_date,
  p.id                                                            AS dentrust_id,
  CASE
    WHEN p.photos IS NOT NULL
     AND array_length(p.photos, 1) > 0
    THEN (p.photos[1])
    ELSE NULL
  END                                                             AS image_url,
  c.name                                                          AS category,
  COALESCE(p.min_stock, 0)                                        AS min_stock,
  p.supplier_id,
  p.details                                                       AS description,
  p.variants,
  COALESCE(NULLIF(p.section, 'hidden'), p.orig_section, 'dental') AS section,
  p.checkbox_values,
  p.is_sold_out,
  COALESCE(p.created_at::text, NOW()::text)                       AS created_at,
  COALESCE(p.is_offer, false)                                     AS is_offer,
  p.original_price,
  p.offer_expires_at,
  COALESCE(p.is_best_seller, false)                               AS is_best_seller,
  COALESCE(p.is_hidden_from_website, p.is_hidden, p.hidden, false) AS is_hidden_from_website,
  COALESCE(p.is_hidden, false)                                     AS is_hidden,
  COALESCE(p.hidden, false)                                        AS hidden,
  COALESCE(p.orig_section, p.section, 'dental')                    AS orig_section,
  COALESCE(p.gender, 'unisex')                                    AS gender,
  COALESCE(p.wholesale_min_qty, 0)                                AS wholesale_min_qty,
  p.wholesale_price                                               AS wholesale_price
FROM public.products p
LEFT JOIN public.categories c ON c.id = p.category_id
`;

// INSTEAD OF INSERT — translates POS column names to public.products columns
const INSERT_TRIGGER_FN_SQL = `
CREATE OR REPLACE FUNCTION pos_data.products_insert_fn()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_cat_id  INTEGER;
  v_new_id  INTEGER;
  v_photos  TEXT[];
BEGIN
  -- Resolve category name → category_id
  IF NEW.category IS NOT NULL AND TRIM(NEW.category) <> '' THEN
    SELECT id INTO v_cat_id
      FROM public.categories
     WHERE LOWER(TRIM(name)) = LOWER(TRIM(NEW.category))
     LIMIT 1;
    IF v_cat_id IS NULL THEN
      BEGIN
        INSERT INTO public.categories (name, section)
        VALUES (TRIM(NEW.category), COALESCE(NEW.section, 'dental'))
        RETURNING id INTO v_cat_id;
      EXCEPTION WHEN unique_violation THEN
        SELECT id INTO v_cat_id
          FROM public.categories
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(NEW.category))
         LIMIT 1;
      END;
    END IF;
  END IF;

  -- Build photos JSON array from image_url string
  IF NEW.image_url IS NOT NULL AND NEW.image_url <> '' THEN
    v_photos := ARRAY[NEW.image_url];
  ELSE
    v_photos := ARRAY[]::TEXT[];
  END IF;

  INSERT INTO public.products (
    barcode, name, stock, purchase_price, price,
    expiry_date, photos, category_id, min_stock, supplier_id,
    details, variants, section, checkbox_values, is_offer, is_sold_out,
    original_price, offer_expires_at, is_best_seller, gender,
    is_hidden_from_website, is_hidden, hidden, orig_section,
    wholesale_min_qty, wholesale_price
  ) VALUES (
    NEW.barcode,
    NEW.product_name,
    COALESCE(NEW.quantity, 0),
    COALESCE(NEW.purchase_price, 0),
    COALESCE(NEW.sale_price, 0),
    NEW.expiry_date,
    v_photos,
    v_cat_id,
    COALESCE(NEW.min_stock, 0),
    NEW.supplier_id,
    COALESCE(NEW.description, NEW.product_name, ''),
    NEW.variants,
    CASE WHEN COALESCE(NEW.is_hidden_from_website, false) = true THEN 'hidden' ELSE COALESCE(NEW.section, 'dental') END,
    NEW.checkbox_values,
    COALESCE(NEW.is_offer, false),
    (COALESCE(NEW.quantity, 0) <= 0),
    NEW.original_price,
    NEW.offer_expires_at,
    COALESCE(NEW.is_best_seller, false),
    COALESCE(NEW.gender, 'unisex'),
    COALESCE(NEW.is_hidden_from_website, false),
    COALESCE(NEW.is_hidden_from_website, false),
    COALESCE(NEW.is_hidden_from_website, false),
    COALESCE(NULLIF(NEW.section, 'hidden'), 'dental'),
    COALESCE(NEW.wholesale_min_qty, 0),
    NEW.wholesale_price
  ) RETURNING id INTO v_new_id;

  NEW.id         := v_new_id;
  NEW.dentrust_id := v_new_id;
  RETURN NEW;
END;
$$
`;

const INSERT_TRIGGER_SQL = `
CREATE OR REPLACE TRIGGER products_instead_of_insert
INSTEAD OF INSERT ON pos_data.products
FOR EACH ROW EXECUTE FUNCTION pos_data.products_insert_fn()
`;

// INSTEAD OF UPDATE — translates updates back to public.products
const UPDATE_TRIGGER_FN_SQL = `
CREATE OR REPLACE FUNCTION pos_data.products_update_fn()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_cat_id  INTEGER;
  v_photos  TEXT[];
BEGIN
  -- Resolve category if it changed
  IF NEW.category IS DISTINCT FROM OLD.category
     AND NEW.category IS NOT NULL AND TRIM(NEW.category) <> '' THEN
    SELECT id INTO v_cat_id
      FROM public.categories
     WHERE LOWER(TRIM(name)) = LOWER(TRIM(NEW.category))
     LIMIT 1;
    IF v_cat_id IS NULL THEN
      BEGIN
        INSERT INTO public.categories (name, section)
        VALUES (TRIM(NEW.category), COALESCE(NEW.section, 'dental'))
        RETURNING id INTO v_cat_id;
      EXCEPTION WHEN unique_violation THEN
        SELECT id INTO v_cat_id
          FROM public.categories
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(NEW.category))
         LIMIT 1;
      END;
    END IF;
  ELSIF NEW.category IS NULL OR TRIM(NEW.category) = '' THEN
    v_cat_id := NULL;
  ELSE
    SELECT category_id INTO v_cat_id FROM public.products WHERE id = NEW.id;
  END IF;

  -- Only update photos if image_url actually changed
  IF NEW.image_url IS DISTINCT FROM OLD.image_url THEN
    IF NEW.image_url IS NOT NULL AND NEW.image_url <> '' THEN
      v_photos := ARRAY[NEW.image_url];
    ELSE
      v_photos := ARRAY[]::TEXT[];
    END IF;
  ELSE
    SELECT photos INTO v_photos FROM public.products WHERE id = NEW.id;
    IF v_photos IS NULL THEN v_photos := ARRAY[]::TEXT[]; END IF;
  END IF;

  UPDATE public.products SET
    barcode        = NEW.barcode,
    name           = NEW.product_name,
    stock          = COALESCE(NEW.quantity, 0),
    purchase_price = COALESCE(NEW.purchase_price, 0),
    price          = COALESCE(NEW.sale_price, 0),
    expiry_date    = NEW.expiry_date,
    photos         = v_photos,
    category_id    = v_cat_id,
    min_stock      = COALESCE(NEW.min_stock, 0),
    supplier_id    = NEW.supplier_id,
    details        = NEW.description,
    variants       = NEW.variants,
    section        = CASE 
                       WHEN COALESCE(NEW.is_hidden_from_website, false) = true THEN 'hidden'
                       ELSE COALESCE(NULLIF(NEW.section, 'hidden'), orig_section, 'dental')
                     END,
    orig_section   = COALESCE(NULLIF(NEW.section, 'hidden'), orig_section, 'dental'),
    checkbox_values= NEW.checkbox_values,
    is_sold_out    = (COALESCE(NEW.quantity, 0) <= 0),
    is_offer       = COALESCE(NEW.is_offer, is_offer),
    original_price = NEW.original_price,
    offer_expires_at = NEW.offer_expires_at,
    is_best_seller = COALESCE(NEW.is_best_seller, is_best_seller),
    is_hidden_from_website = COALESCE(NEW.is_hidden_from_website, is_hidden_from_website),
    is_hidden      = COALESCE(NEW.is_hidden_from_website, is_hidden),
    hidden         = COALESCE(NEW.is_hidden_from_website, hidden),
    gender         = COALESCE(NEW.gender, gender, 'unisex'),
    wholesale_min_qty = COALESCE(NEW.wholesale_min_qty, wholesale_min_qty, 0),
    wholesale_price   = NEW.wholesale_price
  WHERE id = NEW.id;

  RETURN NEW;
END;
$$
`;

const UPDATE_TRIGGER_SQL = `
CREATE OR REPLACE TRIGGER products_instead_of_update
INSTEAD OF UPDATE ON pos_data.products
FOR EACH ROW EXECUTE FUNCTION pos_data.products_update_fn()
`;

// INSTEAD OF DELETE
const DELETE_TRIGGER_FN_SQL = `
CREATE OR REPLACE FUNCTION pos_data.products_delete_fn()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.products WHERE id = OLD.id;
  RETURN OLD;
END;
$$
`;

const DELETE_TRIGGER_SQL = `
CREATE OR REPLACE TRIGGER products_instead_of_delete
INSTEAD OF DELETE ON pos_data.products
FOR EACH ROW EXECUTE FUNCTION pos_data.products_delete_fn()
`;

const DEFAULT_SETTINGS = {
  store_name: 'اسم المحل',
  store_name_en: 'Store Name',
  store_phone: '',
  store_address: '',
  store_address_en: '',
  invoice_title: 'فاتورة ضريبية',
  invoice_title_en: 'TAX INVOICE',
  invoice_footer: 'شكراً لتعاملكم معنا 🙏\nالبضاعة المباعة لا ترد ولا تستبدل',
  invoice_footer_en: 'Thank you for your business 🙏\nNo returns or exchanges',
  invoice_lang: 'ar',
  logo_url: '',
  currency: 'جنيه',
  points_expiry_days: '180',
  currency_en: 'EGP',
  auto_print: '1',
  store_lat: '31.111417',
  store_lng: '29.787056',
  store_location_label: 'العجمي - شارع فضة / مول عجمي ستار',
};

async function initDb() {
  const client = await posDb.connect();
  try {
    // 1. Create pos_data schema
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${POS_SCHEMA}`);
    await client.query(`SET search_path TO ${POS_SCHEMA}, public`);

    // 2. Create POS-specific tables (products is a VIEW — not created here)
    const stmts = PG_SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean);
    for (const stmt of stmts) {
      try {
        await client.query(stmt);
      } catch (stmtErr) {
        console.warn('[initDb] Statement warning:', stmtErr.message);
      }
    }

    // 3. Seed default settings
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      await client.query(
        `INSERT INTO store_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING`,
        [k, String(v)]
      );
    }

    // 4. Run POS migrations (sales, customers, etc. — products removed)
    for (const migration of MIGRATIONS) {
      try { await client.query(migration); } catch (_) {}
    }

    // 5. Add POS-specific columns to public.products (barcode, min_stock, supplier_id)
    for (const migration of PUBLIC_PRODUCTS_MIGRATIONS) {
      try { await client.query(migration); } catch (_) {}
    }

    // 5b. Add "token" column to public.customers (needed by syncCustomerToSupabase
    //     to create website-login accounts) — runs on the same physical DB as
    //     products in single-DB mode.
    for (const migration of PUBLIC_CUSTOMERS_MIGRATIONS) {
      try { await client.query(migration); } catch (_) {}
    }

    // 5c. Create performance indexes on core POS & website tables (idempotent)
    for (const idxSql of CORE_INDEXES) {
      try { await client.query(idxSql); } catch (idxErr) {
        console.warn('[initDb] Index notice:', idxErr.message);
      }
    }

    // 6. Create/update pos_data.products VIEW + INSTEAD OF triggers
    //    Avoid unconditional DROP VIEW CASCADE on every startup (prevents AccessExclusiveLock
    //    and brief relation-missing window). Only fall back to DROP VIEW if PG reports an
    //    incompatible view column change (SQLSTATE 42P16).
    try {
      await client.query(PRODUCTS_VIEW_SQL);
    } catch (e) {
      const msg = e?.message || '';
      if (msg.includes('already exists') && !msg.includes('view')) {
        // A legacy physical table named pos_data.products exists — rename it first
        try {
          await client.query('ALTER TABLE pos_data.products RENAME TO products_old_backup');
          await client.query(PRODUCTS_VIEW_SQL);
        } catch (e2) {
          console.error('[initDb] Failed to create pos_data.products VIEW after rename:', e2.message);
        }
      } else if (e?.code === '42P16' || msg.includes('cannot change') || msg.includes('cannot drop')) {
        // View column definition changed incompatibly — safe one-time recreate
        try {
          await client.query('DROP VIEW IF EXISTS pos_data.products CASCADE');
          await client.query(PRODUCTS_VIEW_SQL);
        } catch (e2) {
          console.error('[initDb] Failed to recreate pos_data.products VIEW:', e2.message);
        }
      } else {
        // Any other failure (e.g. a missing column on public.products) must NOT
        // be swallowed silently — without the VIEW, every "SELECT ... FROM products"
        // in server.js falls back to public.products directly, whose column names
        // (name/price/stock) don't match what POS queries expect (product_name/
        // sale_price/quantity), so every sale then fails with "خطأ داخلي".
        console.error('[initDb] FAILED to create pos_data.products VIEW — POS sales will break until this is fixed:', e.message);
      }
    }
    try { await client.query(INSERT_TRIGGER_FN_SQL); } catch (e) { console.error('[initDb] Failed to create products_insert_fn:', e.message); }
    try { await client.query(INSERT_TRIGGER_SQL);    } catch (e) { console.error('[initDb] Failed to create products_instead_of_insert trigger:', e.message); }
    try { await client.query(UPDATE_TRIGGER_FN_SQL); } catch (e) { console.error('[initDb] Failed to create products_update_fn:', e.message); }
    try { await client.query(UPDATE_TRIGGER_SQL);    } catch (e) { console.error('[initDb] Failed to create products_instead_of_update trigger:', e.message); }
    try { await client.query(DELETE_TRIGGER_FN_SQL); } catch (e) { console.error('[initDb] Failed to create products_delete_fn:', e.message); }
    try { await client.query(DELETE_TRIGGER_SQL);    } catch (e) { console.error('[initDb] Failed to create products_instead_of_delete trigger:', e.message); }

    // 7. Auto backfill 6-digit random barcodes & default passwords for existing customers
    try {
      const { rows: unassigned } = await client.query("SELECT id FROM customers WHERE barcode IS NULL OR barcode = '' OR LENGTH(barcode) != 6");
      for (const c of unassigned) {
        let code = '';
        let ok = false;
        while (!ok) {
          code = Math.floor(100000 + Math.random() * 900000).toString();
          const { rows } = await client.query("SELECT id FROM customers WHERE barcode=$1", [code]);
          if (!rows.length) ok = true;
        }
        await client.query("UPDATE customers SET barcode=$1, customer_code=COALESCE(NULLIF(customer_code,''), $1) WHERE id=$2", [code, c.id]);
      }
      await client.query("UPDATE customers SET password_hash = '1234567' WHERE password_hash IS NULL OR password_hash = ''");
      await client.query(`
        INSERT INTO promo_codes (code, discount_type, discount_value, min_order)
        VALUES ('DENTRUST10', 'percentage', 10, 0), ('WELCOME50', 'fixed', 50, 500)
        ON CONFLICT (code) DO NOTHING
      `);
    } catch (_) {}

    // 8. Auto backfill & migrate legacy customer addresses permanently
    try {
      const { rows: legacyList } = await client.query(`
        SELECT id, address, addresses, city, region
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
      for (const cust of legacyList) {
        const normalized = normalizeEgyptianAddresses(cust.addresses, cust.address);
        if (normalized && normalized.length > 0) {
          const def = normalized.find(a => a.is_default) || normalized[0];
          await client.query(
            `UPDATE customers
             SET addresses = $1::jsonb,
                 city = COALESCE(NULLIF(city, ''), $2),
                 region = COALESCE(NULLIF(region, ''), $3)
             WHERE id = $4`,
            [JSON.stringify(normalized), def.city || 'القاهرة', def.region || '', cust.id]
          );
        }
      }
    } catch (migErr) {
      console.error('[initDb] Legacy address migration notice:', migErr.message);
    }

    // 🧹 Self-healing: Clean up accidental 'النزهة' assigned to pickup orders or customers without explicit Nozha street
    try {
      await client.query(`
        UPDATE customers
        SET region = '',
            address = TRIM(REPLACE(address, 'النزهة', ''))
        WHERE id IN (71, 74) 
           OR (region = 'النزهة' AND (address IS NULL OR address = '' OR address = 'النزهة' OR address ILIKE '%استلام%'));
      `);
    } catch (cleanErr) {
      console.error('[initDb] Nozha cleanup notice:', cleanErr.message);
    }

    // 🧹 Clean up any dummy registration rows from website_order_alerts (registrations belong in website-registrations, not website-orders!)
    try {
      await client.query(`
        DELETE FROM website_order_alerts
        WHERE dentrust_order_id = 'new_customer'
           OR items_summary LIKE '%تسجيل%';
      `);
    } catch (cleanOrderErr) {
      console.error('[initDb] Registration alerts cleanup notice:', cleanOrderErr.message);
    }

  } finally {
    client.release();
  }
}

async function seedManager() {
  const { rows } = await posDb.query('SELECT id FROM users WHERE username=$1', ['dr.shahin']);
  if (!rows.length) {
    const defaultPass = process.env.DEFAULT_MANAGER_PASSWORD || '255205';
    const hash = await bcrypt.hash(defaultPass, 12);
    await posDb.query(
      'INSERT INTO users (username, password_hash, role, permissions) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      ['dr.shahin', hash, 'manager', JSON.stringify(ALL_PERMS)]
    );
  }
}

function checkWerkzeugPbkdf2(password, storedHash) {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [method, salt, hexHash] = parts;
    const methodParts = method.split(':');
    if (methodParts[0] !== 'pbkdf2') return false;
    const hashName = methodParts[1];
    const iterations = parseInt(methodParts[2], 10);
    const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, hashName);
    return crypto.timingSafeEqual(derived, Buffer.from(hexHash, 'hex'));
  } catch (_) {
    return false;
  }
}

function checkWerkzeugScrypt(password, storedHash) {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [methodStr, saltStr, hashB64] = parts;
    const params = methodStr.split(':');
    if (params[0] !== 'scrypt') return false;
    const N = parseInt(params[1], 10);
    const r = parseInt(params[2], 10);
    const p = parseInt(params[3], 10);
    const salt = Buffer.from(saltStr, 'utf8');
    const isHex = /^[0-9a-f]+$/i.test(hashB64);
    const expected = Buffer.from(hashB64, isHex ? 'hex' : 'base64');
    const derived = crypto.scryptSync(password, salt, expected.length, { N, r, p, maxmem: 128 * 1024 * 1024 });
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

async function verifyPassword(password, storedHash) {
  if (!storedHash) return false;
  if (storedHash.startsWith('$2b$') || storedHash.startsWith('$2a$') || storedHash.startsWith('$2y$')) {
    return bcrypt.compare(password, storedHash);
  }
  if (storedHash.startsWith('scrypt:')) {
    return checkWerkzeugScrypt(password, storedHash);
  }
  if (storedHash.startsWith('pbkdf2:')) {
    return checkWerkzeugPbkdf2(password, storedHash);
  }
  return false;
}

async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

const SETTINGS_CACHE_TTL_MS = 60 * 1000;
let _settingsCache = { data: null, expiresAt: 0 };

function invalidateSettingsCache() {
  _settingsCache = { data: null, expiresAt: 0 };
}

async function getSettings() {
  const now = Date.now();
  if (_settingsCache.data && now < _settingsCache.expiresAt) {
    return { ..._settingsCache.data };
  }
  const { rows } = await posDb.query('SELECT key, value FROM store_settings');
  const settings = {};
  for (const r of rows) settings[r.key] = r.value;
  _settingsCache = { data: settings, expiresAt: now + SETTINGS_CACHE_TTL_MS };
  return { ...settings };
}

module.exports = {
  posDb, dentrustDb, sessionDb,
  initDb, seedManager,
  verifyPassword, hashPassword,
  getSettings, invalidateSettingsCache,
  ALL_PERMS, EMPLOYEE_DEFAULT_PERMS,
};
