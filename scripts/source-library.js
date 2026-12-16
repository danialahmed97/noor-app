// Finds usable sources for new cards before anything is written.
//
// Loads the Quran and the six major hadith collections (the same data
// verify-sources.js checks against) and offers only sources that can become a
// card: authentically graded, not already used in the app, not another copy of
// a used hadith, and of a kind and length that suits the card category.
// Everything here is plain code; no model calls.

'use strict';

const { HADITH_COLLECTIONS, hadithNumber, normalizeArabic, assessGrades } = require('./verify-sources');

// Candidates shown to the model per card needed, with a floor so that small
// requests still offer a real choice.
const CANDIDATES_PER_CARD = 4;
const MIN_CANDIDATES = 12;
const SNIPPET_CHARS = 260;

// English length limits (characters) for a source in each category.
const LENGTH = {
  Ayah: [40, 600],
  Dua: [30, 1200],
  Hadith: [60, 700],
  Story: [400, 3500],
};
const CONTEXT_AYAHS = 5; // verses either side of a single ayah, for who is speaking etc.

// Share of 3-word sequences in common above which two hadith are the same report.
const SAME_HADITH = 0.5;
// Share of an existing card's Arabic found in a source above which it is a repeat.
const SAME_ARABIC = 0.8;

const QURAN_DUA = /\b(?:Our|My) Lord,/;
// A supplication being said or taught, not just mentioned in a story.
const HADITH_DUA =
  /(?:\bsa(?:y|ys|id|ying)\b|supplicat\w*|invo[ck]\w*|recite\w*|pray\w*|words|refuge)[^.]{0,60}["'“‘:(\[]\s*(?:(?:O|Our|My) (?:Allah|Lord)\b|Allahumma|Rabb)/i;
const DUA_BOOK = /invo[ck]|supplicat|remembrance|refuge/i;
const HADITH_DUA_ARABIC = /اللهم|ربنا|(?:^|\s)رب\s/;
// Entries that only refer to another narration, with no text of their own.
const CROSS_REFERENCE = /\b(?:same|similar|like this|this) (?:hadith|tradition|narration|report)|chain of (?:narrators|transmitters|transmission)/i;

const SURAH_NAMES = (
  'Al-Fatihah|Al-Baqarah|Aal-Imran|An-Nisa|Al-Ma\'idah|Al-An\'am|Al-A\'raf|Al-Anfal|At-Tawbah|Yunus|Hud|Yusuf|' +
  'Ar-Ra\'d|Ibrahim|Al-Hijr|An-Nahl|Al-Isra|Al-Kahf|Maryam|Ta-Ha|Al-Anbiya|Al-Hajj|Al-Mu\'minun|An-Nur|Al-Furqan|' +
  'Ash-Shu\'ara|An-Naml|Al-Qasas|Al-Ankabut|Ar-Rum|Luqman|As-Sajdah|Al-Ahzab|Saba|Fatir|Ya-Sin|As-Saffat|Sad|' +
  'Az-Zumar|Ghafir|Fussilat|Ash-Shura|Az-Zukhruf|Ad-Dukhan|Al-Jathiyah|Al-Ahqaf|Muhammad|Al-Fath|Al-Hujurat|Qaf|' +
  'Adh-Dhariyat|At-Tur|An-Najm|Al-Qamar|Ar-Rahman|Al-Waqi\'ah|Al-Hadid|Al-Mujadila|Al-Hashr|Al-Mumtahanah|As-Saff|' +
  'Al-Jumu\'ah|Al-Munafiqun|At-Taghabun|At-Talaq|At-Tahrim|Al-Mulk|Al-Qalam|Al-Haqqah|Al-Ma\'arij|Nuh|Al-Jinn|' +
  'Al-Muzzammil|Al-Muddaththir|Al-Qiyamah|Al-Insan|Al-Mursalat|An-Naba|An-Nazi\'at|Abasa|At-Takwir|Al-Infitar|' +
  'Al-Mutaffifin|Al-Inshiqaq|Al-Buruj|At-Tariq|Al-A\'la|Al-Ghashiyah|Al-Fajr|Al-Balad|Ash-Shams|Al-Layl|Ad-Duha|' +
  'Ash-Sharh|At-Tin|Al-Alaq|Al-Qadr|Al-Bayyinah|Az-Zalzalah|Al-Adiyat|Al-Qari\'ah|At-Takathur|Al-Asr|Al-Humazah|' +
  'Al-Fil|Quraysh|Al-Ma\'un|Al-Kawthar|Al-Kafirun|An-Nasr|Al-Masad|Al-Ikhlas|Al-Falaq|An-Nas'
).split('|');

// ── Building the library ──────────────────────────────────────────────────

const fits = (category, text) => text.length >= LENGTH[category][0] && text.length <= LENGTH[category][1];

function quranItems({ arabic, english }) {
  const items = [];
  const basmala = normalizeArabic(arabic[0].ayahs[0].text);

  arabic.forEach((surah, s) => {
    const name = SURAH_NAMES[s];
    const ayahs = surah.ayahs.map((a, i) => {
      let text = a.text;
      // The data prefixes the basmala to the first ayah of each surah.
      if (i === 0 && s !== 0 && normalizeArabic(text).startsWith(`${basmala} `)) {
        text = text.split(/\s+/).slice(4).join(' ');
      }
      return { n: a.numberInSurah, ruku: a.ruku, arabic: text, english: english[s].ayahs[i].text };
    });
    const line = (a) => `${surah.number}:${a.n} ${a.english}`;

    ayahs.forEach((a, i) => {
      const categories = [];
      if (QURAN_DUA.test(a.english)) categories.push('Dua');
      if (fits('Ayah', a.english)) categories.push('Ayah');
      if (categories.length === 0) return;
      items.push({
        key: `quran:${surah.number}:${a.n}`,
        kind: 'quran',
        categories,
        slug: `${surah.number}_${a.n}`,
        source: `Surah ${name} • ${surah.number}:${a.n}`,
        english: a.english,
        arabic: a.arabic,
        context: ayahs
          .slice(Math.max(0, i - CONTEXT_AYAHS), i + CONTEXT_AYAHS + 1)
          .filter((x) => x !== a)
          .map(line)
          .join('\n'),
      });
    });

    // Rukus are the traditional thematic sections, so they make whole passages.
    for (const ruku of new Set(ayahs.map((a) => a.ruku))) {
      const passage = ayahs.filter((a) => a.ruku === ruku);
      const text = passage.map(line).join('\n');
      if (passage.length < 2 || !fits('Story', text)) continue;
      const [from, to] = [passage[0].n, passage[passage.length - 1].n];
      items.push({
        key: `quran:${surah.number}:${from}`,
        covers: passage.map((a) => `quran:${surah.number}:${a.n}`),
        kind: 'quran',
        categories: ['Story'],
        slug: `${surah.number}_${from}_${to}`,
        source: `Surah ${name} • ${surah.number}:${from}–${to}`,
        english: text,
        arabic: passage.map((a) => a.arabic).join(' '),
        context: '',
      });
    }
  });
  return items;
}

function hadithItems(collection, { english, arabic }) {
  const byNumber = new Map();
  for (const h of english.hadiths) {
    const number = hadithNumber(collection.key, h);
    if (!Number.isInteger(number) || number < 1 || !h.text) continue;
    if (!byNumber.has(number)) {
      byNumber.set(number, { number, english: [], arabic: [], grades: h.grades, book: h.reference && h.reference.book });
    }
    byNumber.get(number).english.push(h.text);
  }
  for (const h of arabic.hadiths) {
    const entry = byNumber.get(hadithNumber(collection.key, h));
    if (entry && h.text) entry.arabic.push(h.text);
  }

  const items = [];
  for (const entry of byNumber.values()) {
    if (entry.arabic.length === 0) continue;
    if (collection.graded && !assessGrades(entry.grades).accepted) continue;
    const text = entry.english.join('\n');
    const arabicText = entry.arabic.join('\n');
    if (text.length < 300 && CROSS_REFERENCE.test(text)) continue;

    const categories = [];
    if (fits('Story', text)) categories.push('Story');
    if (fits('Hadith', text)) categories.push('Hadith');
    const book = String((english.metadata.sections || {})[entry.book] || '').trim();
    const teachesDua = HADITH_DUA.test(text) || (DUA_BOOK.test(book) && /O Allah|Allahumma/i.test(text));
    if (fits('Dua', text) && teachesDua && HADITH_DUA_ARABIC.test(normalizeArabic(arabicText))) {
      categories.push('Dua');
    }
    if (categories.length === 0) continue;

    items.push({
      key: `${collection.key}:${entry.number}`,
      kind: 'hadith',
      categories,
      slug: `${collection.key}_${entry.number}`,
      source: [collection.name, book, `#${entry.number}`].filter(Boolean).join(' • '),
      english: text,
      arabic: arabicText,
      context: '',
    });
  }
  return items;
}

/** Load every source. `sources` comes from createSources() in verify-sources.js. */
async function loadLibrary(sources) {
  const [quran, ...editions] = await Promise.all([
    sources.quran(),
    ...HADITH_COLLECTIONS.map(async (c) => ({
      english: await sources.edition(`eng-${c.key}`),
      arabic: await sources.edition(`ara-${c.key}`),
    })),
  ]);
  return [...quranItems(quran), ...HADITH_COLLECTIONS.flatMap((c, i) => hadithItems(c, editions[i]))];
}

// ── Recognising the same hadith in another collection ─────────────────────

// 3-word sequences of the report itself. The chain of narrators is cut off,
// since unrelated hadith often share one.
function fingerprint(arabic) {
  const sequences = new Set();
  const add = (words) => {
    for (let i = 0; i + 3 <= words.length; i++) sequences.add(words.slice(i, i + 3).join(' '));
  };
  for (const narration of arabic.split('\n')) {
    // At-Tirmidhi's own comments follow "قال أبو عيسى"; they aren't part of the report.
    const text = normalizeArabic(narration).split('قال ابو عيسي')[0].trim();
    const at = text.indexOf('صلي الله عليه وسلم');
    const afterChain = at < 0 ? text : text.slice(at + 18).trim();
    const report = (afterChain.split(' ').length >= 4 ? afterChain : text)
      .replace(/صلي الله عليه وسلم|رضي الله عن\S+|رسول الله|النبي|(?<=^|\s)قال(?=\s|$)/g, ' ');
    add(looseWords(report));
  }
  return sequences;
}

const looseWords = (text) =>
  text
    .split(' ')
    .filter(Boolean)
    .map((w) => w.replace(/^[وف](?=..)/, ''));

/** Whether a source contains (nearly all of) the Arabic shown on an existing card. */
function containsArabic(sourceWords, cardArabic) {
  const words = looseWords(normalizeArabic(cardArabic));
  if (words.length < 4) return false; // too short to be distinctive
  let found = 0;
  for (let i = 0; i + 3 <= words.length; i++) {
    if (sourceWords.includes(` ${words.slice(i, i + 3).join(' ')} `)) found++;
  }
  return found / (words.length - 2) >= SAME_ARABIC;
}

function similarity(a, b) {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  if (small.size === 0) return 0;
  let shared = 0;
  for (const x of small) if (large.has(x)) shared++;
  return shared / small.size;
}

// ── Searching ─────────────────────────────────────────────────────────────

function keywordPatterns(keywords, items) {
  return [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter((k) => k.length > 2))]
    .map((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'))
    .map((pattern) => {
      const matches = items.filter((i) => pattern.test(i.english)).length;
      return { pattern, weight: matches ? Math.log(1 + items.length / matches) : 0 };
    })
    .filter((k) => k.weight > 0);
}

function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const interleave = (a, b) =>
  Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat().filter(Boolean);

/**
 * Candidate sources for each category in `mix`, best match first.
 * @param {object[]} library
 * @param {{ keywords: string[], mix: object, usedKeys: Set<string>, usedArabic?: string[] }} opts
 *   usedArabic: the Arabic text of existing cards
 * @returns {{ ref: string, category: string, item: object, snippet: string }[]}
 */
function findCandidates(library, { keywords, mix, usedKeys, usedArabic = [] }) {
  const patterns = keywordPatterns(keywords, library);
  const taken = new Set(usedKeys);
  const fingerprints = library
    .filter((i) => i.kind === 'hadith' && usedKeys.has(i.key))
    .map((i) => fingerprint(i.arabic));

  const score = (item) => {
    const text = `${item.source} ${item.english}`; // the book title says a lot about the topic
    const hits = patterns.reduce((sum, k) => sum + (k.pattern.test(text) ? k.weight : 0), 0);
    return hits / (1 + item.english.length / 2000); // long texts match more by chance
  };

  const candidates = [];
  // Smallest pools first, so that Stories don't take the few suitable duas.
  for (const category of ['Dua', 'Ayah', 'Hadith', 'Story']) {
    if (!mix[category]) continue;
    const limit = Math.max(MIN_CANDIDATES, mix[category] * CANDIDATES_PER_CARD);
    const scored = library
      .filter((i) => i.categories.includes(category))
      .map((item) => ({ item, score: score(item) }));
    const ranked = (kind) =>
      scored
        .filter((x) => x.item.kind === kind && x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);
    const ordered = interleave(ranked('quran'), ranked('hadith'));
    if (category === 'Dua') {
      // Few duas match any one theme, but a good dua suits every week.
      const rest = shuffled(scored.map((x) => x.item));
      ordered.splice(Math.ceil(limit / 2), Infinity, ...rest);
    }

    let count = 0;
    for (const item of ordered) {
      if (count >= limit) break;
      if ((item.covers || [item.key]).some((k) => taken.has(k))) continue;
      if (category !== 'Story') {
        const words = ` ${looseWords(normalizeArabic(item.arabic)).join(' ')} `;
        if (usedArabic.some((a) => containsArabic(words, a))) continue;
      }
      if (item.kind === 'hadith') {
        const print = fingerprint(item.arabic);
        if (fingerprints.some((f) => similarity(f, print) >= SAME_HADITH)) continue;
        fingerprints.push(print);
      }
      taken.add(item.key);
      count++;
      candidates.push({ ref: `${category[0]}${count}`, category, item, snippet: snippet(item, category, patterns) });
    }
  }
  return candidates;
}

// The part of a long text most likely to show what it is about.
function snippet(item, category, patterns) {
  const text = item.english.replace(/\s+/g, ' ');
  if (text.length <= SNIPPET_CHARS) return text;
  const focus =
    category === 'Dua'
      ? text.search(item.kind === 'quran' ? QURAN_DUA : HADITH_DUA)
      : Math.min(...patterns.map((k) => text.search(k.pattern)).filter((i) => i >= 0), text.length);
  const start = focus === text.length ? 0 : Math.max(0, Math.min(focus - 60, text.length - SNIPPET_CHARS));
  return `${start > 0 ? '…' : ''}${text.slice(start, start + SNIPPET_CHARS)}…`;
}

// ── Arabic excerpts ───────────────────────────────────────────────────────

/**
 * Find the model's Arabic excerpt in the source and return the source's own
 * spelling of it, or null if it isn't one continuous part of the source.
 */
function exactExcerpt(excerpt, sourceArabic) {
  const wanted = normalizeArabic(excerpt).split(' ').filter(Boolean);
  if (wanted.length === 0) return null;
  const tokens = sourceArabic
    .replace(/[‎‏"“”«»]/g, ' ')
    .split(/\s+/)
    .map((text) => ({ text, word: normalizeArabic(text).replace(/ /g, '') }));
  const words = tokens.flatMap((t, at) => (t.word ? [{ word: t.word, at }] : []));

  for (let i = 0; i + wanted.length <= words.length; i++) {
    if (wanted.every((w, j) => words[i + j].word === w)) {
      return tokens
        .slice(words[i].at, words[i + wanted.length - 1].at + 1)
        .map((t) => t.text)
        .filter((t) => t !== 'ـ')
        .join(' ')
        .replace(/ ([،؛.:؟])/g, '$1')
        .replace(/[\s،؛.:ـ]+$/, '');
    }
  }
  return null;
}

module.exports = { loadLibrary, quranItems, hadithItems, findCandidates, fingerprint, similarity, exactExcerpt, containsArabic };
