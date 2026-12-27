import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inspect, reserve } from '../src/vision.js';
import { usage, utcDay } from '../src/vision-quota.js';
import { remoteBatch, seal } from '../src/vision-link.js';
import backup from '../src/vision-backup.js';

const sql = new DatabaseSync(':memory:');
sql.exec('CREATE TABLE free_usage(day TEXT PRIMARY KEY,calls INTEGER NOT NULL)');
const prepare = (query, ...args) => ({
  bind: (...values) => prepare(query, ...values),
  first: async () => sql.prepare(query).get(...args),
  all: async () => ({ results: sql.prepare(query).all(...args) }),
  run: async () => sql.prepare(query).run(...args),
});
const calls = [];
let fail = [];
const ai = (slot) => ({
  async run(name, input) {
    assert.equal(name, '@cf/google/gemma-4-26b-a4b-it');
    calls.push(slot);
    if (fail[slot]) throw fail[slot];
    const count = input.response_format.json_schema.properties.photos.minItems;
    return { response: { photos: Array.from({ length: count }, (_, i) => ({
      n: i + 1, views: ['on'], clear: true, issues: [],
    })), conflict: false, summary: 'ok' } };
  },
});
const key = (i) => String(i).repeat(64);
const url = (i) => 'https://iphone-alert-vision.test-' + i + '.workers.dev/v1';
const config = (i) => JSON.stringify({ key: key(i), url: url(i) });
const env = { DB: { prepare }, AI: ai(0), VISION_PLAN: 'workers-free', TELEGRAM_TOKEN: 'never-forward',
  VISION_BACKUP_1: config(1), VISION_BACKUP_2: config(2) };
const worker = (body, i = 1, plan = 'workers-free') => backup.fetch(new Request(url(i), {
  method: 'POST', body, headers: { 'Content-Length': Buffer.byteLength(body) },
}), { AI: ai(i), VISION_KEY: key(i), VISION_PLAN: plan });
const photo = 'https://img.kleinanzeigen.de/test/x';
const data = { sources: [photo], model: 'phone', text: 'ok' };
const test = (n = 1) => inspect(env, Array(n).fill(photo), data.model, data.text);
const reset = () => { sql.exec('DELETE FROM free_usage'); calls.length = 0; fail = []; };
const fakeFetch = async (uri, init) => {
  assert.equal(init.redirect, 'manual');
  if (uri.startsWith(photo)) return new Response(Uint8Array.of(255, 216, 255), { headers: { 'Content-Type': 'image/jpeg' } });
  const slot = [1, 2].find((i) => uri === url(i));
  assert.ok(slot);
  assert.doesNotMatch(init.body, /never-forward|file_id|TELEGRAM|api.telegram/);
  return worker(init.body, slot);
};
globalThis.fetch = fakeFetch;
const unlimited = await test(4);
assert.deepEqual(unlimited.photos.map((p) => p.n), [1, 2, 3, 4]);
assert.deepEqual(calls, [0, 0]);
reset();
const now = Date.now();
const today = utcDay(now);
const fill = (slot, n) => sql.prepare('INSERT INTO free_usage VALUES (?,?)').run(today + (slot ? ':ai' + slot : ''), n);
fill(0, 215);
fill(1, 215);
assert.equal((await test(8)).photos.length, 8);
assert.deepEqual(calls, [0, 1, 2]);
assert.match(await usage(env), /Основной 216.*\nРезерв 1 216.*\nРезерв 2 1/);
assert.ok((await inspect(env, [{ file_id: 'private' }], 'phone', '')).error);
assert.deepEqual(calls, [0, 1, 2]);
sql.exec('UPDATE free_usage SET calls=216');
assert.match((await test()).error, /лимит/);
assert.deepEqual(calls, [0, 1, 2]);
reset();
fail = [Object.assign(Error('quota'), { internalCode: 3036 }), Error('3036: account limited')];
assert.equal((await test(6)).photos.length, 6);
assert.deepEqual(calls, [0, 1, 2, 2]);
assert.equal((await usage(env)).match(/исчерпана/g).length, 2);
fail[2] = { code: '3036' };
assert.match((await test()).error, /лимит/);
assert.match((await test()).error, /лимит/);
assert.deepEqual(calls, [0, 1, 2, 2, 2]);
const clock = Date.now;
try {
  Date.now = () => Date.parse(today + 'T00:00:00Z') + 86400000;
  fail = [];
  // Запрос подписывается после полуночи, а резерв получен за 1 мс до неё.
  const previousDay = Date.now() - 1;
  const beforeMidnight = calls.length;
  await assert.rejects(remoteBatch(config(1), data, previousDay), /backup/);
  assert.equal(calls.length, beforeMidnight);
  assert.equal((await test()).photos.length, 1);
  assert.equal(calls.at(-1), 0);
} finally { Date.now = clock; }
// Два долгих отказа 3036. У каждого резерва свои 15 секунд на доставку запроса.
reset();
try {
  let time = Date.parse(today + 'T11:00:00Z');
  Date.now = () => time;
  const slowLimit = { get internalCode() { time += 16000; return 3036; } };
  fail = [slowLimit, slowLimit];
  assert.equal((await test()).photos.length, 1);
  assert.deepEqual(calls, [0, 1, 2]);
} finally { Date.now = clock; }
for (const error of [Error('429'), { code: 3040 }, Error('timeout'), Error('text 3036: other'), Error('5035: paid')]) {
  reset();
  fail[0] = error;
  assert.ok((await test()).error);
  fail = [];
  assert.equal((await test()).photos.length, 1);
  assert.deepEqual(calls, [0, 0]);
}
reset();
fill(0, 215);
assert.equal((await Promise.all(Array.from({ length: 10 }, () => reserve(env, 1)))).filter(Boolean).length, 1);
assert.equal((await inspect({ ...env, VISION_PLAN: 'paid' }, [photo], '', '')).photos.length, 0);
assert.equal((await remoteBatch(config(1), { ping: true })).ready, true);
const packet = (payload, at = Date.now()) => seal(key(1), { nonce: crypto.randomUUID(), at, data: payload });
const valid = await packet(data);
assert.equal((await worker(valid.replace('phone', 'watch'))).status, 403);
assert.equal((await worker(valid, 2)).status, 403);
assert.equal((await worker(valid, 1, 'paid')).status, 404);
assert.equal((await worker(await packet(data, now - 30000))).status, 403);
for (const sources of [[], Array(4).fill(photo), ['https://example.com/x'], [{ file_id: 'private' }]]) {
  assert.equal((await worker(await packet({ ...data, sources }))).status, 400);
}
for (const status of [302, 429, 500]) {
  globalThis.fetch = async () => new Response(null, { status });
  assert.ok((await test()).error);
  assert.doesNotMatch(await usage(env), /исчерпана/);
}
globalThis.fetch = async () => new Response(await seal(key(1), { nonce: 'wrong', result: { limited: true } }));
await assert.rejects(remoteBatch(config(1), data), /reply/);
assert.deepEqual(calls, []);
console.log('PASS vision failover, UTC reset, limits, authentication, privacy and transient errors');
