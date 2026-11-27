// Локальная проверка этапа «цена»: дефекты по немецкому тексту, блокировка iCloud/MDM,
// /sell списком, /defect, /fee, runFeed (отбор по /sell, дефектные присылаются, в «давно висят» не попадают; node:sqlite).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { defectsOf, lockWarning } from '../src/defects.js';
import { applySellCommand, applyDefectCommand, priceRejectReason, saveMode } from '../src/settings.js';
import { runFeed, FEEDS } from '../src/feeds.js';
import { splitText, handleUpdate } from '../src/commands.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};

// --- Дефекты ---
const D = [
  ['Rückglas ist gesprungen', ['back']],
  ['Das Rückglas ist an einer Ecke gesplittert.', ['back']],
  ['Display hat einen Riss', ['display']],
  ['Riss im Display', ['display']],
  ['Display top, Rückseite gebrochen', ['back']],
  ['Display einwandfrei Rückseite hat Risse', ['back']],
  ['Display und Rückseite gesprungen', ['back', 'display']],
  ['Hinten gesprungen, sonst alles gut', ['back']],
  ['Face ID funktioniert nicht', ['face']],
  ['Kamera defekt', ['face']],
  ['Die Powertaste geht leider nicht', ['face']],
  ['Akku muss getauscht werden', ['battery']],
  ['Batterie: Wartung empfohlen', ['battery']],
  ['Akku wurde getauscht', []],
  ['Display ohne Kratzer und Risse', []],
  ['Keine Risse am Display', []],
  ['Rückseite nicht beschädigt', []],
  ['Weder Display noch Rückglas haben Sprünge', []],
  ['Face ID und Kamera funktionieren einwandfrei', []],
  ['Panzerglas ist gesprungen', []],
  ['Displayschutzfolie hat einen Riss', []],
  ['Hülle kaputt. Display wie neu', []],
  ['Gerät ist defekt', []],
];
for (const t of ['Displaybruch', 'Displayschaden', 'Display zersprungen', 'Display hat eine Spiderapp', 'Streifen im Display', 'Display hat Pixelfehler']) D.push([t, ['display']]);
for (const t of ['Glasbruch hinten', 'Rückglas zersprungen', 'Rückseite hat einen Bruch', 'Rückseite gesplittet']) D.push([t, ['back']]);
for (const t of ['Face ID ist nicht funktionsfähig', 'Face ID funktioniert seit dem Sturz nicht mehr']) D.push([t, ['face']]);
D.push(['Display hat keine Kratzer und die Rückseite ist gebrochen', ['back']], ['Display ist super und die Rückseite hat einen Riss', ['back']]);
for (const t of ['Display ohne jegliche Kratzer oder sonstige Risse', 'Risse im Display: keine', 'Der Bildschirm funktioniert nicht nur gut sondern perfekt',
  'Display war gesprungen und wurde bei Apple ersetzt', 'Falls das Display kaputt geht', 'Display ohne Wasserschaden']) D.push([t, []]);
D.push(['Display nicht ganz neu und gesprungen', ['display']]);
for (const [text, want] of D) check(`дефекты: «${text}»`, defectsOf(text), want);
check('аккумулятор 79 % — дефект', defectsOf('Akku 79%', 79), ['battery']);
check('аккумулятор 80 % — нет', defectsOf('Akku 80%', 80), []);

check('заряд, а не состояние', [defectsOf('Akku zu 20% geladen', 20), defectsOf('50% Akku in 30 Minuten', 50), defectsOf('Akkulaufzeit 60% besser', 60)], [[], [], []]);
check('блокировка снята — без пометки', ['iCloud Sperre: nein', 'iCloud Sperre ist raus', 'Aktivierungssperre deaktiviert'].map(lockWarning), [null, null, null]);
check('iCloud gesperrt — пометка', Boolean(lockWarning('Gerät ist iCloud gesperrt')), true);
check('MDM — пометка', Boolean(lockWarning('Firmengerät mit MDM')), true);
check('Fernverwaltung — пометка', Boolean(lockWarning('zeigt Fernverwaltung an')), true);
check('«keine iCloud Sperre» — нет', lockWarning('keine iCloud Sperre, kein MDM'), null);
check('«nicht iCloud gesperrt» — нет', lockWarning('ist nicht iCloud gesperrt'), null);

const table = { 'iPhone 14|128 GB': 20000 }; // формулы сценариев — scripts/test_scenarios.js

check('/price до оценки учитывает скидку за дефект', priceRejectReason({ price: 400 }, 'iPhone 14', { max: 300 }, 'ph', 20, 50), null);

// --- /sell списком ---
const list = applySellCommand('/sell\n15 Pro 256 32000\n• iPhone 14 128 GB — 20 000 ₴\nчепуха\n13 Pro 15500 грн; watch 9 45mm lte 12000', {});
check('/sell списком: 4 позиции', list.table, { 'iPhone 15 Pro|256 GB': 32000, 'iPhone 14|128 GB': 20000, 'iPhone 13 Pro|*': 15500, 'Apple Watch Series 9 45mm|LTE': 12000 });
check('/sell списком: непонятая строка в errors', list.errors, ['чепуха']);
check('/sell: первая позиция в строке команды и повтор /sell', Object.keys(applySellCommand('/sell 15 Pro 256 32000\n/sell 14 128 20000', {}).table).length, 2);
check('/sell: «32 000» — это 32000', applySellCommand('/sell 15 Pro 256 32 000', {}).table, { 'iPhone 15 Pro|256 GB': 32000 });
check('/sell: «off» внутри списка таблицу не чистит', applySellCommand('/sell\n14 128 20000\noff', { 'iPhone 13|*': 1000 }).table['iPhone 13|*'], 1000);
check('/sell: ничего не понято — error', Boolean(applySellCommand('/sell абв', {}).error), true);
check('/sell: строка из таблицы бота вставляется обратно', applySellCommand('/sell\n• iPhone 15 Pro 256 GB — 32\u00a0000 ₴ ≈ 640 €', {}).table, { 'iPhone 15 Pro|256 GB': 32000 });
check('/sell off', applySellCommand('/sell off', table).table, {});

for (const line of ['15 Pro 256 900', '15 Pro 128 000', '15 Pro 256', '15 Pro 256 30000 - 32000']) {
  check(`/sell «${line}» — не угадываем`, Boolean(applySellCommand(`/sell ${line}`, {}).error), true);
}
for (const line of ['15 Pro 256гб — 32000', '15 Pro 256 ГБ 32000', '15 Pro, 256, 32000']) {
  check(`/sell «${line}» — память не теряется`, applySellCommand(`/sell ${line}`, {}).table, { 'iPhone 15 Pro|256 GB': 32000 });
}

// --- /defect ---
check('/defect back 2500', applyDefectCommand('/defect back 2500', {}).defect, { back: 2500 });
check('/defect списком, по-русски', applyDefectCommand('/defect\nдисплей 4000\nАккумулятор — 1500\nface 3000', {}).defect, { display: 4000, battery: 1500, face: 3000 });
check('/defect back off', applyDefectCommand('/defect back off', { back: 1, face: 2 }).defect, { face: 2 });
check('/defect off', applyDefectCommand('/defect off', { back: 1 }).defect, {});
check('/defect неизвестный тип — error', Boolean(applyDefectCommand('/defect wheel 100', {}).error), true);

const long = Array.from({ length: 200 }, (_, i) => `• позиция ${i} — 10 000 ₴ ≈ 200 €`).join('\n');
check('длинный список режется по строкам без потерь', [splitText(long).every((c) => c.length <= 3500), splitText(long).join('\n') === long], [true, true]);

// --- runFeed в режиме отправки + команды (node:sqlite) ---
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const run = (st) => {
  const s = sqlite.prepare(st.sql);
  return /^\s*(SELECT|WITH)/i.test(st.sql) ? s.all(...st.args) : s.run(...st.args);
};
const stmt = (sql, args = []) => ({
  sql, args, bind: (...a) => stmt(sql, a), run: async () => run(stmt(sql, args)),
  first: async () => run(stmt(sql, args))[0] ?? null, all: async () => ({ results: run(stmt(sql, args)) }),
});
const env = { DB: { prepare: (sql) => stmt(sql), batch: async (l) => l.forEach(run) }, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
const NOW = Date.now();
sqlite.prepare("INSERT INTO settings (key, value) VALUES ('rate', ?)").run(JSON.stringify({ uahPerEur: 50, fetchedAt: NOW }));
for (const model of ['iPhone 14', 'iPhone 13']) sqlite.prepare("INSERT INTO market VALUES (?, '128 GB', 600, 520, 12, ?)").run(model, NOW);
sqlite.prepare("INSERT INTO market VALUES ('_meta', '*', 0, 0, 0, ?)").run(NOW);

let sentTexts = [];
let pageHtml = '';
globalThis.fetch = async (url, init) => {
  if (String(url).includes('kleinanzeigen.de/s-handy')) return { ok: true, status: 200, text: async () => pageHtml };
  if (String(url).includes('api.telegram.org')) {
    sentTexts.push(JSON.parse(init.body).text);
    return { json: async () => ({ ok: true, result: { message_id: sentTexts.length } }) };
  }
  if (String(url).includes('/s-anzeige/')) return { status: 403 }; // страницы объявлений — в scripts/test_card.js; здесь прежняя карточка
  throw new Error(`unexpected fetch ${url}`);
};
const say = (text) => handleUpdate(env, { message: { chat: { id: 1 }, text } });
// Прежняя запись /fee остаётся в D1, но не используется и не стирается.
sqlite.prepare("INSERT INTO settings (key, value) VALUES ('ua', ?)").run(JSON.stringify({ fee: { percent: 2, fixed: 20, max: 499 }, defect: {} }));
await say('/sell\n14 128 25000'); // выручка 25000 / 50 − 18 = 482 €
await say('/defect back 5000'); // с крышкой 20000 / 50 − 18 = 382 €
sentTexts = [];
await say('/fee 2 20 499');
check('/fee: комиссия входит в 18 €', [sentTexts.length, sentTexts[0].includes('входит в фиксированные <b>18 €</b>')], [1, true]);
check('команды: /sell сохранён', JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key = 'sell'").get().value), { 'iPhone 14|128 GB': 25000 });
check('команды: /defect сохранён, старое fee не стёрто, /fee ничего не меняет', JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key = 'ua'").get().value), { fee: { percent: 2, fixed: 20, max: 499 }, defect: { back: 5000 } });
await saveMode(env, 'send');

const F = FEEDS.find((f) => f.id === 'ph-be');
const ad = (num, title, price, description = '') =>
  `<article class="aditem" data-adid="${num}" data-href="/s-anzeige/x/${num}"><p>10115 Berlin</p><p>${price} €</p><script type="application/ld+json">${JSON.stringify({ title, description })}</script></article>`;
const nums = Array.from({ length: 25 }, (_, i) => 10000 + i);
const old = nums.map((n) => ad(n, 'iPhone 12 128GB', 300)).join('');
pageHtml = `<ul id="srchrslt-adtable">${old}</ul>`;
await runFeed(env, F);
sentTexts = [];
pageHtml = `<ul id="srchrslt-adtable">${
  ad(10100, 'iPhone 14 128GB', 350) + // /sell: 482 против 350 — +37,7 %
  ad(10101, 'iPhone 14 128GB', 450) + // /sell: цели нет, хотя медиана 600 дала бы +29 %
  ad(10102, 'iPhone 14 128GB', 300, 'Rückglas ist gesprungen') + // 382 против 300 — +27 %
  ad(10103, 'iPhone 13 128GB', 400, 'Display defekt, iCloud gesperrt') + // нет /sell — медиана, с пометками
  ad(10104, 'iPhone 14 128GB', 360, 'Rückglas ist gesprungen') + // без скидки был бы deal; с крышкой — нет
  old
}</ul>`;
await runFeed(env, F);
await runFeed(env, F); // за запуск открываются не больше двух страниц — остальные выгодные во втором
const rows = Object.fromEntries(sqlite.prepare('SELECT id, class, msg_id, next_at FROM items').all().map((r) => [r.id, r]));
const cls = (n) => rows[`ka:${n}`]?.class;
check('runFeed: классы', [10100, 10101, 10102, 10103, 10104].map(cls), ['deal', 'low', 'deal', 'deal', 'haggle']);
check('runFeed: дефект без VB — 🤝 предложить цену минус скидку (360 − 100 €)', sqlite.prepare("SELECT s_offer FROM items WHERE id = 'ka:10104'").get().s_offer, 260);
check('runFeed: присланы все выгодные', [10100, 10101, 10102, 10103, 10104].map((n) => rows[`ka:${n}`].msg_id != null), [true, false, true, true, true]);
check('runFeed: чистые — в очереди «давно висят», дефектные — нет', [10100, 10102, 10103, 10104].map((n) => rows[`ka:${n}`].next_at != null), [true, false, false, false]);
const [clean, broken, locked] = sentTexts;
check('сообщение: маржа и расчёт по /sell, без разбивки расходов', [clean.includes('маржа по цене /sell +37.7%'), clean.includes('🇺🇦 ваша цена /sell: 482 € → +132 € (+38 %)'), /перевоз|комисс/.test(clean)], [true, true, false]);
check('сообщение: без пометок о дефекте', clean.includes('🔧'), false);
check('сообщение: дефект и скидка', [broken.includes('🔧 задняя крышка'), broken.includes('дефекты −100 € учтены')], [true, true]);
check('сообщение: без OLX и /sell — по медиане, дисплей и 🚨', [locked.includes('ℹ️ нет данных OLX — по медиане Kleinanzeigen: 582 €'), locked.includes('🔧 дисплей'), locked.includes('блокировка iCloud')], [true, true, true]);

// --- Перепроверка «давно висят» считает по /sell, а не по медиане ---
const { recheckOne } = await import('../src/stale.js');
sqlite.prepare('UPDATE items SET next_at = NULL').run();
sqlite.prepare("UPDATE items SET next_at = 1, sent_at = ?, price = 400 WHERE id = 'ka:10100'").run(NOW - 7 * 86400000);
globalThis.fetch = async () => ({ status: 200, text: async () => '<div id="viewad-main"><h2 id="viewad-price">400 € VB</h2></div>' });
await recheckOne(env, NOW); // выручка 482: 340 € → +41,8 %; по медиане 600 было бы +71 %
check('перепроверка: маржа по цене /sell', { ...sqlite.prepare("SELECT s_offer, s_pct FROM items WHERE id = 'ka:10100'").get() }, { s_offer: 340, s_pct: 41.8 });
// Свежий OLX важнее /sell: p25 24 000 ₴ → 462 € → при 340 € +35,9 %.
sqlite.prepare("INSERT INTO olx (model, storage, n, p25, median, updated_at, tried_at) VALUES ('iPhone 14', '128 GB', 9, 24000, 26000, ?, ?)").run(NOW, NOW);
sqlite.prepare("UPDATE items SET next_at = 1, check_n = 0 WHERE id = 'ka:10100'").run();
const realNow = Date.now;
Date.now = () => realNow() + 11 * 60000; // кэш цен в памяти живёт 10 минут по Date.now — иначе прочитается строка без OLX
await recheckOne(env, NOW);
Date.now = realNow;
check('перепроверка: свежий OLX важнее /sell', { ...sqlite.prepare("SELECT s_offer, s_pct FROM items WHERE id = 'ka:10100'").get() }, { s_offer: 340, s_pct: 35.9 });

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
