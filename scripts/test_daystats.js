// Локальная проверка статистики по дням: счётчики из runFeed, миграция 008, границы дня по Берлину, разбор дат,
// отчёт по регионам (лидер, топ-5, старые и неполные дни), /stats и кнопки ◀ ▶ (node:sqlite).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runFeed, FEEDS, berlinDay } from '../src/feeds.js';
import { handleUpdate } from '../src/commands.js';
import { saveMode } from '../src/settings.js';
import { shiftDay, isDay, dayTitle, berlinDayRange, sendDailySummary, parseStatsDate, buildDayReport, dayKeyboard, dayStats } from '../src/daystats.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(read('../db/schema.sql'));
let queries = [];
const run = (st) => {
  queries.push(st.sql);
  const s = sqlite.prepare(st.sql);
  return /^\s*(SELECT|WITH)/i.test(st.sql) ? s.all(...st.args) : s.run(...st.args);
};
const stmt = (sql, args = []) => ({
  sql, args, bind: (...a) => stmt(sql, a), run: async () => run(stmt(sql, args)),
  first: async () => run(stmt(sql, args))[0] ?? null, all: async () => ({ results: run(stmt(sql, args)) }),
});
const env = { DB: { prepare: (sql) => stmt(sql), batch: async (list) => list.forEach(run) }, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };

// --- Миграция 008 поверх прежней схемы даёт те же колонки и индекс, что db/schema.sql ---
const old = new DatabaseSync(':memory:');
old.exec(
  read('../db/schema.sql')
    .replace(/,\n {2}sent INTEGER NOT NULL DEFAULT 0, [\s\S]*?(?=\n {2}PRIMARY KEY \(day, city\))/, ',\n  sent INTEGER NOT NULL DEFAULT 0,')
    .replace(/,\n {2}m_pct REAL,[^\n]*\n {2}m_eur REAL/, '')
    .replace(/CREATE INDEX IF NOT EXISTS items_good[^\n]*\n/, ''),
);
const columns = (db, table) => db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info('${table}') ORDER BY name`).all();
check('прежняя схема — без новых колонок', [columns(old, 'stats').length, columns(old, 'items').some((c) => c.name === 'm_pct')], [5, false]);
old.exec(read('../db/migrations/008_daystats.sql'));
for (const table of ['stats', 'items']) check(`миграция = schema.sql: ${table}`, columns(old, table), columns(sqlite, table));
const indexSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'items_good'").get().sql.replace(' IF NOT EXISTS', '');
check('миграция = schema.sql: индекс items_good', indexSql(old), indexSql(sqlite));

// --- Границы дня по Берлину ---
const hours = (day) => { const [a, b] = berlinDayRange(day); return (b - a) / 3600000; };
const iso = (day) => berlinDayRange(day).map((t) => new Date(t).toISOString());
check('зима: UTC+1', iso('2026-11-28'), ['2026-11-27T23:00:00.000Z', '2026-11-28T23:00:00.000Z']);
check('лето: UTC+2', iso('2026-07-01'), ['2026-06-30T22:00:00.000Z', '2026-07-01T22:00:00.000Z']);
check('переход на летнее время: 23 часа', [hours('2026-03-29'), ...iso('2026-03-29')], [23, '2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
check('переход на зимнее время: 25 часов', [hours('2026-10-25'), ...iso('2026-10-25')], [25, '2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z']);
const wrong = [];
for (let day = '2026-01-01'; day < '2028-01-01'; day = shiftDay(day, 1)) {
  const [a, b] = berlinDayRange(day);
  const at = (t) => berlinDay(new Date(t));
  if (at(a) !== day || at(a - 1) !== shiftDay(day, -1) || at(b - 1) !== day || at(b) !== shiftDay(day, 1)) wrong.push(day);
}
check('два года подряд: границы точные', wrong, []);

// --- Разбор даты ---
const NOON = Date.parse('2026-11-28T11:00:00Z');
const p = (arg, now = NOON) => parseStatsDate(arg, now).day ?? 'error';
check('даты', ['', 'сегодня', ' Вчера ', '28.11', '27.11', '1.1', '29.11', '28.11.2025', '31.12.2027'].map((a) => p(a)),
  ['2026-11-28', '2026-11-28', '2026-11-27', '2026-11-28', '2026-11-27', '2026-01-01', '2025-11-29', '2025-11-28', '2027-12-31']);
check('29.02 без года — ближайший прошедший', p('29.02'), '2024-02-29');
check('мусор', ['31.02', '29.02.2026', '28/11', '28.13', 'abc', '28.11.26'].map((a) => p(a)), Array(6).fill('error'));
check('«сегодня» по Берлину, а не по UTC', p('', Date.parse('2026-11-28T23:30:00Z')), '2026-11-29');
check('isDay', [isDay('2026-02-28'), isDay('2026-02-30'), isDay('x'), isDay('2026-13-01'), isDay('0000-01-01')], [true, false, false, false, false]);
check('год 0000 — подсказка, а не падение', p('1.1.0000'), 'error');
check('заголовок дня', [dayTitle('2026-11-28'), dayTitle('2026-11-29')], ['сб, 28.11.2026', 'вс, 29.11.2026']);

// --- Кнопки ---
const buttons = (day, today = '2026-11-28') => dayKeyboard(day, today).inline_keyboard[0].map((b) => [b.text, b.callback_data]);
check('сегодня: только ◀', buttons('2026-11-28'), [['◀ 27.11', 'st:2026-11-27']]);
check('прошлый день: ◀ ▶', buttons('2026-11-27'), [['◀ 26.11', 'st:2026-11-26'], ['28.11 ▶', 'st:2026-11-28']]);
check('будущее: назад к сегодня', buttons('2026-12-05'), [['◀ 28.11', 'st:2026-11-28']]);

// --- Отчёт: агрегация по регионам, лидер ---
const row = (city, deals, haggles, extra = {}) => ({ city, checks: 10, errors: 0, sent: deals + haggles, deals, haggles, suspicious: 0, suspicious_good: 0, defective: 0, assessed: deals + haggles + 5, ...extra });
const base = { day: '2026-11-28', today: '2026-11-28', mode: 'watch' };
let text = buildDayReport({
  ...base,
  rows: [
    row('ph-be', 10, 5, { suspicious: 7, suspicious_good: 2, defective: 8, errors: 3 }),
    row('mac-be', 6, 3, { suspicious: 2, defective: 4 }),
    row('ph-hh', 1, 0),
    { city: 'Rostock', checks: 99, errors: 99, sent: 99 }, // старая строка с названием города
  ],
});
check('шапка', text.split('\n')[0], '📊 <b>сб, 28.11.2026</b> · 👀 наблюдение (цифры — «прислал бы»)');
check('итоги и лидер', text.split('\n\n')[1],
  'Выгодных <b>25</b> (✅ 17, 🤝 8) · 🚨 подозрительных 9 (из них среди выгодных 2) · 🔧 с дефектами 12\n🏆 Больше всего выгодных: Berlin — 24');
check('5 регионов по порядку, регион = сумма его лент', text.split('\n\n')[2].split('\n'), [
  '<b>Berlin</b>: 24 выгодных (✅ 16, 🤝 8), 🚨 9, 🔧 12',
  '<b>Hamburg</b>: 1 выгодное (✅ 1, 🤝 0), 🚨 0, 🔧 0',
  '<b>MV</b>: 0 выгодных (✅ 0, 🤝 0), 🚨 0, 🔧 0',
  '<b>SH</b>: 0 выгодных (✅ 0, 🤝 0), 🚨 0, 🔧 0',
  '<b>Brandenburg</b>: 0 выгодных (✅ 0, 🤝 0), 🚨 0, 🔧 0',
]);
check('проверки и ошибки — без чужих строк', text.includes('Проверок 30, ошибок 3.'), true);
text = buildDayReport({ ...base, rows: [row('ph-be', 2, 0), row('ph-hh', 1, 1)] });
check('ничья', text.includes('🏆 Больше всего выгодных: Berlin, Hamburg — по 2'), true);
text = buildDayReport({ ...base, mode: 'send', rows: [row('ph-be', 0, 0)] });
check('выгодных нет — без лидера и топа, счётчики показаны', [/🏆|🔝|Подробных/.test(text), text.includes('🚨 подозрительных 0'), text.includes('📬 отправка (цифры — «прислано»)')], [false, true, true]);
text = buildDayReport({ ...base, day: '2026-11-26', rows: [{ city: 'ph-be', checks: 5, errors: 0, sent: 40, deals: 0, haggles: 0, assessed: 0 }] });
check('день до миграции: только sent', [text.includes('Прислано (или «прислал бы») <b>40</b>\n'), text.includes('<b>Berlin</b>: 40\n'), /🚨|🔧|✅/.test(text), text.includes('Подробных счётчиков за этот день нет.')], [true, true, false, true]);
check('прошлый день: режим — «сейчас», без «цифры —»', [text.includes('режим сейчас: 👀 наблюдение'), text.includes('цифры —')], [true, false]);
text = buildDayReport({ ...base, rows: [row('ph-be', 3, 2, { sent: 20 })] });
check('день обновления: всего = sent, разбивка помечена неполной',
  [text.includes('Выгодных <b>20</b> (с разбивкой 5: ✅ 3, 🤝 2)'), text.includes('<b>Berlin</b>: 20 выгодных, 🚨 0, 🔧 0'), text.includes('не за весь день')], [true, true, true]);
text = buildDayReport({ ...base, day: '2026-11-26', rows: [{ city: 'ph-be', checks: 400, errors: 0, sent: 0, assessed: 0 }] });
check('старый день с sent = 0 — без выдуманных нулей', [/🚨|🔧|✅/.test(text), text.includes('Подробных счётчиков за этот день нет.')], [false, true]);
check('нет строк — «данных нет»', buildDayReport({ ...base, rows: [] }).endsWith('За этот день данных нет.'), true);
check('будущий день — «данных нет»', buildDayReport({ ...base, day: '2026-11-29', rows: [row('ph-be', 1, 0)] }).endsWith('За этот день данных нет.'), true);
check('только строки с городами — «данных нет»', buildDayReport({ ...base, rows: [{ city: 'Rostock', sent: 3 }] }).endsWith('За этот день данных нет.'), true);

// --- Строки топа ---
const topRow = (extra) => ({ city: 'ph-be', model: 'iPhone 14 Pro', storage: '256 GB', price: 400, url: 'https://x/?a=1&b="2"', class: 'deal', s_offer: null, checked_at: null, m_pct: 22.4, m_eur: 90, ...extra });
text = buildDayReport({ ...base, rows: [row('ph-be', 1, 2)], top: [topRow(), topRow({ class: 'haggle', s_offer: 360 }), topRow({ class: 'haggle', s_offer: 300, checked_at: 1, city: 'aw-mv', storage: null })] });
check('топ: ✅, 🤝 с предложением, 🤝 после перепроверки', text.split('🔝 <b>Лучшие за день</b>\n')[1].split('\n\n')[0].split('\n'), [
  '1. ✅ iPhone 14 Pro 256 GB · 400 € · +22 % (+90 €) · Berlin — <a href="https://x/?a=1&amp;b=&quot;2&quot;">открыть</a>',
  '2. 🤝 iPhone 14 Pro 256 GB · 400 € → предложить 360 € · +22 % (+90 €) · Berlin — <a href="https://x/?a=1&amp;b=&quot;2&quot;">открыть</a>',
  '3. 🤝 iPhone 14 Pro · 400 € (после торга) · +22 % (+90 €) · MV — <a href="https://x/?a=1&amp;b=&quot;2&quot;">открыть</a>',
]);
check('старше 30 дней — список не хранится', buildDayReport({ ...base, rows: [row('ph-be', 1, 0)], topStored: false }).includes('уже не хранится'), true);

// --- Счётчики из runFeed ---
for (const [model, storage, median] of [['_meta', '*', 0], ['iPhone 15 Pro', '256 GB', 650], ['iPhone 14', '128 GB', 500], ['iPhone 16', '256 GB', 900]]) {
  sqlite.prepare('INSERT INTO market (model, storage, median, p25, count, updated_at) VALUES (?, ?, ?, ?, 9, 0)').run(model, storage, median, median);
}
const ad = (num, title, price, desc = '', vb = true) =>
  `<article class="aditem" data-adid="${num}" data-href="/s-anzeige/x/${num}"><p>10115 Berlin</p><p>${price} €${vb ? ' VB' : ''}</p>` +
  `<script type="application/ld+json">${JSON.stringify({ title, description: desc })}</script></article>`;
const oldPage = Array.from({ length: 25 }, (_, i) => ad(10000 - i * 10, 'iPhone 13 128GB', 400)).join('');
let page = oldPage;
let telegram = [];
let editError = null;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.telegram.org')) {
    const method = String(url).split('/').pop();
    telegram.push({ method, ...JSON.parse(init.body) });
    if (method === 'editMessageText' && editError) return { ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: editError }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  }
  return { ok: true, status: 200, text: async () => `<ul id="srchrslt-adtable">${page}</ul>` };
};
const F = FEEDS.find((f) => f.id === 'ph-be');
await runFeed(env, F); // первый запуск — молча
page = [
  ad(10010, 'iPhone 15 Pro 256GB', 500), // ✅ +30 %
  ad(10020, 'iPhone 16 256GB', 800), // 🤝 предложить 720
  ad(10030, 'iPhone 16 256GB', 300), // ✅ и 🚨 (дешевле половины медианы)
  ad(10040, 'iPhone 14 128GB', 600), // дороже медианы, не выгодно
  ad(10050, 'iPhone 14 128GB', 600, 'Display gebrochen, nur Versand', false), // не выгодно, 🔧 и 🚨
  ad(10060, 'Nokia 3310', 200), // не распознано
].join('') + oldPage;
queries = [];
let r = await runFeed(env, F);
const withCounters = queries.length;
const counted = () => sqlite.prepare("SELECT sent, deals, haggles, suspicious, suspicious_good, defective, assessed, checks FROM stats WHERE city = 'ph-be'").get();
const want = { sent: 3, deals: 2, haggles: 1, suspicious: 2, suspicious_good: 1, defective: 1, assessed: 5, checks: 2 };
check('runFeed: счётчики дня', [r.matched, counted()], [3, want]);
check('items: маржа выгодных, у невыгодных NULL', sqlite.prepare('SELECT id, class, m_pct, m_eur FROM items ORDER BY id').all().map((i) => Object.values(i)), [
  ['ka:10010', 'deal', 26.4, 132], ['ka:10020', 'haggle', 22.5, 162], ['ka:10030', 'deal', 194, 582], ['ka:10040', 'high', null, null], ['ka:10050', 'high', null, null],
]);
// +0 запросов D1: по 1 чтению медианы на модель (кэш) и по 2 записи на оценённое; настройки, состояние и stats — как раньше.
check('runFeed: запросов к stats один', queries.filter((q) => /\bstats\b/.test(q)).length, 1);
check('runFeed: запросов не больше прежнего (состояние 1 + настройки 5 + курс 1 + цены ≤ 4 + записи 10 + 2)', withCounters <= 23, true);
await runFeed(env, F);
check('повторная проверка не удваивает счётчики', counted(), { ...want, checks: 3 });

// --- dayStats: топ из items за берлинские сутки ---
const now = Date.now();
const today = berlinDay(new Date(now));
let rep = await dayStats(env, today, now);
const topPart = (t) => (t.split('🔝 <b>Лучшие за день</b>\n')[1] ?? '').split('\n\n')[0].split('\n').filter(Boolean);
check('топ по убыванию маржи', topPart(rep.text).map((l) => l.match(/\+(\d+) %/)[1]), ['194', '26', '23']);
check('топ 🤝: предложение', topPart(rep.text)[2].includes('800 € → предложить 720 €'), true);
check('кнопка ◀ на сегодня', rep.markup.inline_keyboard[0].length, 1);

// Больше пяти, соседние сутки, невыгодные и строки без m_pct.
const past = shiftDay(today, -3);
const [from, to] = berlinDayRange(past);
const put = sqlite.prepare("INSERT INTO items (id, city, model, storage, price, url, sent_at, class, m_pct, m_eur) VALUES (?, 'ph-hh', 'iPhone 14', '128 GB', 300, 'u', ?, ?, ?, 10)");
for (let i = 1; i <= 7; i++) put.run(`d${i}`, from + i * 1000, 'deal', i);
put.run('first', from, 'haggle', 50);
put.run('last', to - 1, 'deal', 40);
put.run('prev', from - 1, 'deal', 900);
put.run('next', to, 'deal', 901);
put.run('low', from + 5, 'low', 902);
put.run('legacy', from + 6, 'deal', null);
sqlite.prepare("INSERT INTO stats (day, city, checks, errors, sent, deals, haggles, assessed) VALUES (?, 'ph-hh', 1, 0, 10, 9, 1, 20)").run(past);
rep = await dayStats(env, past, now);
check('топ-5, только эти сутки и только выгодные', topPart(rep.text).map((l) => l.match(/\+(\d+) %/)[1]), ['50', '40', '7', '6', '5']);
check('прошлый день: две кнопки', rep.markup.inline_keyboard[0].length, 2);
const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${queries.filter((q) => /FROM items\s+WHERE class IN/.test(q)).at(-1)}`).all(0, 1).map((x) => x.detail).join(' ');
check('топ читается по индексу items_good', plan.includes('USING INDEX items_good (sent_at>? AND sent_at<?)'), true);
const cardPlan = sqlite.prepare("EXPLAIN QUERY PLAN SELECT * FROM items WHERE city = ? AND class IN ('deal', 'haggle') ORDER BY sent_at DESC LIMIT 8").all('x').map((x) => x.detail).join(' ');
check('карточка ленты по-прежнему идёт по items_city_sent', cardPlan.includes('items_city_sent'), true);

queries = [];
await dayStats(env, shiftDay(today, -45), now);
check('старше 30 дней: items не читаем', [queries.length, queries.some((q) => /FROM items/.test(q))], [2, false]);
queries = [];
await dayStats(env, today, now);
check('/stats: 3 запроса D1', queries.length, 3);

// --- /stats и кнопки ---
const say = async (t) => {
  telegram = [];
  await handleUpdate(env, { message: { chat: { id: 1 }, text: t } });
  return telegram;
};
let sent = await say('/stats');
check('/stats — сегодня с кнопкой', [sent.length, sent[0].text.includes(dayTitle(today)), sent[0].reply_markup.inline_keyboard[0][0].callback_data], [1, true, `st:${shiftDay(today, -1)}`]);
sent = await say(`/stats@bot ${past.slice(8)}.${past.slice(5, 7)}`);
check('/stats ДД.ММ', sent[0].text.includes(dayTitle(past)), true);
sent = await say(`/stats ${past.slice(8)}.${past.slice(5, 7)}.${past.slice(0, 4)}`);
check('/stats ДД.ММ.ГГГГ', sent[0].text.includes(dayTitle(past)), true);
check('/stats вчера и «стат вчера»', [(await say('/stats вчера'))[0].text.includes(dayTitle(shiftDay(today, -1))), (await say('стат вчера'))[0].text.includes(dayTitle(shiftDay(today, -1)))], [true, true]);
sent = await say('/stats 31.02');
check('/stats мусор — подсказка', [sent.length, sent[0].text.startsWith('⚠️ Не понял дату')], [1, true]);

telegram = [];
await sendDailySummary(env, Date.parse('2026-11-28T20:00:05Z'));
check('сводка 21:00: «на 21:00» и кнопка ◀', [telegram[0].text.split('\n')[0].startsWith('📊 <b>сб, 28.11.2026</b> на 21:00 · '), telegram[0].reply_markup.inline_keyboard[0][0].callback_data], [true, 'st:2026-11-27']);
check('/stats — без «на HH:MM»', / на \d\d:\d\d/.test((await say('/stats'))[0].text), false);

const press = async (data, chat = 1) => {
  telegram = [];
  await handleUpdate(env, { callback_query: { id: 'q', data, message: { chat: { id: chat }, message_id: 5 } } });
  return telegram.filter((t) => t.method !== 'answerCallbackQuery');
};
sent = await press(`st:${past}`);
check('кнопка меняет то же сообщение', [sent.map((t) => t.method), sent[0].message_id, sent[0].parse_mode, sent[0].text.includes(dayTitle(past))], [['editMessageText'], 5, 'HTML', true]);
check('мусор в кнопке и чужой чат — ничего', [(await press('st:2026-02-31')).length, (await press('st:x')).length, (await press(`st:${past}`, 2)).length], [0, 0, 0]);
editError = 'Bad Request: message is not modified';
check('двойное нажатие — без дубля', (await press(`st:${past}`)).map((t) => t.method), ['editMessageText']);
editError = 'Bad Request: message to edit not found';
check('нельзя изменить — присылаем новым', (await press(`st:${past}`)).map((t) => t.method), ['editMessageText', 'sendMessage']);

// --- Счётчики в режиме отправки: сбой Telegram и лимит страниц не считают объявление дважды ---
// Страница объявления здесь не открывается (в ответ приходит лента) — путь «⚠️ страница не открылась».
await saveMode(env, 'send');
sqlite.exec('DELETE FROM stats');
page = [10110, 10120, 10130].map((n) => ad(n, 'iPhone 15 Pro 256GB', 500)).join('') + page;
const okFetch = globalThis.fetch;
globalThis.fetch = async (url, init) =>
  String(url).includes('api.telegram.org') ? { ok: false, status: 500, json: async () => ({ ok: false, error_code: 500, description: 'fail' }) } : okFetch(url, init);
const realError = console.error;
console.error = () => {}; // ожидаемый сбой отправки
r = await runFeed(env, F);
console.error = realError;
globalThis.fetch = okFetch;
check('send, Telegram не принял: не считаем', [r.sent, counted().deals, counted().assessed], [0, 0, 0]);
r = await runFeed(env, F);
check('send, лимит страниц: посчитаны только присланные', [r.sent, counted().deals, counted().assessed, counted().sent], [2, 2, 2, 2]);
r = await runFeed(env, F);
check('send, оставшееся — один раз', [r.sent, counted().deals, counted().assessed, counted().sent], [1, 3, 3, 3]);

console.log(failed ? `\nFAIL: ${failed}` : '\nALL PASS');
process.exit(failed ? 1 : 0);
