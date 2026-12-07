'use strict';

const SPECIALTIES = [
  {
    code: 'endodontics',
    name_ar: 'علاج الجذور (Endodontics)',
    name_en: 'Endodontics',
    epmcQuery: '(endodontic OR "root canal" OR "rotary file" OR "apex locator" OR "bioceramic sealer") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'restorative',
    name_ar: 'الحشو والترميم (Restorative)',
    name_en: 'Restorative & Operative',
    epmcQuery: '("dental composite" OR "universal adhesive" OR "bulk-fill" OR "dentin bonding" OR "curing light") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'orthodontics',
    name_ar: 'التقويم (Orthodontics)',
    name_en: 'Orthodontics',
    epmcQuery: '(orthodontic OR "clear aligner" OR "orthodontic bracket" OR "archwire" OR "miniscrew") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'implantology',
    name_ar: 'زراعة الأسنان (Implantology)',
    name_en: 'Implantology',
    epmcQuery: '("dental implant" OR osseointegration OR "sinus lift" OR "peri-implantitis" OR "bone graft" dental) AND HAS_ABSTRACT:Y',
  },
  {
    code: 'prosthodontics',
    name_ar: 'التركيبات (Prosthodontics)',
    name_en: 'Prosthodontics',
    epmcQuery: '(prosthodontic OR zirconia OR "lithium disilicate" OR "dental impression" OR "resin cement") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'periodontics',
    name_ar: 'اللثة (Periodontics)',
    name_en: 'Periodontics',
    epmcQuery: '(periodontitis OR "gingival recession" OR "scaling and root planing" OR "periodontal regeneration") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'pediatric',
    name_ar: 'أسنان الأطفال (Pediatric)',
    name_en: 'Pediatric Dentistry',
    epmcQuery: '("pediatric dentistry" OR pulpotomy OR "stainless steel crown" OR "silver diamine fluoride" OR "pit and fissure sealant") AND HAS_ABSTRACT:Y',
  },
  {
    code: 'oral_surgery',
    name_ar: 'جراحة الفم (Oral Surgery)',
    name_en: 'Oral & Maxillofacial Surgery',
    epmcQuery: '("third molar extraction" OR "alveolar osteitis" OR "local anesthesia" dentistry OR "platelet-rich fibrin" dental) AND HAS_ABSTRACT:Y',
  },
  {
    code: 'cosmetic',
    name_ar: 'التجميل والتبييض (Cosmetic)',
    name_en: 'Esthetic & Cosmetic',
    epmcQuery: '("tooth bleaching" OR "dental veneer" OR "smile design" OR "resin infiltration" dental) AND HAS_ABSTRACT:Y',
  },
];

// ── Multi-Key Gemini Rotation Pool (supports GEMINI_API_KEYS comma-separated env) ──
const _keyCooldowns = new Map();
let _keyCursor = 0;

function getGeminiKeyPool(fallbackKey = '') {
  const fromList = String(process.env.GEMINI_API_KEYS || '')
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
  const single = String(process.env.GEMINI_API_KEY || '').trim();
  const fb = String(fallbackKey || '').trim();
  const all = Array.from(new Set([...fromList, ...(single ? [single] : []), ...(fb ? [fb] : [])]));
  return all;
}

function pickNextGeminiKeys(fallbackKey = '') {
  const pool = getGeminiKeyPool(fallbackKey);
  if (!pool.length) return [];
  const now = Date.now();
  const ordered = [];
  for (let i = 0; i < pool.length; i++) {
    const idx = (_keyCursor + i) % pool.length;
    const key = pool[idx];
    if ((_keyCooldowns.get(key) || 0) <= now) {
      ordered.push(key);
    }
  }
  _keyCursor = (_keyCursor + 1) % pool.length;
  return ordered.length ? ordered : pool;
}

function normalizeDoctorKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const digits = s.replace(/[^\d]/g, '');
  if (digits.length >= 9) return digits.slice(-11);
  return s.toLowerCase().slice(0, 80);
}

let _researchTablePromise = null;
async function ensureResearchTable(posDb) {
  if (_researchTablePromise) return _researchTablePromise;
  _researchTablePromise = (async () => {
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research (
        id SERIAL PRIMARY KEY,
        pmid TEXT UNIQUE,
        doi TEXT,
        specialty TEXT NOT NULL,
        tags TEXT[] DEFAULT '{}',
        title_en TEXT NOT NULL,
        title_ar TEXT NOT NULL,
        summary_en TEXT NOT NULL,
        summary_ar TEXT NOT NULL,
        clinical_application_ar TEXT NOT NULL,
        evidence_level TEXT DEFAULT 'Clinical Study',
        authors TEXT DEFAULT '',
        journal TEXT DEFAULT '',
        pub_year INTEGER,
        pub_date TEXT DEFAULT '',
        is_open_access BOOLEAN DEFAULT FALSE,
        source_url TEXT DEFAULT '',
        product_keywords TEXT[] DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_reads (
        id SERIAL PRIMARY KEY,
        doctor_key TEXT NOT NULL,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        read_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (doctor_key, research_id)
      )
    `);
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_spec ON dental_research (specialty, created_at DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_pubdate ON dental_research (pub_date DESC, id DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_reads_doc ON dental_research_reads (doctor_key, research_id)`).catch(() => {});
  })().catch((err) => {
    _researchTablePromise = null;
    console.error('[ensureResearchTable Error]:', err.message);
  });
  return _researchTablePromise;
}

function stripHtml(str) {
  return String(str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchEuropePmcPapers(epmcQuery, pageSize = 25) {
  const yearMin = new Date().getFullYear() - 2;
  const fullQuery = `${epmcQuery} AND PUB_YEAR:[${yearMin} TO ${new Date().getFullYear() + 1}]`;
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(fullQuery)}&format=json&resultType=core&sort=P_PDATE_D%20desc&pageSize=${pageSize}`;
  const resp = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!resp.ok) throw new Error(`EuropePMC HTTP ${resp.status}`);
  const data = await resp.json();
  const list = data?.resultList?.result || [];
  return list.filter((r) => (r.pmid || r.id) && r.title && r.abstractText && String(r.abstractText).length > 120);
}

async function summarizePaperWithGemini({ paper, specialtyObj, geminiApiKey }) {
  const cleanTitle = stripHtml(paper.title);
  const cleanAbstract = stripHtml(paper.abstractText).slice(0, 2800);

  const prompt = `You are a clinical dental research editor summarizing a peer-reviewed dentistry paper for Egyptian dentists.
Return ONLY valid JSON with these exact keys (no markdown fences):
{
  "title_ar": "Concise Arabic title with key English term in parentheses",
  "summary_en": "3-4 concise, accurate clinical sentences in English summarizing objective, key finding, and takeaway.",
  "summary_ar": "3-4 clear sentences in natural Arabic keeping key dental terms in English parentheses like علاج العصب (Root Canal Treatment).",
  "clinical_application_ar": "3-4 concise practical chairside steps starting with '- ' in Arabic explaining how the dentist applies this in the clinic.",
  "evidence_level": "One of: Meta-Analysis, Systematic Review, RCT, Clinical Study, Cohort Study, Case Report",
  "product_keywords": ["ONLY specific dental materials, consumables, or instruments EXPLICITLY mentioned or directly tested in this paper's title/abstract (e.g. 'bioceramic sealer', 'bulk-fill composite', 'universal adhesive', 'zirconia', 'gutta-percha', 'rotary file', 'sodium hypochlorite', 'silver diamine fluoride'). If NO purchasable dental material or instrument is specifically mentioned in the paper, return an EMPTY array []. Do NOT invent generic specialty words."]
}

Specialty: ${specialtyObj.name_en}
Paper Title: ${cleanTitle}
Journal: ${paper.journalTitle || ''} (${paper.pubYear || ''})
Abstract: ${cleanAbstract}`;

  const keys = pickNextGeminiKeys(geminiApiKey);
  const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];

  for (const key of keys) {
    for (const model of models) {
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 1200,
                responseMimeType: 'application/json',
              },
            }),
          }
        );
        if (resp.status === 429 || resp.status === 403) {
          _keyCooldowns.set(key, Date.now() + 60_000);
          break; // Try next key in pool
        }
        if (!resp.ok) continue;
        const j = await resp.json();
        const rawText = j?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (!rawText) continue;
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (parsed.title_ar && parsed.summary_en && parsed.summary_ar && parsed.clinical_application_ar) {
          return {
            title_ar: String(parsed.title_ar).trim(),
            summary_en: String(parsed.summary_en).trim(),
            summary_ar: String(parsed.summary_ar).trim(),
            clinical_application_ar: String(parsed.clinical_application_ar).trim(),
            evidence_level: String(parsed.evidence_level || 'Clinical Study').trim(),
            product_keywords: Array.isArray(parsed.product_keywords)
              ? parsed.product_keywords
                  .map((k) => String(k).toLowerCase().trim())
                  .filter((k) => k.length >= 3)
                  .slice(0, 6)
              : [],
          };
        }
      } catch (e) {
        console.warn(`[Research Gemini ${model} error]:`, e.message);
      }
    }
  }

  // Fallback if AI quota is temporarily unavailable (never invent fake product keywords)
  const shortEn = cleanAbstract.split(/(?<=[.!?])\s+/).slice(0, 3).join(' ');
  return {
    title_ar: `${specialtyObj.name_ar}: ${cleanTitle}`,
    summary_en: shortEn || cleanAbstract.slice(0, 420),
    summary_ar: `دراسة حديثة منشورة في ${paper.journalTitle || 'مجلة طبية محكمة'} حول ${cleanTitle}. يُنصح بمراجعة النص الأصلي للاطلاع على التفاصيل الكاملة والنتائج الإحصائية.`,
    clinical_application_ar: `- مراجعة البروتوكول السريري الوارد في الدراسة الأصلية قبل التطبيق في العيادة.\n- مطابقة الخطوات الإكلينيكية المذكورة مع تشخيص الحالة.\n- متابعة التوصيات المبنية على الدليل العلمي في تخصص ${specialtyObj.name_ar}.`,
    evidence_level: 'Clinical Study',
    product_keywords: [],
  };
}

let _syncRunning = false;
async function runDailyResearchSync(posDb, { count = 12, geminiApiKey = '', specialtyCode = '' } = {}) {
  if (_syncRunning) return { ok: true, added: 0, skipped: true, message: 'Sync already in progress' };
  _syncRunning = true;
  try {
    await ensureResearchTable(posDb);
    const targetCount = Math.max(1, Math.min(45, parseInt(count || 12, 10)));
    const daySeed = Math.floor(Date.now() / 86400000);
    const addedPapers = [];

    const specsToProcess = specialtyCode
      ? SPECIALTIES.filter((s) => s.code === specialtyCode)
      : SPECIALTIES;
    if (!specsToProcess.length) return { ok: true, added: 0, papers: [] };

    const perSpecCap = Math.max(1, Math.ceil(targetCount / specsToProcess.length));
    const pageSize = Math.min(50, Math.max(15, perSpecCap * 4));
    const keyCount = getGeminiKeyPool(geminiApiKey).length;
    const delayMs = keyCount >= 5 ? 400 : 1200;

    for (let attempt = 0; attempt < specsToProcess.length && addedPapers.length < targetCount; attempt++) {
      const spec = specsToProcess[(daySeed + attempt) % specsToProcess.length];
      let candidates = [];
      try {
        candidates = await fetchEuropePmcPapers(spec.epmcQuery, pageSize);
      } catch (fetchErr) {
        console.warn(`[Research Fetch ${spec.code} error]:`, fetchErr.message);
        continue;
      }

      let addedForSpec = 0;
      for (const paper of candidates) {
        if (addedPapers.length >= targetCount || addedForSpec >= perSpecCap) break;
        const pmid = String(paper.pmid || paper.id).trim();
        const { rows: exists } = await posDb.query('SELECT id FROM dental_research WHERE pmid = $1', [pmid]);
        if (exists.length > 0) continue;

        const ai = await summarizePaperWithGemini({ paper, specialtyObj: spec, geminiApiKey });
        const doi = paper.doi ? String(paper.doi).trim() : '';
        const sourceUrl = doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
        const isOpenAccess = String(paper.isOpenAccess || '').toUpperCase() === 'Y';
        const authors = String(paper.authorString || '').slice(0, 350);
        const journal = String(paper.journalTitle || '').slice(0, 200);
        const pubYear = parseInt(paper.pubYear || new Date().getFullYear(), 10);
        const pubDate = String(paper.firstPublicationDate || `${pubYear}-01-01`).slice(0, 10);

        const { rows: [inserted] } = await posDb.query(
          `INSERT INTO dental_research
             (pmid, doi, specialty, tags, title_en, title_ar, summary_en, summary_ar, clinical_application_ar, evidence_level, authors, journal, pub_year, pub_date, is_open_access, source_url, product_keywords)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (pmid) DO NOTHING
           RETURNING id, title_ar, specialty`,
          [
            pmid,
            doi || null,
            spec.code,
            [spec.code],
            stripHtml(paper.title),
            ai.title_ar,
            ai.summary_en,
            ai.summary_ar,
            ai.clinical_application_ar,
            ai.evidence_level,
            authors,
            journal,
            pubYear,
            pubDate,
            isOpenAccess,
            sourceUrl,
            ai.product_keywords,
          ]
        );
        if (inserted) {
          addedPapers.push(inserted);
          addedForSpec++;
          if (addedPapers.length < targetCount) await sleep(delayMs);
        }
      }
    }

    return { ok: true, added: addedPapers.length, papers: addedPapers };
  } finally {
    _syncRunning = false;
  }
}

// Strict Clinical Material Matching: ONLY returns in-stock products genuinely matching
// materials/instruments explicitly mentioned in the study. Never returns random fallback products.
const GENERIC_STOP_KEYWORDS = new Set([
  'dental', 'dentistry', 'tooth', 'teeth', 'oral', 'clinic', 'clinical', 'patient', 'patients',
  'treatment', 'therapy', 'study', 'surgery', 'surgical', 'care', 'material', 'materials',
  'product', 'products', 'device', 'tool', 'tools', 'system', 'kit', 'method',
]);

async function findRelatedProducts(dentrustDb, posDb, { keywords = [] }) {
  const strictKw = Array.from(new Set(keywords || []))
    .map((k) => String(k || '').toLowerCase().trim())
    .filter((k) => k.length >= 3 && !GENERIC_STOP_KEYWORDS.has(k))
    .slice(0, 6);

  // If the study does not explicitly mention any purchasable dental material, return empty
  if (strictKw.length === 0) return [];

  const db = dentrustDb || posDb;
  if (!db) return [];
  try {
    // Require full phrase match OR all significant tokens of a keyword to appear in product name/details
    const params = [];
    const kwClauses = [];
    for (const kw of strictKw) {
      const tokens = kw.split(/[\s-]+/).filter((t) => t.length >= 3 && !GENERIC_STOP_KEYWORDS.has(t));
      if (!tokens.length) continue;
      if (tokens.length === 1) {
        params.push(`%${tokens[0]}%`);
        kwClauses.push(`(LOWER(COALESCE(name,'')) LIKE $${params.length} OR LOWER(COALESCE(details,'')) LIKE $${params.length})`);
      } else {
        const tokenParts = tokens.map((tok) => {
          params.push(`%${tok}%`);
          return `(LOWER(COALESCE(name,'')) LIKE $${params.length} OR LOWER(COALESCE(details,'')) LIKE $${params.length})`;
        });
        kwClauses.push(`(${tokenParts.join(' AND ')})`);
      }
    }
    if (!kwClauses.length) return [];

    const q = await db.query(
      `SELECT id, name, price, original_price, is_offer, stock, is_sold_out, photos
       FROM public.products
       WHERE COALESCE(is_hidden, false) = false
         AND COALESCE(is_sold_out, false) = false
         AND COALESCE(stock, 0) > 0
         AND (${kwClauses.join(' OR ')})
       ORDER BY is_best_seller DESC NULLS LAST, is_offer DESC NULLS LAST, id DESC
       LIMIT 4`,
      params
    );
    const rows = q.rows || [];
    return rows.map((r) => {
      const ph = Array.isArray(r.photos) && r.photos.length ? r.photos[0] : `https://dentrust.site/products_opt/${r.id}.webp`;
      const photo = ph && String(ph).startsWith('http') ? ph : `https://dentrust.site/products_opt/${r.id}.webp`;
      return {
        id: r.id,
        name: r.name,
        price: Number(r.price || 0),
        originalPrice: r.original_price != null ? Number(r.original_price) : null,
        isOffer: Boolean(r.is_offer),
        stock: Number(r.stock || 0),
        photo,
      };
    });
  } catch (err) {
    console.warn('[findRelatedProducts Warning]:', err.message);
    return [];
  }
}

async function computeDoctorProgress(posDb, doctorKey) {
  await ensureResearchTable(posDb);
  const { rows: [totRow] } = await posDb.query('SELECT COUNT(*) AS cnt FROM dental_research');
  const totalPapers = parseInt(totRow?.cnt || 0, 10);

  if (!doctorKey) {
    return {
      total_papers: totalPapers,
      read_ids: [],
      read_count: 0,
      progress_pct: 0,
      percentile_top: null,
      active_doctors_count: 0,
    };
  }

  const { rows: myReads } = await posDb.query(
    'SELECT research_id FROM dental_research_reads WHERE doctor_key = $1 ORDER BY read_at DESC',
    [doctorKey]
  );
  const readIds = myReads.map((r) => parseInt(r.research_id, 10));
  const readCount = readIds.length;
  const progressPct = totalPapers > 0 ? Math.min(100, Math.round((readCount / totalPapers) * 100)) : 0;

  // Compute doctor's standing compared to all active readers in the DB
  const { rows: distRows } = await posDb.query(
    `SELECT doctor_key, COUNT(*) AS cnt FROM dental_research_reads GROUP BY doctor_key`
  );
  const activeDoctorsCount = distRows.length;
  let percentileTop = null;
  if (readCount > 0) {
    if (activeDoctorsCount <= 1) {
      // Single/early doctor: derive encouraging top % from read progress
      percentileTop = Math.max(5, Math.min(50, Math.round(50 - progressPct * 0.45)));
    } else {
      const strictlyHigher = distRows.filter((r) => parseInt(r.cnt || 0, 10) > readCount).length;
      percentileTop = Math.max(1, Math.min(99, Math.round(((strictlyHigher + 1) / activeDoctorsCount) * 100)));
    }
  }

  return {
    total_papers: totalPapers,
    read_ids: readIds,
    read_count: readCount,
    progress_pct: progressPct,
    percentile_top: percentileTop,
    active_doctors_count: activeDoctorsCount,
  };
}

let _backupTimerStarted = false;
function startBackupDailyScheduler(posDb, { geminiApiKey }) {
  if (_backupTimerStarted) return;
  _backupTimerStarted = true;

  const checkAndSync = async () => {
    try {
      await ensureResearchTable(posDb);
      const { rows: [todayRow] } = await posDb.query(
        `SELECT COUNT(*) AS cnt FROM dental_research WHERE created_at >= CURRENT_DATE`
      );
      const addedToday = parseInt(todayRow?.cnt || 0, 10);
      if (addedToday === 0 && !_syncRunning) {
        console.log('[Research Backup Scheduler] No papers synced today yet — triggering background sync (12 papers)...');
        const res = await runDailyResearchSync(posDb, { count: 12, geminiApiKey });
        console.log(`[Research Backup Scheduler] Completed: added ${res.added || 0} papers.`);
      }
    } catch (err) {
      console.warn('[Research Backup Scheduler Error]:', err.message);
    }
  };

  // Run first check 45s after server startup, then every 6 hours
  setTimeout(checkAndSync, 45_000).unref?.();
  setInterval(checkAndSync, 6 * 60 * 60 * 1000).unref?.();
}

function registerResearchRoutes(app, { posDb, dentrustDb, BASE, webCors, isMgr, geminiApiKey }) {
  const CRON_SECRET = process.env.RESEARCH_CRON_SECRET || 'dentrust-research-cron-2026';

  // Start internal backup scheduler so no day is missed if GitHub Actions is delayed
  startBackupDailyScheduler(posDb, { geminiApiKey });

  // List Research Papers with Filters (Specialty, Date Range, Sort, Mood, Read Status, Pagination)
  app.get([`${BASE}/api/research`, '/api/research'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const specialty = String(req.query.specialty || '').trim().toLowerCase();
      const q = String(req.query.q || '').trim().toLowerCase();
      const sort = String(req.query.sort || 'newest').trim().toLowerCase();
      const dateRange = String(req.query.date_range || 'all').trim().toLowerCase();
      const dateFrom = String(req.query.date_from || '').trim();
      const dateTo = String(req.query.date_to || '').trim();
      const mood = String(req.query.mood || '').trim().toLowerCase();
      const readStatus = String(req.query.read_status || 'all').trim().toLowerCase();
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');
      const limit = Math.max(1, Math.min(60, parseInt(req.query.limit || '18', 10)));
      const offset = Math.max(0, parseInt(req.query.offset || '0', 10));

      // Auto-seed initial batch if table is completely empty
      const { rows: [cntAll] } = await posDb.query('SELECT COUNT(*) AS cnt FROM dental_research');
      if (parseInt(cntAll?.cnt || 0, 10) === 0 && !_syncRunning) {
        await runDailyResearchSync(posDb, { count: 9, geminiApiKey }).catch(() => {});
      }

      const params = [];
      let where = '1=1';

      if (specialty && specialty !== 'all') {
        params.push(specialty);
        where += ` AND (r.specialty = $${params.length} OR $${params.length} = ANY(r.tags))`;
      }

      // Mood shortcuts
      if (mood === 'endo') {
        where += ` AND r.specialty = 'endodontics'`;
      } else if (mood === 'restorative_cosmetic') {
        where += ` AND r.specialty IN ('restorative', 'cosmetic')`;
      } else if (mood === 'prostho') {
        where += ` AND r.specialty = 'prosthodontics'`;
      } else if (mood === 'surgery_implant') {
        where += ` AND r.specialty IN ('oral_surgery', 'implantology', 'periodontics')`;
      } else if (mood === 'high_evidence') {
        where += ` AND r.evidence_level IN ('Meta-Analysis', 'Systematic Review', 'RCT')`;
      } else if (mood === 'quick') {
        where += ` AND LENGTH(r.summary_ar) <= 650`;
      }

      if (q) {
        params.push(`%${q}%`);
        where += ` AND (
          LOWER(r.title_en) LIKE $${params.length}
          OR LOWER(r.title_ar) LIKE $${params.length}
          OR LOWER(r.summary_en) LIKE $${params.length}
          OR LOWER(r.summary_ar) LIKE $${params.length}
          OR LOWER(r.journal) LIKE $${params.length}
          OR LOWER(r.authors) LIKE $${params.length}
          OR LOWER(COALESCE(array_to_string(r.product_keywords, ' '), '')) LIKE $${params.length}
        )`;
      }

      // Date filters (filter by pub_date or created_at)
      if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
        params.push(dateFrom);
        where += ` AND COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) >= $${params.length}`;
      }
      if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
        params.push(dateTo);
        where += ` AND COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) <= $${params.length}`;
      }
      if (!dateFrom && !dateTo && dateRange && dateRange !== 'all') {
        if (dateRange === 'today') {
          where += ` AND r.created_at >= CURRENT_DATE`;
        } else if (dateRange === 'week') {
          where += ` AND (r.created_at >= NOW() - INTERVAL '7 days' OR COALESCE(NULLIF(r.pub_date, ''), '1970-01-01') >= TO_CHAR(NOW() - INTERVAL '7 days', 'YYYY-MM-DD'))`;
        } else if (dateRange === 'month') {
          where += ` AND (r.created_at >= NOW() - INTERVAL '30 days' OR COALESCE(NULLIF(r.pub_date, ''), '1970-01-01') >= TO_CHAR(NOW() - INTERVAL '30 days', 'YYYY-MM-DD'))`;
        } else if (dateRange === 'year') {
          where += ` AND r.pub_year >= EXTRACT(YEAR FROM NOW())::int`;
        }
      }

      if (doctorKey && (readStatus === 'read' || readStatus === 'unread')) {
        params.push(doctorKey);
        if (readStatus === 'read') {
          where += ` AND EXISTS (SELECT 1 FROM dental_research_reads drr WHERE drr.research_id = r.id AND drr.doctor_key = $${params.length})`;
        } else {
          where += ` AND NOT EXISTS (SELECT 1 FROM dental_research_reads drr WHERE drr.research_id = r.id AND drr.doctor_key = $${params.length})`;
        }
      }

      const orderClause =
        sort === 'oldest'
          ? `COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) ASC, r.created_at ASC, r.id ASC`
          : `COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) DESC, r.created_at DESC, r.id DESC`;

      const { rows: [filteredCountRow] } = await posDb.query(
        `SELECT COUNT(*) AS cnt FROM dental_research r WHERE ${where}`,
        params
      );
      const filteredTotal = parseInt(filteredCountRow?.cnt || 0, 10);

      const { rows: items } = await posDb.query(
        `SELECT r.id, r.pmid, r.doi, r.specialty, r.tags, r.title_en, r.title_ar, r.summary_en, r.summary_ar,
                r.clinical_application_ar, r.evidence_level, r.authors, r.journal, r.pub_year, r.pub_date,
                r.is_open_access, r.source_url, r.product_keywords, r.created_at
         FROM dental_research r
         WHERE ${where}
         ORDER BY ${orderClause}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );

      const { rows: specRows } = await posDb.query(
        `SELECT specialty, COUNT(*) AS cnt FROM dental_research GROUP BY specialty`
      );
      const counts = {};
      let totalAll = 0;
      for (const r of specRows) {
        const c = parseInt(r.cnt || 0, 10);
        counts[r.specialty] = c;
        totalAll += c;
      }

      res.json({
        ok: true,
        total: totalAll,
        filtered_total: filteredTotal,
        has_more: offset + items.length < filteredTotal,
        specialties: SPECIALTIES.map((s) => ({
          code: s.code,
          name_ar: s.name_ar,
          name_en: s.name_en,
          count: counts[s.code] || 0,
        })),
        items,
      });
    } catch (err) {
      console.error('[GET /api/research Error]:', err);
      res.status(500).json({ error: err.message || 'تعذر تحميل الأبحاث' });
    }
  });

  // Doctor Reading Progress & Percentile
  app.get([`${BASE}/api/research/progress`, '/api/research/progress'], webCors, async (req, res) => {
    try {
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      console.error('[GET /api/research/progress Error]:', err);
      res.status(500).json({ error: err.message || 'تعذر تحميل التقدم' });
    }
  });

  // Toggle Read Status for a Paper
  app.post([`${BASE}/api/research/reads/toggle`, '/api/research/reads/toggle'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const researchId = parseInt(req.body?.research_id, 10);
      const read = req.body?.read !== false;
      if (!doctorKey || !researchId) {
        return res.status(400).json({ error: 'بيانات غير مكتملة' });
      }
      if (read) {
        await posDb.query(
          `INSERT INTO dental_research_reads (doctor_key, research_id)
           VALUES ($1, $2) ON CONFLICT (doctor_key, research_id) DO NOTHING`,
          [doctorKey, researchId]
        );
      } else {
        await posDb.query(
          `DELETE FROM dental_research_reads WHERE doctor_key = $1 AND research_id = $2`,
          [doctorKey, researchId]
        );
      }
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      console.error('[POST /api/research/reads/toggle Error]:', err);
      res.status(500).json({ error: err.message || 'تعذر تحديث حالة القراءة' });
    }
  });

  // Sync Local Guest Reads After Doctor Logs In
  app.post([`${BASE}/api/research/reads/sync`, '/api/research/reads/sync'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const ids = Array.isArray(req.body?.research_ids)
        ? req.body.research_ids.map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 500)
        : [];
      if (!doctorKey) return res.status(400).json({ error: 'مطلوب معرف الطبيب' });

      for (const rid of ids) {
        await posDb.query(
          `INSERT INTO dental_research_reads (doctor_key, research_id)
           SELECT $1, id FROM dental_research WHERE id = $2
           ON CONFLICT (doctor_key, research_id) DO NOTHING`,
          [doctorKey, rid]
        ).catch(() => {});
      }
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      console.error('[POST /api/research/reads/sync Error]:', err);
      res.status(500).json({ error: err.message || 'تعذر مزامنة القراءات' });
    }
  });

  // Single Research Paper + Strictly Matched Related DenTrust Products
  app.get([`${BASE}/api/research/:id`, '/api/research/:id'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      if (!id) return res.status(400).json({ error: 'معرّف غير صالح' });
      const { rows: [paper] } = await posDb.query('SELECT * FROM dental_research WHERE id = $1', [id]);
      if (!paper) return res.status(404).json({ error: 'البحث غير موجود' });

      const relatedProducts = await findRelatedProducts(dentrustDb, posDb, {
        keywords: paper.product_keywords || [],
      });

      res.json({
        ok: true,
        paper,
        related_products: relatedProducts,
      });
    } catch (err) {
      console.error('[GET /api/research/:id Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // Trigger Daily Research Sync (Called by GitHub Actions Cron or Admin)
  app.post([`${BASE}/api/research/sync`, '/api/research/sync'], webCors, async (req, res) => {
    const providedSecret = String(req.headers['x-cron-secret'] || req.query.secret || req.body?.secret || '');
    const authorized = isMgr(req) || (providedSecret && providedSecret === CRON_SECRET);
    if (!authorized) return res.status(403).json({ error: 'غير مصرح' });

    try {
      const count = parseInt(req.body?.count || req.query.count || '12', 10);
      const specialtyCode = String(req.body?.specialty || req.query.specialty || '').trim().toLowerCase();
      const result = await runDailyResearchSync(posDb, { count, geminiApiKey, specialtyCode });
      res.json(result);
    } catch (err) {
      console.error('[POST /api/research/sync Error]:', err);
      res.status(500).json({ error: err.message || 'فشل سحب الأبحاث' });
    }
  });
}

module.exports = {
  SPECIALTIES,
  ensureResearchTable,
  runDailyResearchSync,
  registerResearchRoutes,
};
