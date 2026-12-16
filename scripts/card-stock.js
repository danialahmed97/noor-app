// The stock of verified cards that weekly publishing draws from.
//
// Each run tops the stock up to this week's cards plus STOCK_WEEKS more, then
// publishes one week's worth. Publishing never depends on generation working
// that week: if a refill fails or comes up short, the stock covers it and the
// shortfall is made up in later runs.

'use strict';

const fs = require('fs');
const { parseSource, sourceKey } = require('./verify-sources');

// Cards published per week, by category.
const TARGET_MIX = { Story: 7, Dua: 4, Ayah: 3, Hadith: 1 };
const CARDS_PER_WEEK = total(TARGET_MIX);
const STOCK_WEEKS = 2;

// Most cards requested in one model call (bounded by the output token limit).
const MAX_PER_ROUND = { Story: 10, Dua: 6, Ayah: 4, Hadith: 2 };
// Enough to fill an empty stock in one run; normal weeks need one or two.
const MAX_ROUNDS = 4;
// Smaller shortfalls wait for next week instead of paying for another call.
const MIN_ROUND_CARDS = 5;

function total(mix) {
  return Object.values(mix).reduce((a, b) => a + b, 0);
}

function cardKeys(card) {
  return parseSource(card.source).map(sourceKey);
}

function countByCategory(entries) {
  const counts = {};
  for (const { card } of entries) counts[card.category] = (counts[card.category] || 0) + 1;
  return counts;
}

/**
 * Keep the stocked cards that can still be published. They were fully verified
 * when stocked, so only clashes with content added since then are checked. This
 * needs no network.
 */
function usableStock(entries, { usedKeys, existingIds }) {
  return entries.filter(({ card }) => {
    const clash = existingIds.has(card.id) ? 'its id' : cardKeys(card).find((k) => usedKeys.has(k));
    if (clash) console.error(`Stocked card removed: ${card.id}: ${clash} is now used in the app`);
    return !clash;
  });
}

function loadStock(filePath, used) {
  if (!fs.existsSync(filePath)) return [];
  return usableStock(JSON.parse(fs.readFileSync(filePath, 'utf8')).cards, used);
}

function saveStock(filePath, entries) {
  const data = {
    note: 'Verified cards waiting to be published, oldest first. Managed by scripts/generate-cards.js.',
    cards: entries.map(({ card, links, grade, theme, addedOn }) => ({ card, links, grade, theme, addedOn })),
  };
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

/** Cards to request next, by category: what the pool is missing, capped per call. */
function roundMix(pool) {
  const have = countByCategory(pool);
  const mix = {};
  for (const [cat, perWeek] of Object.entries(TARGET_MIX)) {
    const missing = perWeek * (1 + STOCK_WEEKS) - (have[cat] || 0);
    mix[cat] = Math.min(Math.max(0, missing), MAX_PER_ROUND[cat]);
  }
  return mix;
}

/**
 * Generate verified cards until the pool is full or the rounds run out. Never
 * throws: an error ends the refill and is returned, keeping earlier rounds.
 *
 * @param {object} opts
 * @param {object[]} opts.stock
 * @param {string|null} opts.overrideTheme - gets a full week's cards in round 1
 * @param {(themesThisRun: string[], overrideTheme: string|null) => Promise<{theme, reasoning, keywords}>} opts.pickTheme
 * @param {({theme, keywords, mix, usedKeys, existingIds}) => Promise<{accepted, rejected, generated, rewritten}>} opts.produce
 */
async function refill({ stock, overrideTheme, usedKeys, existingIds, pickTheme, produce }) {
  const pool = [...stock];
  const keys = new Set(usedKeys);
  const ids = new Set(existingIds);
  const claim = ({ card }) => {
    cardKeys(card).forEach((k) => keys.add(k));
    ids.add(card.id);
  };
  stock.forEach(claim);

  const addedOn = new Date().toISOString().slice(0, 10);
  const rounds = [];
  let error = null;

  for (let n = 1; n <= MAX_ROUNDS; n++) {
    const isOverride = n === 1 && Boolean(overrideTheme);
    const mix = isOverride ? TARGET_MIX : roundMix(pool);
    if (total(mix) < MIN_ROUND_CARDS) break;

    try {
      const { theme, reasoning, keywords } = await pickTheme(
        rounds.map((r) => r.theme),
        isOverride ? overrideTheme : null
      );
      const result = await produce({ theme, keywords, mix, usedKeys: keys, existingIds: ids });
      const accepted = result.accepted.map(({ card, links, grade }) => ({ card, links, grade, theme, addedOn }));
      accepted.forEach(claim);
      pool.push(...accepted);
      rounds.push({ ...result, theme, reasoning, accepted });
      console.error(`Round ${n} "${theme}": kept ${accepted.length} of ${result.generated} cards written.`);
    } catch (err) {
      error = err.message;
      console.error(`Refill stopped in round ${n}: ${error}`);
      break;
    }
  }

  return { pool, rounds, error };
}

/**
 * Choose this week's cards: oldest first, up to TARGET_MIX per category, with
 * cards on `priorityTheme` (a manual override) ahead of the rest.
 */
function selectForWeek(pool, priorityTheme = null) {
  const first = pool.filter((e) => priorityTheme && e.theme === priorityTheme);
  const ordered = [...first, ...pool.filter((e) => !first.includes(e))];
  const counts = {};
  const selected = ordered.filter(({ card }) => {
    counts[card.category] = (counts[card.category] || 0) + 1;
    return counts[card.category] <= (TARGET_MIX[card.category] || 0);
  });
  return { selected, remaining: pool.filter((e) => !selected.includes(e)) };
}

/** The theme most of the given cards belong to; ties go to the earliest. */
function mainTheme(entries) {
  const counts = new Map();
  for (const { theme } of entries) counts.set(theme, (counts.get(theme) || 0) + 1);
  return [...counts].reduce((best, cur) => (cur[1] > best[1] ? cur : best))[0];
}

module.exports = {
  TARGET_MIX,
  CARDS_PER_WEEK,
  STOCK_WEEKS,
  MAX_ROUNDS,
  countByCategory,
  usableStock,
  loadStock,
  saveStock,
  roundMix,
  refill,
  selectForWeek,
  mainTheme,
};
