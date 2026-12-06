// Weekly content generation for Noor.
//
// Picks a theme (or uses a manual override from state/topics.json), asks the
// Anthropic API for 15 new content cards on that theme, validates them, and
// appends the valid ones to src/data/content.js. Prints a PR description to
// stdout. No external dependencies — relies on Node 20+'s built-in fetch.

'use strict';

const fs = require('fs');
const path = require('path');
const { validateBatch } = require('./validate-schema');
const { verifyBatch, existingSourceKeys, parseSource, sourceKey } = require('./verify-sources');

const ROOT_DIR = path.join(__dirname, '..');
const CONTENT_PATH = path.join(ROOT_DIR, 'src', 'data', 'content.js');
const STATE_PATH = path.join(ROOT_DIR, 'state', 'topics.json');
const STATE_DIR = path.join(ROOT_DIR, 'state');
const SPARES_PATH = path.join(ROOT_DIR, 'state', 'spare-cards.json');

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MODEL = 'claude-sonnet-5-5';
const GENERATION_MAX_TOKENS = 24000;
const THEME_MAX_TOKENS = 2048;

// Cards published per batch, by category. More are generated than needed
// (GENERATE_MIX) because cards that fail source verification are dropped.
const TARGET_MIX = { Story: 7, Dua: 4, Ayah: 3, Hadith: 1 };
const GENERATE_MIX = { Story: 10, Dua: 6, Ayah: 4, Hadith: 2 };
const CARDS_PER_BATCH = Object.values(TARGET_MIX).reduce((a, b) => a + b, 0);
// Verified cards beyond TARGET_MIX are saved in state/spare-cards.json and
// published first in later weeks. At most one week's worth per category.
const MAX_SPARES = TARGET_MIX;
const MIN_VALID_CARDS = 10;
const FACT_CHECK_MAX_TOKENS = 16000;
const THEME_HISTORY_LIMIT = 20;
const RECENT_THEMES_TO_AVOID = 4;
const GENERATION_ATTEMPTS = 2;

// JSON schemas for structured outputs (output_config.format). The API
// constrains the model's output to these schemas, so responses always parse.
const NULLABLE_STRING = { anyOf: [{ type: 'string' }, { type: 'null' }] };

const THEME_SCHEMA = {
  type: 'object',
  properties: {
    theme: { type: 'string' },
    reasoning: { type: 'string' },
  },
  required: ['theme', 'reasoning'],
  additionalProperties: false,
};

const CARDS_SCHEMA = {
  type: 'object',
  properties: {
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          category: { type: 'string', enum: ['Ayah', 'Hadith', 'Story', 'Dua'] },
          arabic: NULLABLE_STRING,
          transliteration: NULLABLE_STRING,
          translation: { type: 'string' },
          explanation: { type: 'string' },
          source: { type: 'string' },
          sourceType: { type: 'string', enum: ['Quran', 'Hadith', 'Story', 'Dua'] },
          tag: { type: 'string' },
        },
        required: [
          'id',
          'category',
          'arabic',
          'transliteration',
          'translation',
          'explanation',
          'source',
          'sourceType',
          'tag',
        ],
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

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('ERROR: ANTHROPIC_API_KEY environment variable is not set');
    process.exit(1);
  }

  const { source, existingIds, categoryCounts } = readExistingContent();
  const state = loadState();

  let theme;
  let reasoning;
  if (typeof state.overrideTheme === 'string' && state.overrideTheme.trim()) {
    theme = state.overrideTheme.trim();
    reasoning = `Manual override set in state/topics.json (overrideTheme = "${theme}").`;
  } else {
    const picked = await pickTheme(apiKey, {
      categoryCounts,
      themeHistory: Array.isArray(state.themeHistory) ? state.themeHistory : [],
    });
    theme = picked.theme;
    reasoning = picked.reasoning;
  }

  const usedKeys = existingSourceKeys(source);

  // Spares from earlier weeks go first. Re-check them (their source may have
  // been used since); they passed the model fact-check when generated.
  const spares = await loadSpares(usedKeys, existingIds);
  const spareKeys = new Set(usedKeys);
  const spareIds = new Set(existingIds);
  for (const sp of spares) {
    sp.keys.forEach((k) => spareKeys.add(k));
    spareIds.add(sp.card.id);
  }

  const mix = generationMix(spares);
  const generateTotal = Object.values(mix).reduce((a, b) => a + b, 0);
  const cards =
    generateTotal > 0
      ? await generateCardsWithRetry(apiKey, { theme, existingIds: spareIds, usedKeys: spareKeys, mix })
      : [];

  const { validCards: schemaValid, droppedCards, errors } = validateBatch(cards, spareIds);

  if (droppedCards.length > 0) {
    console.error(`Dropped ${droppedCards.length} card(s) during validation:`);
    for (const e of errors) {
      console.error(`  - ${e}`);
    }
  }

  // Source verification: deterministic checks against Quran/hadith data, then
  // a model fact-check of each card against the fetched source text.
  const { verified, rejected } = await verifyBatch(schemaValid, { usedKeys: spareKeys });
  const { supported, unsupported } = await factCheck(apiKey, verified);
  const verificationDrops = [...rejected, ...unsupported];
  for (const d of verificationDrops) {
    console.error(`Dropped by source verification: ${d.card.id}: ${d.reason}`);
  }

  const today = new Date().toISOString().slice(0, 10);
  const fresh = supported.map((v) => ({ ...v, fromTheme: theme, savedOn: today }));
  const pool = [...spares, ...fresh]; // spares first, oldest first
  const selected = selectByMix(pool);
  const leftovers = pool.filter((v) => !selected.includes(v));
  const validCards = selected.map((v) => v.card);

  if (validCards.length < MIN_VALID_CARDS) {
    console.error(
      `ERROR: Only ${validCards.length} verified card(s), below the minimum of ${MIN_VALID_CARDS}. Aborting without writing changes.`
    );
    process.exit(1);
  }

  const updatedSource = appendCards(source, validCards);
  fs.writeFileSync(CONTENT_PATH, updatedSource);

  const newState = updateState(state, { theme });
  saveState(newState);
  const savedSpares = saveSpares(leftovers);

  printPrSummary({
    batchCount: newState.batchCount,
    theme,
    reasoning,
    selected,
    droppedCards,
    verificationDrops,
    savedSpares,
  });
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

function loadState() {
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

async function callAnthropic({ apiKey, system, messages, maxTokens, schema }) {
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      // Sonnet 5.5 thinks by default and the thinking counts toward max_tokens.
      // between_tools turns extended thinking off (same as Sonnet 4.5 behaviour).
      thinking: { type: 'between_tools' },
      system,
      messages,
      ...(schema ? { output_config: { format: { type: 'json_schema', schema } } } : {}),
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Anthropic API error ${response.status}: ${text}`);
  }

  const data = await response.json();
  if (!Array.isArray(data.content)) {
    throw new Error(`Unexpected Anthropic API response shape: ${JSON.stringify(data)}`);
  }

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

function stripCodeFences(text) {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

async function pickTheme(apiKey, { categoryCounts, themeHistory }) {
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
    'Respond with ONLY a JSON object of the form {"theme": "...", "reasoning": "..."}.',
    'No markdown fences, no commentary, no extra keys.',
  ].join('\n');

  const userPrompt = [
    `Current card counts by category: ${JSON.stringify(categoryCounts)}`,
    recentThemes.length
      ? `Avoid repeating these recent themes: ${recentThemes.join(', ')}.`
      : 'No theme history yet — pick freely.',
    '',
    'Respond with ONLY the JSON object described in the system prompt.',
  ].join('\n');

  const raw = await callAnthropic({
    apiKey,
    system,
    messages: [{ role: 'user', content: userPrompt }],
    maxTokens: THEME_MAX_TOKENS,
    schema: THEME_SCHEMA,
  });

  let parsed;
  try {
    parsed = JSON.parse(stripCodeFences(raw));
  } catch (err) {
    throw new Error(`Failed to parse theme-pick response as JSON (${err.message}). Raw response:\n${raw}`);
  }

  if (!parsed || typeof parsed.theme !== 'string' || !parsed.theme.trim()) {
    throw new Error(`Theme-pick response missing "theme" field. Raw response:\n${raw}`);
  }

  return {
    theme: parsed.theme.trim(),
    reasoning: typeof parsed.reasoning === 'string' && parsed.reasoning.trim()
      ? parsed.reasoning.trim()
      : '(no reasoning provided)',
  };
}

function buildCardSystemPrompt(mix) {
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  return [
    'You are a careful Islamic content writer for Noor, a mobile dawah app that delivers short,',
    'swipeable content cards (Ayah, Hadith, Story, Dua) to Muslims for daily reflection.',
    '',
    '## Card schema',
    'Return a JSON object {"cards": [...]} whose array holds card objects. Each card must have EXACTLY these fields:',
    '',
    '- id (string): unique identifier, lowercase, format "{category_lower}_{descriptor}",',
    '  e.g. "ayah_2_255", "dua_morning_3", "hadith_intentions", "story_abu_bakr_cave"',
    '- category (string): one of "Ayah", "Hadith", "Story", "Dua"',
    '- arabic (string or null): Arabic text with full diacritics (tashkeel); null ONLY for Story cards',
    '- transliteration (string or null): scholarly transliteration with diacritics; null ONLY for Story cards',
    '- translation (string): for Ayah/Hadith/Dua, the English translation wrapped in escaped double',
    '  quotes (e.g. "\\"...\\""); for Story, this is the card headline (no surrounding quotes)',
    '- explanation (string): for Ayah, Hadith, and Dua cards — 40-60 words, plain text, no surrounding quotes.',
'  For Story cards — 200-300 words, written as a narrative with a clear arc (context, what happened,',
'  takeaway lesson). Plain prose paragraphs, no markdown, no surrounding quotes.',
    '- source (string): precise citation',
    '- sourceType (string): one of "Quran", "Hadith", "Story", "Dua"',
    '- tag (string): short Title Case tag (1-2 words)',
    '',
    '## Batch composition',
    `Generate exactly ${total} cards: ${Object.entries(mix).filter(([, n]) => n > 0).map(([c, n]) => `${n} ${c}`).join(', ')}.`,
    'Every card is checked against the real source afterwards and cards that fail are discarded,',
    'so extra cards are requested.',
    '',
    '## Transliteration rules',
    '- Use full scholarly diacritics: ṣ ḍ ṭ ẓ ī ā ū ʿ ʾ',
    '- Sun-letter handling: write as pronounced ("dunyā" not "al-dunyā")',
    '- Capitalize divine names and attributes (Allāh, Rabb, Raḥmān, Raḥīm, etc.)',
    '',
    '## Sources — CRITICAL (every card is automatically verified against the source)',
    '- Each card must cite exactly ONE source, and only one of these kinds:',
    '  - The Quran, as "Surah <Name> • <surah>:<ayah>" or "Surah <Name> • <surah>:<from>–<to>".',
    '  - One numbered hadith from Sahih al-Bukhari, Sahih Muslim, Sunan Abu Dawud, Jami\' at-Tirmidhi,',
    '    Sunan an-Nasa\'i or Sunan Ibn Majah, using sunnah.com numbering (for Sahih Muslim, the',
    '    \'Abd al-Baqi number), as "<Collection> • <Book> • #<number>".',
    '- Do NOT cite anything else (seerah books, tafsir, Hisn al-Muslim, Musnad Ahmad, scholars\' sayings).',
    '  Cards citing other sources are discarded.',
    '- Outside Bukhari and Muslim, use only hadith graded Sahih or Hasan by al-Albani.',
    '- Arabic text must be the exact wording of the cited ayah or hadith (or an exact excerpt of it).',
    '- Story cards must narrate ONLY what the cited source itself says: no added names, narrators,',
    '  events, dialogue, numbers or background from other narrations, Isra\'iliyyat or popular retellings.',
    '  A reflection or lesson drawn from the source is welcome.',
    '- Name narrators exactly as the cited source does.',
    '- If you are not certain of a hadith\'s number, wording and grade, do not use it.',
    '- Do not reuse a source already used in the app or elsewhere in this batch.',
    '',
    '## Output format',
    'Output ONLY a JSON object of the form {"cards": [ ...card objects... ]}. No markdown code fences,',
    'no preamble, no commentary.',
    '',
    '## Style examples',
    'Match the tone, length, and formatting of these existing cards:',
    '',
    JSON.stringify(EXAMPLE_CARDS, null, 2),
  ].join('\n');
}

async function generateCards(apiKey, { theme, existingIds, usedKeys, mix }) {
  const system = buildCardSystemPrompt(mix);
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  const idList = Array.from(existingIds).join(', ');
  const usedList = Array.from(usedKeys).join(', ');

  const userPrompt = [
    `Generate ${total} cards on the theme: ${theme}.`,
    `Avoid these existing IDs: ${idList}.`,
    `These sources are already used in the app; do not cite them again (format collection:number or quran:surah:ayah): ${usedList}.`,
    'Return only the JSON object.',
  ].join('\n\n');

  return callAnthropic({
    apiKey,
    system,
    messages: [{ role: 'user', content: userPrompt }],
    maxTokens: GENERATION_MAX_TOKENS,
    schema: CARDS_SCHEMA,
  });
}

// Generates and parses a batch, retrying once if the response can't be used.
// Each failed raw response is saved under state/ for debugging (the workflow
// uploads these as an artifact when the job fails).
async function generateCardsWithRetry(apiKey, { theme, existingIds, usedKeys, mix }) {
  for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt++) {
    let rawCards = '';
    let problem;
    try {
      rawCards = await generateCards(apiKey, { theme, existingIds, usedKeys, mix });
      const parsed = JSON.parse(stripCodeFences(rawCards));
      const cards = Array.isArray(parsed) ? parsed : parsed && parsed.cards;
      if (Array.isArray(cards)) {
        return cards;
      }
      problem = 'response did not contain a "cards" array';
    } catch (err) {
      if (err.rawText === undefined && !(err instanceof SyntaxError)) {
        throw err; // API/network errors: don't mask them as parse failures
      }
      rawCards = err.rawText !== undefined ? err.rawText : rawCards;
      problem = err.message;
    }

    const savedPath = saveFailedBatch(rawCards);
    console.error(
      `Attempt ${attempt}/${GENERATION_ATTEMPTS}: unusable card generation response (${problem}). Raw response saved to ${savedPath}`
    );
  }

  console.error(`ERROR: Card generation failed after ${GENERATION_ATTEMPTS} attempts`);
  process.exit(1);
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
    'For each card you receive the AUTHORITATIVE SOURCE TEXT it cites. Judge the card ONLY against',
    'that text, never against your own memory.',
    '',
    'A card is "unsupported" if ANY of these is true:',
    '- It states a fact (a name, narrator, event, place, number, sequence, dialogue or quote) that is not',
    '  in the source text, or that contradicts it.',
    '- It attributes words to Allah or to the Prophet ﷺ that the source text does not contain.',
    '- Its translation does not faithfully convey the source text.',
    '- Its headline or tag misrepresents the source.',
    'A reflection, lesson or general encouragement drawn from the source is allowed and is not a',
    '"fact". When in doubt, answer "unsupported".',
    '',
    'For each card, write a short analysis first (list any unsupported claims), then the verdict.',
    'Return one result per card, using the card id given.',
  ].join('\n');

  const items = verified.map(({ card, evidence }) =>
    JSON.stringify(
      {
        id: card.id,
        card: {
          category: card.category,
          headline_or_translation: card.translation,
          explanation: card.explanation,
          tag: card.tag,
          cited_source: card.source,
        },
        authoritative_source_text: evidence,
      },
      null,
      1
    )
  );

  const raw = await callAnthropic({
    apiKey,
    system,
    messages: [{ role: 'user', content: `Fact-check these ${items.length} cards:\n\n${items.join('\n\n')}` }],
    maxTokens: FACT_CHECK_MAX_TOKENS,
    schema: FACT_CHECK_SCHEMA,
  });

  const verdicts = new Map();
  for (const r of JSON.parse(raw).results || []) verdicts.set(r.id, r);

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

// Loads saved spares and re-runs the source checks on them. Spares whose id
// or source is now taken, or that fail a check, are dropped.
async function loadSpares(usedKeys, existingIds) {
  if (!fs.existsSync(SPARES_PATH)) return [];
  const saved = JSON.parse(fs.readFileSync(SPARES_PATH, 'utf8')).cards || [];
  const usable = saved.filter((sp) => sp && sp.card && !existingIds.has(sp.card.id));
  const { verified, rejected } = await verifyBatch(
    usable.map((sp) => sp.card),
    { usedKeys }
  );
  for (const r of rejected) console.error(`Spare no longer usable: ${r.card.id}: ${r.reason}`);
  return verified.map((v) => {
    const sp = usable.find((x) => x.card.id === v.card.id);
    return {
      ...v,
      spare: true,
      fromTheme: sp.fromTheme,
      savedOn: sp.savedOn,
      keys: parseSource(v.card.source).map(sourceKey),
    };
  });
}

// How many fresh cards to request per category: what spares don't cover,
// plus the usual allowance for cards that fail verification.
function generationMix(spares) {
  const have = {};
  for (const sp of spares) have[sp.card.category] = (have[sp.card.category] || 0) + 1;
  const mix = {};
  for (const [cat, target] of Object.entries(TARGET_MIX)) {
    const need = Math.max(0, target - (have[cat] || 0));
    mix[cat] = need > 0 ? need + (GENERATE_MIX[cat] - target) : 0;
  }
  return mix;
}

// Saves verified cards that weren't published, oldest first, capped per category.
function saveSpares(leftovers) {
  const counts = {};
  const kept = leftovers.filter(({ card }) => {
    const n = counts[card.category] || 0;
    if (n >= (MAX_SPARES[card.category] || 0)) return false;
    counts[card.category] = n + 1;
    return true;
  });
  const data = {
    note: 'Verified cards saved by scripts/generate-cards.js; published first in later weeks.',
    cards: kept.map(({ card, links, grade, fromTheme, savedOn }) => ({ card, links, grade, fromTheme, savedOn })),
  };
  fs.writeFileSync(SPARES_PATH, JSON.stringify(data, null, 2) + '\n');
  return kept;
}

// Keeps up to TARGET_MIX cards per category, in generation order.
function selectByMix(verified) {
  const counts = {};
  return verified.filter(({ card }) => {
    const n = counts[card.category] || 0;
    if (n >= (TARGET_MIX[card.category] || 0)) return false;
    counts[card.category] = n + 1;
    return true;
  });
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

function updateState(state, { theme }) {
  const history = Array.isArray(state.themeHistory) ? state.themeHistory.slice() : [];
  history.push(theme);
  while (history.length > THEME_HISTORY_LIMIT) {
    history.shift();
  }

  return {
    ...state,
    lastTheme: theme,
    lastGeneratedAt: new Date().toISOString(),
    overrideTheme: null,
    themeHistory: history,
    batchCount: (state.batchCount || 0) + 1,
  };
}

function printPrSummary({ batchCount, theme, reasoning, selected, droppedCards, verificationDrops, savedSpares }) {
  const breakdown = {};
  for (const { card } of selected) {
    breakdown[card.category] = (breakdown[card.category] || 0) + 1;
  }
  const breakdownStr =
    Object.entries(breakdown)
      .map(([cat, count]) => `${cat}: ${count}`)
      .join(', ') || 'none';
  const targetStr = Object.entries(TARGET_MIX)
    .map(([cat, count]) => `${cat}: ${count}`)
    .join(', ');

  const cardList = selected
    .map(({ card, links, grade, spare, fromTheme, savedOn }) => {
      const gradeStr = grade ? ` — ${grade}` : '';
      const spareStr = spare ? ` _(spare from "${fromTheme}", ${savedOn})_` : '';
      return `- \`${card.id}\` — ${card.source}${gradeStr}${spareStr}\n  ${links.join(' · ')}`;
    })
    .join('\n');

  const dropList = verificationDrops
    .map(({ card, reason }) => `- \`${card.id}\` (${card.source}): ${reason.replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n');

  const lines = [
    `## 🌙 Weekly card batch #${batchCount}`,
    '',
    `**Theme:** ${theme}`,
    '',
    `**Reasoning:** ${reasoning}`,
    '',
    '**Stats:**',
    `- Total cards added: ${selected.length} (target ${CARDS_PER_BATCH})`,
    `- By category: ${breakdownStr} (target ${targetStr})`,
    `- Dropped by schema validation: ${droppedCards.length}`,
    `- Dropped by source verification: ${verificationDrops.length}`,
    `- From earlier weeks' spares: ${selected.filter((v) => v.spare).length}`,
    `- Verified spares saved for next week: ${savedSpares.length}`,
    '',
    '**Cards added (each checked against the linked source):**',
    cardList || '- (none)',
    '',
    '<details><summary>Cards dropped by source verification</summary>',
    '',
    dropList || '- (none)',
    '',
    '</details>',
    '',
    '**How these were checked:** the cited ayah/hadith exists; hadith outside Bukhari/Muslim is graded',
    'Sahih/Hasan by al-Albani; the Arabic matches the source; the source is not already used in the app;',
    'and a model fact-check compared each card with the fetched source text.',
    '',
    '**Review checklist (automation reduces errors, it cannot replace a human check):**',
    '- [ ] Open each link above and confirm the card says what the source says',
    '- [ ] Read Story cards in full for any detail not in the source',
    '- [ ] Confirm Arabic + transliteration alignment',
    '',
    'Merge to main to publish via OTA.',
  ];

  console.log(lines.join('\n'));
}
