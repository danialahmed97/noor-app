// Offline tests for verify-sources.js. Run: node --test scripts/
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('./verify-sources');

// Minimal fake of the Quran and hadith data sources.
const FIXTURES = {
  'surah/2/': {
    data: [
      { ayahs: [{ numberInSurah: 152, text: 'فاذكروني أذكركم واشكروا لي ولا تكفرون' }] },
      { ayahs: [{ text: 'So remember Me; I will remember you. And be grateful to Me and do not deny Me.' }] },
    ],
  },
  'eng-muslim.min.json': {
    hadiths: [{ hadithnumber: 7138, arabicnumber: 2999, text: 'Suhaib reported... good in every affair', grades: [] }],
  },
  'ara-muslim.min.json': {
    hadiths: [{ hadithnumber: 7138, arabicnumber: 2999, text: 'عَجَبًا لِأَمْرِ الْمُؤْمِنِ إِنَّ أَمْرَهُ كُلَّهُ خَيْرٌ' }],
  },
  'eng-abudawud.min.json': {
    hadiths: [
      { hadithnumber: 1522, text: 'O Allah, help me...', grades: [{ name: 'Al-Albani', grade: 'Sahih' }] },
      { hadithnumber: 5073, text: 'Whatever favour...', grades: [{ name: 'Al-Albani', grade: 'Daif' }] },
    ],
  },
  'ara-abudawud.min.json': {
    hadiths: [
      { hadithnumber: 1522, text: 'اللَّهُمَّ أَعِنِّي عَلَى ذِكْرِكَ وَشُكْرِكَ وَحُسْنِ عِبَادَتِكَ' },
      { hadithnumber: 5073, text: 'اللَّهُمَّ مَا أَصْبَحَ بِي مِنْ نِعْمَةٍ' },
    ],
  },
};

let requests = 0;
async function fakeFetch(url) {
  requests++;
  const key = Object.keys(FIXTURES).find((k) => url.includes(k));
  if (!key) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => FIXTURES[key] };
}

const card = (over) => ({
  id: 'x',
  category: 'Ayah',
  arabic: null,
  translation: 't',
  explanation: 'e',
  tag: 'T',
  ...over,
});

test('parseSource handles Quran ranges, multiple refs and hadith numbers', () => {
  assert.deepEqual(v.parseSource('Surah Al-Kahf • 18:32–44'), [{ type: 'quran', surah: 18, from: 32, to: 44 }]);
  assert.equal(v.parseSource('Surah Al-Anbiya • 21:83–84; Surah Sad • 38:41–44').length, 2);
  assert.deepEqual(v.parseSource('Sahih Muslim • Book of Zuhd • #2999'), [
    { type: 'hadith', collection: 'muslim', number: 2999 },
  ]);
  assert.equal(v.parseSource('Sunan Abi Dawud • Witr • #1522')[0].collection, 'abudawud');
  assert.deepEqual(v.parseSource('Sirat Ibn Hisham'), []);
  assert.deepEqual(v.parseSource('Sahih Bukhari • Narrated by Ibn Umar'), []); // no number
  assert.deepEqual(v.parseSource('Al-Adab Al-Mufrad • Imam al-Bukhari • #701'), []);
  assert.deepEqual(v.parseSource('Derived from Sahih Bukhari • Book of Adhan • #660'), []);
  assert.deepEqual(v.parseSource('Sunan al-Tirmidhi • #3458 • Sunan Abu Dawud • #4023'), [
    { type: 'hadith', collection: 'tirmidhi', number: 3458 },
  ]);
  assert.deepEqual(v.parseSource('Sahih Muslim • 2564'), [{ type: 'hadith', collection: 'muslim', number: 2564 }]);
});

test('arabicMatch ignores diacritics and letter variants', () => {
  assert.equal(v.arabicMatch('فَاذْكُرُونِي أَذْكُرْكُمْ', 'فاذكروني أذكركم واشكروا لي'), 1);
  assert.ok(v.arabicMatch('بسم الله الرحمن الرحيم', 'فاذكروني أذكركم') < 0.5);
  assert.equal(v.arabicMatch('يَٰٓأَيُّهَا ٱلنَّاسُ', 'يا أيها الناس'), 1); // dagger alif
  assert.equal(v.arabicMatch('نِعْمَةَ اللَّهِ', 'وإن تعدوا نعمت الله'), 1); // rasm ت
  assert.equal(v.arabicMatch('استوصوا بالنساء', 'واستوصوا بالنساء خيرا'), 1); // leading و
  assert.equal(v.arabicMatch('التقوى هاهنا', 'التقوى ها هنا'), 1); // split word
});

test('assessGrades prefers al-Albani and rejects weak grades', () => {
  assert.equal(v.assessGrades([{ name: 'Al-Albani', grade: 'Hasan' }, { name: 'Zubair Ali Zai', grade: 'Daif' }]).accepted, true);
  assert.equal(v.assessGrades([{ name: 'Al-Albani', grade: 'Daif' }]).accepted, false);
  assert.equal(v.assessGrades([{ name: 'Al-Albani', grade: "Da'if Jiddan" }]).accepted, false);
  assert.equal(v.assessGrades([]).accepted, false);
});

test('verifyBatch accepts real citations and rejects bad ones with reasons', async () => {
  const cards = [
    card({ id: 'ayah_ok', arabic: 'فَاذْكُرُونِي أَذْكُرْكُمْ وَاشْكُرُوا لِي وَلَا تَكْفُرُونِ', source: 'Surah Al-Baqarah • 2:152' }),
    card({ id: 'hadith_ok', category: 'Hadith', arabic: 'عَجَبًا لِأَمْرِ الْمُؤْمِنِ', source: 'Sahih Muslim • Book of Zuhd • #2999' }),
    card({ id: 'story_dup', category: 'Story', source: 'Sahih Muslim • Book of Zuhd • #2999' }),
    card({ id: 'dua_weak', category: 'Dua', arabic: 'اللَّهُمَّ مَا أَصْبَحَ بِي مِنْ نِعْمَةٍ', source: 'Sunan Abu Dawud • Adab • #5073' }),
    card({ id: 'dua_used', category: 'Dua', arabic: 'اللَّهُمَّ أَعِنِّي', source: 'Sunan Abu Dawud • Witr • #1522' }),
    card({ id: 'ayah_wrong_arabic', arabic: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ', source: 'Surah Al-Baqarah • 2:152' }),
    card({ id: 'ayah_missing', source: 'Surah Al-Baqarah • 2:999' }),
    card({ id: 'hadith_missing', category: 'Hadith', source: 'Sahih Muslim • #99999' }),
    card({ id: 'story_unsourced', category: 'Story', source: 'Sirat Ibn Hisham' }),
  ];
  const usedKeys = new Set(['abudawud:1522']);
  const { verified, rejected } = await v.verifyBatch(cards, { usedKeys, fetchImpl: fakeFetch });

  assert.deepEqual(verified.map((x) => x.card.id), ['ayah_ok', 'hadith_ok']);
  assert.ok(verified[0].evidence.includes('Sahih International'));
  assert.equal(verified[1].links[0], 'https://sunnah.com/muslim:2999');

  const reason = Object.fromEntries(rejected.map((r) => [r.card.id, r.reason]));
  assert.match(reason.story_dup, /already used/);
  assert.match(reason.dua_weak, /not graded Sahih\/Hasan/);
  assert.match(reason.dua_used, /already used/);
  assert.match(reason.ayah_wrong_arabic, /Arabic text does not match/);
  assert.match(reason.ayah_missing, /does not exist/);
  assert.match(reason.hadith_missing, /does not exist/);
  assert.match(reason.story_unsourced, /not a Quran reference/);
});

test('verifyBatch fails closed when a data source is unreachable', async () => {
  const down = async () => {
    throw new Error('network down');
  };
  await assert.rejects(
    v.verifyBatch([card({ source: 'Surah Al-Baqarah • 2:152', arabic: 'فاذكروني' })], { fetchImpl: down }),
    /network down/
  );
});

test('rate limits are retried, then succeed', async () => {
  let n = 0;
  const flaky = async (url) => {
    n++;
    if (n <= 2) return { ok: false, status: 429, json: async () => ({}) };
    return fakeFetch(url);
  };
  const { verified } = await v.verifyBatch(
    [card({ source: 'Surah Al-Baqarah • 2:152', arabic: 'فاذكروني أذكركم' })],
    { fetchImpl: flaky, retryDelayMs: 1 }
  );
  assert.equal(verified.length, 1);
});

test('existingSourceKeys reads sources from content.js text', () => {
  const keys = v.existingSourceKeys('source: "Surah Saba • 34:13",\n source: "Sunan Abu Dawud • Witr • #1522",');
  assert.deepEqual([...keys].sort(), ['abudawud:1522', 'quran:34:13']);
});
