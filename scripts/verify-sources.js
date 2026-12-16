// Source verification for Noor content cards.
//
// Checks each card against authoritative data instead of trusting the model:
//   - Quran: Arabic text (Tanzil "simple-clean") and Sahih International
//     translation from api.alquran.cloud
//   - Hadith: Arabic + English text and gradings for the six major
//     collections from the open fawazahmed0/hadith-api dataset (sunnah.com
//     numbering; Sahih Muslim uses the 'Abd al-Baqi number)
//
// Deterministic checks (verifyBatch): the citation is in a checkable source,
// the ayah/hadith exists, hadith outside Bukhari/Muslim is graded Sahih/Hasan,
// the card's Arabic matches the source, and the source isn't already used.
// The returned evidence (real source text) is what the model fact-check in
// generate-cards.js compares the card against.
//
// Run directly to audit every card already in src/data/content.js:
//   node scripts/verify-sources.js
//
// Fails closed: if a data source can't be reached, it throws rather than
// letting unverified cards through.

'use strict';

const fs = require('fs');
const path = require('path');

const QURAN_API = 'https://api.alquran.cloud/v1';
const HADITH_MIRRORS = [
  'https://cdn.jsdelivr.net/gh/fawazahmed0/hadith-api@1/editions',
  'https://raw.githubusercontent.com/fawazahmed0/hadith-api/1/editions',
];

// Collections we can verify. `pattern` matches the citation text.
const HADITH_COLLECTIONS = [
  { key: 'bukhari', name: 'Sahih al-Bukhari', pattern: /bukh[aā]r[iī]/i, graded: false },
  { key: 'muslim', name: 'Sahih Muslim', pattern: /sa[hḥ][iī][hḥ]\s+muslim/i, graded: false },
  { key: 'abudawud', name: 'Sunan Abu Dawud', pattern: /ab[iuū]\s*d[aā]w[uū]d|abu\s*dawood/i, graded: true },
  { key: 'tirmidhi', name: "Jami' at-Tirmidhi", pattern: /tirmidh[iī]/i, graded: true },
  { key: 'nasai', name: "Sunan an-Nasa'i", pattern: /nas[aā]['ʾ’]?[iī]/i, graded: true },
  { key: 'ibnmajah', name: 'Sunan Ibn Majah', pattern: /ibn\s*m[aā]jah/i, graded: true },
];

const MAX_AYAHS_PER_REF = 120; // whole-surah stories (e.g. Yusuf, 111 ayat)
const FETCH_ATTEMPTS = 5;
const QURAN_ARABIC_MIN_MATCH = 0.9;
const HADITH_ARABIC_MIN_MATCH = 0.8;
const ACCEPTED_GRADE = /sa[hḥ][iī][hḥ]|[hḥ]asan/i;
const REJECTED_GRADE = /da['ʿ’]?[iī]f|mawd[uū]|munkar|sh[aā]dh|fabricat|weak|matruk/i;

// ── Citation parsing ──────────────────────────────────────────────────────

// Works whose names contain a supported collection's name but which we
// cannot check (e.g. al-Bukhari's Al-Adab al-Mufrad is not Sahih al-Bukhari),
// and wording that says the text is not the source's own.
const UNSUPPORTED_WORKS = /adab\s*al[-\s]?mufrad|musnad|mustadrak|bayhaq|tabaran|muwatta|derived from|based on|adapted/i;

/** Parse a card's `source` into checkable references. */
function parseSource(source) {
  const text = String(source || '');
  if (UNSUPPORTED_WORKS.test(text)) return [];

  // Use the collection named first; its number is the first "#n" after it.
  const named = HADITH_COLLECTIONS.map((c) => ({ c, at: text.search(c.pattern) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (named) {
    const rest = text.slice(named.at);
    const m = rest.match(/#\s*(\d+)/) || rest.match(/^[^•\d]*•\s*(\d+)\b/);
    return m ? [{ type: 'hadith', collection: named.c.key, number: Number(m[1]) }] : [];
  }

  if (/s[uū]rah|qur['ʾ’]?[aā]n/i.test(text)) {
    const refs = [];
    for (const m of text.matchAll(/(\d{1,3})\s*:\s*(\d{1,3})(?:\s*[–—-]\s*(\d{1,3}))?/g)) {
      const surah = Number(m[1]);
      const from = Number(m[2]);
      const to = m[3] ? Number(m[3]) : from;
      refs.push({ type: 'quran', surah, from, to });
    }
    return refs;
  }

  return [];
}

/** A stable key for "the same text" so a source isn't used twice. */
function sourceKey(ref) {
  return ref.type === 'hadith' ? `${ref.collection}:${ref.number}` : `quran:${ref.surah}:${ref.from}`;
}

function sourceLink(ref) {
  return ref.type === 'hadith'
    ? `https://sunnah.com/${ref.collection}:${ref.number}`
    : `https://quran.com/${ref.surah}/${ref.from}${ref.to !== ref.from ? `-${ref.to}` : ''}`;
}

// ── Text comparison ───────────────────────────────────────────────────────

function normalizeArabic(text) {
  return String(text || '')
    .replace(/\u0670/g, 'ا') // dagger alif is a written alif in standard spelling
    .replace(/[\u0610-\u061A\u064B-\u065F\u06D6-\u06ED\u0640]/g, '') // tashkeel, Quranic marks, tatweel
    .replace(/[ٱأإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^ء-ي\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Spelling-insensitive form of a word: drops a leading conjunction (و/ف),
// treats a final ه/ت alike (Quranic rasm writes نعمة as نعمت) and ignores alif
// written or omitted (السموات / السماوات).
function looseWord(word) {
  return word.replace(/^[وف](?=..)/, '').replace(/[هت]$/, 'ه').replace(/ا/g, '');
}

/** Share of the card's Arabic words that appear in the source text (0–1). */
function arabicMatch(cardArabic, sourceArabic) {
  const cardWords = normalizeArabic(cardArabic).split(' ').filter(Boolean);
  if (cardWords.length === 0) return 0;
  const words = normalizeArabic(sourceArabic).split(' ');
  const exact = new Set(words);
  const loose = new Set(words.map(looseWord));
  const joined = new Set(words.slice(1).map((w, i) => words[i] + w)); // "ها هنا" / "هاهنا"
  const found = (w) => exact.has(w) || loose.has(looseWord(w)) || joined.has(w);
  return cardWords.filter(found).length / cardWords.length;
}

/** A dataset entry's number in sunnah.com numbering. */
function hadithNumber(collection, entry) {
  return collection === 'muslim' ? Math.floor(Number(entry.arabicnumber)) : Number(entry.hadithnumber);
}

// ── Data sources (cached per run) ─────────────────────────────────────────

function createSources(fetchImpl = globalThis.fetch, { retryDelayMs = 2000 } = {}) {
  const surahCache = new Map();
  const editionCache = new Map();

  // Retries rate limits and server errors with backoff; other errors are final.
  async function getJson(url) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetchImpl(url);
      if (res.ok) return res.json();
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= FETCH_ATTEMPTS) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        throw err;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs * 2 ** (attempt - 1)));
    }
  }

  async function surah(number) {
    if (!surahCache.has(number)) {
      surahCache.set(
        number,
        getJson(`${QURAN_API}/surah/${number}/editions/quran-simple-clean,en.sahih`).then((body) => {
          const [ar, en] = body.data;
          return ar.ayahs.map((a, i) => ({ ayah: a.numberInSurah, arabic: a.text, english: en.ayahs[i].text }));
        })
      );
    }
    return surahCache.get(number);
  }

  async function edition(name) {
    if (!editionCache.has(name)) {
      editionCache.set(
        name,
        (async () => {
          let lastErr;
          for (const base of HADITH_MIRRORS) {
            try {
              return await getJson(`${base}/${name}.min.json`);
            } catch (err) {
              lastErr = err;
            }
          }
          throw new Error(`Could not load hadith edition ${name}: ${lastErr.message}`);
        })()
      );
    }
    return editionCache.get(name);
  }

  /** The whole Quran: fully vowelled Arabic and the Sahih International translation. */
  async function quran() {
    const [arabic, english] = await Promise.all(
      ['quran-simple', 'en.sahih'].map(async (name) => (await getJson(`${QURAN_API}/quran/${name}`)).data.surahs)
    );
    return { arabic, english };
  }

  /** All entries for a hadith number, using sunnah.com numbering. */
  async function hadith(collection, number) {
    const [eng, ara] = await Promise.all([edition(`eng-${collection}`), edition(`ara-${collection}`)]);
    const matches = (ed) => ed.hadiths.filter((h) => hadithNumber(collection, h) === number);
    return { english: matches(eng), arabic: matches(ara) };
  }

  return { surah, hadith, edition, quran };
}

// ── Grading ───────────────────────────────────────────────────────────────

/** Decide whether a hadith's gradings are acceptable. */
function assessGrades(grades) {
  const list = Array.isArray(grades) ? grades : [];
  const summary = list.map((g) => `${g.name}: ${g.grade}`).join('; ');
  const ok = (g) => ACCEPTED_GRADE.test(g.grade) && !REJECTED_GRADE.test(g.grade);

  const albani = list.find((g) => /alb[aā]n[iī]/i.test(g.name));
  if (albani) {
    return { accepted: ok(albani), summary, basis: `al-Albani: ${albani.grade}` };
  }
  if (list.length === 0) {
    return { accepted: false, summary: '', basis: 'no grading available' };
  }
  const good = list.filter(ok).length;
  return { accepted: good > list.length / 2, summary, basis: `${good}/${list.length} graders Sahih/Hasan` };
}

// ── Verification ──────────────────────────────────────────────────────────

/**
 * Verify one card. Returns { ok, reason } or { ok, refs, evidence, links, grade }.
 * `evidence` is the real source text, for the model fact-check.
 */
async function verifyCard(card, sources) {
  const refs = parseSource(card.source);
  if (refs.length === 0) {
    return {
      ok: false,
      reason: `source "${card.source}" is not a Quran reference or a numbered hadith from a supported collection`,
    };
  }

  const evidence = [];
  const links = refs.map(sourceLink);
  let grade = null;
  let sourceArabic = '';

  for (const ref of refs) {
    if (ref.type === 'quran') {
      if (ref.to < ref.from || ref.to - ref.from >= MAX_AYAHS_PER_REF) {
        return { ok: false, reason: `ayah range ${ref.surah}:${ref.from}-${ref.to} is invalid or too long` };
      }
      let ayahs;
      try {
        ayahs = await sources.surah(ref.surah);
      } catch (err) {
        if (err.status === 404 || err.status === 400) return { ok: false, reason: `Surah ${ref.surah} does not exist` };
        throw err;
      }
      const picked = ayahs.filter((a) => a.ayah >= ref.from && a.ayah <= ref.to);
      if (picked.length !== ref.to - ref.from + 1) {
        return { ok: false, reason: `ayah ${ref.surah}:${ref.from}-${ref.to} does not exist` };
      }
      for (const a of picked) {
        evidence.push(`Quran ${ref.surah}:${a.ayah} (Sahih International): ${a.english}`);
        sourceArabic += ` ${a.arabic}`;
      }
    } else {
      const found = await sources.hadith(ref.collection, ref.number);
      if (found.english.length === 0) {
        return { ok: false, reason: `${ref.collection} #${ref.number} does not exist` };
      }
      const collection = HADITH_COLLECTIONS.find((c) => c.key === ref.collection);
      if (collection.graded) {
        const assessed = assessGrades(found.english[0].grades);
        grade = assessed.summary || assessed.basis;
        if (!assessed.accepted) {
          return { ok: false, reason: `${collection.name} #${ref.number} is not graded Sahih/Hasan (${assessed.basis})` };
        }
      } else {
        grade = `${collection.name} (Sahih)`;
      }
      for (const h of found.english) {
        evidence.push(`${collection.name} #${ref.number}: ${h.text}`);
      }
      sourceArabic += ` ${found.arabic.map((h) => h.text).join(' ')}`;
    }
  }

  if (card.arabic) {
    const isQuran = refs.every((r) => r.type === 'quran');
    const min = isQuran ? QURAN_ARABIC_MIN_MATCH : HADITH_ARABIC_MIN_MATCH;
    const score = arabicMatch(card.arabic, sourceArabic);
    if (score < min) {
      return {
        ok: false,
        reason: `Arabic text does not match the cited source (${Math.round(score * 100)}% of words found, need ${min * 100}%)`,
      };
    }
  }

  return { ok: true, refs, evidence: evidence.join('\n'), links, grade };
}

/** Source keys already used by existing content (no network). */
function existingSourceKeys(contentSource) {
  const keys = new Set();
  for (const m of String(contentSource).matchAll(/source:\s*"((?:[^"\\]|\\.)*)"/g)) {
    for (const ref of parseSource(m[1])) keys.add(sourceKey(ref));
  }
  return keys;
}

/**
 * Verify a batch. Rejects cards that fail checks or reuse a source already in
 * the app (`usedKeys`) or earlier in the batch.
 * @returns {{ verified: {card, evidence, links, grade}[], rejected: {card, reason}[] }}
 */
async function verifyBatch(
  cards,
  { usedKeys = new Set(), fetchImpl, retryDelayMs, sources = createSources(fetchImpl, { retryDelayMs }) } = {}
) {
  const seen = new Set(usedKeys);
  const verified = [];
  const rejected = [];

  for (const card of cards) {
    const result = await verifyCard(card, sources);
    if (!result.ok) {
      rejected.push({ card, reason: result.reason });
      continue;
    }
    const keys = result.refs.map(sourceKey);
    const dup = keys.find((k) => seen.has(k));
    if (dup) {
      rejected.push({ card, reason: `source ${dup} is already used by another card` });
      continue;
    }
    keys.forEach((k) => seen.add(k));
    verified.push({ card, evidence: result.evidence, links: result.links, grade: result.grade });
  }

  return { verified, rejected };
}

module.exports = {
  HADITH_COLLECTIONS,
  hadithNumber,
  parseSource,
  sourceKey,
  sourceLink,
  normalizeArabic,
  arabicMatch,
  assessGrades,
  createSources,
  verifyCard,
  verifyBatch,
  existingSourceKeys,
};

// ── CLI: audit existing content ───────────────────────────────────────────

async function auditExistingContent() {
  const contentPath = path.join(__dirname, '..', 'src', 'data', 'content.js');
  const source = fs.readFileSync(contentPath, 'utf8');
  const start = source.indexOf('[', source.indexOf('export const content'));
  const end = source.lastIndexOf('];');
  // content.js is plain data; evaluate the array literal without importing the module.
  const cards = new Function(`return ${source.slice(start, end + 1)}`)();

  const sources = createSources();
  const problems = [];
  const keyOwners = new Map();
  for (const card of cards) {
    const result = await verifyCard(card, sources);
    if (!result.ok) {
      problems.push({ id: card.id, category: card.category, source: card.source, reason: result.reason });
      continue;
    }
    for (const key of result.refs.map(sourceKey)) {
      if (!keyOwners.has(key)) keyOwners.set(key, []);
      keyOwners.get(key).push(card.id);
    }
  }
  const duplicates = [...keyOwners].filter(([, ids]) => ids.length > 1);

  const unverifiable = problems.filter((p) => p.reason.includes('is not a Quran reference'));
  const failed = problems.filter((p) => !p.reason.includes('is not a Quran reference'));
  console.log(`Audited ${cards.length} cards.`);
  console.log(`\nFAILED a check (${failed.length}):`);
  for (const p of failed) console.log(`- [${p.category}] ${p.id} | ${p.source}\n    ${p.reason}`);
  console.log(`\nSOURCE NOT AUTOMATICALLY CHECKABLE (${unverifiable.length}):`);
  for (const p of unverifiable) console.log(`- [${p.category}] ${p.id} | ${p.source}`);
  console.log(`\nSAME SOURCE USED BY SEVERAL CARDS (${duplicates.length}):`);
  for (const [key, ids] of duplicates) console.log(`- ${key}: ${ids.join(', ')}`);
}

if (require.main === module) {
  auditExistingContent().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
