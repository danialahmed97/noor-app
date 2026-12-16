// Weekly content generation for Noor.
//
// 1. Refill: picks a theme (or uses overrideTheme from state/topics.json), asks
//    the Anthropic API for cards, verifies them, and adds the good ones to the
//    stock in state/card-stock.json (see card-stock.js).
// 2. Publish: moves one week's cards from the stock into src/data/content.js.
//    This still happens when the refill fails.
//
// Prints a PR description to stdout. No external dependencies — relies on
// Node 20+'s built-in fetch.

'use strict';

const fs = require('fs');
const path = require('path');
const { validateBatch } = require('./validate-schema');
const { verifyBatch, existingSourceKeys } = require('./verify-sources');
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
const GENERATION_MAX_TOKENS = 24000;
const THEME_MAX_TOKENS = 2048;

const FACT_CHECK_MAX_TOKENS = 16000;
const THEME_HISTORY_LIMIT = 20;
// Repeating a theme too soon mostly yields sources the app already uses.
const RECENT_THEMES_TO_AVOID = 12;
const GENERATION_ATTEMPTS = 2;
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

  const { pool, rounds, error } = await refill({
    stock: loadStock(STOCK_PATH, { usedKeys, existingIds }),
    overrideTheme,
    usedKeys,
    existingIds,
    pickTheme: (themesThisRun) =>
      pickTheme(apiKey, { categoryCounts, themeHistory: [...themeHistory, ...themesThisRun] }),
    produce: (request) => produceCards(apiKey, request),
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

// Generates one round of cards and returns those that pass every check.
async function produceCards(apiKey, { theme, mix, usedKeys, existingIds }) {
  const cards = await generateCardsWithRetry(apiKey, { theme, existingIds, usedKeys, mix });

  const { validCards, droppedCards, errors } = validateBatch(cards, existingIds);
  for (const e of errors) console.error(`Dropped by schema validation: ${e}`);

  // Source verification: deterministic checks against Quran/hadith data, then
  // a model fact-check of each card against the fetched source text.
  const { verified, rejected: badSource } = await verifyBatch(validCards, { usedKeys });
  const { supported, unsupported } = await factCheck(apiKey, verified);
  const rejected = [...badSource, ...unsupported];
  for (const d of rejected) console.error(`Dropped by source verification: ${d.card.id}: ${d.reason}`);

  return { accepted: supported, rejected, invalid: droppedCards, generated: cards.length };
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
    purpose: 'Theme pick',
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
    'Every card is checked against the real source afterwards and cards that fail are discarded.',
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
    purpose: 'Card generation',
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

  throw new Error(`Card generation failed after ${GENERATION_ATTEMPTS} attempts`);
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
    purpose: 'Fact-check',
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
  const generated = rounds.reduce((n, r) => n + r.generated, 0);
  const kept = rounds.reduce((n, r) => n + r.accepted.length, 0);

  const warnings = [];
  if (error) warnings.push(`The stock refill stopped early: ${oneLine(error, 300)}`);
  if (selected.length < CARDS_PER_WEEK) {
    warnings.push(`Only ${selected.length} of ${CARDS_PER_WEEK} cards were available this week.`);
  }
  if (remaining.length < CARDS_PER_WEEK) {
    warnings.push(`Less than one week of cards is left in stock (${remaining.length}).`);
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

  const dropList = rounds.flatMap((r) => [
    ...r.invalid.map(({ card, errors }) => `- \`${card && card.id}\`: ${oneLine(errors.join('; '), 300)}`),
    ...r.rejected.map(({ card, reason }) => `- \`${card.id}\` (${card.source}): ${oneLine(reason, 300)}`),
  ]);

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
    `- Left in stock: ${remaining.length} of ${stockTarget} (${formatMix(countByCategory(remaining))})`,
    '',
    '**Cards added (each checked against the linked source):**',
    ...cardList,
    '',
    '### Stock refill',
    `Generated ${generated} cards, kept ${kept}.`,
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
    'and a model fact-check compared each card with the fetched source text.',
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
