'use strict';

const SPECIALTIES = [
  {
    code: 'endodontics',
    name_ar: 'علاج الجذور (Endodontics)',
    name_en: 'Endodontics',
    epmcQuery: '(endodontic OR "root canal" OR "rotary file" OR "apex locator" OR "bioceramic sealer") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['endo', 'file', 'gutta', 'sealer', 'apex', 'عصب', 'جذور'],
  },
  {
    code: 'restorative',
    name_ar: 'الحشو والترميم (Restorative)',
    name_en: 'Restorative & Operative',
    epmcQuery: '("dental composite" OR "universal adhesive" OR "bulk-fill" OR "dentin bonding" OR "curing light") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['composite', 'bond', 'etch', 'flowable', 'matrix', 'حشو', 'كومبوزيت'],
  },
  {
    code: 'orthodontics',
    name_ar: 'التقويم (Orthodontics)',
    name_en: 'Orthodontics',
    epmcQuery: '(orthodontic OR "clear aligner" OR "orthodontic bracket" OR "archwire" OR "miniscrew") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['ortho', 'bracket', 'wire', 'elastomeric', 'تقويم'],
  },
  {
    code: 'implantology',
    name_ar: 'زراعة الأسنان (Implantology)',
    name_en: 'Implantology',
    epmcQuery: '("dental implant" OR osseointegration OR "sinus lift" OR "peri-implantitis" OR "bone graft" dental) AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['implant', 'suture', 'bone', 'membrane', 'surgical', 'زراعة'],
  },
  {
    code: 'prosthodontics',
    name_ar: 'التركيبات (Prosthodontics)',
    name_en: 'Prosthodontics',
    epmcQuery: '(prosthodontic OR zirconia OR "lithium disilicate" OR "dental impression" OR "resin cement") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['impression', 'putty', 'alginate', 'cement', 'crown', 'طبعة', 'تركيبات'],
  },
  {
    code: 'periodontics',
    name_ar: 'اللثة (Periodontics)',
    name_en: 'Periodontics',
    epmcQuery: '(periodontitis OR "gingival recession" OR "scaling and root planing" OR "periodontal regeneration") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['scaler', 'periodontal', 'curette', 'hemostatic', 'لثة'],
  },
  {
    code: 'pediatric',
    name_ar: 'أسنان الأطفال (Pediatric)',
    name_en: 'Pediatric Dentistry',
    epmcQuery: '("pediatric dentistry" OR pulpotomy OR "stainless steel crown" OR "silver diamine fluoride" OR "pit and fissure sealant") AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['pediatric', 'glass ionomer', 'fluoride', 'sealant', 'أطفال'],
  },
  {
    code: 'oral_surgery',
    name_ar: 'جراحة الفم (Oral Surgery)',
    name_en: 'Oral & Maxillofacial Surgery',
    epmcQuery: '("third molar extraction" OR "alveolar osteitis" OR "local anesthesia" dentistry OR "platelet-rich fibrin" dental) AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['anesthesia', 'syringe', 'needle', 'suture', 'forceps', 'بنج', 'جراحة'],
  },
  {
    code: 'cosmetic',
    name_ar: 'التجميل والتبييض (Cosmetic)',
    name_en: 'Esthetic & Cosmetic',
    epmcQuery: '("tooth bleaching" OR "dental veneer" OR "smile design" OR "resin infiltration" dental) AND HAS_ABSTRACT:Y',
    fallbackKeywords: ['bleaching', 'whitening', 'polishing', 'composite', 'تبييض', 'تجميل'],
  },
];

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
    await posDb.query(`CREATE INDEX IF NOT EXISTS idx_dental_research_spec ON dental_research (specialty, created_at DESC)`).catch(() => {});
  })().catch((err) => {
    _researchTablePromise = null;
    console.error('[ensureResearchTable Error]:', err.message);
  });
  return _researchTablePromise;
}

function stripHtml(str) {
  return String(str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchEuropePmcPapers(epmcQuery, pageSize = 12) {
  const yearMin = new Date().getFullYear() - 1;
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
  const cleanAbstract = stripHtml(paper.abstractText).slice(0, 2600);

  const prompt = `You are a clinical dental research editor summarizing a peer-reviewed dentistry paper for Egyptian dentists.
Return ONLY valid JSON with these exact keys (no markdown fences):
{
  "title_ar": "Concise Arabic title with key English term in parentheses",
  "summary_en": "3-4 concise, accurate clinical sentences in English summarizing objective, key finding, and takeaway.",
  "summary_ar": "3-4 clear sentences in natural Arabic keeping key dental terms in English parentheses like علاج العصب (Root Canal Treatment).",
  "clinical_application_ar": "3 concise bullet points starting with '- ' in Arabic explaining practical chairside application in the dental clinic.",
  "evidence_level": "One of: Meta-Analysis, Systematic Review, RCT, Clinical Study, Cohort Study, Case Report",
  "product_keywords": ["3 to 5 short lowercase English dental supply keywords relevant to this paper, e.g. rotary files, composite, bond, anesthesia, impression, bracket, implant, scaler, sealer, bleaching"]
}

Specialty: ${specialtyObj.name_en}
Paper Title: ${cleanTitle}
Journal: ${paper.journalTitle || ''} (${paper.pubYear || ''})
Abstract: ${cleanAbstract}`;

  const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  for (const model of models) {
    if (!geminiApiKey) break;
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.25,
              maxOutputTokens: 1100,
              responseMimeType: 'application/json',
            },
          }),
        }
      );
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
            ? parsed.product_keywords.map((k) => String(k).toLowerCase().trim()).filter(Boolean).slice(0, 6)
            : specialtyObj.fallbackKeywords,
        };
      }
    } catch (e) {
      console.warn(`[Research Gemini ${model} error]:`, e.message);
    }
  }

  // Fallback if AI quota is temporarily unavailable
  const shortEn = cleanAbstract.split(/(?<=[.!?])\s+/).slice(0, 3).join(' ');
  return {
    title_ar: `${specialtyObj.name_ar}: ${cleanTitle}`,
    summary_en: shortEn || cleanAbstract.slice(0, 420),
    summary_ar: `دراسة حديثة منشورة في ${paper.journalTitle || 'مجلة طبية محكمة'} حول ${cleanTitle}. يُنصح بمراجعة النص الأصلي للاطلاع على التفاصيل الكاملة والنتائج الإحصائية.`,
    clinical_application_ar: `- مراجعة البروتوكول السريري الوارد في الدراسة الأصلية قبل التطبيق في العيادة.\n- مطابقة الخامات والأدوات المذكورة مع احتياجات الحالة.\n- متابعة التوصيات المبنية على الدليل العلمي في تخصص ${specialtyObj.name_ar}.`,
    evidence_level: 'Clinical Study',
    product_keywords: specialtyObj.fallbackKeywords,
  };
}

let _syncRunning = false;
async function runDailyResearchSync(posDb, { count = 4, geminiApiKey = '' } = {}) {
  if (_syncRunning) return { ok: true, added: 0, skipped: true, message: 'Sync already in progress' };
  _syncRunning = true;
  try {
    await ensureResearchTable(posDb);
    const targetCount = Math.max(1, Math.min(5, parseInt(count || 4, 10)));
    const daySeed = Math.floor(Date.now() / 86400000);
    const addedPapers = [];

    for (let attempt = 0; attempt < SPECIALTIES.length && addedPapers.length < targetCount; attempt++) {
      const spec = SPECIALTIES[(daySeed + attempt) % SPECIALTIES.length];
      let candidates = [];
      try {
        candidates = await fetchEuropePmcPapers(spec.epmcQuery, 10);
      } catch (fetchErr) {
        console.warn(`[Research Fetch ${spec.code} error]:`, fetchErr.message);
        continue;
      }

      for (const paper of candidates) {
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
          break; // Move to next specialty so daily batch is diverse!
        }
      }
    }

    return { ok: true, added: addedPapers.length, papers: addedPapers };
  } finally {
    _syncRunning = false;
  }
}

async function findRelatedProducts(dentrustDb, posDb, { keywords = [], specialty = '' }) {
  const specObj = SPECIALTIES.find((s) => s.code === specialty);
  const allKw = Array.from(new Set([...(keywords || []), ...(specObj?.fallbackKeywords || [])]))
    .map((k) => String(k || '').trim())
    .filter((k) => k.length >= 3)
    .slice(0, 8);

  const db = dentrustDb || posDb;
  if (!db) return [];
  try {
    let rows = [];
    if (allKw.length > 0) {
      const conds = allKw.map((_, i) => `(LOWER(COALESCE(name,'')) LIKE $${i + 1} OR LOWER(COALESCE(details,'')) LIKE $${i + 1})`).join(' OR ');
      const params = allKw.map((k) => `%${k.toLowerCase()}%`);
      const q = await db.query(
        `SELECT id, name, price, original_price, is_offer, stock, is_sold_out, photos
         FROM public.products
         WHERE COALESCE(is_hidden, false) = false
           AND COALESCE(is_sold_out, false) = false
           AND COALESCE(stock, 0) > 0
           AND (${conds})
         ORDER BY is_best_seller DESC NULLS LAST, is_offer DESC NULLS LAST, id DESC
         LIMIT 4`,
        params
      );
      rows = q.rows || [];
    }
    if (rows.length < 2) {
      const fb = await db.query(
        `SELECT id, name, price, original_price, is_offer, stock, is_sold_out, photos
         FROM public.products
         WHERE COALESCE(is_hidden, false) = false
           AND COALESCE(is_sold_out, false) = false
           AND COALESCE(stock, 0) > 0
         ORDER BY is_offer DESC NULLS LAST, is_best_seller DESC NULLS LAST, id DESC
         LIMIT 4`
      );
      const seen = new Set(rows.map((r) => r.id));
      for (const r of fb.rows || []) {
        if (!seen.has(r.id) && rows.length < 4) rows.push(r);
      }
    }
    return rows.map((r) => {
      const ph = Array.isArray(r.photos) && r.photos.length ? r.photos[0] : `https://dentrust.site/products_opt/${r.id}.webp`;
      const photo = ph && String(ph).startsWith('http') ? ph : `https://dentrust.site/products_opt/${r.id}.webp`;
      return {
        id: r.id,
        name: r.name,
        price: Number(r.price || 0),
        originalPrice: r.original_price != null ? Number(r.original_price) : null,
        isOffer: Boolean(r.is_offer),
        photo,
      };
    });
  } catch (err) {
    console.warn('[findRelatedProducts Warning]:', err.message);
    return [];
  }
}

function registerResearchRoutes(app, { posDb, dentrustDb, BASE, webCors, isMgr, geminiApiKey }) {
  const CRON_SECRET = process.env.RESEARCH_CRON_SECRET || 'dentrust-research-cron-2026';

  // List Research Papers (Public for dentrust.site)
  app.get([`${BASE}/api/research`, '/api/research'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const specialty = String(req.query.specialty || '').trim().toLowerCase();
      const q = String(req.query.q || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(60, parseInt(req.query.limit || '24', 10)));
      const offset = Math.max(0, parseInt(req.query.offset || '0', 10));

      // Auto-seed initial batch if table is completely empty
      const { rows: [cntAll] } = await posDb.query('SELECT COUNT(*) AS cnt FROM dental_research');
      if (parseInt(cntAll?.cnt || 0, 10) === 0 && !_syncRunning) {
        await runDailyResearchSync(posDb, { count: 4, geminiApiKey }).catch(() => {});
      }

      const params = [];
      let where = '1=1';
      if (specialty && specialty !== 'all') {
        params.push(specialty);
        where += ` AND (specialty = $${params.length} OR $${params.length} = ANY(tags))`;
      }
      if (q) {
        params.push(`%${q}%`);
        where += ` AND (LOWER(title_en) LIKE $${params.length} OR LOWER(title_ar) LIKE $${params.length} OR LOWER(summary_en) LIKE $${params.length} OR LOWER(summary_ar) LIKE $${params.length} OR LOWER(journal) LIKE $${params.length})`;
      }

      const { rows: items } = await posDb.query(
        `SELECT id, pmid, doi, specialty, tags, title_en, title_ar, summary_en, summary_ar, clinical_application_ar, evidence_level, authors, journal, pub_year, pub_date, is_open_access, source_url, created_at
         FROM dental_research
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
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

  // Single Research Paper + Related DenTrust Products
  app.get([`${BASE}/api/research/:id`, '/api/research/:id'], webCors, async (req, res) => {
    try {
      await ensureResearchTable(posDb);
      const id = parseInt(req.params.id, 10);
      if (!id) return res.status(400).json({ error: 'معرّف غير صالح' });
      const { rows: [paper] } = await posDb.query('SELECT * FROM dental_research WHERE id = $1', [id]);
      if (!paper) return res.status(404).json({ error: 'البحث غير موجود' });

      const relatedProducts = await findRelatedProducts(dentrustDb, posDb, {
        keywords: paper.product_keywords || [],
        specialty: paper.specialty,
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
      const count = parseInt(req.body?.count || req.query.count || '4', 10);
      const result = await runDailyResearchSync(posDb, { count, geminiApiKey });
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
