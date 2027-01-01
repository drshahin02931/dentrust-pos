'use strict';
/**
 * Performance & Correctness Verification — Settings Cache + Safe View Update
 * Runs strictly against an ISOLATED local embedded PostgreSQL instance (127.0.0.1:5441).
 * NEVER touches production Supabase.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { performance } = require('perf_hooks');
const EmbeddedPostgres = require('embedded-postgres').default;

async function main() {
  const dataDir = path.join(os.tmpdir(), `dentrust-perf-pg-${Date.now()}`);
  const pgPort = 5441;
  const dbUrl = `postgresql://postgres:postgres@127.0.0.1:${pgPort}/postgres`;
  assert(!dbUrl.includes('supabase'), 'SAFETY: Test must NEVER run against Supabase');

  process.env.DATABASE_URL = dbUrl;
  process.env.SUPABASE_DATABASE_URL = dbUrl;
  process.env.NODE_ENV = 'test';

  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port: pgPort,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });

  await pg.initialise();
  await pg.start();

  const db = require('../db');
  const { posDb, dentrustDb, sessionDb, initDb, getSettings, invalidateSettingsCache } = db;

  try {
    // Create minimal public.products table matching production columns used by pos_data.products VIEW
    await dentrustDb.query(`
      CREATE TABLE public.products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        barcode TEXT,
        category TEXT,
        category_id INTEGER,
        description TEXT,
        image_url TEXT,
        images TEXT,
        price NUMERIC(10,2) DEFAULT 0,
        original_price NUMERIC(10,2),
        purchase_price NUMERIC(10,2) DEFAULT 0,
        wholesale_price NUMERIC(10,2),
        wholesale_min_qty INTEGER DEFAULT 0,
        stock INTEGER DEFAULT 0,
        min_stock INTEGER DEFAULT 5,
        expiry_date TEXT,
        supplier_id INTEGER,
        is_offer BOOLEAN DEFAULT FALSE,
        is_sold_out BOOLEAN DEFAULT FALSE,
        is_hidden BOOLEAN DEFAULT FALSE,
        section TEXT DEFAULT 'dental',
        variants TEXT,
        checkbox_values TEXT,
        offer_expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE public.categories (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        section TEXT DEFAULT 'dental'
      );
      INSERT INTO public.products (name, price, purchase_price, stock)
      VALUES ('Test Syringe', 120, 80, 10);
    `);

    // Verify Pool sizes were NOT altered (per requirement #4)
    assert.strictEqual(posDb.options.max, 3, 'posDb pool max must remain 3');
    assert.strictEqual(dentrustDb.options.max, 2, 'dentrustDb pool max must remain 2');
    assert.strictEqual(sessionDb.options.max, 2, 'sessionDb pool max must remain 2');
    console.log('PASS 1: Pool sizes untouched (posDb=3, dentrustDb=2, sessionDb=2)');

    // TEST 2: Run initDb() twice — verify pos_data.products VIEW & all 3 triggers survive without DROP VIEW CASCADE
    await initDb();
    const { rows: triggers1 } = await posDb.query(
      `SELECT trigger_name FROM information_schema.triggers
       WHERE event_object_schema='pos_data' AND event_object_table='products'
       ORDER BY trigger_name`
    );
    assert.strictEqual(triggers1.length, 3, `Expected 3 INSTEAD OF triggers, got ${triggers1.length}`);

    const tRestartStart = performance.now();
    await initDb();
    const restartMs = performance.now() - tRestartStart;

    const { rows: triggers2 } = await posDb.query(
      `SELECT trigger_name FROM information_schema.triggers
       WHERE event_object_schema='pos_data' AND event_object_table='products'
       ORDER BY trigger_name`
    );
    assert.strictEqual(triggers2.length, 3, 'All 3 triggers must remain intact after second initDb()');
    const { rows: viewRows } = await posDb.query('SELECT id, product_name, sale_price, quantity FROM pos_data.products');
    assert.strictEqual(viewRows.length, 1);
    assert.strictEqual(viewRows[0].product_name, 'Test Syringe');
    console.log(`PASS 2: Second initDb() kept VIEW & 3 triggers intact without DROP VIEW CASCADE (${restartMs.toFixed(1)} ms)`);

    // TEST 3: getSettings() caching, immutability, and immediate invalidation
    invalidateSettingsCache();
    let settingsQueries = 0;
    const origQuery = posDb.query.bind(posDb);
    posDb.query = function (...args) {
      if (typeof args[0] === 'string' && args[0].includes('FROM store_settings')) {
        settingsQueries++;
      }
      return origQuery(...args);
    };

    const s1 = await getSettings();
    assert.strictEqual(settingsQueries, 1);
    s1.store_name = 'MUTATED_LOCAL_COPY';

    const s2 = await getSettings();
    assert.strictEqual(settingsQueries, 1, 'Second call must hit cache (0 extra DB queries)');
    assert.notStrictEqual(s2.store_name, 'MUTATED_LOCAL_COPY', 'Cache must return a copy, not mutable reference');

    // Update DB and invalidate immediately
    await posDb.query(
      `INSERT INTO store_settings (key, value) VALUES ('store_name', 'DenTrust Updated')
       ON CONFLICT (key) DO UPDATE SET value='DenTrust Updated'`
    );
    invalidateSettingsCache();

    const s3 = await getSettings();
    assert.strictEqual(settingsQueries, 2, 'After invalidation, next getSettings() must re-query DB');
    assert.strictEqual(s3.store_name, 'DenTrust Updated', 'Invalidated cache must immediately reflect new setting');
    console.log('PASS 3: getSettings() cache hit, copy safety, and immediate invalidation verified');

    // TEST 4: Measured Before vs After benchmark (200 reads)
    const ITERATIONS = 200;

    // BEFORE (uncached direct DB reads)
    const tBefore = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await origQuery('SELECT key, value FROM store_settings');
    }
    const beforeMs = performance.now() - tBefore;

    // AFTER (cached getSettings() after warm-up)
    invalidateSettingsCache();
    settingsQueries = 0;
    const tAfter = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await getSettings();
    }
    const afterMs = performance.now() - tAfter;

    assert.strictEqual(settingsQueries, 1, '200 cached getSettings() calls must execute exactly 1 DB query');
    console.log(`PASS 4 (BENCHMARK - ${ITERATIONS} calls on local PG):`);
    console.log(`  BEFORE (uncached): ${beforeMs.toFixed(2)} ms (${ITERATIONS} DB queries)`);
    console.log(`  AFTER  (cached):   ${afterMs.toFixed(2)} ms (${settingsQueries} DB query)`);
    console.log('\nALL 4 PERFORMANCE & CORRECTNESS TESTS PASSED!');
  } finally {
    await posDb.end().catch(() => {});
    await dentrustDb.end().catch(() => {});
    await sessionDb.end().catch(() => {});
    await Promise.race([pg.stop().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
