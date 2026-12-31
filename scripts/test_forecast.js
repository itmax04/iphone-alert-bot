import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { adjustments, forecast } from '../src/forecast.js';
import { inspectionDrafts } from '../src/messages.js';
import { marketLines, reportParts } from '../src/inspection.js';
import { DAY, names } from '../src/resale.js';
import { tradeCallback, liveReport } from '../src/trading.js';

const now = Date.now();
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const prepare = (s, args = []) => ({
  bind: (...a) => prepare(s, a),
  first: async () => db.prepare(s).get(...args) ?? null,
  all: async () => ({ results: db.prepare(s).all(...args) }),
});
const env = { DB: { prepare }, TELEGRAM_TOKEN: 'test', TELEGRAM_CHAT_ID: 1, RESALE: 'strict' };
const setting = (key, value) => db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value));
setting('rate', { uahPerEur: 47.9354, fetchedAt: now });
const model = 'iPhone 16 Pro Max',
  storage = '256 GB';
const addMarket = (m, s, price, n = 20) =>
  db.prepare('INSERT INTO market VALUES(?,?,?,?,?,?)').run(m, s, price, price - 50, n, now);
const addOlx = (m, s, price, at = now, n = 36) =>
  db
    .prepare('INSERT INTO olx(model,storage,median,p25,n,updated_at,tried_at) VALUES(?,?,?,?,?,?,?)')
    .run(m, s, price, price - 100, n, at, at);
addMarket('_meta', '*', 0);
addMarket(model, storage, 700, 839);
addOlx(model, storage, 37250);
const item = {
  id: 'ka:42',
  category: 'iphone',
  model,
  storage,
  feed: 'ph-be',
  price: 650,
  title: model,
  description: '',
  location: 'Berlin',
  url: 'https://www.kleinanzeigen.de/s-anzeige/test/42-173-1',
};
const issue = { part: 'frame', certain: true, note: 'царапины на нижней рамке' };
const r = {
  at: now,
  item,
  ad: null,
  decision: { cls: 'review', goal: 100, extra: 0, offer: 650 },
  markets: { DE: null, UA: null },
  reasons: ['нет пяти сопоставимых предложений'],
  textFaults: [],
  state: { key: 'frame', health: 88, faults: ['frame'], blocked: false },
  vision: {
    total: 6,
    photos: [
      { n: 4, issues: [issue] },
      { n: 5, issues: [issue] },
      { n: 6, battery: 88, cycles: 693, issues: [] },
    ],
  },
};
setting('ua', { defect: { battery: 9000, scratches: 0 } });
const f = await forecast(env, r, now);
assert.equal(f.markets.DE.gross, 625);
assert.equal(f.markets.DE.margin, -25);
assert.equal(f.markets.UA.gross, 694);
assert.equal(f.markets.UA.margin, 26);
assert.equal(f.markets.UA.limit, 576);
assert.equal(f.markets.UA.uah, 33292);
assert.equal(f.offer, 575);
assert.equal(r.decision.cls, 'review');
assert.equal(f.markets.DE.confidence, 'низкая');
assert.deepEqual(adjustments(r), [
  ['scratches', 4],
  ['battery', 2],
]);
assert.deepEqual(adjustments({ ...r, state: { faults: ['battery'], health: 71 } }), [['battery', 15]]);
for (const part of Object.keys(names)) {
  const cuts = adjustments({ ...r, state: { faults: [part], health: 95 }, vision: { photos: [] } });
  assert.ok(cuts.length === 1 && cuts[0][1] > 0);
}
const lines = marketLines({ ...r, forecast: f }).join('\n');
assert.match(lines, /Германия ≈ 625/);
assert.match(lines, /Украина ≈ 694/);
assert.match(lines, /\+101 €/);
assert.doesNotMatch(lines, /Нет оценки|неизвестна/);
const texts = inspectionDrafts(r, f);
assert.match(texts.ask, /693 Ladezyklen/);
assert.match(texts.negotiation, /575 €/);
assert.match(texts.negotiation, /Foto 4/);
assert.match(texts.negotiation, /88 %/);
assert.doesNotMatch(texts.negotiation, /Gewinn|OLX|Reparatur kostet|Ukraine/);
for (const description of ['Festpreis', 'Preis ist fest', 'nicht verhandelbar', 'kein VB']) {
  const fixed = await forecast(env, { ...r, item: { ...item, description } }, now);
  assert.equal(fixed.offer, null);
  assert.equal(inspectionDrafts(r, fixed).negotiation, null);
}
setting('select', { haggle: 0 });
assert.equal((await forecast(env, r, now)).offer, null);
setting('select', { haggle: 20 });
setting('price', { max: 490 });
assert.equal((await forecast(env, r, now)).offer, null);
setting('price', {});
const blocked = { ...r, state: { ...r.state, blocked: true } };
const b = await forecast(env, blocked, now);
assert.equal(b.offer, null);
assert.equal(b.markets.DE.margin, null);
assert.equal(inspectionDrafts(blocked, b).negotiation, null);
const q = { p25: 620, n: 9, net: 589, fast: 558, healthMatch: true, latest: now };
const exact = await forecast(env, { ...r, markets: { DE: q } }, now);
assert.equal(exact.markets.DE.gross, 589);
assert.deepEqual(exact.markets.DE.notes, []);
const battery = await forecast(env, { ...r, markets: { DE: { ...q, healthMatch: false } } }, now);
assert.deepEqual(battery.markets.DE.notes, ['аккумулятор −2%']);
const live = await forecast(env, r, now, { n: 10, median: 30000, at: now });
assert.ok(live.markets.UA.gross < f.markets.UA.gross);
for (let i = 0; i < 3; i++) {
  addMarket('iPhone Test' + i, storage, 500);
  addOlx('iPhone Test' + i, storage, 27000);
}
addMarket('iPhone Test', storage, 500);
addOlx('iPhone Test', storage, 10000, now - 5 * DAY);
const fallback = await forecast(env, { ...r, item: { ...item, model: 'iPhone Test' } }, now);
assert.match(fallback.markets.UA.source, /соотношению/);
assert.ok(fallback.markets.UA.gross > fallback.markets.DE.gross);
const calls = [];
globalThis.fetch = async (url, init) => {
  assert.ok(url.startsWith('https://api.telegram.org/bottest/'));
  calls.push(JSON.parse(init.body));
  return Response.json({ ok: true, result: { message_id: calls.length } });
};
db.prepare('INSERT INTO inspections(id,data,updated,report) VALUES(?,?,?,?)').run(item.id, '{}', now, JSON.stringify(r));
await tradeCallback(env, 'again', item.id);
assert.match(calls[0].rich_message.html, /625 €/);
assert.equal(calls[0].disable_notification, true);
await tradeCallback(env, 'ask', item.id);
assert.match(calls[1].text, /575 €/);
assert.equal(calls[1].text.match(/<pre>/g).length, 2);
await liveReport(env, r, { partial: true });
assert.match(calls.at(-1).text, /694 €/);
assert.equal(calls.length, 3);
const old = {
  ...r,
  at: now - 15 * DAY,
  reasons: [],
  decision: { ...r.decision, cls: 'deal', marginEur: 300 },
  markets: { DE: { ...q, latest: now - 15 * DAY }, UA: null },
};
db.prepare('UPDATE inspections SET report=? WHERE id=?').run(JSON.stringify(old), item.id);
await tradeCallback(env, 'again', item.id);
assert.doesNotMatch(calls.at(-1).rich_message.html, /Отличная сделка|Проходит по цене/);
assert.match(calls.at(-1).rich_message.html, /На проверку/);
assert.match(calls.at(-1).rich_message.html, /625 €/);
console.log('PASS forecast, condition, battery, DE/UA, old buttons, seller drafts');

// DE ниже цели по аналогам, UA даёт сумму торга только по резервной оценке.
const mixed = { ...r, item: { ...item, price: 420 }, decision: { ...r.decision, cls: 'low', offer: 420, country: 'DE' },
  markets: { DE: { ...q, p25: 320 } }, reasons: [] };
mixed.forecast = await forecast(env, mixed, now);
assert.equal(mixed.forecast.offer, 395);
assert.equal(mixed.forecast.offerCountry, 'UA');
assert.match(reportParts(mixed).alert, /провер/i);
assert.match(reportParts(mixed).body.join(' '), /условн.*Украин/i);
const noPriceMismatch = { ...r, reasons: ['модель или версия не совпадает'] };
assert.equal(inspectionDrafts(noPriceMismatch, { ...f, markets: {}, offer: null }).negotiation, null);
