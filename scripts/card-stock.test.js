// Offline tests for card-stock.js. Run: node --test scripts/*.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('./card-stock');

let nextId = 0;
function entries(mix, theme = 'Old') {
  return Object.entries(mix).flatMap(([category, n]) =>
    Array.from({ length: n }, () => {
      const id = ++nextId;
      return {
        card: { id: `${category.toLowerCase()}_${id}`, category, source: `Sahih Muslim • #${id}` },
        links: [],
        grade: null,
        theme,
        addedOn: '2026-01-01',
      };
    })
  );
}
const weeks = (n) => Object.fromEntries(Object.entries(s.TARGET_MIX).map(([c, k]) => [c, k * n]));

// Runs refill with a fake producer that accepts everything unless told otherwise.
async function run({ stock = [], overrideTheme = null, produce, usedKeys = new Set() }) {
  const requests = [];
  const result = await s.refill({
    stock,
    overrideTheme,
    usedKeys,
    existingIds: new Set(),
    pickTheme: async (soFar, override) => ({ theme: override || `Theme ${soFar.length + 1}`, reasoning: 'r', keywords: [] }),
    produce: async (req) => {
      requests.push({ ...req, usedKeys: new Set(req.usedKeys) });
      if (produce) return produce(req, requests.length);
      const accepted = entries(req.mix);
      return { accepted, rejected: [], rewritten: 0, generated: accepted.length };
    },
  });
  return { ...result, requests };
}

test('a normal week replaces exactly the cards it publishes', async () => {
  const { pool, requests } = await run({ stock: entries(weeks(2)) });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].mix, s.TARGET_MIX);
  const { selected, remaining } = s.selectForWeek(pool);
  assert.equal(selected.length, 15);
  assert.equal(remaining.length, 30);
});

test('an empty stock is filled over several rounds, each with its own theme', async () => {
  const { pool, rounds } = await run({});
  assert.ok(pool.length > 40 && pool.length <= 45); // a shortfall under 5 waits a week
  assert.equal(new Set(rounds.map((r) => r.theme)).size, rounds.length);
});

test('a full week still publishes when the refill fails completely', async () => {
  const { pool, error } = await run({
    stock: entries(weeks(2)),
    produce: async () => {
      throw new Error('API down');
    },
  });
  assert.equal(error, 'API down');
  const { selected, remaining } = s.selectForWeek(pool);
  assert.equal(selected.length, 15);
  assert.equal(remaining.length, 15);
});

test('cards from earlier rounds survive a later failure, and fewer than 10 are kept', async () => {
  const { pool, error } = await run({
    produce: async (req, n) => {
      if (n > 1) throw new Error('API down');
      return { accepted: entries({ Story: 4 }), rejected: [], rewritten: 0, generated: 22 };
    },
  });
  assert.equal(error, 'API down');
  assert.equal(s.selectForWeek(pool).selected.length, 4);
});

test('rounds are limited, and a small shortfall waits for next week', async () => {
  const none = async () => ({ accepted: [], rejected: [], rewritten: 0, generated: 15 });
  assert.equal((await run({ produce: none })).requests.length, s.MAX_ROUNDS);

  const nearlyFull = entries(weeks(3)).slice(4);
  assert.equal((await run({ stock: nearlyFull })).requests.length, 0);
});

test('later requests exclude sources already in stock', async () => {
  const stock = entries(weeks(2));
  const { requests } = await run({ stock, usedKeys: new Set(['muslim:999999']) });
  assert.ok(requests[0].usedKeys.has('muslim:999999'));
  assert.ok(requests[0].usedKeys.has(`muslim:${stock[0].card.source.match(/\d+/)[0]}`));
});

test('an override theme is generated and published the same week', async () => {
  const { pool } = await run({
    stock: entries(weeks(3)),
    overrideTheme: 'Ramadan',
  });
  const { selected, remaining } = s.selectForWeek(pool, 'Ramadan');
  assert.equal(selected.length, 15);
  assert.ok(selected.every((e) => e.theme === 'Ramadan'));
  assert.equal(remaining.length, 45); // nothing already in stock is thrown away
});

test('stocked cards are removed once their id or source is in the app', () => {
  const [a, b, c] = entries({ Story: 3 });
  const kept = s.usableStock([a, b, c], {
    existingIds: new Set([a.card.id]),
    usedKeys: new Set([`muslim:${b.card.source.match(/\d+/)[0]}`]),
  });
  assert.deepEqual(kept, [c]);
});

test('mainTheme is the most common theme', () => {
  assert.equal(s.mainTheme([...entries({ Dua: 2 }, 'A'), ...entries({ Dua: 3 }, 'B')]), 'B');
  assert.equal(s.mainTheme([...entries({ Dua: 2 }, 'A'), ...entries({ Dua: 2 }, 'B')]), 'A');
});
