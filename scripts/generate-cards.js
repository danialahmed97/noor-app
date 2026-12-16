// Weekly content generation for Noor.
//
// 1. Refill: adds verified cards to the stock in state/card-stock.json (see
//    card-stock.js). Sources come first, so cards are only written from text we
//    hold and can check:
//      pick a theme → code finds unused, authentic sources → the model picks
//      from short extracts → it writes cards from the full text → checks →
//      one rewrite for cards that fail
// 2. Publish: moves one week's cards from the stock into src/data/content.js.
//    This still happens when the refill fails.
//
// Prints a PR description to stdout. No external dependencies — relies on
// Node 20+'s built-in fetch.

'use strict';

const fs = require('fs');
const path = require('path');
const { validateBatch } = require('./validate-schema');
const { createSources, verifyBatch, existingSourceKeys, normalizeArabic } = require('./verify-sources');
const { loadLibrary, findCandidates, exactExcerpt } = require('./source-library');
const {
  TARGET_MIX,
  CARDS_PER_WEEK,
  STOCK_WEEKS,
  countByCategory,
  loadStock,
  saveStock,
  refill,
  selectForWeek,
  mainTheme,
} = require('./card-stock');

const ROOT_DIR = path.join(__dirname, '..');
const CONTENT_PATH = path.join(ROOT_DIR, 'src', 'data', 'content.js');
const STATE_PATH = path.join(ROOT_DIR, 'state', 'topics.json');
const STATE_DIR = path.join(ROOT_DIR, 'state');
const STOCK_PATH = path.join(ROOT_DIR, 'state', 'card-stock.json');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MODEL = 'claude-sonnet-5-5';
const WRITE_MAX_TOKENS = 24000;
const THEME_MAX_TOKENS = 2048;
const SHORTLIST_MAX_TOKENS = 2048;

const FACT_CHECK_MAX_TOKENS = 16000;
const THEME_HISTORY_LIMIT = 20;
// Repeating a theme too soon mostly yields sources the app already uses.
const RECENT_THEMES_TO_AVOID = 12;
const JSON_ATTEMPTS = 2;
const API_ATTEMPTS = 3;
const API_RETRY_DELAY_MS = 5000;

// JSON schemas for structured outputs (output_config.format). The API
// constrains the model's output to these schemas, so responses always parse.
const NULLABLE_STRING = { anyOf: [{ type: 'string' }, { type: 'null' }] };

const THEME_SCHEMA = {
  type: 'object',
  properties: {
    theme: { type: 'string' },
    reasoning: { type: 'string' },
    keywords: { type: 'array', items: { type: 'string' } },
  },
  required: ['theme', 'reasoning', 'keywords'],
  additionalProperties: false,
};

const CATEGORIES = Object.keys(TARGET_MIX);

const SHORTLIST_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(CATEGORIES.map((c) => [c, { type: 'array', items: { type: 'string' } }])),
  required: CATEGORIES,
  additionalProperties: false,
};

// Only what the model has to write. The id, category and citation come from the
// chosen source, so they can't be wrong.
const CARDS_SCHEMA = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          arabic: NULLABLE_STRING,
          transliteration: NULLABLE_STRING,
          translation: { type: 'string' },
          explanation: { type: 'string' },
          tag: { type: 'string' },
        },
        required: ['ref', 'arabic', 'transliteration', 'translation', 'explanation', 'tag'],
        additionalProperties: false,
      },
    },
  },
  required: ['cards'],
  additionalProperties: false,
};

const FIELD_ORDER = [
  'id',
  'category',
  'arabic',
  'transliteration',
  'translation',
  'explanation',
  'source',
  'sourceType',
  'tag',
];

// Style references copied verbatim from src/data/content.js so the model
// matches existing tone, length, and formatting.
const EXAMPLE_CARDS = [
  {
    id: 'ayah_2_286',
    category: 'Ayah',
    arabic: 'لَا يُكَلِّفُ اللَّهُ نَفْسًا إِلَّا وُسْعَهَا',
    transliteration: 'Lā yukallifullāhu nafsan illā wusʿahā',
    translation: '"Allah does not burden a soul beyond what it can bear."',
    explanation:
      "When life feels overwhelming, remember — Allah knows your limits better than you do. Every trial you face is within your capacity to handle. You were not given this difficulty by accident; you were chosen for it because you are strong enough.",
    source: 'Surah Al-Baqarah • 2:286',
    sourceType: 'Quran',
    tag: 'Tawakkul',
  },
  {
    id: 'dua_anxiety_1',
    category: 'Dua',
    arabic: 'رَبِّ اشْرَحْ لِي صَدْرِي وَيَسِّرْ لِي أَمْرِي',
    transliteration: 'Rabbi-shrah lī ṣadrī wa yassir lī amrī',
    translation: '"My Lord, expand for me my chest and ease for me my task."',
    explanation:
      "The du'a of Prophet Musa (AS) before speaking to Pharaoh. Recite this when facing anxiety, a difficult conversation, public speaking, or any overwhelming situation. Ask Allah to open your heart and smooth your path — He answered Musa, He will answer you.",
    source: 'Surah Ta-Ha • 20:25–26',
    sourceType: 'Dua',
    tag: 'Anxiety',
  },
  {
    id: 'story_woman_cat',
    category: 'Story',
    arabic: null,
    transliteration: null,
    translation: 'The Woman and the Cat — Cruelty Has Consequences',
    explanation:
      "A woman entered Hellfire because of a cat she locked up — neither feeding it nor freeing it to eat. Islam teaches that mercy toward all living beings is worship. Cruelty to animals is not a minor matter in Allah's sight — every creature matters.",
    source: 'Sahih al-Bukhari • Book of Beginning of Creation • #3318',
    sourceType: 'Story',
    tag: 'Mercy',
  },
];

// Token usage per kind of call, reported in the PR.
const usage = {};

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const { source, existingIds, categoryCounts } = readExistingContent();
  const state = loadState();
  const themeHistory = Array.isArray(state.themeHistory) ? state.themeHistory : [];
  const overrideTheme = (typeof state.overrideTheme === 'string' && state.overrideTheme.trim()) || null;
  const usedKeys = existingSourceKeys(source);
  const stock = loadStock(STOCK_PATH, { usedKeys, existingIds });
  // What the app already shows, so that new cards don't repeat it.
  const shown = {
    arabic: [...existingArabic(source), ...stock.map((e) => e.card.arabic).filter(Boolean)],
    stories: [...existingStories(source), ...storyHeadlines(stock)],
  };

  const { pool, rounds, error } = await refill({
    stock,
    overrideTheme,
    usedKeys,
    existingIds,
    pickTheme: (themesThisRun, fixedTheme) =>
      pickTheme(apiKey, { categoryCounts, themeHistory: [...themeHistory, ...themesThisRun], fixedTheme }),
    produce: createProducer(apiKey, shown),
  });
  console.error(`Token usage: ${JSON.stringify(usage)}`);

  const { selected, remaining } = selectForWeek(pool, overrideTheme);
  if (selected.length === 0) {
    throw new Error(`No verified cards to publish: the stock is empty and the refill added none. ${error || ''}`);
  }

  // Keep the override for next week if this run produced nothing for it.
  const overrideDone = selected.some((e) => e.theme === overrideTheme);
  const newState = {
    ...state,
    // The theme being published (announced by the push notification), which can
    // differ from the themes generated for stock in this run.
    lastTheme: overrideDone ? overrideTheme : mainTheme(selected),
    lastGeneratedAt: new Date().toISOString(),
    overrideTheme: overrideDone ? null : overrideTheme,
    themeHistory: [...themeHistory, ...rounds.map((r) => r.theme)].slice(-THEME_HISTORY_LIMIT),
    batchCount: (state.batchCount || 0) + 1,
  };

  fs.writeFileSync(CONTENT_PATH, appendCards(source, selected.map((e) => e.card)));
  saveStock(STOCK_PATH, remaining);
  saveState(newState);

  printPrSummary({ state: newState, selected, remaining, rounds, error });
}

// Returns the function that makes one round of cards. Rounds share the source
// data, and a source that failed twice isn't tried again in the same run.
function createProducer(apiKey, shown) {
  const sources = createSources();
  const failedKeys = new Set();
  let library;

  return async ({ theme, keywords, mix, usedKeys, existingIds }) => {
    library = library || (await loadLibrary(sources));

    const candidates = findCandidates(library, {
      keywords,
      mix,
      usedKeys: new Set([...usedKeys, ...failedKeys]),
      usedArabic: shown.arabic,
    });
    const chosen = await shortlist(apiKey, { theme, mix, candidates, toldStories: shown.stories });
    if (chosen.length === 0) return { accepted: [], rejected: [], generated: 0, rewritten: 0 };

    const check = (written) => checkCards(apiKey, { written, chosen, sources, usedKeys, existingIds });

    const first = await check(await writeCards(apiKey, { theme, chosen }));
    const accepted = first.accepted;
    let rejected = first.rejected;
    const rewritten = rejected.length;

    if (rewritten > 0) {
      for (const r of rejected) console.error(`Rewriting ${r.card.id}: ${r.reason}`);
      try {
        const second = await check(await writeCards(apiKey, { theme, chosen, corrections: rejected }));
        accepted.push(...second.accepted);
        rejected = second.rejected;
      } catch (err) {
        console.error(`Rewriting failed (${err.message}); keeping the cards that already passed.`);
      }
    }

    for (const r of rejected) {
      failedKeys.add(chosen.find((c) => c.ref === r.ref).item.key);
      console.error(`Dropped ${r.card.id}: ${r.reason}`);
    }
    shown.arabic.push(...accepted.map((a) => a.card.arabic).filter(Boolean));
    shown.stories.push(...storyHeadlines(accepted));
    return { accepted, rejected, generated: accepted.length + rejected.length, rewritten };
  };
}

// "Say" (singular or plural), which introduces a dua but isn't part of it.
const SAY = /^(?:[وف]?قل|[وف]?قولوا)\s/;

// Builds full cards from what the model wrote and runs every check on them.
// `written` is a Map of ref → written fields, or null for a missing card.
async function checkCards(apiKey, { written, chosen, sources, usedKeys, existingIds }) {
  const rejected = [];
  const built = [];

  for (const [ref, fields] of written) {
    const candidate = chosen.find((c) => c.ref === ref);
    const card = buildCard(candidate, fields, existingIds);
    const reject = (reason) => rejected.push({ ref, card, reason });
    if (!fields) {
      reject('no card was returned for this source');
      continue;
    }
    if (candidate.category !== 'Story') {
      // Publish the source's own spelling, never the model's copy of it.
      card.arabic = exactExcerpt(fields.arabic || '', candidate.item.arabic);
      if (!card.arabic) {
        reject('the Arabic is not one continuous, exact excerpt of the source Arabic');
        continue;
      }
      if (candidate.category === 'Dua' && SAY.test(normalizeArabic(card.arabic))) {
        reject('the dua starts with the instruction "Say"; begin with the words addressed to Allah');
        continue;
      }
    }
    const { errors } = validateBatch([card], existingIds);
    if (errors.length > 0) reject(errors.join('; '));
    else built.push({ ref, card });
  }

  const refOf = (card) => built.find((b) => b.card === card).ref;
  // Independent of how the source was found: citation, grading, Arabic, reuse.
  const { verified, rejected: badSource } = await verifyBatch(built.map((b) => b.card), { usedKeys, sources });
  const withEvidence = verified.map((v) => {
    const { item } = chosen.find((c) => c.ref === refOf(v.card));
    return { ...v, evidence: item.english, context: item.context };
  });
  const { supported, unsupported } = await factCheck(apiKey, withEvidence);

  rejected.push(...[...badSource, ...unsupported].map((r) => ({ ...r, ref: refOf(r.card) })));
  return { accepted: supported, rejected };
}

function storyHeadlines(entries) {
  return entries.filter((e) => e.card.category === 'Story').map((e) => e.card.translation);
}

function buildCard({ category, item }, fields, existingIds) {
  const base = `${category.toLowerCase()}_${item.slug}`;
  let id = base;
  for (let n = 2; existingIds.has(id); n++) id = `${base}_${n}`;
  const { arabic, transliteration, translation, tag } = fields || {};
  const explanation = fields ? fields.explanation.replace(/\(ﷺ\)/g, 'ﷺ') : undefined; // the app's style
  return {
    id,
    category,
    arabic: category === 'Story' ? null : arabic,
    transliteration: category === 'Story' ? null : transliteration,
    translation,
    explanation,
    source: item.source,
    sourceType: category === 'Ayah' ? 'Quran' : category,
    tag,
  };
}

function readExistingContent() {
  const source = fs.readFileSync(CONTENT_PATH, 'utf8');

  const existingIds = new Set();
  const idRegex = /id:\s*"([^"]*)"/g;
  let match;
  while ((match = idRegex.exec(source)) !== null) {
    existingIds.add(match[1]);
  }

  const categoryCounts = {};
  const categoryRegex = /category:\s*"([^"]*)"/g;
  while ((match = categoryRegex.exec(source)) !== null) {
    categoryCounts[match[1]] = (categoryCounts[match[1]] || 0) + 1;
  }

  return { source, existingIds, categoryCounts };
}

function existingArabic(source) {
  return [...source.matchAll(/arabic:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
}

function existingStories(source) {
  const headline = /category:\s*"Story",[\s\S]*?translation:\s*("(?:[^"\\]|\\.)*")/g;
  return [...source.matchAll(headline)].map((m) => JSON.parse(m[1]));
}

function loadState() {
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

// Sends a request, retrying rate limits and server errors so that a brief
// outage doesn't throw away cards that were already generated.
async function postToAnthropic(apiKey, body) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY environment variable is not set');

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (response.ok) return response;

    const text = await response.text();
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= API_ATTEMPTS) {
      throw new Error(`Anthropic API error ${response.status}: ${text}`);
    }
    await new Promise((r) => setTimeout(r, API_RETRY_DELAY_MS * 2 ** (attempt - 1)));
  }
}

async function callAnthropic({ apiKey, purpose, system, messages, maxTokens, schema }) {
  const response = await postToAnthropic(apiKey, {
    model: MODEL,
    max_tokens: maxTokens,
    // Sonnet 5.5 thinks by default and the thinking counts toward max_tokens.
    // between_tools turns extended thinking off (same as Sonnet 4.5 behaviour).
    thinking: { type: 'between_tools' },
    system,
    messages,
    ...(schema ? { output_config: { format: { type: 'json_schema', schema } } } : {}),
  });

  const data = await response.json();
  if (!Array.isArray(data.content)) {
    throw new Error(`Unexpected Anthropic API response shape: ${JSON.stringify(data)}`);
  }

  const used = (usage[purpose] = usage[purpose] || { calls: 0, input: 0, output: 0 });
  used.calls += 1;
  used.input += data.usage?.input_tokens || 0;
  used.output += data.usage?.output_tokens || 0;

  const text = data.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

  // Structured outputs only guarantee schema-valid JSON when the model
  // finishes normally; a truncated or refused response may not parse.
  if (data.stop_reason === 'max_tokens' || data.stop_reason === 'refusal') {
    const err = new Error(`Anthropic response stopped early (stop_reason: ${data.stop_reason})`);
    err.rawText = text;
    throw err;
  }

  return text;
}

// Calls the model and parses its JSON, retrying once if the response can't be
// used. Each unusable response is saved under state/ for debugging (the
// workflow uploads these as an artifact).
async function callForJson(request) {
  for (let attempt = 1; ; attempt++) {
    let raw = '';
    try {
      raw = await callAnthropic(request);
      return JSON.parse(stripCodeFences(raw));
    } catch (err) {
      const unusable = err.rawText !== undefined || err instanceof SyntaxError;
      if (!unusable) throw err; // API/network errors: don't mask them as parse failures
      const savedPath = saveFailedBatch(err.rawText !== undefined ? err.rawText : raw);
      const message = `${request.purpose}: unusable response (${err.message}), saved to ${savedPath}`;
      console.error(`Attempt ${attempt}/${JSON_ATTEMPTS}: ${message}`);
      if (attempt >= JSON_ATTEMPTS) throw new Error(message);
    }
  }
}

function stripCodeFences(text) {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

async function pickTheme(apiKey, { categoryCounts, themeHistory, fixedTheme }) {
  const recentThemes = themeHistory.slice(-RECENT_THEMES_TO_AVOID);

  const system = [
    'You help plan weekly content themes for Noor, an Islamic dawah app that delivers short cards',
    '(categories: Ayah, Hadith, Story, Dua) in a swipeable feed.',
    '',
    "Pick ONE specific theme for this week's batch of 15 new cards — concrete enough to inspire",
    'focused content, e.g. "Patience in Hardship", "The Companions of the Prophet", "Mercy to Creation",',
    '"Names of Allah: Ar-Rahman", "Stories of the Prophets: Yusuf (AS)".',
    '',
    'Consider the current category distribution (favour themes that let under-represented categories',
    'grow) and avoid repeating recent themes.',
    '',
    'Also give 15-25 keywords used to search English translations of the Quran (Sahih International)',
    'and of the six major hadith collections for sources on the theme. Use single words or short',
    'phrases likely to appear word for word in those translations, e.g. for patience: "patien",',
    '"calamity", "afflict", "steadfast", "bear with". A keyword matches the start of a word. Prefer',
    'specific terms; avoid words that appear everywhere ("Allah", "Prophet", "people", "good").',
  ].join('\n');

  const userPrompt = [
    ...(fixedTheme
      ? [`The theme is already decided: "${fixedTheme}". Return it unchanged, with keywords for it.`]
      : []),
    `Current card counts by category: ${JSON.stringify(categoryCounts)}`,
    recentThemes.length
      ? `Avoid repeating these recent themes: ${recentThemes.join(', ')}.`
      : 'No theme history yet — pick freely.',
  ].join('\n');

  const picked = await callForJson({
    apiKey,
    purpose: 'Theme pick',
    system,
    messages: [{ role: 'user', content: userPrompt }],
    maxTokens: THEME_MAX_TOKENS,
    schema: THEME_SCHEMA,
  });

  if (fixedTheme) {
    return { ...picked, theme: fixedTheme, reasoning: 'Manual override set in state/topics.json.' };
  }
  if (!picked.theme.trim()) throw new Error('Theme-pick response had an empty theme');
  return { ...picked, theme: picked.theme.trim() };
}

// Asks the model which candidate sources suit the theme. It sees only short
// extracts and returns only refs, so this is cheap.
async function shortlist(apiKey, { theme, mix, candidates, toldStories }) {
  const system = [
    'You choose sources for Noor, an Islamic dawah app that shows short cards for daily reflection.',
    'For each category you get numbered candidate sources with a short extract. Pick the ones that',
    'would make the best cards for the theme, best first, up to the number asked for.',
    '',
    '- Ayah: a verse whose meaning is clear and complete on its own.',
    '- Hadith: a clear teaching that stands on its own.',
    '- Dua: contains a complete supplication addressed to Allah that a Muslim today could say as',
    '  their own.',
    '  Never words said to a person, words of Shaytan or of the people of the Fire, or a prayer',
    '  against someone. A good general dua is fine even if it is not about the theme.',
    '- Story: a real narrative with people, events and a lesson, not only a statement or a ruling.',
    '',
    'Skip sources that need scholarly explanation to avoid being misunderstood: legal rulings,',
    'punishments, fighting, divorce and marital relations, slavery, or disputes between people. Skip',
    'them even when that is only the background, and skip sources that show a person of another',
    'faith or people in a bad light.',
    'Never pick a story whose main event is already told under "Stories already in the app", even from',
    'a different surah or hadith, and never pick two sources that tell the same event.',
    'Skip sources that repeat the point of one you already picked. Returning fewer than asked is',
    'better than picking an unsuitable source. Return refs only, e.g. "S4".',
  ].join('\n');

  const sections = CATEGORIES.filter((c) => mix[c] > 0).map((category) => {
    const list = candidates
      .filter((c) => c.category === category)
      .map((c) => `${c.ref} [${c.item.source}] ${c.snippet}`);
    return `## ${category}: pick up to ${mix[category]}\n${list.join('\n') || '(none)'}`;
  });

  if (mix.Story > 0) sections.push(`## Stories already in the app\n${toldStories.join('\n')}`);

  const picks = await callForJson({
    apiKey,
    purpose: 'Source shortlist',
    system,
    messages: [{ role: 'user', content: `Theme: ${theme}\n\n${sections.join('\n\n')}` }],
    maxTokens: SHORTLIST_MAX_TOKENS,
    schema: SHORTLIST_SCHEMA,
  });

  return CATEGORIES.flatMap((category) =>
    [...new Set(picks[category])]
      .map((ref) => candidates.find((c) => c.ref === ref && c.category === category))
      .filter(Boolean)
      .slice(0, mix[category] || 0)
  );
}

function buildWriterPrompt() {
  const examples = EXAMPLE_CARDS.map(({ category, arabic, transliteration, translation, explanation, tag }) => ({
    category,
    arabic,
    transliteration,
    translation,
    explanation,
    tag,
  }));
  return [
    'You are a careful Islamic content writer for Noor, a mobile dawah app that delivers short,',
    'swipeable content cards (Ayah, Hadith, Story, Dua) to Muslims for daily reflection.',
    '',
    'You get one source per card, with its full text. Write one card for each, using its ref.',
    '',
    '## Accuracy — CRITICAL (every card is fact-checked against its source)',
    '- Use ONLY what the source (and its "context", when given) says. Add no names, narrators, events,',
    '  places, numbers, dialogue or background from memory, even if you are sure they are true.',
    '- Do not turn your own words into a quote, or strengthen, soften or embellish what is said.',
    '- The headline must be just as accurate as the explanation.',
    '- Name narrators exactly as the source does.',
    '- Keep exceptions and conditions. If the source says "except for Badr", do not say "never".',
    '- A reflection or lesson drawn from the source is welcome. Write it as a natural part of the text,',
    '  worded so that it is clearly your advice and not a quote. Never label it ("A reflection:").',
    '- If the source holds several narrations, they are versions of the same hadith.',
    '',
    '## Fields',
    '- ref: the ref of the source',
    '- arabic: null for Story. Otherwise copy ONE continuous excerpt from the source Arabic, word for',
    '  word with its diacritics: the key sentence (or the whole ayah if short), without the chain of',
    '  narrators. For Dua, only the words addressed to Allah (not "Say:"), and a complete request or',
    '  praise rather than the closing words of a longer dua. The excerpt must keep its meaning when',
    '  read alone.',
    '- transliteration: null for Story. Otherwise a scholarly transliteration of exactly that Arabic.',
    '- translation: for Ayah, Hadith and Dua, a faithful, clear English translation of exactly that',
    '  Arabic, wrapped in double quotes. For Story, a short headline without surrounding quotes.',
    '- explanation: for Ayah, Hadith and Dua, 40-60 words. For Story, 150-250 words telling what',
    '  happened and then the lesson. Plain prose, no markdown, no surrounding quotes.',
    '- tag: short Title Case tag (1-2 words)',
    '',
    '## Transliteration rules',
    '- Use full scholarly diacritics: ṣ ḍ ṭ ẓ ī ā ū ʿ ʾ',
    '- Sun-letter handling: write as pronounced ("dunyā" not "al-dunyā")',
    '- Capitalize divine names and attributes (Allāh, Rabb, Raḥmān, Raḥīm, etc.)',
    '',
    '## Style',
    'Use the names Muslims use (Musa, Ibrahim, Lut, not Moses, Abraham, Lot), and ﷺ without brackets.',
    '',
    '## Style examples',
    'Match the tone and formatting of these cards (Story explanations should be longer, as above):',
    '',
    JSON.stringify(examples),
  ].join('\n');
}

// Writes a card for each chosen source or, given `corrections`, rewrites the
// rejected ones. Returns a Map of ref → written fields (null if missing).
async function writeCards(apiKey, { theme, chosen, corrections = null }) {
  const targets = corrections ? chosen.filter((c) => corrections.some((r) => r.ref === c.ref)) : chosen;

  const blocks = targets.map(({ ref, category, item }) => {
    const correction = corrections && corrections.find((r) => r.ref === ref);
    return JSON.stringify({
      ref,
      category,
      source: item.source,
      english: item.english,
      ...(category === 'Story' ? {} : { arabic: item.arabic }),
      ...(item.context ? { context: item.context } : {}),
      ...(correction
        ? {
            previous_card: {
              arabic: correction.card.arabic,
              translation: correction.card.translation,
              explanation: correction.card.explanation,
            },
            problem: correction.reason,
          }
        : {}),
    });
  });

  const task = corrections
    ? 'These cards were rejected. Rewrite each one so that the problem is fixed and nothing unsupported remains.'
    : 'Write one card for each source.';

  const { cards } = await callForJson({
    apiKey,
    purpose: corrections ? 'Rewriting' : 'Writing',
    system: buildWriterPrompt(),
    messages: [{ role: 'user', content: `Theme: ${theme}\n\n${task}\n\n${blocks.join('\n\n')}` }],
    maxTokens: WRITE_MAX_TOKENS,
    schema: CARDS_SCHEMA,
  });

  return new Map(targets.map(({ ref }) => [ref, cards.find((c) => c.ref === ref) || null]));
}

const FACT_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          analysis: { type: 'string' },
          verdict: { type: 'string', enum: ['supported', 'unsupported'] },
        },
        required: ['id', 'analysis', 'verdict'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

// Asks the model to compare each card with the real source text fetched by
// verify-sources.js (not with its own memory). Fails closed: a card with no
// verdict, or a verdict other than "supported", is dropped.
async function factCheck(apiKey, verified) {
  if (verified.length === 0) return { supported: [], unsupported: [] };

  const system = [
    'You are a strict fact-checker for an Islamic content app. Accuracy matters more than anything:',
    'publishing a wrong attribution about the Quran or the Prophet ﷺ is a serious error.',
    '',
    'For each card you receive the AUTHORITATIVE SOURCE TEXT it cites and, for some, the surrounding',
    'verses as context. Judge the card ONLY against that text, never against your own memory.',
    'The Arabic on the card has already been confirmed to be an exact excerpt of the source.',
    '',
    'A card is "unsupported" if ANY of these is true:',
    '- It states a fact (a name, narrator, event, place, number, sequence, dialogue or quote) that is not',
    '  in the source text or context, or that contradicts it.',
    '- It attributes words to Allah or to the Prophet ﷺ that the source text does not contain.',
    '- Its translation does not faithfully convey its Arabic. Wording that differs from the source',
    '  English is fine when it is an accurate translation of the Arabic.',
    '- Its headline or tag misrepresents the source. Check every claim in a headline as strictly as the',
    '  explanation: it must not describe something the source does not say.',
    '- It is a Dua card but its words are not a supplication to Allah that a Muslim could say (for',
    '  example, they are addressed to a person, or said by Shaytan or the people of the Fire).',
    '- It leaves out an exception, condition or detail in a way that makes a statement untrue. For',
    '  example, "he never missed a battle" when the source says "except for Badr". Compare every',
    '  "never", "always", "all", "only" and "until" with the source.',
    '- The excerpt gives a misleading meaning when read without the rest of the source.',
    'A reflection, lesson or general encouragement drawn from the source is allowed and is not a',
    '"fact". When in doubt, answer "unsupported".',
    '',
    'For each card, write a short analysis first (list any unsupported claims), then the verdict.',
    'Return one result per card, using the card id given.',
  ].join('\n');

  const items = verified.map(({ card, evidence, context }) =>
    JSON.stringify(
      {
        id: card.id,
        card: {
          category: card.category,
          arabic: card.arabic,
          headline_or_translation: card.translation,
          explanation: card.explanation,
          tag: card.tag,
          cited_source: card.source,
        },
        authoritative_source_text: evidence,
        ...(context ? { context } : {}),
      },
      null,
      1
    )
  );

  const { results } = await callForJson({
    apiKey,
    purpose: 'Fact-check',
    system,
    messages: [{ role: 'user', content: `Fact-check these ${items.length} cards:\n\n${items.join('\n\n')}` }],
    maxTokens: FACT_CHECK_MAX_TOKENS,
    schema: FACT_CHECK_SCHEMA,
  });

  const verdicts = new Map();
  for (const r of results) verdicts.set(r.id, r);

  const supported = [];
  const unsupported = [];
  for (const v of verified) {
    const r = verdicts.get(v.card.id);
    if (r && r.verdict === 'supported') {
      supported.push(v);
    } else {
      unsupported.push({ card: v.card, reason: `fact-check: ${r ? r.analysis : 'no verdict returned'}` });
    }
  }
  return { supported, unsupported };
}

function saveFailedBatch(rawText) {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(STATE_DIR, `failed-batch-${timestamp}.txt`);
  fs.writeFileSync(filePath, rawText);
  return path.relative(ROOT_DIR, filePath);
}

function formatValue(value) {
  return value === null ? 'null' : JSON.stringify(value);
}

function formatCard(card) {
  const lines = FIELD_ORDER.map((field) => `    ${field}: ${formatValue(card[field])},`);
  return `  {\n${lines.join('\n')}\n  },`;
}

function appendCards(source, cards) {
  const closingIndex = source.lastIndexOf('\n];');
  if (closingIndex === -1) {
    throw new Error('Could not find closing "];" of the content array in src/data/content.js');
  }

  const before = source.slice(0, closingIndex);
  const after = source.slice(closingIndex); // starts with "\n];"
  const newEntries = cards.map(formatCard).join('\n\n');

  return `${before}\n\n${newEntries}${after}`;
}

function formatMix(counts) {
  return Object.keys(TARGET_MIX)
    .map((cat) => `${cat}: ${counts[cat] || 0}`)
    .join(', ');
}

function oneLine(text, max) {
  return text.replace(/\s+/g, ' ').slice(0, max);
}

function printPrSummary({ state, selected, remaining, rounds, error }) {
  const stockTarget = CARDS_PER_WEEK * STOCK_WEEKS;
  const sum = (count) => rounds.reduce((n, r) => n + count(r), 0);
  const written = sum((r) => r.generated);
  const kept = sum((r) => r.accepted.length);
  const rewritten = sum((r) => r.rewritten);
  const inStock = countByCategory(remaining);
  const runningOut = Object.keys(TARGET_MIX).filter((cat) => (inStock[cat] || 0) < TARGET_MIX[cat]);

  const warnings = [];
  if (error) warnings.push(`The stock refill stopped early: ${oneLine(error, 300)}`);
  if (selected.length < CARDS_PER_WEEK) {
    warnings.push(`Only ${selected.length} of ${CARDS_PER_WEEK} cards were available this week.`);
  }
  if (runningOut.length > 0) {
    warnings.push(`Less than one week of cards is left in stock for: ${runningOut.join(', ')}.`);
  }
  if (state.overrideTheme) {
    warnings.push(`No cards were ready for the override theme "${state.overrideTheme}"; it will be tried again next run.`);
  }

  const cardList = selected.map(({ card, links, grade, theme, addedOn }) => {
    const gradeStr = grade ? ` — ${grade}` : '';
    return `- \`${card.id}\` — ${card.source}${gradeStr} _("${theme}", ${addedOn})_\n  ${links.join(' · ')}`;
  });

  const roundList = rounds.map(
    (r) => `- **${r.theme}**: kept ${r.accepted.length} of ${r.generated}. ${oneLine(r.reasoning, 400)}`
  );

  const dropList = rounds.flatMap((r) =>
    r.rejected.map(({ card, reason }) => `- \`${card.id}\` (${card.source}): ${oneLine(reason, 300)}`)
  );

  const usageRows = Object.entries(usage).map(
    ([purpose, u]) => `| ${purpose} | ${u.calls} | ${u.input} | ${u.output} |`
  );

  const lines = [
    `## 🌙 Weekly card batch #${state.batchCount}`,
    '',
    ...warnings.map((w) => `> ⚠️ ${w}\n`),
    `**Main theme:** ${state.lastTheme}`,
    '',
    `- Cards added: ${selected.length} of ${CARDS_PER_WEEK} (${formatMix(countByCategory(selected))})`,
    `- Left in stock: ${remaining.length} of ${stockTarget} (${formatMix(inStock)})`,
    '',
    '**Cards added (each checked against the linked source):**',
    ...cardList,
    '',
    '### Stock refill',
    `Wrote ${written} cards, kept ${kept}. ${rewritten} needed a rewrite.`,
    '',
    ...roundList,
    '',
    '| Call | Requests | Input tokens | Output tokens |',
    '|---|---|---|---|',
    ...usageRows,
    '',
    '<details><summary>Cards dropped during the refill</summary>',
    '',
    ...(dropList.length ? dropList : ['- (none)']),
    '',
    '</details>',
    '',
    '**How these were checked:** the cited ayah/hadith exists; hadith outside Bukhari/Muslim is graded',
    'Sahih/Hasan by al-Albani; the Arabic matches the source; the source is not already used in the app;',
    'and a model fact-check compared each card with the source text.',
    '',
    '**Review checklist (automation reduces errors, it cannot replace a human check):**',
    '- [ ] Open each link above and confirm the card says what the source says',
    '- [ ] Read Story cards in full for any detail not in the source',
    '- [ ] Confirm Arabic + transliteration alignment',
    '',
    'Merge to main to publish via OTA. The stock is saved by this merge too, so merge before the next run.',
  ];

  console.log(lines.join('\n'));
}
