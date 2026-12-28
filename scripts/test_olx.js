// Локальная проверка кнопки «🇺🇦 Цены OLX» (src/olx.js; node:sqlite). Заголовки — из живых ответов OLX 27.11 (укр./рус.),
// цены и ссылки в фикстуре вымышленные. Сеть, Telegram и caches подменены.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { sectionOf, searchQuery, normalizeTitle, recognizeOffer, isRejected, comparables, summarize, olxReport, olxText, MIN_OFFERS } from '../src/olx.js';
import { handleUpdate } from '../src/commands.js';
import { itemKeyboard, FEEDS } from '../src/feeds.js';
import { foundQuery, renderFound, DEFAULT_FILTER } from '../src/found.js';
import { buildReport } from '../src/stale.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};

let seq = 0;
const offer = (title, uah, o = {}) => {
  const params = [{ key: 'price', value: { value: uah, currency: o.currency || 'UAH' } }, { key: 'state', value: { key: o.state || 'used' } }];
  if (o.grade) params.push({ key: 'condition_grade', value: { key: o.grade } });
  if (o.storage) params.push({ key: 'storage', value: { label: o.storage } });
  if (o.size) params.push({ key: 'size', value: { key: o.size, label: `${o.size} mm` } });
  seq += 1;
  return { id: seq, title, url: o.url || `https://www.olx.ua/d/uk/obyavlenie/test-ID${seq}.html`, business: Boolean(o.business), location: { city: { name: o.city || 'Київ' } }, params };
};

// --- Разделы и запрос ---
check('разделы по ключу модели', ['iPhone 15 Pro', 'Galaxy S24', 'Pixel 8', 'iPad 10', 'MacBook Air 13" M2 8GB', 'Apple Watch Ultra 2 49mm', 'Nokia'].map((m) => sectionOf(m)?.id ?? null), [85, 85, 85, 3731, 80, 3806, null]);
check('запросы', [
  searchQuery('iPhone 15 Pro', '256 GB'), searchQuery('Galaxy S24+', '1 TB'), searchQuery('Pixel 8 Pro', null), searchQuery('iPad Air 11" M2', '256 GB'),
  searchQuery('MacBook Air 13" M2 8GB', '256 GB'), searchQuery('Apple Watch Series 9 45mm', 'GPS'), searchQuery('Apple Watch Ultra 2 49mm', null),
], ['iphone 15 pro 256', 'samsung galaxy s24 plus 1tb', 'google pixel 8 pro', 'ipad air 11 m2', 'macbook air 13 m2', 'apple watch series 9 45', 'apple watch ultra 2']);

// --- Распознавание реальных заголовков OLX ---
const rec = (title, o) => { const r = recognizeOffer(offer(title, 1, o)); return r ? `${r.model}|${r.variant}` : null; };
const REAL = [
  ['iphone 15 pro 256', { storage: '128 ГБ' }, null], // конфликт поля и заголовка
  ['iphone 15 pro 256', { storage: '256 ГБ' }, 'iPhone 15 Pro|256 GB'],
  ['Iphone 15 pro 256 Білий', { storage: '256 ГБ' }, 'iPhone 15 Pro|256 GB'],
  ['Продам IPhone 15 PRO MAX 256 Neverlock', { storage: '256 ГБ' }, 'iPhone 15 Pro Max|256 GB'],
  ['iPhone 15 Pro, 256 ГБ, SIM + eSIM', {}, 'iPhone 15 Pro|256 GB'],
  ['продаю 15 Pro Max', { storage: '256 ГБ' }, null],
  ['SAMSUNG S24 ultra 12/256Gb', {}, 'Galaxy S24 Ultra|256 GB'],
  ['Samsung Galaxy S24 Ultra [12/256]', { storage: '256 ГБ' }, 'Galaxy S24 Ultra|256 GB'],
  ['Google pixel 8 pro 512Gb Bay neverlock', { storage: '512 ГБ' }, 'Pixel 8 Pro|512 GB'],
  ['Google Pixel 8 Pro 12/256 ГБ Obsidian • чудовий стан', {}, 'Pixel 8 Pro|256 GB'],
  ['iPad Air 5 M1 256 gb 2022', {}, 'iPad Air 5|256 GB'],
  ['iPad Air 5 10.9 64Gb M1 2023 LTE Wi-Fi Gold', {}, 'iPad Air 5|64 GB LTE'],
  ['Apple iPad 10 (2022) 64GB Wi-Fi Silver', {}, 'iPad 10|64 GB'],
  ['iPad 10 2021  64гб', {}, 'iPad 10|64 GB'],
  ['Apple iPad 10.2 (9-го покоління, 2021) — 64 ГБ, Wi-Fi', {}, 'iPad 9|64 GB'],
  ['Apple MacBook Air 13.6" M2 (2022) 8/256GB / АКБ 89% / ідеальний стан', {}, 'MacBook Air 13" M2 8GB|256 GB'],
  ['MacBook Air 13,6 M2 8/512 GB', {}, 'MacBook Air 13" M2 8GB|512 GB'],
  ['Apple MacBook Air 13′′ A2681 M2, 16/512 ГБ, Space Gray', {}, 'MacBook Air 13" M2 16GB|512 GB'],
  ['Macbook Air 13 M2 8/256гб с Magic Mouse', {}, 'MacBook Air 13" M2 8GB|256 GB'],
  ['MacBook Air M2 8/256', {}, null], // 13 или 15 — неизвестно
  ['Apple  Watch Series 9 45мм, синій', {}, 'Apple Watch Series 9 45mm|GPS'],
  ['Продам Apple watch series 9 (gps) 45мм', {}, 'Apple Watch Series 9 45mm|GPS'],
  ['Годинник Apple watch series 9', { size: '45' }, 'Apple Watch Series 9 45mm|GPS'],
  ['Apple watch series 9 45mm GPS+LTE', {}, 'Apple Watch Series 9 45mm|LTE'],
  ['Часы Apple  Watch Ultra 2', {}, 'Apple Watch Ultra 2 49mm|null'],
  ['Apple watch series 2,3,4,5,6,7,8,9,SE', {}, null],
  // кириллические суффиксы и смешанные алфавиты
  ['iPhone 15 Про Макс 256', { storage: '256 ГБ' }, 'iPhone 15 Pro Max|256 GB'],
  ['iPhone 14 плюс', { storage: '128 ГБ' }, 'iPhone 14 Plus|128 GB'],
  ['iPhone 13 міні', { storage: '128 ГБ' }, 'iPhone 13 Mini|128 GB'],
  ['Samsung S24 ультра', { storage: '256 ГБ' }, 'Galaxy S24 Ultra|256 GB'],
  ['iPhone 15 Рro 256', { storage: '256 ГБ' }, null],
  // неясный вариант iPad и часов
  ['iPad Air 5 256gb Wi-Fi + SIM', {}, null],
  ['iPad Air 5 256gb ЛТЕ', {}, 'iPad Air 5|256 GB LTE'],
  ['Apple Watch Series 9 45mm esim', {}, null],
  ['Apple Watch Series 9 45mm нержавіюча сталь + сім', {}, null],
  ['Apple Watch Series 9 45mm титановий', {}, null],
  ['Apple Watch Series 9 45mm ЛТЕ', {}, 'Apple Watch Series 9 45mm|LTE'],
];
for (const [title, o, want] of REAL) check(`OLX: ${title}`, rec(title, o), want);
check('диагональ 13,6 → 13", цены и память не трогаем', normalizeTitle('MacBook Pro 14.2 M3 18гб, 1 тб'), 'MacBook Pro 14" M3 18 GB, 1 TB');

const BAD = ['Захисне скло для Apple Watch Ultra 2 49mm', 'Скло Apple Watch Ultra 2', 'Кабель зарядки Apple Watch Ultra 2', 'Лот iPhone 15 Pro 256', 'iPhone 15 Pro не вмикається', 'iPhone 15 Pro на розбір', 'iPhone 15 Pro дефект екрану', 'iPhone 15 Pro зламаний', 'iPhone 15 Pro iCloud lock', 'iPhone 15 Pro розбитий екран'];
for (const title of BAD) check(`отсев: ${title}`, isRejected(title), true);
const GOOD = ['iPhone 15 Pro 256 Never Lock', 'iPhone 15 Pro без тріщин, не розбитий', 'iPhone 15 Pro без обміну', 'iPhone 15 Pro не заблокований', 'Apple Watch Ultra 2 + зарядка і коробка', 'Samsung S24 Ultra слот на 2 сім'];
for (const title of GOOD) check(`не отсеиваем: ${title}`, isRejected(title), false);

// --- Отбор ---
const P = { storage: '256 ГБ' };
const market = [
  offer('iPhone 15 Pro 256', 24000, P),
  offer('iPhone 15 Pro 256gb', 26000, P),
  offer('Айфон iPhone 15 Pro 256', 25000, P),
  offer('iPhone 15 Pro 256 natural', 27000, P),
  offer('iPhone 15 Pro 256 black', 28000, P),
  offer('iPhone 15 Pro 256 white', 29000, P),
  offer('iPhone 15 Pro 256', 2000, P), // выброс
  offer('iPhone 15 Pro 256', 90000, P), // выброс
  offer('iPhone 15 Pro 256 магазин', 21000, { ...P, business: true }),
  offer('iPhone 15 Pro 256 новий', 20000, { ...P, state: 'new' }),
  offer('iPhone 15 Pro 256gb', 20000, { ...P, grade: 'defects' }),
  offer('iPhone 15 Pro 256gb', 20000, { ...P, grade: 'for_parts' }),
  offer('Apple iPhone 15 Pro 256 ідеал  на запчастини', 20000, P),
  offer('iPhone 15Pro 256gb ICloud lock', 20000, P),
  offer('Iphone 15 pro 256 обмін', 20000, P),
  offer('Чохол для iPhone 15 Pro', 20000, P),
  offer('iPhone 15 Pro Max 256 GB ідеал', 20000, P), // другая модель
  offer('iPhone 15 Pro 512gb', 20000, { storage: '512 ГБ' }), // другая память
  offer('iPhone 15 Pro', 20000, {}), // память неизвестна
  offer('iPhone 15 Pro 256', 20000, { ...P, currency: 'USD' }), // валюта без пересчёта
  offer('iPhone 15 Pro 256', 20000, { ...P, url: 'https://evil.example/"><a' }),
];
const found = comparables(market, 'iPhone 15 Pro', '256 GB', { uahPerEur: 50 });
check('отбор: только б/у частники той же модели и памяти', found.map((x) => x.uah).sort((a, b) => a - b), [2000, 24000, 25000, 26000, 27000, 28000, 29000, 90000]);
check('дубликат между страницами — один раз', comparables([market[0], market[0]], 'iPhone 15 Pro', '256 GB', null).length, 1);
check('без памяти в объявлении — все варианты', comparables(market, 'iPhone 15 Pro', null, null).length, found.length + 2);
check('EUR — по курсу', comparables([offer('iPhone 15 Pro 256', 500, { ...P, currency: 'EUR' })], 'iPhone 15 Pro', '256 GB', { uahPerEur: 50 })[0].uah, 25000);
const sum = summarize(found);
check('статистика без выбросов', [sum.n, sum.p25, sum.median, sum.cheapest.map((x) => x.uah)], [6, 25250, 26500, [24000, 25000, 26000]]);
check('пусто', summarize([]), { n: 0, p25: null, median: null, cheapest: [] });

// --- Отчёт ---
const rate = { uahPerEur: 50 };
const ua = { defect: { display: 2500 } };
const item = { id: 'ka:1', model: 'iPhone 15 Pro', storage: '256 GB', price: 450, cur_price: null, s_offer: 400 };
const text = olxText(item, { ...sum, at: 0 }, { rate, ua, defects: [] });
// 25250 − OLX 499 (2 % + 20 = 525, максимум 499) = 24751 ₴ = 495,02 € → +45 € (10%) при 450 €, +95 € (24%) при 400 €
check('отчёт: объявления, квартиль и медиана в ₴ и €', [/объявлений частников: 6/.test(text), text.includes(`Нижняя четверть <b>${(25250).toLocaleString('ru-RU')} ₴</b> (≈ 505 €)`), text.includes('(≈ 530 €)')], [true, true, true]);
check('отчёт: маржа по цене и по предложению', [text.includes('• по цене 450 €: <b>+37 €</b> (+8%)'), text.includes('• при предложении 400 €: <b>+87 €</b> (+22%)')], [true, true]);
check('отчёт: 3 ссылки и оговорка', [(text.match(/<a href="https:\/\/www\.olx\.ua\//g) || []).length, text.includes('Это цены объявлений, не продаж.')], [3, true]);
check('дешевле рынка нет — минус', olxText({ ...item, price: 600, s_offer: null }, { ...sum, at: 0 }, { rate, ua }).includes('• по цене 600 €: <b>−113 €</b> (−19%)'), true);
const withDefects = olxText(item, { ...sum, at: 0 }, { rate, ua, defects: ['display', 'back'] });
check('дефекты: скидка /defect вычтена, без скидки — названы', [withDefects.includes(`дефекты ${(2500).toLocaleString('ru-RU')} ₴`), withDefects.includes('скидка не задана'), withDefects.includes('по цене 450 €: <b>−13 €</b>')], [true, true, true]);
check('перепроверенная цена важнее первой, предложение не ниже неё не показываем', [olxText({ ...item, cur_price: 380 }, { ...sum, at: 0 }, { rate, ua }).includes('по цене 380 €'), olxText({ ...item, cur_price: 380 }, { ...sum, at: 0 }, { rate, ua }).includes('при предложении')], [true, false]);
check('нет курса — без маржи и €', [olxText(item, { ...sum, at: 0 }, { rate: null, ua }).includes('нет курса'), olxText(item, { ...sum, at: 0 }, { rate: null, ua }).includes('≈')], [true, false]);
const few = olxText(item, { ...summarize(found.slice(0, MIN_OFFERS - 1)), at: 0 }, { rate, ua });
check('мало данных — без квартиля и маржи', [few.includes('Мало данных'), few.includes('Нижняя'), few.includes('маржа от')], [true, false, false]);
check('память не указана — предупреждение, у часов — нет', [olxText({ ...item, storage: null }, { ...sum, at: 0 }, { rate, ua }).includes('все варианты'), olxText({ ...item, model: 'Apple Watch Ultra 2 49mm', storage: null }, { ...sum, at: 0 }, { rate, ua }).includes('все варианты')], [true, false]);
check('кэш и неполный ответ помечены', [olxText(item, { ...sum, at: 0, cached: true }, { rate, ua, now: 2 * 3600e3 }).includes('Из кэша, 2 ч назад'), olxText(item, { ...sum, at: 0, partial: true }, { rate, ua }).includes('только одну из двух')], [true, true]);

// --- Запрос, кэш, ошибки ---
const store = new Map();
globalThis.caches = { default: { match: async (k) => store.get(k)?.clone(), put: async (k, r) => { store.set(k, r); } } };
let olxCalls = [];
let olxStatus = () => 200;
const telegram = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith('https://www.olx.ua/')) {
    olxCalls.push({ u, headers: init.headers });
    const status = olxStatus(u);
    return { ok: status === 200, status, json: async () => ({ data: market }) };
  }
  telegram.push({ method: u.split('/').pop(), body: JSON.parse(init.body) });
  return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: telegram.length } }) };
};
const r1 = await olxReport({}, item, rate, 1000);
check('две страницы, раздел телефонов', olxCalls.map((c) => c.u.replace('https://www.olx.ua/api/v1/offers/', '')), ['?query=iphone%2015%20pro%20256&category_id=85&limit=50&offset=0', '?query=iphone%2015%20pro%20256&category_id=85&limit=50&offset=50']);
check('результат', [r1.n, r1.p25, r1.partial, Boolean(r1.cached)], [6, 25250, false, false]);
const r2 = await olxReport({}, item, rate, 3600e3);
check('повтор в пределах 6 ч — из кэша, без запросов', [r2.cached, r2.n, olxCalls.length], [true, 6, 2]);
await olxReport({}, item, rate, 7 * 3600e3);
check('после 6 ч — запрос заново', olxCalls.length, 4);
store.clear();
olxStatus = (u) => (u.endsWith('offset=50') ? 403 : 200);
const half = await olxReport({}, item, rate);
check('одна страница из двух — отчёт есть, в кэш не кладём', [half.partial, store.size], [true, 0]);
olxStatus = () => 403;
check('обе 403 — ошибка с кодом, без повторов', [await olxReport({}, item, rate).catch((e) => e.message), olxCalls.length], ['HTTP 403', 8]);

// --- Кнопка и handleUpdate ---
const feed = FEEDS[0];
const keys = itemKeyboard({ id: 'ka:3000000000', url: 'u', location: '' }, feed, ['back', 'display', 'battery', 'face'], true).inline_keyboard;
check('кнопка в карточке, ✍️ остаётся первой', [keys[0][0].callback_data.startsWith('lt:'), keys.flat().find((b) => b.text.includes('Цены OLX')).callback_data], [true, 'olx:ka:3000000000|bdaf']);
check('callback_data ≤ 64 байт', keys.flat().every((b) => Buffer.byteLength(b.callback_data || '') <= 64), true);
const row = { id: 'ka:1', city: 'ph-be', model: 'iPhone 15 Pro', storage: '256 GB', price: 450, cur_price: 440, url: 'u', sent_at: 0, s_offer: 400, s_pct: 25, location: '' };
check('кнопка в /found', renderFound([row], DEFAULT_FILTER, 8 * 86400000).markup.inline_keyboard[0].map((b) => b.callback_data || b.url), ['lt:ka:1', 'u', 'olx:ka:1|']);
check('кнопка в «давно висят»', buildReport([{ ...row, gone: 0, top_price: null }], 8 * 86400000).keyboard[0]?.map((b) => b.callback_data || b.url), ['lt:ka:1', 'u', 'olx:ka:1|']);
check('foundQuery не менялся', foundQuery(DEFAULT_FILTER, 0).sql.includes('checked_at'), true);

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  first: async () => sqlite.prepare(sql).all(...args)[0] ?? null,
  run: async () => sqlite.prepare(sql).run(...args),
});
const env = { DB: { prepare: (sql) => stmt(sql) }, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
const settings = (key, value) => sqlite.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
settings('rate', { uahPerEur: 50, fetchedAt: Date.now() });
settings('sell', { 'iPhone 15 Pro|256 GB': 99999 });
settings('mode', 'watch');
sqlite.prepare('INSERT INTO items (id, city, model, storage, price, title, url, sent_at, s_offer) VALUES (?,?,?,?,?,?,?,?,?)').run('ka:1', 'ph-be', 'iPhone 15 Pro', '256 GB', 450, 't', 'u', Date.now(), 400);
const snapshot = () => JSON.stringify([sqlite.prepare('SELECT * FROM settings ORDER BY key').all(), sqlite.prepare('SELECT * FROM items').all()]);
const before = snapshot();
const press = (data, chat = 1) => handleUpdate(env, { callback_query: { id: 'q', data, message: { chat: { id: chat }, message_id: 55 } } });

store.clear();
olxCalls = [];
olxStatus = () => 200;
await press('olx:ka:1|d');
const sent = telegram.filter((t) => t.method === 'sendMessage');
check('нажатие: отчёт ответом на сообщение с кнопкой', [sent.length, sent[0].body.reply_parameters, sent[0].body.parse_mode], [1, { message_id: 55, allow_sending_without_reply: true }, 'HTML']);
check('в отчёте p25 OLX, а не /sell', [sent[0].body.text.includes(`Нижняя четверть <b>${(25250).toLocaleString('ru-RU')} ₴`), sent[0].body.text.includes((99999).toLocaleString('ru-RU'))], [true, false]);
check('/sell, /mode и items не тронуты', snapshot() === before, true);
check('отчёт короче лимита Telegram', sent[0].body.text.length < 4096, true);

telegram.length = 0;
store.clear();
olxStatus = () => 403;
console.error = () => {};
await press('olx:ka:1|');
check('OLX 403 — сообщение с кодом', telegram.find((t) => t.method === 'sendMessage').body.text.includes('OLX не ответил (HTTP 403)'), true);
telegram.length = 0;
olxCalls = [];
await press('olx:ka:404|');
check('объявления нет в памяти — на OLX не ходим', [olxCalls.length, telegram.some((t) => /удалено из памяти/.test(t.body.text || ''))], [0, true]);
telegram.length = 0;
await press('olx:ka:1|', 2);
check('чужой чат — ничего', [olxCalls.length, telegram.length], [0, 0]);
await handleUpdate(env, { message: { chat: { id: 1 }, text: '/stats' } });
await handleUpdate(env, { callback_query: { id: 'q', data: 'feeds', message: { chat: { id: 1 }, message_id: 1 } } });
check('команды и другие кнопки на OLX не ходят', olxCalls.length, 0);

// --- Запросы к OLX — только по кнопке, из ночного обхода и из MCP ---
const importersOf = (file) => readdirSync(new URL('../src/', import.meta.url))
  .filter((f) => new RegExp(`from '\\./${file}\\.js'`).test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))).sort();
check('olx.js импортируют только кнопка, ночной обход и MCP', importersOf('olx'), ['commands.js', 'mcp.js', 'olxsweep.js']);
check('MCP подключён только к HTTP-маршруту (index.js)', importersOf('mcp'), ['index.js']);
check('ночной обход подключён только к cron (index.js)', importersOf('olxsweep'), ['index.js']);

console.log(failed ? `\nFAIL: ${failed}` : '\nALL PASS');
process.exit(failed ? 1 : 0);
