'use strict';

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
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_spec ON dental_research (specialty, created_at DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_pubdate ON dental_research (pub_date DESC, id DESC)`).catch(() => {});
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_reads_doc ON dental_research_reads (doctor_key, research_id)`).catch(() => {});
    if (!_cleanupDone) {
      _cleanupDone = true;
      await cleanupBadResearchPapers(posDb);
    }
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
async function findRelatedProductsBySpecialty(dentrustDb, posDb, { specialty = '' }) {
  const specObj = SPECIALTIES.find((s) => s.code === specialty);
  const terms = specObj?.categoryTerms || [];
  if (!terms.length) return [];

  const db = dentrustDb || posDb;
  if (!db) return [];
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
    return (q.rows || []).map((r) => {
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
    console.warn('[findRelatedProductsBySpecialty Warning]:', err.message);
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

  const { rows: distRows } = await posDb.query(
    `SELECT doctor_key, COUNT(*) AS cnt FROM dental_research_reads GROUP BY doctor_key`
  );
  const activeDoctorsCount = distRows.length;
  let percentileTop = null;
  if (readCount > 0) {
    if (activeDoctorsCount <= 1) {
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

function registerResearchRoutes(app, { posDb, dentrustDb, BASE, webCors, isMgr, geminiApiKey }) {
  const CRON_SECRET = process.env.RESEARCH_CRON_SECRET || 'dentrust-research-cron-2026';

  startBackupDailyScheduler(posDb, { geminiApiKey });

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
      let where = `r.summary_ar NOT LIKE 'دراسة حديثة منشورة في%'`;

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
  cleanupBadResearchPapers,
  runDailyResearchSync,
  registerResearchRoutes,
};
