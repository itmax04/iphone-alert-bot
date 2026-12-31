// Локальная проверка ночного обхода OLX (src/olxsweep.js; node:sqlite, без сети): слоты, очередь ключей, остановка после
// отказов, ключи с вечной ошибкой и оборванные запуски не стопорят обход, миграция 009, чтение olx вместе с медианой
// и бюджет D1 runFeed.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { isOlxSlot, sweepOne } from '../src/olxsweep.js';
import { isRecheckSlot } from '../src/stale.js';
import { feedFor, runFeed, FEEDS, CRON_FAST, CRON_SLOW } from '../src/feeds.js';
import { priceData, marketMedian } from '../src/market.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};

const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(schema);
let queries = [];
let breakResult = false; // имитация обрыва запуска: результат не записался
const run = (st) => {
  queries.push(st.sql);
  if (breakResult && /^UPDATE olx/.test(st.sql)) throw new Error('обрыв');
  const s = sqlite.prepare(st.sql);
  return /^\s*(SELECT|WITH)/i.test(st.sql) ? s.all(...st.args) : s.run(...st.args);
};
const stmt = (sql, args = []) => ({
  sql, args, bind: (...a) => stmt(sql, a), run: async () => run(stmt(sql, args)),
  first: async () => run(stmt(sql, args))[0] ?? null, all: async () => ({ results: run(stmt(sql, args)) }),
});
const env = { DB: { prepare: (sql) => stmt(sql), batch: async (list) => list.forEach(run) }, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
const all = (sql, ...a) => sqlite.prepare(sql).all(...a);
const one = (sql, ...a) => sqlite.prepare(sql).get(...a);

// --- Миграция 009 даёт ту же таблицу, что schema.sql ---
const columns = (db) => db.prepare("SELECT name, type, \"notnull\" AS nn, dflt_value AS d, pk FROM pragma_table_info('olx') ORDER BY name").all();
const migrated = new DatabaseSync(':memory:');
migrated.exec(readFileSync(new URL('../db/migrations/009_olx.sql', import.meta.url), 'utf8'));
check('миграция 009 = schema.sql', [columns(migrated), columns(migrated).length], [columns(sqlite), 9]);

// --- Слоты: 00:00–01:00 и 06:00–07:00 по Берлину, 90 за ночь ---
const day = Date.UTC(2026, 10, 25, 23); // 00:00 по Берлину 26.11
let slots = { fast: 0, slow: 0, both: 0 };
const feedsSeen = new Set();
for (let t = 0; t < 24 * 60; t++) {
  const d = new Date(day + t * 60000);
  for (const slow of [false, true]) {
    if (slow && t % 2) continue;
    if (isOlxSlot(slow, d)) {
      slots[slow ? 'slow' : 'fast']++;
      if (isRecheckSlot(slow, d)) slots.both++;
    } else if (t < 60 || (t >= 360 && t < 420)) feedsSeen.add(feedFor(slow ? CRON_SLOW : CRON_FAST, d).id);
  }
}
check('слоты за сутки: 60 быстрых + 30 медленных, с перепроверками не пересекаются', slots, { fast: 60, slow: 30, both: 0 });
check('в часы обхода все 20 лент всё равно проверяются', feedsSeen.size, 20);
const at = (h, m) => new Date(Date.UTC(2026, 10, 25, h - 1, m)); // зима: UTC+1
check('границы слотов', [isOlxSlot(false, at(0, 1)), isOlxSlot(false, at(1, 1)), isOlxSlot(false, at(5, 59)), isOlxSlot(false, at(6, 59)), isOlxSlot(false, at(7, 1)), isOlxSlot(false, at(0, 2))], [true, false, false, true, false, false]);
check('летом — тоже по Берлину (UTC+2)', [isOlxSlot(false, new Date(Date.UTC(2026, 6, 1, 4, 1))), isOlxSlot(false, new Date(Date.UTC(2026, 6, 1, 5, 1)))], [true, false]);

// --- Обход ---
let status = () => 200; // (строка поиска, offset) → код ответа OLX
let requests = [];
let seq = 0;
const offers = (n, name = 'iPhone 14') => Array.from({ length: n }, (_, i) => ({
  id: ++seq, title: `${name} 128`, url: `https://www.olx.ua/d/uk/obyavlenie/x-ID${seq}.html`, business: false, location: { city: { name: 'Київ' } },
  params: [{ key: 'price', value: { value: 20000 + i * 1000, currency: 'UAH' } }, { key: 'state', value: { key: 'used' } }, { key: 'storage', value: { label: '128 ГБ' } }],
}));
let feedHtml = '';
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname === 'www.olx.ua') {
    const q = u.searchParams.get('query');
    requests.push(q);
    const code = status(q, Number(u.searchParams.get('offset')));
    return { ok: code === 200, status: code, json: async () => ({ data: u.searchParams.get('offset') === '0' ? offers(6, q.startsWith('iphone 13') ? 'iPhone 13' : 'iPhone 14') : [] }) };
  }
  if (u.hostname === 'www.kleinanzeigen.de') return { ok: true, status: 200, text: async () => `<ul id="srchrslt-adtable">${feedHtml}</ul>` };
  throw new Error(`unexpected fetch ${url}`);
};
const NIGHT = Date.UTC(2026, 10, 26, 23); // 00:00 по Берлину 27.11
const night = (k) => NIGHT + k * 86400000;
const setRate = () => sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('rate', ?)").run(JSON.stringify({ uahPerEur: 50, fetchedAt: Date.now() }));
setRate();
const addKey = (model, storage, count) => sqlite.prepare('INSERT INTO market (model, storage, median, p25, count, updated_at) VALUES (?, ?, 600, 500, ?, 0)').run(model, storage, count);
addKey('_meta', '*', 0);
addKey('iPhone 14', '128 GB', 90);
addKey('iPhone 14', '*', 95); // модель с вариантами целиком не спрашиваем
addKey('Apple Watch Ultra 2 49mm', '*', 40); // вариантов нет — спрашиваем как '*'
addKey('iPhone 13', '128 GB', 80);
addKey('iPhone 12', '64 GB', 4); // мало цен — не спрашиваем

const row = (model, storage) => ({ ...one('SELECT n, p25, median, updated_at, tried_at, error, fails FROM olx WHERE model = ? AND storage = ?', model, storage) });
queries = [];
let r = await sweepOne(env, NIGHT);
check('первым — самая частая пара', [r.model, r.storage, r.n, requests.length], ['iPhone 14', '128 GB', 6, 2]);
check('записано: p25 и медиана ₴, без ошибки', row('iPhone 14', '128 GB'), { n: 6, p25: 21250, median: 22500, updated_at: NIGHT, tried_at: NIGHT, error: null, fails: 0 });
check('запросов D1 на ключ: остановка, очередь, отметка, курс, результат', queries.length, 5);
status = (q, offset) => (offset ? 500 : 200);
r = await sweepOne(env, NIGHT + 60000);
check('одна страница из двух — сохраняем с пометкой partial', [r.model, r.partial, row('iPhone 13', '128 GB').error, row('iPhone 13', '128 GB').n], ['iPhone 13', true, 'partial', 6]);
status = () => 200;
requests = [];
r = await sweepOne(env, NIGHT + 120000);
check('Apple Watch Ultra — ключом \'*\', без варианта в запросе', [r.model, r.storage, requests[0]], ['Apple Watch Ultra 2 49mm', '*', 'apple watch ultra 2']);
check('всё свежее — спрашивать нечего, на OLX не ходим', [await sweepOne(env, NIGHT + 180000), requests.length], [null, 2]);
check('тот же ключ — не раньше чем через 20 ч', [await sweepOne(env, NIGHT + 19 * 3600e3), (await sweepOne(env, night(1)))?.model], [null, 'iPhone 14']);

// Отказ: прежние цены и updated_at остаются.
sqlite.exec('DELETE FROM olx');
await sweepOne(env, night(1));
status = () => 403;
const good = row('iPhone 14', '128 GB');
sqlite.prepare('UPDATE olx SET tried_at = 0').run();
sqlite.prepare("INSERT INTO olx (model, storage, n, tried_at) VALUES ('iPhone 13', '128 GB', 0, ?), ('Apple Watch Ultra 2 49mm', '*', 0, ?)").run(night(2) - 1000, night(2) - 1000);
r = await sweepOne(env, night(2));
check('отказ: причина записана, прежние цены целы', [r.error, row('iPhone 14', '128 GB')], ['HTTP 403', { ...good, tried_at: night(2), error: 'HTTP 403', fails: 1 }]);

// Один отказ при шести ценах на второй странице не должен заменить успешный снимок.
sqlite.prepare('UPDATE olx SET tried_at = 0 WHERE model = ?').run('iPhone 14');
status = (_, offset) => offset ? 429 : 200;
const strictEnv = { ...env, RESALE: 'strict' };
await sweepOne(strictEnv, night(3));
check('429: не обновляем дату и цены даже при n>=5', row('iPhone 14', '128 GB'),
  { ...good, tried_at: night(3), error: 'HTTP 429', fails: 2 });
check('429: образцы не пишем', one('SELECT count(*) n FROM samples').n, 0);
sqlite.prepare("UPDATE olx SET tried_at=0 WHERE model='iPhone 14'").run();
status = (_, offset) => offset ? 403 : 500;
check('не теряем 403 за ошибкой первой страницы', (await sweepOne(strictEnv, night(4))).error, 'HTTP 403');
sqlite.exec('DELETE FROM olx');
status = () => 200;
await sweepOne(strictEnv, night(5));
check('обход strict записывает сопоставимые цены вместе с медианой', [
  row('iPhone 14', '128 GB').n, one("SELECT count(*) n FROM samples WHERE country='UA' AND model='iPhone 14' AND variant='128 GB' AND faults='ok'").n
], [6, 6]);

// --- Общий отказ OLX: 3 попытки за день, дальше стоим; назавтра — снова 3 других ключа ---
sqlite.exec('DELETE FROM olx');
sqlite.exec("DELETE FROM market WHERE model <> '_meta'");
for (let i = 0; i < 12; i++) addKey(`iPhone 15 Pro`, `${i} GB`, 100 - i);
status = () => 403;
const nightRun = async (k, size) => {
  const tried = [];
  for (let i = 0; i < size; i++) {
    const res = await sweepOne(env, night(k) + i * 60000);
    if (!res) break;
    if (res.halted) return { tried, halted: true };
    tried.push(res.storage);
  }
  return { tried, halted: false };
};
requests = [];
let one1 = await nightRun(0, 8);
check('3 отказа подряд — остановка до следующего дня', [one1.halted, one1.tried, requests.length], [true, ['0 GB', '1 GB', '2 GB'], 6]);
check('в тот же день (06:00) обход стоит, на OLX не ходим', [await sweepOne(env, night(0) + 6 * 3600e3), requests.length], [{ halted: true }, 6]);
check('назавтра — пробуем следующие ключи и снова встаём после 3', await nightRun(1, 8), { tried: ['3 GB', '4 GB', '5 GB'], halted: true });
sqlite.exec('DELETE FROM olx');
status = (q, offset) => (offset ? 500 : 200);
check('partial отказом не считается', (await nightRun(2, 5)).halted, false);

// 403/429 на одной странице из двух — отказ, а не partial.
for (const code of [403, 429]) {
  sqlite.exec('DELETE FROM olx');
  status = (q, offset) => (offset ? code : 200);
  requests = [];
  const run1 = await nightRun(3, 8);
  check(`${code} на второй странице: остановка после 3, неудачи не сбрасываются`, [run1.halted, requests.length, all('SELECT fails, error FROM olx').map((x) => `${x.fails} ${x.error}`)], [true, 6, Array(3).fill(`1 HTTP ${code}`)]);
}
// Неполный ответ с малым числом объявлений не затирает прежние цены.
sqlite.exec('DELETE FROM olx');
sqlite.prepare("INSERT INTO olx (model, storage, n, p25, median, updated_at, tried_at) VALUES ('iPhone 15 Pro', '0 GB', 9, 24000, 26000, 5, 0)").run();
sqlite.prepare("DELETE FROM market WHERE model <> '_meta' AND storage <> '0 GB'").run();
status = (q, offset) => (offset ? 200 : 500);
await sweepOne(env, night(4));
check('partial без объявлений: прежние цены и updated_at целы', row('iPhone 15 Pro', '0 GB'), { n: 9, p25: 24000, median: 26000, updated_at: 5, tried_at: night(4), error: 'partial', fails: 0 });
for (let i = 1; i < 12; i++) addKey('iPhone 15 Pro', `${i} GB`, 100 - i);

// --- Ключи с вечной ошибкой: 3 самых частых всегда отвечают 400 ---
sqlite.exec('DELETE FROM olx');
const BAD = new Set(['0 GB', '1 GB', '2 GB']);
const bad = (storage) => BAD.has(storage);
status = () => 200;
const realFetch = globalThis.fetch;
// Строка поиска у всех пар одной модели общая, поэтому «сломанный ключ» узнаём по отметке попытки в D1.
globalThis.fetch = async (url, init) => {
  if (String(url).includes('olx.ua')) {
    const current = one("SELECT storage FROM olx WHERE error = 'interrupted' ORDER BY tried_at DESC LIMIT 1").storage;
    if (bad(current)) return { ok: false, status: 400 };
  }
  return realFetch(url, init);
};
const nights = [];
for (let k = 10; k < 22; k++) nights.push(await nightRun(k, 4)); // 4 слота за ночь на 12 ключей — очередь за 3 ночи
check('первая ночь: три вечно сломанных идут подряд и останавливают обход', nights[0], { tried: ['0 GB', '1 GB', '2 GB'], halted: true });
check('вторая ночь начинается не с них, а с непроверенных', nights[1].tried, ['3 GB', '4 GB', '5 GB', '6 GB']);
const goodKeys = Array.from({ length: 9 }, (_, i) => `${i + 3} GB`);
const refreshed = (from, to) => new Set(nights.slice(from, to).flatMap((n) => n.tried));
check('все исправные ключи обновляются в каждые 4 ночи подряд', nights.slice(1, 9).map((_, i) => goodKeys.every((k) => refreshed(i + 1, i + 5).has(k))), Array(8).fill(true));
check('у сломанных — неудачи подряд, цен нет', all("SELECT fails >= 3 AS chronic, updated_at, error FROM olx WHERE storage IN ('0 GB','1 GB','2 GB')").map((x) => [x.chronic, x.updated_at, x.error]), Array(3).fill([1, null, 'HTTP 400']));
check('хронические пробуются в свою очередь, но обход больше не останавливают', [nights.slice(9).some((n) => n.halted), nights.slice(9).flatMap((n) => n.tried).filter(bad).length >= 3], [false, true]);
// Хронические не отключают остановку при настоящем отказе.
globalThis.fetch = realFetch;
status = () => 403;
const blocked = await nightRun(30, 12);
check('при общем отказе остановка работает и с хроническими: 3 попытки', [blocked.halted, blocked.tried.length], [true, 3]);
// Долгая блокировка: все ключи становятся хроническими, но каждый день — по-прежнему 3 попытки.
const longBlock = [];
for (let k = 31; k < 61; k++) longBlock.push((await nightRun(k, 12)).tried.length);
check('30 дней общего отказа: ровно 3 попытки каждый день', longBlock, Array(30).fill(3));
check('и все ключи уже хронические', one('SELECT MIN(fails) >= 3 AS ok FROM olx').ok, 1);
status = () => 200;
// Группа сломанных в начале очереди, чистого ответа сегодня ещё нет: ночь начинается с рабочего ключа.
sqlite.exec('DELETE FROM olx');
for (let i = 0; i < 12; i++) sqlite.prepare("INSERT INTO olx (model, storage, n, tried_at, error, fails) VALUES ('iPhone 15 Pro', ?, 0, ?, ?, ?)").run(`${i} GB`, i, i < 6 ? 'HTTP 400' : null, i < 6 ? 5 : 0);
globalThis.fetch = async (url, init) => {
  if (String(url).includes('olx.ua') && Number(one("SELECT storage FROM olx WHERE error = 'interrupted' ORDER BY tried_at DESC LIMIT 1").storage.split(' ')[0]) < 6) return { ok: false, status: 400 };
  return realFetch(url, init);
};
status = () => 200;
const clustered = await nightRun(70, 12);
check('кластер из 6 сломанных не останавливает ночь: сначала рабочие', [clustered.halted, clustered.tried[0], clustered.tried.length], [false, '6 GB', 12]);
globalThis.fetch = realFetch;
sqlite.exec('DELETE FROM olx');
status = () => 403;
await nightRun(60, 3);
status = () => 200;
check('после блокировки обход продолжается', await nightRun(61, 4).then((x) => [x.halted, x.tried.length]), [false, 4]);

// --- Оборванный запуск: результат не записался, ключ всё равно уходит в конец очереди ---
sqlite.exec('DELETE FROM olx');
status = () => 200;
breakResult = true;
const killed = await sweepOne(env, night(40)).catch((e) => e.message);
breakResult = false;
check('обрыв: попытка уже отмечена', [killed, row('iPhone 15 Pro', '0 GB').error, row('iPhone 15 Pro', '0 GB').tried_at], ['обрыв', 'interrupted', night(40)]);
check('следующий запуск берёт другой ключ', (await sweepOne(env, night(40) + 60000)).storage, '1 GB');
check('и назавтра оборванный не первый', (await sweepOne(env, night(41))).storage, '2 GB');

// --- Чтение днём: один запрос на медиану и OLX ---
sqlite.exec('DELETE FROM olx');
sqlite.exec("DELETE FROM market WHERE model <> '_meta'");
const olxPut = (model, storage, n) => sqlite.prepare('INSERT INTO olx (model, storage, n, p25, median, updated_at, tried_at) VALUES (?, ?, ?, 24000, 26000, ?, ?)').run(model, storage, n, Date.now(), Date.now());
addKey('Pixel 8', '128 GB', 9);
olxPut('Pixel 8', '256 GB', 7);
olxPut('Apple Watch Ultra 2 49mm', '*', 8);
queries = [];
const legacyBefore = await priceData(env, 'Pixel 8', '256 GB');
check('строка olx не теряется без медианы', [legacyBefore.market, legacyBefore.olx.n], [null, 7]);
check('ключ без варианта читается как \'*\'', (await priceData(env, 'Apple Watch Ultra 2 49mm', null)).olx.n, 8);
const withMarket = await priceData(env, 'Pixel 8', '128 GB');
check('медиана без OLX', [withMarket.market, withMarket.olx], [{ median: 600, p25: 500, count: 9 }, null]);
queries = [];
await marketMedian(env, 'Pixel 8', '256 GB');
check('кэш: повторного запроса нет', queries.length, 0);

// Память не распознана: olx — младшего варианта (по объёму, ТБ после ГБ, без LTE раньше LTE), медиана — по модели целиком.
for (const s of ['1 TB', '256 GB', '128 GB', '*']) addKey('Pixel 9 Pro', s, 9);
for (const s of ['1 TB', '256 GB', '128 GB']) olxPut('Pixel 9 Pro', s, parseInt(s, 10));
addKey('Pixel 9 Pro', '64 GB', 4); // меньше 5 цен — не вариант
addKey('iPhone 13', '*', 1000);
addKey('iPhone 13', '64 GB', 13); // меньше 2 % цен модели — ошибки в объявлениях
addKey('iPhone 13', '128 GB', 700);
olxPut('iPhone 13', '64 GB', 6);
olxPut('iPhone 13', '128 GB', 12);
check('редкий вариант (< 2 %) младшим не считается', (await priceData(env, 'iPhone 13', null)).olx.variant, '128 GB');
for (const s of ['128 GB LTE', '128 GB', '512 GB']) addKey('iPad 10', s, 9);
olxPut('iPad 10', '128 GB LTE', 6);
olxPut('iPad 10', '128 GB', 7);
for (const s of ['128 GB', '256 GB']) addKey('Pixel 7', s, 9);
olxPut('Pixel 7', '256 GB', 11);
queries = [];
const young = await priceData(env, 'Pixel 9 Pro', null);
check('без памяти: olx младшего варианта, одним запросом', [young.olx.variant, young.olx.n, young.market.count, queries.filter((q) => /FROM olx/.test(q)).length], ['128 GB', 128, 9, 1]);
check('без памяти: сначала без LTE', (await priceData(env, 'iPad 10', null)).olx.variant, '128 GB');
check('младший не обойдён — старший не подставляется', (await priceData(env, 'Pixel 7', null)).olx, null);
check('с памятью — свой вариант', (await priceData(env, 'Pixel 9 Pro', '256 GB')).olx.variant, '256 GB');

// До первого ночного пересчёта (market без _meta) — тоже одним запросом, вместе с olx.
const { priceData: fresh } = await import('../src/market.js?legacy');
sqlite.exec('DELETE FROM market');
for (let i = 0; i < 5; i++) sqlite.prepare('INSERT INTO prices (id, model, storage, price, seen_at) VALUES (?, ?, ?, ?, ?)').run(`l${i}`, 'Pixel 8', '256 GB', 300 + i * 10, Date.now());
queries = [];
const legacy = await fresh(env, 'Pixel 8', '256 GB');
check('пустая market: медиана из prices и olx за 2 запроса (_meta и цены)', [legacy.market, legacy.olx.n, queries.length], [{ median: 320, count: 5 }, 7, 2]);
sqlite.prepare('DELETE FROM prices').run();

// --- Бюджет D1: наблюдение, 12 разных моделей, курс устарел ---
addKey('_meta', '*', 0);
globalThis.fetch = async (url) => {
  if (String(url).includes('bank.gov.ua')) return { json: async () => [{ rate: 50, exchangedate: '27.11.2026' }] };
  return { ok: true, status: 200, text: async () => `<ul id="srchrslt-adtable">${feedHtml}</ul>` };
};
const F = FEEDS.find((f) => f.id === 'ph-be');
const ad = (num, title) =>
  `<article class="aditem" data-adid="${num}" data-href="/s-anzeige/x/${num}"><p>10115 Berlin</p><p>400 €</p><script type="application/ld+json">${JSON.stringify({ title, description: '' })}</script></article>`;
feedHtml = Array.from({ length: 25 }, (_, i) => ad(10000 + i, 'iPhone 12 128GB')).join('');
await runFeed(env, F);
const models = ['11', '12', '12 Pro', '13', '13 Pro', '14', '14 Pro', '15', '15 Pro', '16', '16 Pro', '16 Plus'];
feedHtml = models.map((m, i) => ad(10100 + i, `iPhone ${m} 128GB`)).join('') + feedHtml;
sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('rate', ?)").run(JSON.stringify({ uahPerEur: 50, fetchedAt: 0 }));
queries = [];
const res = await runFeed(env, F);
check('runFeed: 12 объявлений оценены', [res.unseen, one('SELECT COUNT(*) AS n FROM items').n], [12, 12]);
check('runFeed: не больше 50 запросов D1 (расчётный худший случай 47)', [queries.length <= 47, queries.filter((q) => /FROM olx/.test(q)).length], [true, 12]);

console.log(failed ? `\nFAIL: ${failed}` : '\nALL PASS');
process.exit(failed ? 1 : 0);
