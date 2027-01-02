'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ALLOWED_REACTIONS = new Set(['helpful', 'love', 'clinical_gem', 'needs_clarification']);

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const SPECIALTIES = [
  {
    code: 'endodontics',
    name_ar: 'علاج الجذور',
    name_en: 'Endodontics',
    openAlexIssns: ['0099-2399', '0143-2885'], // Journal of Endodontics, International Endodontic Journal
    epmcQuery: '(endodontic OR "root canal" OR "rotary file" OR "apex locator" OR "bioceramic sealer") AND (dental OR dentistry OR endodontic) AND HAS_ABSTRACT:Y',
    categoryTerms: ['endo', 'rotary', 'file', 'files', 'sealer', 'gutta', 'apex', 'edta', 'paper point', 'عصب', 'جذور', 'سيلر', 'فايل'],
  },
  {
    code: 'restorative',
    name_ar: 'الحشو والترميم',
    name_en: 'Restorative',
    openAlexIssns: ['0109-5641', '0361-7734', '0300-5712'], // Dental Materials, Operative Dentistry, Journal of Dentistry
    epmcQuery: '("dental composite" OR "universal adhesive" OR "bulk-fill" OR "dentin bonding" OR "curing light") AND (dental OR dentistry OR caries) AND HAS_ABSTRACT:Y',
    categoryTerms: ['composite', 'bond', 'bonding', 'adhesive', 'etch', 'flowable', 'bulk', 'liner', 'theracal', 'matrix', 'كومبوزيت', 'حشو', 'بوند'],
  },
  {
    code: 'orthodontics',
    name_ar: 'التقويم',
    name_en: 'Orthodontics',
    openAlexIssns: ['0889-5406', '0003-3219'], // AJODO, Angle Orthodontist
    epmcQuery: '(orthodontic OR "clear aligner" OR "orthodontic bracket" OR "archwire" OR "miniscrew") AND (orthodontic OR dentistry) AND HAS_ABSTRACT:Y',
    categoryTerms: ['ortho', 'bracket', 'archwire', 'wire', 'elastomeric', 'aligner', 'تقويم'],
  },
  {
    code: 'implantology',
    name_ar: 'زراعة الأسنان',
    name_en: 'Implantology',
    openAlexIssns: ['0905-7161', '0882-2786'], // Clinical Oral Implants Research, IJOMI
    epmcQuery: '("dental implant" OR osseointegration OR "sinus lift" OR "peri-implantitis" OR "zirconia implant") AND (dental OR implant) AND HAS_ABSTRACT:Y',
    categoryTerms: ['implant', 'bone', 'membrane', 'suture', 'surgical', 'زراعة', 'زرع'],
  },
  {
    code: 'prosthodontics',
    name_ar: 'التركيبات',
    name_en: 'Prosthodontics',
    openAlexIssns: ['0022-3913', '1059-941X'], // Journal of Prosthetic Dentistry, Journal of Prosthodontics
    epmcQuery: '(prosthodontic OR "dental zirconia" OR "lithium disilicate" OR "dental impression" OR "resin cement") AND (dental OR prosthodontic OR crown) AND HAS_ABSTRACT:Y',
    categoryTerms: ['impression', 'silicone', 'putty', 'alginate', 'cement', 'luting', 'zirconia', 'crown', 'tray', 'طبعة', 'مقاس', 'سيمنت', 'تركيبات'],
  },
  {
    code: 'periodontics',
    name_ar: 'اللثة',
    name_en: 'Periodontics',
    openAlexIssns: ['0303-6979', '0022-3492'], // Journal of Clinical Periodontology, Journal of Periodontology
    epmcQuery: '(periodontitis OR "gingival recession" OR "scaling and root planing" OR "periodontal regeneration") AND (periodontal OR dental OR gingival) AND HAS_ABSTRACT:Y',
    categoryTerms: ['scaler', 'periodontal', 'perio', 'curette', 'hemostatic', 'retraction', 'لثة'],
  },
  {
    code: 'pediatric',
    name_ar: 'أسنان الأطفال',
    name_en: 'Pediatric Dentistry',
    openAlexIssns: ['0164-1263', '0960-7439'], // Pediatric Dentistry, International Journal of Paediatric Dentistry
    epmcQuery: '("pediatric dentistry" OR pulpotomy OR "stainless steel crown" OR "silver diamine fluoride" OR "pit and fissure sealant") AND (dental OR teeth OR primary) AND HAS_ABSTRACT:Y',
    categoryTerms: ['pediatric', 'glass ionomer', 'gi', 'fuji', 'fluoride', 'sealant', 'أطفال'],
  },
  {
    code: 'oral_surgery',
    name_ar: 'جراحة الفم',
    name_en: 'Oral Surgery',
    openAlexIssns: ['0278-2391', '0901-5027'], // JOMS, IJOMS
    epmcQuery: '("third molar extraction" OR "alveolar osteitis" OR "inferior alveolar nerve block" OR "impacted molar") AND (dental OR oral OR tooth) AND HAS_ABSTRACT:Y',
    categoryTerms: ['anesthesia', 'articaine', 'mepivacaine', 'syringe', 'needle', 'suture', 'forceps', 'elevator', 'surgical', 'بنج', 'جراحة'],
  },
  {
    code: 'cosmetic',
    name_ar: 'التجميل والتبييض',
    name_en: 'Cosmetic Dentistry',
    openAlexIssns: ['0022-0345', '0002-8177', '0007-0610'], // Journal of Dental Research, JADA, BDJ
    epmcQuery: '("tooth bleaching" OR "dental veneer" OR "smile design" OR "resin infiltration") AND (dental OR tooth OR enamel) AND HAS_ABSTRACT:Y',
    categoryTerms: ['bleaching', 'whitening', 'polishing', 'disc', 'spiral', 'composite', 'تبييض', 'تلميع', 'تجميل'],
  },
];

// ── Multi-Key Gemini Rotation Pool (reads ONLY from process.env / runtime) ──
const _keyCooldowns = new Map();
let _keyCursor = 0;

function getGeminiKeyPool(fallbackKey = '') {
  const fromList = String(process.env.GEMINI_API_KEYS || '')
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
  const single = String(process.env.GEMINI_API_KEY || '').trim();
  const fb = String(fallbackKey || '').trim();
  return Array.from(new Set([...fromList, ...(single ? [single] : []), ...(fb ? [fb] : [])]));
}

function pickNextGeminiKeys(fallbackKey = '') {
  const pool = getGeminiKeyPool(fallbackKey);
  if (!pool.length) return [];
  const now = Date.now();
  const ordered = [];
  for (let i = 0; i < pool.length; i++) {
    const idx = (_keyCursor + i) % pool.length;
    const key = pool[idx];
    if ((_keyCooldowns.get(key) || 0) <= now) ordered.push(key);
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

// Cleanup: removes non-dental papers, template-fallback papers, and fixes future dates (> current year)
let _cleanupDone = false;
async function cleanupBadResearchPapers(posDb) {
  try {
    // 1. Delete template-fallback papers (Point 3)
    const r1 = await posDb.query(
      `DELETE FROM dental_research
       WHERE summary_ar LIKE 'دراسة حديثة منشورة في%'
          OR clinical_application_ar LIKE '%مراجعة البروتوكول السريري الوارد في الدراسة الأصلية%'`
    );

    // 2. Delete non-dental, lab/in-vitro, animal, or non-chairside papers
    const r2 = await posDb.query(
      `DELETE FROM dental_research
       WHERE LOWER(title_en || ' ' || title_ar || ' ' || summary_en) ~ '(colonoscop|colorectal|ptsd|post-traumatic|posttraumatic|togo|gut microbiota|osteoporosis|nitrite|nitrate|drinking water|thyroid|diabetes mortality|dental student|undergraduate student|burnout|stress survey|health system in togo|pain catastrophis|in vitro|animal model|rat |rats |mice |murine|rabbit|hydrogel|nanoassembl|scaffold|cell culture|finite element|3d gingival model|zebrafish|porcine|bovine)'`
    );

    // 3. Fix any future pub_date or pub_year (Point 6 — never show 2027 or future dates)
    const realYear = Math.min(new Date().getFullYear(), 2026);
    const todayStr = new Date().toISOString().slice(0, 10);
    const r3 = await posDb.query(
      `UPDATE dental_research
       SET pub_year = LEAST(COALESCE(pub_year, $1), $1),
           pub_date = CASE WHEN pub_date > $2 THEN $2 ELSE pub_date END
       WHERE pub_year > $1 OR pub_date > $2`,
      [realYear, todayStr]
    );

    const totalCleaned = (r1.rowCount || 0) + (r2.rowCount || 0);
    if (totalCleaned > 0 || (r3.rowCount || 0) > 0) {
      console.log(`[Research Cleanup] Deleted ${r1.rowCount || 0} template papers, ${r2.rowCount || 0} non-dental papers, fixed ${r3.rowCount || 0} future dates.`);
    }
    return {
      deleted_templates: r1.rowCount || 0,
      deleted_non_dental: r2.rowCount || 0,
      fixed_future_dates: r3.rowCount || 0,
    };
  } catch (err) {
    console.warn('[Research Cleanup Warning]:', err.message);
    return { deleted_templates: 0, deleted_non_dental: 0, fixed_future_dates: 0 };
  }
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
    // Clinical Hub extensions (non-destructive migration for existing papers)
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS content_type TEXT DEFAULT 'research'`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'published'`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS pdf_url TEXT DEFAULT ''`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS exam_question_count INTEGER DEFAULT 10`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS pass_threshold INTEGER DEFAULT 70`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS pinned_prompt TEXT DEFAULT ''`).catch(() => {});
    await posDb.query(`ALTER TABLE dental_research ADD COLUMN IF NOT EXISTS related_product_ids INTEGER[] DEFAULT '{}'`).catch(() => {});

    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_questions (
        id SERIAL PRIMARY KEY,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        question_en TEXT NOT NULL DEFAULT '',
        question_ar TEXT NOT NULL DEFAULT '',
        options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        correct_index INTEGER NOT NULL DEFAULT 0,
        explanation_en TEXT NOT NULL DEFAULT '',
        explanation_ar TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_attempts (
        id SERIAL PRIMARY KEY,
        doctor_key TEXT NOT NULL,
        doctor_name TEXT DEFAULT '',
        is_vip BOOLEAN DEFAULT FALSE,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        question_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        answers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        correct_count INTEGER NOT NULL DEFAULT 0,
        total_questions INTEGER NOT NULL DEFAULT 0,
        score_percent INTEGER NOT NULL DEFAULT 0,
        earned_score NUMERIC(5,2) NOT NULL DEFAULT 0,
        passed BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_progress (
        id SERIAL PRIMARY KEY,
        doctor_key TEXT NOT NULL,
        doctor_name TEXT DEFAULT '',
        is_vip BOOLEAN DEFAULT FALSE,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        best_percent INTEGER NOT NULL DEFAULT 0,
        best_score NUMERIC(5,2) NOT NULL DEFAULT 0,
        passed BOOLEAN NOT NULL DEFAULT FALSE,
        attempts_count INTEGER NOT NULL DEFAULT 0,
        seen_question_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (doctor_key, research_id)
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_reactions (
        id SERIAL PRIMARY KEY,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        doctor_key TEXT NOT NULL,
        reaction_type TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (research_id, doctor_key)
      )
    `);
    await posDb.query(`
      CREATE TABLE IF NOT EXISTS dental_research_comments (
        id SERIAL PRIMARY KEY,
        research_id INTEGER NOT NULL REFERENCES dental_research(id) ON DELETE CASCADE,
        doctor_key TEXT DEFAULT '',
        author_name TEXT NOT NULL,
        is_vip BOOLEAN DEFAULT FALSE,
        is_admin BOOLEAN DEFAULT FALSE,
        is_pinned BOOLEAN DEFAULT FALSE,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_spec ON dental_research (specialty, created_at DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_status ON dental_research (status, created_at DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_pubdate ON dental_research (pub_date DESC, id DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_reads_doc ON dental_research_reads (doctor_key, research_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_drq_research ON dental_research_questions (research_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_drp_doc ON dental_research_progress (doctor_key, research_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dra_doc ON dental_research_attempts (doctor_key, research_id, created_at DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_drr_research ON dental_research_reactions (research_id)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_drc_research ON dental_research_comments (research_id, is_pinned DESC, created_at DESC)`).catch(() => {});
    // Automatic startup research deletion DISABLED per owner request (manual editor manages all Clinical Hub papers!)
    _cleanupDone = true;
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

const NON_DENTAL_RE = /(colonoscop|colorectal|ptsd|post-traumatic|togo|gut microbiota|osteoporosis|nitrite|nitrate|drinking water|thyroid|dental student|undergraduate|burnout|stress survey|questionnaire|pain catastrophis|in vitro|animal model|\brat\b|\brats\b|\bmice\b|murine|rabbit|hydrogel|nanoassembl|scaffold|cell culture|finite element|3d gingival model|zebrafish|porcine|bovine|ex vivo|micro-ct of extracted)/i;

function reconstructOpenAlexAbstract(invIdx) {
  if (!invIdx || typeof invIdx !== 'object') return '';
  const words = [];
  for (const [word, positions] of Object.entries(invIdx)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) words[pos] = word;
  }
  return words.filter(Boolean).join(' ').trim();
}

// Pull HIGH-IMPACT, CHAIRSIDE CLINICAL papers (Most Cited RCTs, Systematic Reviews, Meta-Analyses)
// directly from Top Peer-Reviewed Dental Journals via OpenAlex API
async function fetchOpenAlexDentalPapers(issns = [], pageSize = 35) {
  if (!issns || !issns.length) return [];
  const realYear = Math.min(new Date().getFullYear(), 2026);
  const todayStr = new Date().toISOString().slice(0, 10);
  const issnFilter = issns.join('|');
  const url = `https://api.openalex.org/works?filter=primary_location.source.issn:${encodeURIComponent(issnFilter)},from_publication_date:${realYear - 5}-01-01,to_publication_date:${todayStr},has_abstract:true&search=${encodeURIComponent('clinical trial OR randomized OR systematic review OR meta-analysis OR patients')}&sort=cited_by_count:desc&per-page=${Math.min(50, pageSize)}&mailto=admin@dentrust.site`;
  const resp = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`OpenAlex HTTP ${resp.status}`);
  const data = await resp.json();
  const list = data?.results || [];
  const out = [];
  for (const w of list) {
    const abs = reconstructOpenAlexAbstract(w.abstract_inverted_index);
    if (!w.title || !abs || abs.length <= 140) continue;
    if (NON_DENTAL_RE.test(`${w.title} ${abs}`)) continue;
    const pYear = parseInt(w.publication_year || '0', 10);
    if (pYear > realYear) continue;
    const pDate = String(w.publication_date || `${pYear}-01-01`).slice(0, 10);
    if (pDate > todayStr) continue;
    const doi = w.doi ? String(w.doi).replace(/^https?:\/\/doi\.org\//i, '').trim() : '';
    const pmid = w.ids?.pmid ? String(w.ids.pmid).replace(/\D/g, '') : `oa_${String(w.id || '').split('/').pop()}`;
    const journalTitle = w.primary_location?.source?.display_name || 'Dental Journal';
    const authorString = Array.isArray(w.authorships)
      ? w.authorships.slice(0, 5).map((a) => a.author?.display_name).filter(Boolean).join(', ')
      : '';
    out.push({
      pmid,
      doi,
      title: w.title,
      abstractText: abs,
      journalTitle,
      authorString,
      pubYear: pYear,
      firstPublicationDate: pDate,
      isOpenAccess: w.open_access?.is_oa ? 'Y' : 'N',
    });
  }
  return out;
}

async function fetchEuropePmcPapers(epmcQuery, pageSize = 25) {
  const realYear = Math.min(new Date().getFullYear(), 2026);
  const yearMin = realYear - 4;
  const fullQuery = `${epmcQuery} AND (randomized OR "clinical trial" OR "systematic review" OR "meta-analysis") AND NOT ("in vitro" OR animal OR rat OR mice OR hydrogel OR scaffold OR colonoscopy OR "dental students" OR PTSD) AND PUB_YEAR:[${yearMin} TO ${realYear}]`;
  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(fullQuery)}&format=json&resultType=core&sort=CITED%20desc&pageSize=${pageSize}`;
  const resp = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!resp.ok) throw new Error(`EuropePMC HTTP ${resp.status}`);
  const data = await resp.json();
  const list = data?.resultList?.result || [];
  const todayStr = new Date().toISOString().slice(0, 10);
  return list.filter((r) => {
    if (!(r.pmid || r.id) || !r.title || !r.abstractText || String(r.abstractText).length <= 120) return false;
    if (NON_DENTAL_RE.test(`${r.title} ${r.abstractText}`)) return false;
    const pYear = parseInt(r.pubYear || '0', 10);
    if (pYear > realYear) return false;
    const pDate = String(r.firstPublicationDate || '').slice(0, 10);
    if (pDate && pDate > todayStr) return false;
    return true;
  });
}

// Returns null if paper is NOT clinical dentistry OR if Gemini fails (NEVER saves generic templates!)
async function summarizePaperWithGemini({ paper, specialtyObj, geminiApiKey }) {
  const cleanTitle = stripHtml(paper.title);
  const cleanAbstract = stripHtml(paper.abstractText).slice(0, 2800);

  const prompt = `You are a senior clinical dental editor curating ONLY high-impact, practical chairside studies for practicing Egyptian dentists.
STRICT REJECTION CHECK: Set "is_dental_clinical": false if this paper is:
- An in-vitro lab study, animal study (rats/mice/rabbits), cell culture, hydrogel/nano/scaffold basic science, finite element modeling, or questionnaire/psychology study.
- Anything that a practicing dentist CANNOT directly apply to real patients in the dental clinic tomorrow morning.
Only set "is_dental_clinical": true if this is a real clinical trial (RCT), systematic review, meta-analysis, cohort study, or guideline with direct chairside clinical impact on human dental patients.

Return ONLY valid JSON with these exact keys (no markdown fences):
{
  "is_dental_clinical": true or false,
  "title_ar": "Short punchy Arabic clinical headline (max 12 words) stating the PRACTICAL RESULT/TAKEAWAY for the dentist on the chair, NOT a literal academic title",
  "summary_en": "3 concise clinical sentences in English summarizing objective, key finding, and clinical takeaway.",
  "summary_ar": "2-3 crisp, natural Arabic clinical sentences summarizing the real patient outcome clearly.",
  "clinical_application_ar": "3 concrete chairside action steps starting with '- ' in Arabic with specific clinical guidance (materials, protocol, patient selection, or precautions).",
  "evidence_level": "One of: Meta-Analysis, Systematic Review, RCT, Clinical Study, Cohort Study"
}

Specialty: ${specialtyObj.name_en}
Paper Title: ${cleanTitle}
Journal: ${paper.journalTitle || paper.journalInfo?.journal?.title || ''} (${paper.pubYear || ''})
Abstract: ${cleanAbstract}`;

  const keys = pickNextGeminiKeys(geminiApiKey);
  const models = ['gemini-flash-lite-latest', 'gemini-flash-latest'];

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
                maxOutputTokens: 1100,
                responseMimeType: 'application/json',
              },
            }),
          }
        );
        if (resp.status === 429 || resp.status === 403) {
          _keyCooldowns.set(key, Date.now() + 60_000);
          break;
        }
        if (!resp.ok) continue;
        const j = await resp.json();
        const rawText = j?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (!rawText) continue;
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        if (parsed.is_dental_clinical === false) return { rejected: true };
        if (parsed.title_ar && parsed.summary_en && parsed.summary_ar && parsed.clinical_application_ar) {
          return {
            rejected: false,
            title_ar: String(parsed.title_ar).trim(),
            summary_en: String(parsed.summary_en).trim(),
            summary_ar: String(parsed.summary_ar).trim(),
            clinical_application_ar: String(parsed.clinical_application_ar).trim(),
            evidence_level: String(parsed.evidence_level || 'Clinical Study').trim(),
          };
        }
      } catch (e) {
        console.warn(`[Research Gemini ${model} error]:`, e.message);
      }
    }
  }

  // NEVER return a fake template — return null so the sync skips cleanly until quota is ready
  return null;
}

let _syncRunning = false;
async function runDailyResearchSync(posDb, { count = 12, geminiApiKey = '', specialtyCode = '' } = {}) {
  if (_syncRunning) return { ok: true, added: 0, skipped: true, message: 'Sync already in progress' };
  _syncRunning = true;
  try {
    await ensureResearchTable(posDb);
    const targetCount = Math.max(1, Math.min(60, parseInt(count || 12, 10)));
    const daySeed = Math.floor(Date.now() / 86400000);
    const addedPapers = [];
    let consecutiveAiFailures = 0;

    const specsToProcess = specialtyCode
      ? SPECIALTIES.filter((s) => s.code === specialtyCode)
      : SPECIALTIES;
    if (!specsToProcess.length) return { ok: true, added: 0, papers: [] };

    const perSpecCap = Math.max(1, Math.ceil(targetCount / specsToProcess.length));
    const pageSize = Math.min(50, Math.max(18, perSpecCap * 4));
    const keyCount = getGeminiKeyPool(geminiApiKey).length;
    const delayMs = keyCount >= 5 ? 250 : 1200;
    const realYear = Math.min(new Date().getFullYear(), 2026);
    const todayStr = new Date().toISOString().slice(0, 10);

    for (let attempt = 0; attempt < specsToProcess.length && addedPapers.length < targetCount && consecutiveAiFailures < 4; attempt++) {
      const spec = specsToProcess[(daySeed + attempt) % specsToProcess.length];
      let candidates = [];
      // 1. Primary source: OpenAlex Top Peer-Reviewed Dental Journals (100% pure dentistry!)
      try {
        const oaPapers = await fetchOpenAlexDentalPapers(spec.openAlexIssns || [], pageSize);
        candidates.push(...oaPapers);
      } catch (oaErr) {
        console.warn(`[Research OpenAlex ${spec.code} error]:`, oaErr.message);
      }
      // 2. Secondary source: Europe PMC (PubMed + Cochrane Oral Health)
      try {
        const epmcPapers = await fetchEuropePmcPapers(spec.epmcQuery, Math.min(25, pageSize));
        candidates.push(...epmcPapers);
      } catch (fetchErr) {
        console.warn(`[Research Fetch ${spec.code} error]:`, fetchErr.message);
      }
      if (!candidates.length) continue;

      let addedForSpec = 0;
      for (const paper of candidates) {
        if (addedPapers.length >= targetCount || addedForSpec >= perSpecCap || consecutiveAiFailures >= 4) break;
        const pmid = String(paper.pmid || paper.id).trim();
        const { rows: exists } = await posDb.query('SELECT id FROM dental_research WHERE pmid = $1', [pmid]);
        if (exists.length > 0) continue;

        const ai = await summarizePaperWithGemini({ paper, specialtyObj: spec, geminiApiKey });
        if (!ai) {
          consecutiveAiFailures++;
          continue;
        }
        consecutiveAiFailures = 0;
        if (ai.rejected) continue;

        const doi = paper.doi ? String(paper.doi).trim() : '';
        const sourceUrl = doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
        const isOpenAccess = String(paper.isOpenAccess || '').toUpperCase() === 'Y';
        const authors = String(paper.authorString || '').slice(0, 350);
        const journal = String(paper.journalTitle || paper.journalInfo?.journal?.title || 'PubMed').slice(0, 200);
        const pubYear = Math.min(realYear, parseInt(paper.pubYear || realYear, 10) || realYear);
        const rawPubDate = String(paper.firstPublicationDate || `${pubYear}-01-01`).slice(0, 10);
        const pubDate = rawPubDate > todayStr ? todayStr : rawPubDate;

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
            [],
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

// Point 1: Honest Specialty-Matched "Related Products" — strictly matches product NAME or CATEGORY
// (never loose details text, never random fallback products)
async function findRelatedProductsBySpecialty(dentrustDb, posDb, { specialty = '', relatedProductIds = [] }) {
  const db = dentrustDb || posDb;
  if (!db) return [];

  const formatRow = (r) => {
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
  };

  // 1. Hand-picked related products from POS Product Picker take priority
  const pickedIds = Array.isArray(relatedProductIds)
    ? relatedProductIds.map((x) => parseInt(x, 10)).filter((n) => n > 0)
    : [];
  if (pickedIds.length > 0) {
    try {
      const qPicked = await db.query(
        `SELECT p.id, p.name, p.price, p.original_price, p.is_offer, p.stock, p.is_sold_out, p.photos
         FROM public.products p
         WHERE p.id = ANY($1::int[])
           AND COALESCE(p.is_hidden, false) = false`,
        [pickedIds]
      );
      if (qPicked.rows?.length) {
        const byId = new Map(qPicked.rows.map((r) => [parseInt(r.id, 10), formatRow(r)]));
        return pickedIds.map((id) => byId.get(id)).filter(Boolean);
      }
    } catch (err) {
      console.warn('[findRelatedProductsBySpecialty picked Warning]:', err.message);
    }
  }

  // 2. Automatic specialty fallback when no specific products were picked
  const specObj = SPECIALTIES.find((s) => s.code === specialty);
  const terms = specObj?.categoryTerms || [];
  if (!terms.length) return [];

  try {
    const params = terms.map((t) => `%${t.toLowerCase()}%`);
    const conds = params.map((_, i) =>
      `(LOWER(COALESCE(p.name,'')) LIKE $${i + 1} OR LOWER(COALESCE(c.name,'')) LIKE $${i + 1})`
    ).join(' OR ');

    const q = await db.query(
      `SELECT p.id, p.name, p.price, p.original_price, p.is_offer, p.stock, p.is_sold_out, p.photos
       FROM public.products p
       LEFT JOIN public.categories c ON c.id = p.category_id
       WHERE COALESCE(p.is_hidden, false) = false
         AND COALESCE(p.is_sold_out, false) = false
         AND COALESCE(p.stock, 0) > 0
         AND (${conds})
       ORDER BY p.is_best_seller DESC NULLS LAST, p.is_offer DESC NULLS LAST, p.id DESC
       LIMIT 4`,
      params
    );
    return (q.rows || []).map(formatRow);
  } catch (err) {
    console.warn('[findRelatedProductsBySpecialty Warning]:', err.message);
    return [];
  }
}

async function computeDoctorProgress(posDb, doctorKey) {
  await ensureResearchTable(posDb);
  const { rows: [totRow] } = await posDb.query(
    `SELECT COUNT(*) AS cnt FROM dental_research
     WHERE COALESCE(status, 'published') = 'published'
       AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%'`
  );
  const totalPublished = parseInt(totRow?.cnt || 0, 10);

  if (!doctorKey) {
    return {
      total_papers: totalPublished,
      total_published: totalPublished,
      read_ids: [],
      read_count: 0,
      completed_count: 0,
      total_score: 0,
      mastery_percent: 0,
      percent: 0,
      progress_pct: 0,
      percentile_top: null,
      top_percentile: null,
      active_doctors_count: 0,
    };
  }

  // Pull quiz-verified progress on published items
  const { rows: progRows } = await posDb.query(
    `SELECT p.research_id, p.best_percent, p.best_score, p.passed
     FROM dental_research_progress p
     INNER JOIN dental_research r ON r.id = p.research_id
     WHERE p.doctor_key = $1
       AND COALESCE(r.status, 'published') = 'published'
       AND r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%'`,
    [doctorKey]
  );

  // Also include legacy reads for papers that have NO quiz questions yet
  const { rows: legacyReads } = await posDb.query(
    `SELECT drr.research_id
     FROM dental_research_reads drr
     INNER JOIN dental_research r ON r.id = drr.research_id
     WHERE drr.doctor_key = $1
       AND COALESCE(r.status, 'published') = 'published'
       AND r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%'
       AND NOT EXISTS (SELECT 1 FROM dental_research_questions q WHERE q.research_id = r.id)`,
    [doctorKey]
  );

  const progMap = new Map();
  for (const row of progRows) {
    progMap.set(parseInt(row.research_id, 10), {
      best_percent: parseInt(row.best_percent || 0, 10),
      best_score: Number(row.best_score || 0),
      passed: Boolean(row.passed),
    });
  }

  let totalScore = 0;
  let completedCount = 0;
  let masterySum = 0;
  let masteryCount = 0;
  const completedIds = [];

  for (const [rid, p] of progMap.entries()) {
    if (p.passed) {
      completedCount += 1;
      completedIds.push(rid);
      totalScore += p.best_score;
      masterySum += p.best_percent;
      masteryCount += 1;
    }
  }
  for (const lr of legacyReads) {
    const rid = parseInt(lr.research_id, 10);
    if (!progMap.has(rid)) {
      completedCount += 1;
      completedIds.push(rid);
      totalScore += 1.0;
    }
  }

  totalScore = Number(totalScore.toFixed(2));
  const masteryPercent = masteryCount > 0 ? Math.round(masterySum / masteryCount) : (completedCount > 0 ? 100 : 0);
  const progressPct = totalPublished > 0 ? Math.min(100, Math.round((totalScore / totalPublished) * 100)) : 0;

  const { rows: distRows } = await posDb.query(
    `SELECT doctor_key, COALESCE(SUM(CASE WHEN passed THEN best_score ELSE 0 END), 0) AS sc
     FROM dental_research_progress
     GROUP BY doctor_key`
  );
  const activeDoctorsCount = distRows.length;
  let percentileTop = null;
  if (totalScore > 0) {
    if (activeDoctorsCount <= 1) {
      percentileTop = Math.max(5, Math.min(50, Math.round(50 - progressPct * 0.45)));
    } else {
      const strictlyHigher = distRows.filter((r) => Number(r.sc || 0) > totalScore).length;
      percentileTop = Math.max(1, Math.min(99, Math.round(((strictlyHigher + 1) / activeDoctorsCount) * 100)));
    }
  }

  return {
    total_papers: totalPublished,
    total_published: totalPublished,
    read_ids: completedIds,
    read_count: completedCount,
    completed_count: completedCount,
    total_score: totalScore,
    mastery_percent: masteryPercent,
    percent: progressPct,
    progress_pct: progressPct,
    percentile_top: percentileTop,
    top_percentile: percentileTop,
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
        const res = await runDailyResearchSync(posDb, { count: 9, geminiApiKey });
        console.log(`[Research Backup Scheduler] Completed: added ${res.added || 0} papers.`);
      }
    } catch (err) {
      console.warn('[Research Backup Scheduler Error]:', err.message);
    }
  };

  setTimeout(checkAndSync, 45_000).unref?.();
  setInterval(checkAndSync, 6 * 60 * 60 * 1000).unref?.();
}

function registerResearchRoutes(app, { posDb, dentrustDb, BASE, webCors, isMgr, geminiApiKey, multer, supabaseBase, supabaseServiceKey, uploadDir }) {
  const CRON_SECRET = process.env.RESEARCH_CRON_SECRET || 'dentrust-research-cron-2026';

  const pdfUpload = multer
    ? multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 25 * 1024 * 1024 },
        fileFilter: (req, file, cb) => {
          const ext = String(file.originalname || '').split('.').pop().toLowerCase();
          const ok = ext === 'pdf' && (file.mimetype === 'application/pdf' || file.mimetype === 'application/octet-stream');
          cb(null, ok);
        },
      })
    : null;

  // Auto background research fetching is disabled per owner request (manual editorial workflow only).
  if (process.env.ENABLE_AUTO_RESEARCH_SYNC === 'true') {
    startBackupDailyScheduler(posDb, { geminiApiKey });
  }

  // List Research Papers (automatically excludes any template/non-dental rows)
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

      const params = [];
      let where = `r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%' AND COALESCE(r.status, 'published') = 'published'`;

      if (specialty && specialty !== 'all') {
        params.push(specialty);
        where += ` AND (r.specialty = $${params.length} OR $${params.length} = ANY(r.tags))`;
      }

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
        )`;
      }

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
                r.is_open_access, r.source_url, r.created_at
         FROM dental_research r
         WHERE ${where}
         ORDER BY ${orderClause}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );

      const { rows: specRows } = await posDb.query(
        `SELECT specialty, COUNT(*) AS cnt FROM dental_research WHERE summary_ar NOT LIKE 'دراسة حديثة منشورة في%' GROUP BY specialty`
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

  app.get([`${BASE}/api/research/progress`, '/api/research/progress'], webCors, async (req, res) => {
    try {
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      res.status(500).json({ error: err.message || 'تعذر تحميل التقدم' });
    }
  });

  app.post([`${BASE}/api/research/reads/toggle`, '/api/research/reads/toggle'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const researchId = parseInt(req.body?.research_id, 10);
      const read = req.body?.read !== false;
      if (!doctorKey || !researchId) return res.status(400).json({ error: 'بيانات غير مكتملة' });
      if (read) {
        await posDb.query(
          `INSERT INTO dental_research_reads (doctor_key, research_id) VALUES ($1, $2) ON CONFLICT (doctor_key, research_id) DO NOTHING`,
          [doctorKey, researchId]
        );
      } else {
        await posDb.query(`DELETE FROM dental_research_reads WHERE doctor_key = $1 AND research_id = $2`, [doctorKey, researchId]);
      }
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      res.status(500).json({ error: err.message || 'تعذر تحديث حالة القراءة' });
    }
  });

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
      res.status(500).json({ error: err.message || 'تعذر مزامنة القراءات' });
    }
  });

  // Single Research Paper + Specialty-Matched Related Products + Related Studies
  app.get([`${BASE}/api/research/:id`, '/api/research/:id'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      if (!id) return res.status(400).json({ error: 'معرّف غير صالح' });
      const { rows: [paper] } = await posDb.query('SELECT * FROM dental_research WHERE id = $1', [id]);
      if (!paper) return res.status(404).json({ error: 'البحث غير موجود' });

      const relatedProducts = await findRelatedProductsBySpecialty(dentrustDb, posDb, {
        specialty: paper.specialty,
      });

      const { rows: relatedStudies } = await posDb.query(
        `SELECT id, specialty, title_ar, journal, pub_date, pub_year
         FROM dental_research
         WHERE specialty = $1 AND id != $2 AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%'
         ORDER BY pub_date DESC, id DESC
         LIMIT 3`,
        [paper.specialty, id]
      );

      res.json({
        ok: true,
        paper,
        related_products: relatedProducts,
        related_studies: relatedStudies,
      });
    } catch (err) {
      console.error('[GET /api/research/:id Error]:', err);
      res.status(500).json({ error: err.message || 'خطأ داخلي' });
    }
  });

  // Cleanup endpoint (Cron / Admin)
  app.post([`${BASE}/api/research/cleanup`, '/api/research/cleanup'], webCors, async (req, res) => {
    const providedSecret = String(req.headers['x-cron-secret'] || req.query.secret || req.body?.secret || '');
    const authorized = isMgr(req) || (providedSecret && providedSecret === CRON_SECRET);
    if (!authorized) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const stats = await cleanupBadResearchPapers(posDb);
      res.json({ ok: true, ...stats });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Trigger Daily Research Sync
  app.post([`${BASE}/api/research/sync`, '/api/research/sync'], webCors, async (req, res) => {
    if (process.env.ENABLE_AUTO_RESEARCH_SYNC !== 'true') {
      return res.status(410).json({ ok: false, disabled: true, error: 'السحب التلقائي للأبحاث متوقف بناءً على إعدادات الإدارة' });
    }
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

  // ═════════════════════════════════════════════════════════════════════════
  // CLINICAL HUB — PUBLIC / DOCTOR APIs (/api/clinical-hub/*)
  // ═════════════════════════════════════════════════════════════════════════

  async function resolveDoctorVipFromDb(doctorKey) {
    if (!doctorKey) return { isVip: false, dbName: '' };
    try {
      const cleanDigits = String(doctorKey).replace(/[^0-9]/g, '').slice(-11);
      const { rows: [row] } = await posDb.query(
        `SELECT name, is_vip, customer_code FROM customers
         WHERE LOWER(COALESCE(customer_code, '')) = LOWER($1)
            OR LOWER(COALESCE(barcode, '')) = LOWER($1)
            OR ($2 != '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 11) = $2)
         LIMIT 1`,
        [String(doctorKey).trim(), cleanDigits]
      );
      if (!row) return { isVip: false, dbName: '' };
      const isVip = Boolean(row.is_vip) || String(row.customer_code || '').toLowerCase().startsWith('vip');
      return { isVip, dbName: String(row.name || '').trim() };
    } catch (_) {
      return { isVip: false, dbName: '' };
    }
  }

  async function getReactionSummary(researchId, doctorKey) {
    const { rows } = await posDb.query(
      `SELECT reaction_type, COUNT(*)::int AS cnt FROM dental_research_reactions WHERE research_id = $1 GROUP BY reaction_type`,
      [researchId]
    );
    const counts = { helpful: 0, love: 0, clinical_gem: 0, needs_clarification: 0 };
    for (const r of rows) {
      if (ALLOWED_REACTIONS.has(r.reaction_type)) counts[r.reaction_type] = r.cnt;
    }
    let myReaction = null;
    if (doctorKey) {
      const { rows: [mine] } = await posDb.query(
        `SELECT reaction_type FROM dental_research_reactions WHERE research_id = $1 AND doctor_key = $2`,
        [researchId, doctorKey]
      );
      myReaction = mine?.reaction_type || null;
    }
    return { counts, my_reaction: myReaction };
  }

  // List published Clinical Hub items with doctor quiz progress, question counts, reactions & comments
  app.get([`${BASE}/api/clinical-hub`, '/api/clinical-hub'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const specialty = String(req.query.specialty || '').trim().toLowerCase();
      const contentType = String(req.query.content_type || '').trim().toLowerCase();
      const q = String(req.query.q || '').trim().toLowerCase();
      const sort = String(req.query.sort || 'newest').trim().toLowerCase();
      const statusFilter = String(req.query.progress_filter || 'all').trim().toLowerCase();
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');
      const limit = Math.max(1, Math.min(60, parseInt(req.query.limit || '24', 10)));
      const offset = Math.max(0, parseInt(req.query.offset || '0', 10));

      const params = [];
      let where = `COALESCE(r.status, 'published') = 'published' AND r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%'`;

      if (specialty && specialty !== 'all') {
        params.push(specialty);
        where += ` AND (r.specialty = $${params.length} OR $${params.length} = ANY(r.tags))`;
      }
      if (contentType && (contentType === 'research' || contentType === 'lecture')) {
        params.push(contentType);
        where += ` AND COALESCE(r.content_type, 'research') = $${params.length}`;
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
        )`;
      }
      if (doctorKey && (statusFilter === 'completed' || statusFilter === 'incomplete' || statusFilter === 'partial')) {
        params.push(doctorKey);
        if (statusFilter === 'completed') {
          where += ` AND EXISTS (SELECT 1 FROM dental_research_progress p WHERE p.research_id = r.id AND p.doctor_key = $${params.length} AND p.passed = TRUE)`;
        } else if (statusFilter === 'partial') {
          where += ` AND EXISTS (SELECT 1 FROM dental_research_progress p WHERE p.research_id = r.id AND p.doctor_key = $${params.length} AND p.passed = TRUE AND p.best_percent < 100)`;
        } else {
          where += ` AND NOT EXISTS (SELECT 1 FROM dental_research_progress p WHERE p.research_id = r.id AND p.doctor_key = $${params.length} AND p.passed = TRUE)`;
        }
      }

      const orderClause =
        sort === 'oldest'
          ? `COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) ASC, r.created_at ASC, r.id ASC`
          : `COALESCE(NULLIF(r.pub_date, ''), TO_CHAR(r.created_at, 'YYYY-MM-DD')) DESC, r.created_at DESC, r.id DESC`;

      const { rows: [cntRow] } = await posDb.query(`SELECT COUNT(*)::int AS cnt FROM dental_research r WHERE ${where}`, params);
      const filteredTotal = cntRow?.cnt || 0;

      const { rows: items } = await posDb.query(
        `SELECT r.id, r.pmid, r.doi, r.specialty, r.tags, r.title_en, r.title_ar, r.summary_en, r.summary_ar,
                r.clinical_application_ar, r.evidence_level, r.authors, r.journal, r.pub_year, r.pub_date,
                r.is_open_access, r.source_url, r.created_at,
                COALESCE(r.content_type, 'research') AS content_type,
                COALESCE(r.status, 'published') AS status,
                COALESCE(r.pdf_url, '') AS pdf_url,
                COALESCE(r.exam_question_count, 10) AS exam_question_count,
                COALESCE(r.pass_threshold, 70) AS pass_threshold,
                COALESCE(r.pinned_prompt, '') AS pinned_prompt,
                COALESCE(r.related_product_ids, '{}') AS related_product_ids,
                (SELECT COUNT(*)::int FROM dental_research_questions q WHERE q.research_id = r.id) AS question_count,
                (SELECT COUNT(*)::int FROM dental_research_comments c WHERE c.research_id = r.id) AS comment_count,
                (SELECT COUNT(*)::int FROM dental_research_reactions rx WHERE rx.research_id = r.id) AS reaction_count
         FROM dental_research r
         WHERE ${where}
         ORDER BY ${orderClause}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );

      let progressByPaper = new Map();
      let reactionByPaper = new Map();
      if (doctorKey && items.length > 0) {
        const ids = items.map((x) => x.id);
        const { rows: pRows } = await posDb.query(
          `SELECT research_id, best_percent, best_score, passed, attempts_count
           FROM dental_research_progress
           WHERE doctor_key = $1 AND research_id = ANY($2::int[])`,
          [doctorKey, ids]
        );
        for (const p of pRows) {
          progressByPaper.set(p.research_id, {
            best_percent: parseInt(p.best_percent || 0, 10),
            best_score: Number(p.best_score || 0),
            passed: Boolean(p.passed),
            attempts_count: parseInt(p.attempts_count || 0, 10),
          });
        }
        const { rows: rRows } = await posDb.query(
          `SELECT research_id, reaction_type FROM dental_research_reactions
           WHERE doctor_key = $1 AND research_id = ANY($2::int[])`,
          [doctorKey, ids]
        );
        for (const rx of rRows) reactionByPaper.set(rx.research_id, rx.reaction_type);
      }

      const enriched = items.map((item) => ({
        ...item,
        my_progress: progressByPaper.get(item.id) || null,
        my_reaction: reactionByPaper.get(item.id) || null,
      }));

      const { rows: specRows } = await posDb.query(
        `SELECT specialty, COUNT(*)::int AS cnt FROM dental_research
         WHERE COALESCE(status, 'published') = 'published' AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%'
         GROUP BY specialty`
      );
      const counts = {};
      let totalAll = 0;
      for (const r of specRows) {
        counts[r.specialty] = r.cnt;
        totalAll += r.cnt;
      }

      res.json({
        ok: true,
        total: totalAll,
        filtered_total: filteredTotal,
        has_more: offset + enriched.length < filteredTotal,
        specialties: SPECIALTIES.map((s) => ({
          code: s.code,
          name_ar: s.name_ar,
          name_en: s.name_en,
          count: counts[s.code] || 0,
        })),
        items: enriched,
      });
    } catch (err) {
      console.error('[GET /api/clinical-hub Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to load Clinical Hub' });
    }
  });

  // Dynamic doctor progress (for My Account & Clinical Hub header)
  app.get([`${BASE}/api/clinical-hub/progress`, '/api/clinical-hub/progress'], webCors, async (req, res) => {
    try {
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');
      const progress = await computeDoctorProgress(posDb, doctorKey);
      res.json({ ok: true, ...progress });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to compute progress' });
    }
  });

  // Single Clinical Hub item detail
  app.get([`${BASE}/api/clinical-hub/:id`, '/api/clinical-hub/:id'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      if (!id) return res.status(400).json({ error: 'Invalid ID' });
      const doctorKey = normalizeDoctorKey(req.query.doctor_key || '');

      const { rows: [paper] } = await posDb.query(
        `SELECT r.*,
                COALESCE(r.content_type, 'research') AS content_type,
                COALESCE(r.status, 'published') AS status,
                COALESCE(r.pdf_url, '') AS pdf_url,
                COALESCE(r.exam_question_count, 10) AS exam_question_count,
                COALESCE(r.pass_threshold, 70) AS pass_threshold,
                COALESCE(r.pinned_prompt, '') AS pinned_prompt,
                COALESCE(r.related_product_ids, '{}') AS related_product_ids,
                (SELECT COUNT(*)::int FROM dental_research_questions q WHERE q.research_id = r.id) AS question_count
         FROM dental_research r WHERE r.id = $1`,
        [id]
      );
      if (!paper || (paper.status !== 'published' && !isMgr(req))) {
        return res.status(404).json({ error: 'Not found' });
      }

      const [relatedProducts, reactions, commentsRes, myProgRes, relatedStudiesRes] = await Promise.all([
        findRelatedProductsBySpecialty(dentrustDb, posDb, {
          specialty: paper.specialty,
          relatedProductIds: paper.related_product_ids || [],
        }),
        getReactionSummary(id, doctorKey),
        posDb.query(
          `SELECT id, author_name, is_vip, is_admin, is_pinned, body, created_at
           FROM dental_research_comments
           WHERE research_id = $1
           ORDER BY is_pinned DESC, created_at DESC
           LIMIT 100`,
          [id]
        ),
        doctorKey
          ? posDb.query(
              `SELECT best_percent, best_score, passed, attempts_count
               FROM dental_research_progress WHERE doctor_key = $1 AND research_id = $2`,
              [doctorKey, id]
            )
          : Promise.resolve({ rows: [] }),
        posDb.query(
          `SELECT id, specialty, COALESCE(content_type, 'research') AS content_type, title_en, title_ar, journal, pub_date, pub_year
           FROM dental_research
           WHERE specialty = $1 AND id != $2 AND COALESCE(status, 'published') = 'published'
             AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%'
           ORDER BY pub_date DESC, id DESC LIMIT 3`,
          [paper.specialty, id]
        ),
      ]);

      const myProg = myProgRes.rows[0]
        ? {
            best_percent: parseInt(myProgRes.rows[0].best_percent || 0, 10),
            best_score: Number(myProgRes.rows[0].best_score || 0),
            passed: Boolean(myProgRes.rows[0].passed),
            attempts_count: parseInt(myProgRes.rows[0].attempts_count || 0, 10),
          }
        : null;

      res.json({
        ok: true,
        paper,
        related_products: relatedProducts,
        related_studies: relatedStudiesRes.rows,
        reaction_counts: reactions.counts,
        my_reaction: reactions.my_reaction,
        my_progress: myProg,
        comments: commentsRes.rows,
      });
    } catch (err) {
      console.error('[GET /api/clinical-hub/:id Error]:', err);
      res.status(500).json({ error: err.message || 'Internal error' });
    }
  });

  // Smart Question Pool: Start a quiz attempt (no correct_index leaked!)
  app.post([`${BASE}/api/clinical-hub/:id/quiz/start`, '/api/clinical-hub/:id/quiz/start'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      if (!id) return res.status(400).json({ error: 'Invalid ID' });
      if (!doctorKey) return res.status(401).json({ error: 'Doctor account required' });

      const { rows: [paper] } = await posDb.query(
        `SELECT id, title_en, title_ar, COALESCE(exam_question_count, 10) AS exam_question_count,
                COALESCE(pass_threshold, 70) AS pass_threshold
         FROM dental_research WHERE id = $1`,
        [id]
      );
      if (!paper) return res.status(404).json({ error: 'Paper not found' });

      const { rows: allQuestions } = await posDb.query(
        `SELECT id, question_en, question_ar, options_json
         FROM dental_research_questions
         WHERE research_id = $1`,
        [id]
      );
      if (allQuestions.length === 0) {
        return res.status(400).json({ error: 'No quiz questions configured for this item yet' });
      }

      const { rows: [progRow] } = await posDb.query(
        `SELECT seen_question_ids_json, attempts_count FROM dental_research_progress
         WHERE doctor_key = $1 AND research_id = $2`,
        [doctorKey, id]
      );
      const seenSet = new Set(Array.isArray(progRow?.seen_question_ids_json) ? progRow.seen_question_ids_json : []);
      const desiredCount = Math.min(allQuestions.length, Math.max(1, parseInt(paper.exam_question_count || 10, 10)));

      // Prioritize unseen questions so every retake delivers a fresh exam model
      const unseen = shuffleArray(allQuestions.filter((q) => !seenSet.has(q.id)));
      const seen = shuffleArray(allQuestions.filter((q) => seenSet.has(q.id)));
      const selected = [...unseen, ...seen].slice(0, desiredCount);

      const formatted = selected.map((q) => {
        const rawOpts = Array.isArray(q.options_json) ? q.options_json : [];
        const indexedOpts = rawOpts.map((opt, origIdx) => ({
          original_index: origIdx,
          text_en: typeof opt === 'string' ? opt : (opt?.en || opt?.text || ''),
          text_ar: typeof opt === 'string' ? opt : (opt?.ar || opt?.en || opt?.text || ''),
        }));
        return {
          id: q.id,
          question_en: q.question_en,
          question_ar: q.question_ar,
          options: shuffleArray(indexedOpts),
        };
      });

      res.json({
        ok: true,
        research_id: id,
        pass_threshold: paper.pass_threshold,
        total_questions: formatted.length,
        attempt_number: parseInt(progRow?.attempts_count || 0, 10) + 1,
        questions: formatted,
      });
    } catch (err) {
      console.error('[POST /api/clinical-hub/:id/quiz/start Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to start quiz' });
    }
  });

  // Submit quiz -> Grade server-side, apply >=70% & best_score rules, return NotebookLM-style review
  app.post([`${BASE}/api/clinical-hub/:id/quiz/submit`, '/api/clinical-hub/:id/quiz/submit'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const dbDoc = await resolveDoctorVipFromDb(doctorKey);
      const doctorName = dbDoc.dbName || String(req.body?.doctor_name || '').trim().slice(0, 120);
      const isVip = dbDoc.isVip;
      const answers = Array.isArray(req.body?.answers) ? req.body.answers : [];

      if (!id || !doctorKey || answers.length === 0) {
        return res.status(400).json({ error: 'Missing required quiz submission fields' });
      }

      const { rows: [paper] } = await posDb.query(
        `SELECT id, COALESCE(pass_threshold, 70) AS pass_threshold FROM dental_research WHERE id = $1`,
        [id]
      );
      if (!paper) return res.status(404).json({ error: 'Paper not found' });

      const qIds = answers.map((a) => parseInt(a.question_id, 10)).filter((n) => n > 0);
      const { rows: qRows } = await posDb.query(
        `SELECT id, question_en, question_ar, options_json, correct_index, explanation_en, explanation_ar
         FROM dental_research_questions
         WHERE research_id = $1 AND id = ANY($2::int[])`,
        [id, qIds]
      );
      const qMap = new Map(qRows.map((q) => [q.id, q]));

      let correctCount = 0;
      const review = [];
      const answeredIds = [];

      for (const ans of answers) {
        const qid = parseInt(ans.question_id, 10);
        const q = qMap.get(qid);
        if (!q) continue;
        answeredIds.push(qid);
        const selectedIdx = Number.isInteger(ans.selected_index) ? ans.selected_index : parseInt(ans.selected_index, 10);
        const correctIdx = parseInt(q.correct_index, 10);
        const isCorrect = selectedIdx === correctIdx;
        if (isCorrect) correctCount += 1;

        const rawOpts = Array.isArray(q.options_json) ? q.options_json : [];
        review.push({
          question_id: qid,
          question_en: q.question_en,
          question_ar: q.question_ar,
          options: rawOpts.map((opt, idx) => ({
            original_index: idx,
            text_en: typeof opt === 'string' ? opt : (opt?.en || opt?.text || ''),
            text_ar: typeof opt === 'string' ? opt : (opt?.ar || opt?.en || opt?.text || ''),
          })),
          selected_index: Number.isNaN(selectedIdx) ? -1 : selectedIdx,
          correct_index: correctIdx,
          is_correct: isCorrect,
          explanation_en: q.explanation_en || '',
          explanation_ar: q.explanation_ar || '',
        });
      }

      const totalQuestions = review.length;
      if (totalQuestions === 0) return res.status(400).json({ error: 'No valid questions graded' });

      const passThreshold = parseInt(paper.pass_threshold || 70, 10);
      const scorePercent = Math.round((correctCount / totalQuestions) * 100);
      const passed = scorePercent >= passThreshold;
      const earnedScore = passed ? Number((scorePercent / 100).toFixed(2)) : 0;

      // Record attempt
      await posDb.query(
        `INSERT INTO dental_research_attempts
           (doctor_key, doctor_name, is_vip, research_id, question_ids_json, answers_json,
            correct_count, total_questions, score_percent, earned_score, passed)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)`,
        [
          doctorKey,
          doctorName,
          isVip,
          id,
          JSON.stringify(answeredIds),
          JSON.stringify(answers),
          correctCount,
          totalQuestions,
          scorePercent,
          earnedScore,
          passed,
        ]
      );

      // Update doctor's best score & seen question history (never lowers best_score!)
      const { rows: [existingProg] } = await posDb.query(
        `SELECT best_percent, best_score, passed, attempts_count, seen_question_ids_json
         FROM dental_research_progress WHERE doctor_key = $1 AND research_id = $2`,
        [doctorKey, id]
      );
      const prevSeen = Array.isArray(existingProg?.seen_question_ids_json) ? existingProg.seen_question_ids_json : [];
      const mergedSeen = Array.from(new Set([...prevSeen, ...answeredIds])).slice(-200);
      const passedPercent = passed ? scorePercent : 0;
      const bestPercent = Math.max(parseInt(existingProg?.best_percent || 0, 10), passedPercent);
      const bestScore = Number(Math.max(Number(existingProg?.best_score || 0), earnedScore).toFixed(2));
      const everPassed = Boolean(existingProg?.passed) || passed;

      await posDb.query(
        `INSERT INTO dental_research_progress
           (doctor_key, doctor_name, is_vip, research_id, best_percent, best_score, passed, attempts_count, seen_question_ids_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, NOW())
         ON CONFLICT (doctor_key, research_id) DO UPDATE SET
           doctor_name = COALESCE(NULLIF(EXCLUDED.doctor_name, ''), dental_research_progress.doctor_name),
           is_vip = EXCLUDED.is_vip,
           best_percent = GREATEST(dental_research_progress.best_percent, EXCLUDED.best_percent),
           best_score = GREATEST(dental_research_progress.best_score, EXCLUDED.best_score),
           passed = (dental_research_progress.passed OR EXCLUDED.passed),
           attempts_count = dental_research_progress.attempts_count + 1,
           seen_question_ids_json = EXCLUDED.seen_question_ids_json,
           updated_at = NOW()`,
        [doctorKey, doctorName, isVip, id, bestPercent, bestScore, everPassed, JSON.stringify(mergedSeen)]
      );

      if (everPassed) {
        await posDb.query(
          `INSERT INTO dental_research_reads (doctor_key, research_id) VALUES ($1, $2) ON CONFLICT (doctor_key, research_id) DO NOTHING`,
          [doctorKey, id]
        ).catch(() => {});
      }

      const doctorProgress = await computeDoctorProgress(posDb, doctorKey);

      res.json({
        ok: true,
        correct_count: correctCount,
        total_questions: totalQuestions,
        score_percent: scorePercent,
        pass_threshold: passThreshold,
        passed,
        earned_score: earnedScore,
        best_score: bestScore,
        best_percent: bestPercent,
        ever_passed: everPassed,
        review,
        doctor_progress: doctorProgress,
      });
    } catch (err) {
      console.error('[POST /api/clinical-hub/:id/quiz/submit Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to grade quiz' });
    }
  });

  // Toggle or switch reaction
  app.post([`${BASE}/api/clinical-hub/:id/reaction`, '/api/clinical-hub/:id/reaction'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const reactionType = String(req.body?.reaction_type || '').trim().toLowerCase();
      if (!id || !doctorKey) return res.status(400).json({ error: 'Missing required fields' });
      if (reactionType && !ALLOWED_REACTIONS.has(reactionType)) {
        return res.status(400).json({ error: 'Invalid reaction type' });
      }

      const { rows: [existing] } = await posDb.query(
        `SELECT reaction_type FROM dental_research_reactions WHERE research_id = $1 AND doctor_key = $2`,
        [id, doctorKey]
      );

      if (!reactionType || (existing && existing.reaction_type === reactionType)) {
        await posDb.query(
          `DELETE FROM dental_research_reactions WHERE research_id = $1 AND doctor_key = $2`,
          [id, doctorKey]
        );
      } else {
        await posDb.query(
          `INSERT INTO dental_research_reactions (research_id, doctor_key, reaction_type)
           VALUES ($1, $2, $3)
           ON CONFLICT (research_id, doctor_key) DO UPDATE SET reaction_type = EXCLUDED.reaction_type, created_at = NOW()`,
          [id, doctorKey, reactionType]
        );
      }

      const summary = await getReactionSummary(id, doctorKey);
      res.json({ ok: true, reaction_counts: summary.counts, my_reaction: summary.my_reaction });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to save reaction' });
    }
  });

  // Public Comments: list & post (real doctor comments only; is_admin always false here)
  app.get([`${BASE}/api/clinical-hub/:id/comments`, '/api/clinical-hub/:id/comments'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const { rows } = await posDb.query(
        `SELECT id, author_name, is_vip, is_admin, is_pinned, body, created_at
         FROM dental_research_comments
         WHERE research_id = $1
         ORDER BY is_pinned DESC, created_at DESC LIMIT 100`,
        [id]
      );
      res.json({ ok: true, comments: rows });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to load comments' });
    }
  });

  app.post([`${BASE}/api/clinical-hub/:id/comments`, '/api/clinical-hub/:id/comments'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const doctorKey = normalizeDoctorKey(req.body?.doctor_key || '');
      const dbDoc = await resolveDoctorVipFromDb(doctorKey);
      const authorName = dbDoc.dbName || String(req.body?.author_name || '').trim().slice(0, 100);
      const isVip = dbDoc.isVip;
      const body = String(req.body?.body || '').trim().slice(0, 1500);
      if (!id || !doctorKey || !authorName || !body) {
        return res.status(400).json({ error: 'Doctor account and comment body are required' });
      }
      const { rows: [inserted] } = await posDb.query(
        `INSERT INTO dental_research_comments (research_id, doctor_key, author_name, is_vip, is_admin, is_pinned, body)
         VALUES ($1, $2, $3, $4, FALSE, FALSE, $5)
         RETURNING id, author_name, is_vip, is_admin, is_pinned, body, created_at`,
        [id, doctorKey, authorName, isVip, body]
      );
      res.json({ ok: true, comment: inserted });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to post comment' });
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  // CLINICAL HUB — ADMIN POS APIs (/api/admin/clinical-hub/*)
  // ═════════════════════════════════════════════════════════════════════════

  // Upload PDF to Supabase Storage (or local static fallback)
  if (pdfUpload) {
    app.post([`${BASE}/api/admin/clinical-hub/upload-pdf`, '/api/admin/clinical-hub/upload-pdf'], (req, res, next) => {
      if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
      pdfUpload.single('file')(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.message || 'ملف PDF غير صالح' });
        next();
      });
    }, async (req, res) => {
      if (!req.file) return res.status(400).json({ error: 'يرجى اختيار ملف PDF صالح (الحد الأقصى 25 ميجا)' });
      const fileId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const remotePath = `clinical-hub/${fileId}.pdf`;

      if (supabaseServiceKey && supabaseBase) {
        try {
          const uploadUrl = `${supabaseBase}/storage/v1/object/products/${remotePath}`;
          const resp = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Content-Type': 'application/pdf',
              'x-upsert': 'true',
            },
            body: req.file.buffer,
          });
          if (resp.ok) {
            const publicUrl = `${supabaseBase}/storage/v1/object/public/products/${remotePath}`;
            return res.json({ ok: true, url: publicUrl, size: req.file.size, name: req.file.originalname });
          }
          const errText = await resp.text().catch(() => '');
          console.warn('[Clinical Hub PDF Upload Supabase error]:', resp.status, errText);
        } catch (e) {
          console.warn('[Clinical Hub PDF Upload exception]:', e.message);
        }
      }

      // Local fallback for development
      if (uploadDir) {
        try {
          const dir = path.join(uploadDir, 'clinical-hub');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, `${fileId}.pdf`), req.file.buffer);
          return res.json({
            ok: true,
            url: `${BASE}/static/uploads/clinical-hub/${fileId}.pdf`,
            size: req.file.size,
            name: req.file.originalname,
          });
        } catch (e) {
          return res.status(500).json({ error: e.message });
        }
      }
      res.status(500).json({ error: 'تعذر رفع ملف الـ PDF — تحقق من إعداد Supabase' });
    });
  }

  // List ALL Clinical Hub items (published + drafts) + KPIs
  app.get([`${BASE}/api/admin/clinical-hub/items`, '/api/admin/clinical-hub/items'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const q = String(req.query.q || '').trim().toLowerCase();
      const specialty = String(req.query.specialty || 'all').trim().toLowerCase();
      const status = String(req.query.status || 'all').trim().toLowerCase();
      const contentType = String(req.query.content_type || 'all').trim().toLowerCase();
      const filterFlag = String(req.query.flag || 'all').trim().toLowerCase();

      const params = [];
      let where = `r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%'`;

      if (specialty && specialty !== 'all') {
        params.push(specialty);
        where += ` AND r.specialty = $${params.length}`;
      }
      if (status === 'published' || status === 'draft') {
        params.push(status);
        where += ` AND COALESCE(r.status, 'published') = $${params.length}`;
      }
      if (contentType === 'research' || contentType === 'lecture') {
        params.push(contentType);
        where += ` AND COALESCE(r.content_type, 'research') = $${params.length}`;
      }
      if (filterFlag === 'no_pdf') {
        where += ` AND COALESCE(NULLIF(TRIM(r.pdf_url), ''), '') = ''`;
      } else if (filterFlag === 'has_pdf') {
        where += ` AND COALESCE(NULLIF(TRIM(r.pdf_url), ''), '') != ''`;
      } else if (filterFlag === 'no_questions') {
        where += ` AND NOT EXISTS (SELECT 1 FROM dental_research_questions q WHERE q.research_id = r.id)`;
      }
      if (q) {
        params.push(`%${q}%`);
        where += ` AND (LOWER(r.title_en) LIKE $${params.length} OR LOWER(r.title_ar) LIKE $${params.length} OR LOWER(r.journal) LIKE $${params.length})`;
      }

      const { rows: items } = await posDb.query(
        `SELECT r.id, r.specialty, r.title_en, r.title_ar, r.summary_en, r.summary_ar,
                r.clinical_application_ar, r.evidence_level, r.authors, r.journal, r.pub_year, r.pub_date,
                r.source_url, r.product_keywords, r.created_at,
                COALESCE(r.content_type, 'research') AS content_type,
                COALESCE(r.status, 'published') AS status,
                COALESCE(r.pdf_url, '') AS pdf_url,
                COALESCE(r.exam_question_count, 10) AS exam_question_count,
                COALESCE(r.pass_threshold, 70) AS pass_threshold,
                COALESCE(r.pinned_prompt, '') AS pinned_prompt,
                COALESCE(r.related_product_ids, '{}') AS related_product_ids,
                (SELECT COUNT(*)::int FROM dental_research_questions q WHERE q.research_id = r.id) AS question_count,
                (SELECT COUNT(*)::int FROM dental_research_progress p WHERE p.research_id = r.id AND p.passed = TRUE) AS passed_count,
                (SELECT COALESCE(ROUND(AVG(p.best_score)::numeric, 2), 0) FROM dental_research_progress p WHERE p.research_id = r.id AND p.passed = TRUE) AS avg_score,
                (SELECT COUNT(*)::int FROM dental_research_comments c WHERE c.research_id = r.id) AS comment_count
         FROM dental_research r
         WHERE ${where}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT 250`,
        params
      );

      const { rows: [kpi] } = await posDb.query(`
        SELECT
          COUNT(*) FILTER (WHERE COALESCE(status, 'published') = 'published' AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%')::int AS published_count,
          COUNT(*) FILTER (WHERE status = 'draft' AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%')::int AS draft_count,
          COUNT(*) FILTER (WHERE COALESCE(NULLIF(TRIM(pdf_url), ''), '') != '' AND summary_ar NOT LIKE 'دراسة حديثة منشورة في%')::int AS pdf_count,
          (SELECT COUNT(*)::int FROM dental_research_questions) AS total_questions,
          (SELECT COUNT(*)::int FROM dental_research_attempts) AS total_attempts
        FROM dental_research
      `);

      res.json({ ok: true, kpis: kpi || {}, specialties: SPECIALTIES, items });
    } catch (err) {
      console.error('[GET /api/admin/clinical-hub/items Error]:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Create Clinical Hub item
  app.post([`${BASE}/api/admin/clinical-hub/items`, '/api/admin/clinical-hub/items'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const b = req.body || {};
      const titleEn = String(b.title_en || '').trim();
      const titleAr = String(b.title_ar || titleEn).trim();
      const specialty = String(b.specialty || 'restorative').trim().toLowerCase();
      const contentType = b.content_type === 'lecture' ? 'lecture' : 'research';
      const status = b.status === 'draft' ? 'draft' : 'published';
      const summaryEn = String(b.summary_en || '').trim();
      const summaryAr = String(b.summary_ar || summaryEn).trim();
      const clinicalApp = String(b.clinical_application_ar || '').trim();
      const evidenceLevel = String(b.evidence_level || (contentType === 'lecture' ? 'Clinical Lecture' : 'Clinical Study')).trim();
      const authors = String(b.authors || '').trim();
      const journal = String(b.journal || '').trim();
      const pubYear = parseInt(b.pub_year || new Date().getFullYear(), 10) || new Date().getFullYear();
      const pubDate = String(b.pub_date || new Date().toISOString().slice(0, 10)).trim();
      const sourceUrl = String(b.source_url || '').trim();
      const pdfUrl = String(b.pdf_url || '').trim();
      const examQCount = Math.max(1, Math.min(100, parseInt(b.exam_question_count || 10, 10)));
      const passThreshold = Math.max(10, Math.min(100, parseInt(b.pass_threshold || 70, 10)));
      const pinnedPrompt = String(b.pinned_prompt || '').trim();
      const productKeywords = Array.isArray(b.product_keywords)
        ? b.product_keywords.map((x) => String(x).trim()).filter(Boolean)
        : String(b.product_keywords || '').split(',').map((x) => x.trim()).filter(Boolean);
      const relatedProductIds = Array.isArray(b.related_product_ids)
        ? b.related_product_ids.map((x) => parseInt(x, 10)).filter((n) => n > 0).slice(0, 8)
        : [];

      if (!titleEn && !titleAr) return res.status(400).json({ error: 'العنوان مطلوب' });

      const { rows: [created] } = await posDb.query(
        `INSERT INTO dental_research
           (pmid, specialty, tags, title_en, title_ar, summary_en, summary_ar, clinical_application_ar,
            evidence_level, authors, journal, pub_year, pub_date, is_open_access, source_url, product_keywords,
            content_type, status, pdf_url, exam_question_count, pass_threshold, pinned_prompt, related_product_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,TRUE,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         RETURNING *`,
        [
          `MANUAL-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          specialty,
          [specialty],
          titleEn || titleAr,
          titleAr || titleEn,
          summaryEn || summaryAr || titleEn,
          summaryAr || summaryEn || titleAr,
          clinicalApp,
          evidenceLevel,
          authors,
          journal,
          pubYear,
          pubDate,
          sourceUrl,
          productKeywords,
          contentType,
          status,
          pdfUrl,
          examQCount,
          passThreshold,
          pinnedPrompt,
          relatedProductIds,
        ]
      );

      if (pinnedPrompt) {
        await posDb.query(
          `INSERT INTO dental_research_comments (research_id, doctor_key, author_name, is_vip, is_admin, is_pinned, body)
           VALUES ($1, 'dentrust_admin', 'DenTrust', FALSE, TRUE, TRUE, $2)`,
          [created.id, pinnedPrompt]
        ).catch(() => {});
      }

      res.json({ ok: true, item: created });
    } catch (err) {
      console.error('[POST /api/admin/clinical-hub/items Error]:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Update Clinical Hub item (strictly partial: only updates fields provided in req.body)
  app.put([`${BASE}/api/admin/clinical-hub/items/:id`, '/api/admin/clinical-hub/items/:id'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const b = req.body || {};
      const sets = [];
      const vals = [id];
      const pushField = (col, val) => {
        vals.push(val);
        sets.push(`${col} = $${vals.length}`);
      };

      if (b.specialty !== undefined && String(b.specialty).trim()) pushField('specialty', String(b.specialty).trim().toLowerCase());
      if (b.title_en !== undefined && String(b.title_en).trim()) pushField('title_en', String(b.title_en).trim());
      if (b.title_ar !== undefined && String(b.title_ar).trim()) pushField('title_ar', String(b.title_ar).trim());
      if (b.summary_en !== undefined) pushField('summary_en', String(b.summary_en).trim());
      if (b.summary_ar !== undefined) pushField('summary_ar', String(b.summary_ar).trim());
      if (b.clinical_application_ar !== undefined) pushField('clinical_application_ar', String(b.clinical_application_ar).trim());
      if (b.evidence_level !== undefined && String(b.evidence_level).trim()) pushField('evidence_level', String(b.evidence_level).trim());
      if (b.authors !== undefined) pushField('authors', String(b.authors).trim());
      if (b.journal !== undefined) pushField('journal', String(b.journal).trim());
      if (b.pub_year !== undefined && b.pub_year !== null && b.pub_year !== '') pushField('pub_year', parseInt(b.pub_year, 10));
      if (b.pub_date !== undefined && String(b.pub_date).trim()) pushField('pub_date', String(b.pub_date).trim());
      if (b.source_url !== undefined) pushField('source_url', String(b.source_url).trim());
      if (b.product_keywords !== undefined) {
        const kw = Array.isArray(b.product_keywords)
          ? b.product_keywords.map((x) => String(x).trim()).filter(Boolean)
          : String(b.product_keywords || '').split(',').map((x) => x.trim()).filter(Boolean);
        pushField('product_keywords', kw);
      }
      if (b.content_type !== undefined) {
        const ct = String(b.content_type).trim().toLowerCase();
        if (ct === 'research' || ct === 'lecture') pushField('content_type', ct);
      }
      if (b.status !== undefined) {
        const st = String(b.status).trim().toLowerCase();
        if (st === 'published' || st === 'draft') pushField('status', st);
      }
      if (b.pdf_url !== undefined) pushField('pdf_url', String(b.pdf_url).trim());
      if (b.exam_question_count !== undefined && b.exam_question_count !== null && b.exam_question_count !== '') {
        pushField('exam_question_count', Math.max(1, Math.min(100, parseInt(b.exam_question_count, 10))));
      }
      if (b.pass_threshold !== undefined && b.pass_threshold !== null && b.pass_threshold !== '') {
        pushField('pass_threshold', Math.max(10, Math.min(100, parseInt(b.pass_threshold, 10))));
      }
      if (b.pinned_prompt !== undefined) pushField('pinned_prompt', String(b.pinned_prompt).trim());
      if (b.related_product_ids !== undefined) {
        const ids = Array.isArray(b.related_product_ids)
          ? b.related_product_ids.map((x) => parseInt(x, 10)).filter((n) => n > 0).slice(0, 8)
          : [];
        pushField('related_product_ids', ids);
      }

      if (sets.length === 0) {
        const { rows: [existing] } = await posDb.query('SELECT * FROM dental_research WHERE id = $1', [id]);
        if (!existing) return res.status(404).json({ error: 'العنصر غير موجود' });
        return res.json({ ok: true, item: existing });
      }

      const { rows: [updated] } = await posDb.query(
        `UPDATE dental_research SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        vals
      );
      if (!updated) return res.status(404).json({ error: 'العنصر غير موجود' });
      res.json({ ok: true, item: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Quick status toggle (publish/draft)
  app.patch([`${BASE}/api/admin/clinical-hub/items/:id/status`, '/api/admin/clinical-hub/items/:id/status'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const status = req.body?.status === 'draft' ? 'draft' : 'published';
      const { rows: [updated] } = await posDb.query(
        `UPDATE dental_research SET status = $2 WHERE id = $1 RETURNING id, status`,
        [id, status]
      );
      if (!updated) return res.status(404).json({ error: 'غير موجود' });
      res.json({ ok: true, item: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin: Live Product Search & Hydration for Clinical Hub Product Picker
  app.get([`${BASE}/api/admin/clinical-hub/search-products`, '/api/admin/clinical-hub/search-products'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    const db = dentrustDb || posDb;
    if (!db) return res.json({ ok: true, products: [] });
    try {
      const idsRaw = String(req.query.ids || '').trim();
      const q = String(req.query.q || '').trim().toLowerCase();
      let rows = [];
      if (idsRaw) {
        const ids = idsRaw.split(',').map((x) => parseInt(x, 10)).filter((n) => n > 0);
        if (ids.length) {
          const r = await db.query(
            `SELECT id, name, price, stock, photos FROM public.products WHERE id = ANY($1::int[])`,
            [ids]
          );
          rows = r.rows || [];
        }
      } else {
        const params = [];
        let where = `COALESCE(is_hidden, false) = false`;
        if (q) {
          params.push(`%${q}%`);
          where += ` AND (LOWER(COALESCE(name, '')) LIKE $1 OR CAST(id AS TEXT) = $2)`;
          params.push(q);
        }
        const r = await db.query(
          `SELECT id, name, price, stock, photos FROM public.products
           WHERE ${where}
           ORDER BY COALESCE(stock, 0) DESC, id DESC
           LIMIT 20`,
          params
        );
        rows = r.rows || [];
      }
      const products = rows.map((p) => {
        const ph = Array.isArray(p.photos) && p.photos.length ? p.photos[0] : `https://dentrust.site/products_opt/${p.id}.webp`;
        return {
          id: parseInt(p.id, 10),
          name: p.name,
          price: Number(p.price || 0),
          stock: Number(p.stock || 0),
          photo: ph && String(ph).startsWith('http') ? ph : `https://dentrust.site/products_opt/${p.id}.webp`,
        };
      });
      res.json({ ok: true, products });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Delete Clinical Hub item (+ auto-clean uploaded PDF from Supabase Storage if applicable)
  app.delete([`${BASE}/api/admin/clinical-hub/items/:id`, '/api/admin/clinical-hub/items/:id'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const { rows: [existing] } = await posDb.query('SELECT pdf_url FROM dental_research WHERE id = $1', [id]);
      await posDb.query('DELETE FROM dental_research WHERE id = $1', [id]);

      const pdfUrl = String(existing?.pdf_url || '');
      const marker = '/storage/v1/object/public/products/clinical-hub/';
      if (supabaseServiceKey && supabaseBase && pdfUrl.includes(marker)) {
        const fileName = pdfUrl.split(marker)[1]?.split('?')[0];
        if (fileName && !fileName.includes('..')) {
          fetch(`${supabaseBase}/storage/v1/object/products/clinical-hub/${fileName}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${supabaseServiceKey}` },
          }).catch(() => {});
        }
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Questions CRUD + Bulk JSON Import
  app.get([`${BASE}/api/admin/clinical-hub/items/:id/questions`, '/api/admin/clinical-hub/items/:id/questions'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const { rows } = await posDb.query(
        `SELECT * FROM dental_research_questions WHERE research_id = $1 ORDER BY id ASC`,
        [id]
      );
      res.json({ ok: true, questions: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post([`${BASE}/api/admin/clinical-hub/items/:id/questions`, '/api/admin/clinical-hub/items/:id/questions'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const b = req.body || {};
      const qEn = String(b.question_en || b.question || '').trim();
      const qAr = String(b.question_ar || qEn).trim();
      const options = Array.isArray(b.options) ? b.options.filter(Boolean) : [];
      const correctIdx = parseInt(b.correct_index, 10);
      if ((!qEn && !qAr) || options.length < 2 || Number.isNaN(correctIdx) || correctIdx < 0 || correctIdx >= options.length) {
        return res.status(400).json({ error: 'يرجى إدخال نص السؤال وخيارين على الأقل وتحديد الإجابة الصحيحة' });
      }
      const { rows: [created] } = await posDb.query(
        `INSERT INTO dental_research_questions
           (research_id, question_en, question_ar, options_json, correct_index, explanation_en, explanation_ar)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
         RETURNING *`,
        [
          id,
          qEn || qAr,
          qAr || qEn,
          JSON.stringify(options),
          correctIdx,
          String(b.explanation_en || b.explanation || '').trim(),
          String(b.explanation_ar || b.explanation || '').trim(),
        ]
      );
      res.json({ ok: true, question: created });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post([`${BASE}/api/admin/clinical-hub/items/:id/questions/bulk`, '/api/admin/clinical-hub/items/:id/questions/bulk'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const list = Array.isArray(req.body?.questions) ? req.body.questions : [];
      if (list.length === 0) return res.status(400).json({ error: 'مصفوفة الأسئلة فارغة' });

      let added = 0;
      const skipped = [];
      for (let i = 0; i < list.length; i++) {
        const b = list[i] || {};
        const qEn = String(b.question_en || b.question || '').trim();
        const qAr = String(b.question_ar || qEn).trim();
        const options = Array.isArray(b.options) ? b.options.filter(Boolean) : [];
        const correctIdx = parseInt(b.correct_index, 10);
        if ((!qEn && !qAr) || options.length < 2 || Number.isNaN(correctIdx) || correctIdx < 0 || correctIdx >= options.length) {
          skipped.push(i + 1);
          continue;
        }
        await posDb.query(
          `INSERT INTO dental_research_questions
             (research_id, question_en, question_ar, options_json, correct_index, explanation_en, explanation_ar)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
          [
            id,
            qEn || qAr,
            qAr || qEn,
            JSON.stringify(options),
            correctIdx,
            String(b.explanation_en || b.explanation || '').trim(),
            String(b.explanation_ar || b.explanation || '').trim(),
          ]
        );
        added += 1;
      }
      res.json({ ok: true, added, skipped });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put([`${BASE}/api/admin/clinical-hub/questions/:qid`, '/api/admin/clinical-hub/questions/:qid'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const qid = parseInt(req.params.qid, 10);
      const b = req.body || {};
      const options = Array.isArray(b.options) ? b.options.filter(Boolean) : [];
      const correctIdx = parseInt(b.correct_index, 10);
      if (options.length < 2 || Number.isNaN(correctIdx) || correctIdx < 0 || correctIdx >= options.length) {
        return res.status(400).json({ error: 'بيانات السؤال غير صالحة' });
      }
      const { rows: [updated] } = await posDb.query(
        `UPDATE dental_research_questions SET
           question_en = $2,
           question_ar = $3,
           options_json = $4::jsonb,
           correct_index = $5,
           explanation_en = $6,
           explanation_ar = $7
         WHERE id = $1 RETURNING *`,
        [
          qid,
          String(b.question_en || b.question || '').trim(),
          String(b.question_ar || b.question_en || b.question || '').trim(),
          JSON.stringify(options),
          correctIdx,
          String(b.explanation_en || b.explanation || '').trim(),
          String(b.explanation_ar || b.explanation || '').trim(),
        ]
      );
      if (!updated) return res.status(404).json({ error: 'السؤال غير موجود' });
      res.json({ ok: true, question: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete([`${BASE}/api/admin/clinical-hub/questions/:qid`, '/api/admin/clinical-hub/questions/:qid'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const qid = parseInt(req.params.qid, 10);
      await posDb.query('DELETE FROM dental_research_questions WHERE id = $1', [qid]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin: Doctor results per paper
  app.get([`${BASE}/api/admin/clinical-hub/items/:id/results`, '/api/admin/clinical-hub/items/:id/results'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const { rows } = await posDb.query(
        `SELECT doctor_key, doctor_name, is_vip, best_percent, best_score, passed, attempts_count, updated_at
         FROM dental_research_progress
         WHERE research_id = $1
         ORDER BY best_score DESC, updated_at DESC
         LIMIT 200`,
        [id]
      );
      res.json({ ok: true, results: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin: Comments moderation (list, official DenTrust reply / pinned prompt, toggle pin, delete)
  app.get([`${BASE}/api/admin/clinical-hub/items/:id/comments`, '/api/admin/clinical-hub/items/:id/comments'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const { rows } = await posDb.query(
        `SELECT id, doctor_key, author_name, is_vip, is_admin, is_pinned, body, created_at
         FROM dental_research_comments
         WHERE research_id = $1
         ORDER BY is_pinned DESC, created_at DESC LIMIT 200`,
        [id]
      );
      res.json({ ok: true, comments: rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post([`${BASE}/api/admin/clinical-hub/items/:id/comments`, '/api/admin/clinical-hub/items/:id/comments'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      const body = String(req.body?.body || '').trim().slice(0, 1500);
      const isPinned = Boolean(req.body?.is_pinned);
      if (!body) return res.status(400).json({ error: 'نص التعليق مطلوب' });
      if (isPinned) {
        await posDb.query(`UPDATE dental_research_comments SET is_pinned = FALSE WHERE research_id = $1`, [id]);
      }
      const { rows: [inserted] } = await posDb.query(
        `INSERT INTO dental_research_comments (research_id, doctor_key, author_name, is_vip, is_admin, is_pinned, body)
         VALUES ($1, 'dentrust_admin', 'DenTrust', FALSE, TRUE, $2, $3)
         RETURNING *`,
        [id, isPinned, body]
      );
      res.json({ ok: true, comment: inserted });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch([`${BASE}/api/admin/clinical-hub/comments/:cid/pin`, '/api/admin/clinical-hub/comments/:cid/pin'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const cid = parseInt(req.params.cid, 10);
      const isPinned = Boolean(req.body?.is_pinned);
      if (isPinned) {
        const { rows: [cur] } = await posDb.query(`SELECT research_id FROM dental_research_comments WHERE id = $1`, [cid]);
        if (cur?.research_id) {
          await posDb.query(`UPDATE dental_research_comments SET is_pinned = FALSE WHERE research_id = $1`, [cur.research_id]);
        }
      }
      const { rows: [updated] } = await posDb.query(
        `UPDATE dental_research_comments SET is_pinned = $2 WHERE id = $1 RETURNING *`,
        [cid, isPinned]
      );
      if (!updated) return res.status(404).json({ error: 'التعليق غير موجود' });
      res.json({ ok: true, comment: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete([`${BASE}/api/admin/clinical-hub/comments/:cid`, '/api/admin/clinical-hub/comments/:cid'], async (req, res) => {
    if (!isMgr(req)) return res.status(403).json({ error: 'غير مصرح' });
    try {
      await ensureResearchTable(posDb);
      const cid = parseInt(req.params.cid, 10);
      await posDb.query('DELETE FROM dental_research_comments WHERE id = $1', [cid]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = {
  SPECIALTIES,
  ensureResearchTable,
  cleanupBadResearchPapers,
  runDailyResearchSync,
  registerResearchRoutes,
};
