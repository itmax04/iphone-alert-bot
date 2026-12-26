import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { conditionRank, mixByCondition, reportRank } from '../src/priority.js';
import { enqueue, processOne } from '../src/inspection.js';
import { digest } from '../src/trading.js';
import { profile } from '../src/resale.js';

const item = { title: 'iPhone 16 Pro', description: 'Leichte Kratzer am Rahmen', price: 500, negotiable: true };
const clean = (health) => ({ health, faults: [], blocked: false });
for (const [health, rank] of [
  [100, 1],
  [90, 1],
  [89, 2],
  [85, 2],
  [84, 5],
  [null, 4],
]) {
  assert.equal(conditionRank(clean(health), item, false), rank);
}
const wear = { ...item, description: 'Akku 95%. Gebrauchsspuren am Rahmen' };
assert.equal(conditionRank(profile(wear.description), wear, false), 5);
assert.equal(conditionRank(profile(wear.description), wear, true), 3);
assert.equal(conditionRank(clean(95), { ...item, description: 'Keine Gebrauchsspuren am Rahmen' }, false), 1);
assert.equal(conditionRank(clean(95), { ...item, description: 'Starke Gebrauchsspuren am Rahmen' }, true), 5);
const scratches = profile('Akku 88%. Leichte Kratzer am Rahmen.');
assert.equal(conditionRank(scratches, item, true), 3);
assert.equal(conditionRank(scratches, item, false), 5);
for (const description of ['Tiefe Kratzer am Rahmen', 'Kratzer am Display', 'Kratzer', 'Kratzer auf Kameraglas']) {
  assert.equal(conditionRank(scratches, { ...item, description }, true), 5);
}
const r = {
  item,
  state: clean(92),
  vision: { total: 1, photos: [{ issues: [] }] },
  decision: { offer: 450 },
  reasons: [],
  textFaults: [],
};
assert.equal(reportRank(r), 1);
for (const patch of [
  { repeat: 'copy' },
  { state: { ...clean(95), blocked: true } },
  { vision: { ...r.vision, error: 'quota' } },
  { reasons: ['ёмкость аккумулятора расходится'] },
  { state: { ...clean(90), faults: ['display'] } },
])
  assert.equal(reportRank({ ...r, ...patch }), 5);
const photo = (certain, note) => ({
  ...r,
  state: { ...clean(88), faults: ['frame'] },
  vision: { total: 1, photos: [{ issues: [{ certain, part: 'frame', note }] }] },
});
assert.equal(reportRank(photo(true, 'царапины на нижней рамке')), 3);
assert.equal(reportRank(photo(false, 'царапины на нижней рамке')), 5);
assert.equal(reportRank(photo(true, 'вмятина на рамке')), 5);
const rows = Array.from({ length: 100 }, (_, i) => ({ sent_at: i, rank: i < 80 ? 1 : 5 }));
const mixed = mixByCondition(rows);
assert.equal(new Set(mixed).size, 100);
for (let i = 0; i < 100; i += 5)
  assert.deepEqual(
    mixed.slice(i, i + 5).map((r) => r.rank),
    [1, 1, 1, 1, 5],
  );
assert.deepEqual(
  mixByCondition(rows.slice(-2)).map((r) => r.sent_at),
  [99, 98],
);
assert.equal(mixByCondition(rows.slice(0, 9)).length, 9);

const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
sql.exec(`INSERT INTO settings VALUES('mode','"send"')`);
const prepare = (query, args = []) => ({
  bind: (...v) => prepare(query, v),
  first: async () => sql.prepare(query).get(...args) || null,
  all: async () => ({ results: sql.prepare(query).all(...args) }),
  run: async () => sql.prepare(query).run(...args),
});
const env = {
  DB: { prepare, batch: async (a) => Promise.all(a.map((x) => x.run())) },
  TELEGRAM_TOKEN: 'mock',
  TELEGRAM_CHAT_ID: 1,
};
const now = Math.floor(Date.now() / 300000) * 300000;
const requests = [],
  messages = [];
globalThis.fetch = async (url, options) => {
  if (url === 'https://api.telegram.org/botmock/sendMessage') {
    messages.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  }
  assert.ok(url.startsWith('https://www.kleinanzeigen.de/s-anzeige/'));
  requests.push(+url.split('/').at(-1));
  return new Response('', { status: 404 });
};
const ranks = [5, 2, 3, 1, 1, 5, 2, 1];
for (const [i, rank] of ranks.entries()) {
  const data = { ...item, id: 'ka:' + i, url: 'https://www.kleinanzeigen.de/s-anzeige/' + i };
  const state = rank === 3 ? scratches : clean(rank === 1 ? 92 : rank === 2 ? 85 : 81);
  await enqueue(
    env.DB,
    data,
    { model: item.title, variant: '128 GB', category: 'iphone' },
    { id: 'ph-be' },
    now + i - 500,
    state,
    { haggle: 20 },
    [],
  ).run();
}
for (let i = 0; i < 8; i++) await processOne(env, now + i * 60000);
assert.deepEqual(
  requests.map((i) => ranks[i]),
  [1, 1, 1, 2, 5, 2, 3, 5],
);
assert.equal(new Set(requests).size, 8);
for (const [i, rank] of ranks.entries()) {
  const state = rank === 3 ? scratches : clean(rank === 1 ? 92 : rank === 2 ? 85 : 81);
  const report = { ...r, sellerWeight: i === 7 ? 8 : 0, state, textFaults: state.faults, ...(i % 2 ? { conditionRank: rank } : {}) };
  sql.prepare('UPDATE inspections SET report=? WHERE id=?').run(JSON.stringify(report), 'ka:' + i);
  sql
    .prepare("INSERT INTO items(id,city,model,price,class,sent_at) VALUES(?,?,?,500,'review',?)")
    .run('ka:' + i, 'ph-be', item.title, now - i - 1);
}
await digest(env, now);
const buttons = messages[0].reply_markup.inline_keyboard.flat();
assert.equal(buttons.length, 8);
assert.equal(buttons[0].callback_data, 'again:ka:7');
assert.deepEqual(
  buttons.map((b) => b.text.startsWith('⭐')),
  [true, true, true, true, false, true, true, false],
);
assert.equal(messages[0].disable_notification, true);
console.log('PASS priority: 80/20, D1, old reports, safety, Telegram');
