import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { profile, sample, writeSamples, compareMarkets } from '../src/resale.js';
import { recognizeOffer } from '../src/olx.js';
import { forecast } from '../src/forecast.js';
import { marketLines, alertTerms } from '../src/inspection.js';
const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const now = Date.now(),
  DAY = 86400000;
const model = 'iPhone 16 Pro',
  storage = '128 GB';
const item = {
  id: 'ka:12',
  model,
  storage,
  category: 'iphone',
  feed: 'ph-be',
  price: 350,
  title: model,
  description: '',
};
const rate = { uahPerEur: 50, fetchedAt: now };
let plan;
const prep = (s, a = []) => ({
  bind: (...v) => prep(s, v),
  first: async () => sql.prepare(s).get(...a),
  run: async () => sql.prepare(s).run(...a),
  all: async () => {
    if (s.includes("FROM samples WHERE country='UA'"))
      plan = sql
        .prepare('EXPLAIN QUERY PLAN ' + s)
        .all(...a)
        .map((row) => row.detail)
        .join(' ');
    return { results: sql.prepare(s).all(...a) };
  },
});
const env = { DB: { prepare: prep } };
sql.exec("INSERT INTO market VALUES ('_meta','*',0,0,0,1)");
const url = (n) => 'https://www.olx.ua/d/uk/obyavlenie/phone-ID' + n + '.html';
const make = (id, price, h = 90, faults = 'ok') =>
  sample('UA', id, model, storage, '', price, url(id), now, {
    key: faults,
    health: h,
    faults: faults === 'ok' ? [] : faults.split('+'),
  });
const rows = [25000, 26000, 27000, 28000, 29000].map((p, i) => make(i + 1, p, 88 + i));
const ctx = { rate, sel: { haggle: 10 }, filter: {} };
async function compare(state, live = null, product = item) {
  const { markets, uaRows } = await compareMarkets(env.DB, product, state, rate, now, live);
  const r = {
    item: product,
    markets,
    state,
    textFaults: state.faults,
    vision: { photos: [] },
    reasons: [],
    decision: { goal: 100, offer: 350, extra: 6, cls: 'review' },
  };
  r.forecast = await forecast(env, r, now, null, { ...ctx, uaRows });
  return { r, q: r.forecast.markets.UA, guide: r.forecast.olx, html: marketLines(r).join('\n') };
}
assert.equal(profile('Акумулятор 87%').health, 87);
assert.equal(profile('АКБ 88%, заряд батареї 50%').health, 88);
assert.equal(profile('Заряд батареї 50%. АКБ 88%').health, 88);
assert.equal(profile('Заряд батареї 50%').health, null);
assert.equal(profile('без подряпин та тріщин').key, 'ok');
assert.equal(profile('keine Kratzer oder Dellen').key, 'ok');
assert.equal(
  recognizeOffer({ title: 'iPhone 16 Pro 256 GB', params: [{ key: 'storage', value: { label: '128 ГБ' } }] }),
  null,
);
const state = profile('', 90);
const badRows = [
  make(7, 1000),
  make(8, 110000),
  make(9, 24000, 72, 'battery'),
  make(10, 18000, 90, 'back'),
  make(11, 19999, null),
  make(12, 25100, 100),
];
const exact = await compare(state, rows.concat(badRows));
assert.equal(exact.guide.n, 5);
assert.equal(exact.q.gross, 494);
assert.equal(exact.q.net, 470);
assert.equal(alertTerms(exact.r).profit, 120);
assert.equal(exact.guide.examples[0].health, 90);
assert.equal(exact.html.match(/<a href=/g).length, 3);
assert.match(exact.html, /АКБ 90%/);
assert.match(exact.html, /494 €/);
assert.doesNotMatch(exact.html, /ID(7|8|9|10|11|12)\.html/);
const foreign = rows.map((r) => r.slice());
foreign[0][3] = '256 GB';
foreign[1][2] = 'iPhone 16';
foreign[2][8] = now - 5 * DAY;
foreign[3][7] = 'https://www.olx.ua.bad.invalid/';
foreign[4][7] = url(1) + '" onclick="x';
assert.equal((await compare(state, foreign)).guide, null);
const scarce = await compare(state, [...rows.slice(0, 3), rows[0], rows[1]]);
assert.equal(scarce.guide.n, 3);
assert.equal(scarce.q, undefined);
assert.match(scarce.html, /мало|меньше 5/i);
assert.equal((await compare(state, rows, { ...item, storage: null })).guide, null);
const broken = profile('Rückglas gesprungen', 90);
const adjusted = await compare(broken, rows);
assert.equal(adjusted.r.markets.UA, null);
assert.equal(adjusted.q.gross, Math.floor((26000 * 0.88 * 0.95) / 50));
assert.equal(adjusted.q.confidence, 'низкая');
assert.match(adjusted.html, /заднее стекло/);
assert.match(adjusted.html, /поправ/i);
const same = await compare(
  broken,
  rows.map((r) => r.map((v, i) => (i === 4 ? 'back' : v))),
);
assert.equal(same.q.gross, 494);
const worn = await compare(
  profile('', 82),
  rows.map((r) => r.map((v, i) => (i === 5 ? null : v))),
);
assert.equal(worn.q.gross, Math.floor((26000 * 0.95 * 0.95) / 50));
assert.match(worn.html, /АКБ \?/);
await writeSamples(
  env.DB,
  rows.concat(
    badRows,
    foreign.slice(0, 3).map((r, i) => r.map((v, k) => (k === 1 ? String(101 + i) : v))),
  ),
).run();
const low = rows.map((r, i) => make(200 + i, r[6], 79, 'battery'));
const degraded = await compare(profile('', 60), low, { ...item, price: 365 });
assert.equal(degraded.guide.p25, 24700);
assert.equal(degraded.q.gross, 469);
assert.equal(alertTerms(degraded.r), null);
assert.equal((await compare(profile('', 79), low)).guide.p25, 26000);
const stored = await compare(state);
assert.match(plan, /sample_match.*faults=.*seen>/);
assert.deepEqual(stored.guide, exact.guide);
assert.deepEqual((await compare(broken)).guide, (await compare(broken, rows.concat(badRows))).guide);
assert.equal(stored.q.gross, exact.q.gross);
const unknown = await compare(profile(''), rows);
assert.equal(unknown.q.confidence, 'низкая');
assert.match(unknown.html, /АКБ устройства неизвестна/);
const noRate = await forecast(env, exact.r, now, null, {
  ...ctx,
  rate: null,
  uaRows: (await compareMarkets(env.DB, item, state, rate, now, rows)).uaRows,
});
assert.equal(noRate.olx.used, false);
assert.equal(noRate.markets.UA, undefined);
const different = await compare(
  profile('', 82),
  rows.map((r) => r.map((v, i) => (i === 5 ? 88 : v))),
);
assert.equal(different.q.gross, Math.floor((26000 * 0.97 * 0.95) / 50));
const mixed = await compare(broken, [...rows.slice(0, 4), make(32, 24500, 90, 'back'), make(33, 21000, 90, 'display')]);
assert.equal(mixed.guide.n, 5);
assert.equal(mixed.guide.same, 1);
assert.equal(mixed.guide.examples[0].price, 24500);
assert.equal(mixed.guide.examples[0].ask, 24500);
const mismatch = { ...exact.r, reasons: ['объём памяти расходится'] };
mismatch.forecast = await forecast(env, mismatch, now, null, {
  ...ctx,
  uaRows: (await compareMarkets(env.DB, item, state, rate, now, rows)).uaRows,
});
assert.equal(mismatch.forecast.olx, null);
assert.equal(alertTerms(mismatch), null);
console.log('PASS OLX comparisons, storage, health, defects, links, expenses, live/cache parity');
