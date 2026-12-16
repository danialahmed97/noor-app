// Offline tests for source-library.js. Run: node --test scripts/*.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('./source-library');
const { parseSource, sourceKey } = require('./verify-sources');

const BASMALA = 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ';
const ayah = (n, ruku, text) => ({ numberInSurah: n, ruku, text });
const QURAN = {
  arabic: [
    { number: 1, ayahs: [ayah(1, 1, BASMALA)] },
    {
      number: 2,
      ayahs: [
        ayah(1, 2, `${BASMALA} ذَٰلِكَ الْكِتَابُ لَا رَيْبَ فِيهِ`),
        ayah(2, 2, 'رَبَّنَا آتِنَا فِي الدُّنْيَا حَسَنَةً وَفِي الْآخِرَةِ حَسَنَةً'),
        ayah(3, 3, 'وَاسْتَعِينُوا بِالصَّبْرِ وَالصَّلَاةِ'),
      ],
    },
  ],
  english: [
    { ayahs: [{ text: 'In the name of Allah' }] },
    {
      ayahs: [
        { text: `This is the Book about which there is no doubt. ${'It is a guidance. '.repeat(25)}` },
        { text: 'Our Lord, give us in this world good and in the Hereafter good.' },
        { text: 'And seek help through patience and prayer, and indeed, it is difficult.' },
      ],
    },
  ],
};

const COLLECTION = { key: 'tirmidhi', name: "Jami' at-Tirmidhi", graded: true };
const CHAIN = 'حَدَّثَنَا قُتَيْبَةُ عَنْ أَبِي هُرَيْرَةَ قَالَ رَسُولُ اللَّهِ صلى الله عليه وسلم ';
const PATIENCE = 'الصَّبْرُ عِنْدَ الصَّدْمَةِ الأُولَى مِنْ كُلِّ مُصِيبَةٍ';
const hadith = (n, english, arabic, grade = 'Sahih') => ({
  en: { hadithnumber: n, text: english, grades: [{ name: 'Al-Albani', grade }], reference: { book: 1 } },
  ar: { hadithnumber: n, text: CHAIN + arabic },
});
const LONG = 'The Messenger of Allah said that patience is at the first stroke of any calamity';
const HADITHS = [
  hadith(1, `${LONG}.`, PATIENCE),
  hadith(2, `${LONG}, in another wording.`, `${PATIENCE} قَالَ أَبُو عِيسَى هَذَا حَدِيثٌ غَرِيبٌ مِنْ هَذَا الْوَجْهِ`),
  hadith(3, `${LONG}, with a weak chain.`, 'كَلاَمٌ آخَرُ تَمَامًا فِي هَذَا الْبَابِ', 'Daif'),
  hadith(4, 'The Prophet used to say: "O Allah, I ask You for patience and for guidance."', 'اللَّهُمَّ إِنِّي أَسْأَلُكَ الصَّبْرَ وَالْهُدَى وَالتُّقَى'),
  hadith(5.2, `${LONG}, with a number that cannot be cited.`, 'نَصٌّ آخَرُ لاَ يُشْبِهُ غَيْرَهُ أَبَدًا'),
  hadith(6, 'A man said to Abu Bakr that O Allah is how one begins, and patience is how one ends it.', 'اللَّهُمَّ كَلِمَةٌ ذَكَرَهَا رَجُلٌ لِصَاحِبِهِ'),
];
const items = [
  ...lib.quranItems(QURAN),
  ...lib.hadithItems(COLLECTION, {
    english: { metadata: { sections: { 1: 'Patience' } }, hadiths: HADITHS.map((h) => h.en) },
    arabic: { hadiths: HADITHS.map((h) => h.ar) },
  }),
];
const find = (mix, over = {}) =>
  lib.findCandidates(items, { keywords: ['patien'], mix, usedKeys: new Set(), ...over }).map((c) => c.item.key);

test('only graded hadith with a citable number are offered, under the right categories', () => {
  const keys = items.filter((i) => i.kind === 'hadith').map((i) => i.key);
  assert.deepEqual(keys, ['tirmidhi:1', 'tirmidhi:2', 'tirmidhi:4', 'tirmidhi:6']);
  const categories = (key) => items.find((i) => i.key === key).categories;
  assert.ok(categories('tirmidhi:4').includes('Dua'));
  assert.ok(!categories('tirmidhi:6').includes('Dua')); // mentions "O Allah" but teaches no dua
});

test('every citation parses back to its own source', () => {
  for (const i of items) assert.equal(sourceKey(parseSource(i.source)[0]), i.key);
});

test('Quran items drop the added basmala, carry context, and form ruku passages', () => {
  const story = items.find((i) => i.covers);
  assert.equal(story.source, 'Surah Al-Baqarah • 2:1–2');
  assert.ok(story.arabic.startsWith('ذَٰلِكَ'));
  const dua = items.find((i) => i.key === 'quran:2:2' && !i.covers);
  assert.deepEqual(dua.categories, ['Dua', 'Ayah']);
  assert.match(dua.context, /2:1 This is the Book[\s\S]*2:3 And seek help/);
});

test('candidates skip used sources, other copies of a hadith, and Arabic already shown', () => {
  assert.equal(find({ Hadith: 1 }).filter((k) => /:[12]$/.test(k)).length, 1); // same report twice
  assert.ok(!find({ Hadith: 1 }, { usedKeys: new Set(['tirmidhi:1']) }).some((k) => /:[12]$/.test(k)));
  assert.ok(!find({ Hadith: 1 }, { usedArabic: ['الصبر عند الصدمة الأولى'] }).some((k) => /:[12]$/.test(k)));
  // A passage is skipped when any ayah in it is already used.
  assert.deepEqual(find({ Story: 1 }, { keywords: ['guidance'] }), ['quran:2:1']);
  assert.deepEqual(find({ Story: 1 }, { keywords: ['guidance'], usedKeys: new Set(['quran:2:2']) }), []);
});

test('duas are offered even when none match the theme', () => {
  assert.deepEqual(find({ Dua: 1 }, { keywords: ['zzz'] }).sort(), ['quran:2:2', 'tirmidhi:4']);
});

test('exactExcerpt returns the spelling of the source, and only for continuous excerpts', () => {
  const source = 'قَالَ ‏ "‏ اللَّهُمَّ بَاعِدْ بَيْنِي وَبَيْنَ خَطَايَاىَ، كَمَا بَاعَدْتَ ‏"‏ ‏.‏';
  assert.equal(lib.exactExcerpt('اللهم باعد بيني وبين خطاياي', source), 'اللَّهُمَّ بَاعِدْ بَيْنِي وَبَيْنَ خَطَايَاىَ');
  assert.equal(lib.exactExcerpt('اللهم باعد كما باعدت', source), null);
  assert.equal(lib.exactExcerpt('', source), null);
});
