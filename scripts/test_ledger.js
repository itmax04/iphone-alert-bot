// Локальный тест бухгалтерии (node:sqlite, без сети): миграция 011, показатели, покупка, уточнения, правка, отмена, цвет.
// Все числа вымышленные: репозиторий публичный.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { colorOf } from '../src/color.js';
import * as L from '../src/ledger.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const schema = read('db/schema.sql');
const migration = read('db/migrations/011_ledger.sql');

function database(sql = schema) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(sql);
  const stmt = (query, args = []) => ({
    query,
    args,
    bind: (...v) => stmt(query, v),
    run: async () => sqlite.prepare(query).run(...args),
    first: async () => sqlite.prepare(query).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(query).all(...args) }),
  });
  // Как DB.batch в D1: одна транзакция, по порядку, ошибка откатывает всё.
  const batch = async (list) => {
    sqlite.exec('BEGIN');
    try {
      const out = list.map((s) => ({ results: sqlite.prepare(s.query).all(...s.args) }));
      sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      sqlite.exec('ROLLBACK');
      throw e;
    }
  };
  return {
    sqlite,
    db: { prepare: (q) => stmt(q), batch },
    all: (q, ...a) => sqlite.prepare(q).all(...a).map((r) => ({ ...r })),
    one: (q, ...a) => ({ ...sqlite.prepare(q).get(...a) }),
  };
}

// --- Схема ---
const objects = (t) =>
  t.all("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").map((r) => ({
    ...r,
    sql: r.sql.replace(/\s+/g, ' '),
  }));
const marker = '-- Шаг 1 бухгалтера (миграция 011)';
assert.ok(schema.includes(marker));
const migrated = database(schema.slice(0, schema.indexOf(marker)));
migrated.sqlite.exec(migration);
migrated.sqlite.exec(migration);
assert.deepEqual(objects(migrated), objects(database()));
for (const name of ['favorites', 'shipments', 'devices', 'device_photos', 'device_notes', 'device_log', 'dialogs', 'months', 'deals'])
  assert.ok(objects(migrated).some((o) => o.name === name), name);
const strictT = database();
const bad = (sql) => assert.throws(() => strictT.sqlite.exec(sql), /constraint/i);
bad("INSERT INTO devices(source,model,cost,created,status) VALUES('manual','x',1,0,'sold')");
bad("INSERT INTO devices(source,model,cost,created,status,sale,month,cancelled_at) VALUES('manual','x',1,0,'sold',2,'2030-01',1)");
bad("INSERT INTO devices(source,model,cost,created) VALUES('manual','x',0,0)");
console.log('PASS schema 011');

// --- Показатели Excel на вымышленном наборе за два месяца ---
const m = database();
m.sqlite.exec(`
INSERT INTO shipments(month,amount,unsplit) VALUES('2030-01',4000,0),('2030-02',3000,3000);
INSERT INTO devices(source,source_key,model,variant,cost,shipping,shipment_id,status,month,sale_uah,fx,sale,created) VALUES
 ('excel','excel:2030-01:1','Test A','128 GB',10000,2000,1,'sold','2030-01',750000,50,15000,0),
 ('excel','excel:2030-01:2','Test B','256 GB',20000,2000,1,'sold','2030-01',1250000,50,25000,0),
 ('excel','excel:2030-02:1','Test C',NULL,10000,NULL,NULL,'sold','2030-02',NULL,NULL,18000,0),
 ('excel','excel:2030-02:2','Test D',NULL,30000,NULL,NULL,'sold','2030-02',2000000,50,40000,0),
 ('manual',NULL,'Test E',NULL,9999,NULL,NULL,'bought',NULL,NULL,NULL,NULL,0);
INSERT INTO months VALUES('2030-01',49.5);
`);
assert.deepEqual(m.one("SELECT cost,shipping,total,sale_uah,sale,profit,round(roi,4) roi,no_shipping FROM deals WHERE model='Test A'"), {
  cost: 10000, shipping: 2000, total: 12000, sale_uah: 750000, sale: 15000, profit: 3000, roi: 0.25, no_shipping: 0,
});
const monthly = `
WITH d AS (SELECT month, count(*) n, sum(sale) revenue, sum(total) total, max(roi) best, avg(fx) fx FROM deals GROUP BY month),
     s AS (SELECT month, sum(unsplit) unsplit FROM shipments GROUP BY month),
     c AS (SELECT month, sum(shipping) assigned FROM deals GROUP BY month)
SELECT d.month, d.n, d.revenue,
  d.total + coalesce(s.unsplit,0) costs,
  d.revenue - d.total - coalesce(s.unsplit,0) profit,
  round(1.0 * (d.revenue - d.total - coalesce(s.unsplit,0)) / (d.total + coalesce(s.unsplit,0)), 4) roi,
  coalesce(s.unsplit,0) + coalesce(c.assigned,0) carrier,
  coalesce(months.fx, d.fx) fx, round(d.best, 4) best
FROM d LEFT JOIN s USING(month) LEFT JOIN c USING(month) LEFT JOIN months USING(month) ORDER BY d.month`;
assert.deepEqual(m.all(monthly), [
  { month: '2030-01', n: 2, revenue: 40000, costs: 34000, profit: 6000, roi: 0.1765, carrier: 4000, fx: 49.5, best: 0.25 },
  { month: '2030-02', n: 2, revenue: 58000, costs: 43000, profit: 15000, roi: 0.3488, carrier: 3000, fx: 50, best: 0.8 },
]);
assert.deepEqual(
  m.one(`SELECT sum(revenue) revenue, sum(costs) costs, sum(profit) profit, count(*) months, sum(n) n,
    sum(profit) / sum(n) average FROM (${monthly})`),
  { revenue: 98000, costs: 77000, profit: 21000, months: 2, n: 4, average: 5250 },
);
for (const [column, leader] of [['roi', 'Test C'], ['profit', 'Test D'], ['sale', 'Test D'], ['total', 'Test D'], ['cost', 'Test D']])
  assert.equal(m.one(`SELECT model FROM deals ORDER BY ${column} DESC, id LIMIT 1`).model, leader, column);
assert.throws(() => m.sqlite.exec("INSERT INTO devices(source,source_key,model,cost,created) VALUES('excel','excel:2030-01:1','x',1,0)"), /UNIQUE/);
console.log('PASS metrics');

// --- Разбор ответов и цвет ---
for (const [text, cents] of [['300', 30000], ['300 €', 30000], ['300€', 30000], ['300,50', 30050], [' 300.5 ', 30050]])
  assert.equal(L.parsePrice(text), cents, text);
for (const text of ['', '0', '-5', '1.200', '300 50', 'триста', '300 и 20', null]) assert.equal(L.parsePrice(text), null, String(text));
const value = (field, text, category) => L.parseValue(field, text, category);
assert.equal(value('variant', '128', 'iphone'), '128 GB');
assert.equal(value('variant', '1 тб', 'iphone'), '1 TB');
assert.equal(value('variant', '1', 'samsung'), '1 TB');
assert.equal(value('variant', '256 LTE', 'ipad'), '256 GB LTE');
assert.equal(value('variant', '256 LTE', 'iphone'), undefined);
assert.equal(value('variant', '100', 'iphone'), undefined);
assert.equal(value('variant', 'gps', 'watch'), 'GPS');
assert.equal(value('variant', 'LTE титан', 'watch'), 'LTE Titan');
assert.equal(value('variant', '512', 'macbook'), '512 GB');
assert.equal(value('variant', '8', 'macbook'), undefined);
assert.equal(value('variant', '8 TB', 'macbook'), '8 TB');
assert.equal(value('variant', '4', 'macbook'), '4 TB');
assert.equal(value('defects', 'Нет дефектов.', 'iphone'), '');
for (const field of ['defects', 'color'])
  for (const text of ['не знаю', 'Незнаю.', 'хз']) assert.equal(value(field, text, 'iphone'), undefined, field + ' ' + text);
assert.equal(value('battery', '87%', 'iphone'), 87);
assert.equal(value('battery', '101', 'iphone'), undefined);
assert.equal(value('defects', 'Нет', 'iphone'), '');
assert.equal(value('defects', 'царапина сзади', 'iphone'), 'царапина сзади');
assert.equal(value('color', 'нет', 'iphone'), null);
for (const [title, text, want] of [
  ['iPhone 14 Pro Schwarz', '', 'чёрный'],
  ['iPhone 15 Pro Titan Natur', '', 'натуральный титан'],
  ['iPhone 15 Pro', 'Farbe: Titan Schwarz.', 'чёрный титан'],
  ['iPhone 13', 'Farbe Polarstern', 'сияющая звезда'],
  ['iPhone 13', 'Mit schwarzer Hülle', null],
  ['iPhone 13 weiß', 'mit schwarzer Hülle', 'белый'],
  ['iPhone 13', 'Ich weiß nicht, wie alt es ist', null],
  ['iPhone 13', 'Blau oder schwarz', null],
  ['MacBook Air Space Grau', '', 'серый космос'],
  ['iPhone 12', 'Akku gut, Zustand wie neu', null],
  ['iPhone 13', 'Wie alt, weiß ich leider nicht', null],
  ['iPhone 13', 'Das weiß er bestimmt', null],
  ['iPhone 13', 'Hat eine grüne Linie', null],
  ['iPhone 13', 'Bildschirm bleibt schwarz', null],
  ['iPhone 13', 'Schwarzer Rahmen verkratzt', null],
  ['iPhone 13', 'Farbe Blau. Das Display hat einen weißen Fleck', 'синий'],
])
  assert.equal(colorOf(title, text), want, title + ' / ' + text);
console.log('PASS parsing and colour');

// --- Покупка ---
const now = Date.UTC(2030, 0, 15, 12);
const gallery = Array.from({ length: 23 }, (_, i) => 'https://img.kleinanzeigen.de/api/v1/prod-ads/images/' + i);
function report(patch = {}) {
  const { item, ad, state, ...rest } = patch;
  return {
    item: {
      id: 'ka:1', model: 'iPhone 14 Pro', storage: '256 GB', category: 'iphone', price: 450, location: '18055 Rostock',
      url: 'https://www.kleinanzeigen.de/s-anzeige/x/1', title: 'iPhone 14 Pro 256 GB', description: 'Keine Mängel.', ...item,
    },
    ad: { title: 'iPhone 14 Pro 256 GB Schwarz', description: 'Keine Mängel.', photos: gallery, ...ad },
    state: { faults: [], health: 90, ...state },
    textFaults: [],
    vision: { photos: [], summary: 'Без дефектов', total: 0 },
    reasons: [],
    alert: { country: 'DE', price: 430, profit: 120 },
    ...rest,
  };
}
const put = (t, ref, r) =>
  t.sqlite.prepare('INSERT OR REPLACE INTO inspections(id,data,report,updated) VALUES(?,?,?,?)').run(ref, '{}', JSON.stringify(r), now);
let prompt = 100;
const ask = async (t, kind, ref, at = now, bot = 'search') => {
  await L.saveDialog(t.db, bot, ++prompt, kind, ref, at);
  return L.findDialog(t.db, bot, prompt, at);
};
const count = (t, table) => t.one(`SELECT count(*) n FROM ${table}`).n;
const get = (t, id) => t.one('SELECT * FROM devices WHERE id=?', id);

assert.deepEqual(L.questionsFor(report()), []);
assert.deepEqual(L.questionsFor(report({ item: { storage: null, description: '' }, ad: { description: 'Top' }, state: { health: null } })), [
  'variant', 'battery', 'defects',
]);
assert.deepEqual(L.questionsFor(report({ item: { model: 'Apple Watch Ultra 2 49mm', category: 'watch', storage: null } })), []);
assert.deepEqual(L.questionsFor(report({ reasons: ['ёмкость аккумулятора расходится'] })), ['battery']);
for (const description of ['Keine Mängel', 'Mängelfrei', 'Frei von Mängeln', 'Ohne Mängel, im Karton'])
  assert.deepEqual(L.questionsFor(report({ ad: { description } })), [], description);
for (const description of ['Nicht ohne Mängel', 'Nicht ganz ohne Mängel', 'Nicht frei von Mängeln', 'Keine Mängel am Akku, Rückseite gesprungen', 'Ohne Kratzer', 'Keine Mängel außer der Rückseite', 'Nicht mängelfrei', 'Funktioniert'])
  assert.deepEqual(L.questionsFor(report({ ad: { description } })), ['defects'], description);
const sees = { photos: [{ n: 1, issues: [{ part: 'back', certain: true, note: 'трещина' }] }] };
assert.deepEqual(L.questionsFor(report({ vision: sees })), ['defects']);
assert.deepEqual(L.questionsFor(report({ vision: sees, textFaults: ['back'] })), []);
assert.deepEqual(L.questionsFor(report({ vision: { photos: [{ n: 1, issues: [{ part: 'back', certain: false, note: '?' }] }] } })), []);

// Полное объявление — один вопрос: цена.
let t = database();
assert.deepEqual(await L.startBuy(t.db, 'ka:1'), { status: 'nodata' });
put(t, 'ka:1', report());
t.sqlite.exec("INSERT INTO favorites(id,added) VALUES('ka:1',0)");
assert.equal((await L.startBuy(t.db, 'ka:1')).status, 'ask');
let dialog = await ask(t, 'price', 'ka:1');
assert.deepEqual(await L.answer(t.db, dialog, 'четыреста', now), { status: 'retry', kind: 'price', ref: 'ka:1' });
assert.equal(count(t, 'devices'), 0);
let result = await L.answer(t.db, dialog, '400,50 €', now);
assert.deepEqual(result, { status: 'bought', id: result.id, next: null });
let d = get(t, result.id);
assert.deepEqual(
  [d.cost, d.ad_price, d.variant, d.battery, d.color, d.city, d.bought_on, d.missing, d.remind_at, d.sync_at, d.version, d.card_state],
  [40050, 45000, '256 GB', 90, 'чёрный', '18055 Rostock', '2030-01-15', '[]', null, now, 1, 'new'],
);
assert.deepEqual(JSON.parse(d.forecast), { country: 'DE', price: 430, profit: 120 });
assert.deepEqual([d.title, d.text_de, d.text_ru, d.defects_owner], ['iPhone 14 Pro 256 GB Schwarz', 'Keine Mängel.', 'Без дефектов', null]);
assert.equal(count(t, 'device_photos'), 20);
assert.deepEqual(t.one('SELECT n,url,file_id FROM device_photos WHERE n=1'), { n: 1, url: gallery[0], file_id: null });
assert.deepEqual([count(t, 'favorites'), count(t, 'dialogs'), count(t, 'device_log')], [0, 0, 1]);
assert.deepEqual(await L.startBuy(t.db, 'ka:1'), { status: 'exists', id: d.id });
// Карточка стёрта, а покупка есть — открываем её.
t.sqlite.exec('DELETE FROM inspections');
assert.deepEqual(await L.startBuy(t.db, 'ka:1'), { status: 'exists', id: d.id });
assert.deepEqual(await L.buy(t.db, 'search', 'ka:1', 100, now), { status: 'exists', id: d.id });
console.log('PASS full ad purchase');

// Два клика и два одновременных ответа — одна покупка, один журнал, один набор фото.
t = database();
put(t, 'ka:1', report());
const first = await ask(t, 'price', 'ka:1');
const second = await ask(t, 'price', 'ka:1');
const both = await Promise.all([L.answer(t.db, first, '400', now), L.answer(t.db, second, '401', now)]);
assert.deepEqual(both.map((r) => r.status).sort(), ['bought', 'exists']);
assert.equal(both[0].id, both[1].id);
assert.deepEqual([count(t, 'devices'), count(t, 'device_log'), count(t, 'device_photos'), count(t, 'dialogs')], [1, 1, 20, 0]);
// Без фото со страницы берём картинку из ленты; чужие адреса не копируем.
put(t, 'ka:2', report({ item: { id: 'ka:2', image: 'https://img.kleinanzeigen.de/one?rule=$_2.JPG' }, ad: { photos: [] } }));
result = await L.buy(t.db, 'search', 'ka:2', 100, now);
assert.deepEqual(t.all('SELECT url FROM device_photos WHERE device_id=?', result.id), [{ url: 'https://img.kleinanzeigen.de/one' }]);
console.log('PASS concurrent purchase');

// Без памяти и АКБ — три вопроса по одному; «Не знаю» оставляет пометку и напоминание.
const sparse = (ref) =>
  report({ item: { id: ref, storage: null, description: '' }, ad: { title: 'iPhone 14 Pro', description: 'Top' }, state: { health: null } });
t = database();
put(t, 'ka:1', sparse('ka:1'));
put(t, 'ka:2', sparse('ka:2'));
const one = await L.buy(t.db, 'search', 'ka:1', 30000, now);
const two = await L.buy(t.db, 'search', 'ka:2', 31000, now);
assert.deepEqual([one.next, two.next], ['variant', 'variant']);
d = get(t, one.id);
assert.deepEqual([d.missing, d.remind_at, d.sync_at], ['["variant","battery","defects"]', now + 86400000, now + L.SYNC_DELAY]);
// Две покупки сразу не путаются: ответ идёт в свой вопрос.
const q1 = await ask(t, 'variant', one.id, now);
const q2 = await ask(t, 'variant', two.id, now + 1);
assert.equal((await L.findDialog(t.db, 'search', null, now + 2)).prompt, q2.prompt);
assert.equal(await L.findDialog(t.db, 'ledger', null, now + 2), null);
assert.equal(await L.findDialog(t.db, 'search', 9999, now + 2), null);
assert.equal((await L.answer(t.db, q1, 'много', now)).status, 'retry');
assert.deepEqual(await L.answer(t.db, q1, '512', now + 5), { status: 'saved', id: one.id, next: 'battery' });
d = get(t, one.id);
assert.deepEqual([d.variant, d.missing, d.sync_at, d.version], ['512 GB', '["battery","defects"]', now + L.SYNC_DELAY, 2]);
assert.equal(get(t, two.id).variant, null);
// Повторный ответ на тот же вопрос ничего не меняет.
assert.equal((await L.answer(t.db, q1, '128', now + 6)).status, 'done');
assert.equal(get(t, one.id).variant, '512 GB');
let q = await ask(t, 'battery', one.id);
assert.deepEqual(await L.skip(t.db, q, now + 7), { status: 'saved', id: one.id, next: 'defects' });
assert.equal((await L.skip(t.db, q, now + 8)).status, 'done');
assert.equal(get(t, one.id).sync_at, now + L.SYNC_DELAY);
q = await ask(t, 'defects', one.id);
assert.deepEqual(await L.answer(t.db, q, 'дефектов нет', now + 9), { status: 'saved', id: one.id, next: null });
d = get(t, one.id);
assert.deepEqual([d.defects_owner, d.missing, d.remind_at, d.sync_at], ['', '["battery"]', now + 86400000, now + 9]);
// «Не знаю» на последнем вопросе передаёт карточку сразу.
q = await ask(t, 'defects', two.id);
assert.equal((await L.skip(t.db, q, now + 10)).next, null);
assert.equal(get(t, two.id).sync_at, now + 10);
// Двойной ответ одновременно — применяется один раз.
q = await ask(t, 'battery', two.id);
const twice = await Promise.all([L.answer(t.db, q, '80', now + 11), L.answer(t.db, q, '81', now + 11)]);
assert.deepEqual(twice.map((r) => r.status).sort(), ['done', 'saved']);
assert.equal(t.one("SELECT count(*) n FROM device_log WHERE device_id=? AND changes LIKE '%battery%'", two.id).n, 1);
// Брошенный диалог: покупка записана, без «Ответить» старый вопрос не берётся, ответом — берётся.
put(t, 'ka:3', sparse('ka:3'));
const three = await L.buy(t.db, 'search', 'ka:3', 100, now);
t.sqlite.exec('DELETE FROM dialogs');
q = await ask(t, 'variant', three.id, now);
assert.equal(await L.findDialog(t.db, 'search', null, now + 2 * 86400000), null);
assert.equal((await L.findDialog(t.db, 'search', q.prompt, now + 2 * 86400000)).ref, String(three.id));
assert.equal(get(t, three.id).cost, 100);
console.log('PASS questions');

// --- Правка, комментарии, отмена ---
assert.equal((await L.editDevice(t.db, 'ledger', one.id, 'cost', 'abc', now)).status, 'retry');
assert.equal((await L.editDevice(t.db, 'ledger', one.id, 'cost', '320', now + 20)).status, 'saved');
assert.equal(get(t, one.id).cost, 32000);
assert.deepEqual(
  JSON.parse(t.one("SELECT changes FROM device_log WHERE device_id=? ORDER BY id DESC LIMIT 1", one.id).changes),
  { cost: [30000, 32000] },
);
assert.equal((await L.editDevice(t.db, 'ledger', one.id, 'battery', '88', now + 21)).status, 'saved');
d = get(t, one.id);
assert.deepEqual([d.battery, d.missing, d.remind_at], [88, '[]', null]);
q = await ask(t, 'edit:color', one.id, now, 'ledger');
assert.equal((await L.answer(t.db, q, 'белый', now + 22)).status, 'saved');
assert.equal(get(t, one.id).color, 'белый');
// Пока карточка отправляется, правка растит версию, но не трогает sync_at.
t.sqlite.prepare("UPDATE devices SET card_state='sending', sync_at=?, sync_tries=2 WHERE id=?").run(now + 999, one.id);
const version = get(t, one.id).version;
await L.editDevice(t.db, 'search', one.id, 'cost', '330', now + 23);
d = get(t, one.id);
assert.deepEqual([d.version, d.sync_at, d.sync_tries], [version + 1, now + 999, 2]);
t.sqlite.prepare("UPDATE devices SET card_state='shown', sync_at=NULL WHERE id=?").run(one.id);
// Две одновременные правки разных полей сохраняются обе.
const edits = await Promise.all([
  L.editDevice(t.db, 'search', one.id, 'cost', '340', now + 24),
  L.editDevice(t.db, 'ledger', one.id, 'color', 'синий', now + 24),
]);
assert.deepEqual(edits.map((r) => r.status), ['saved', 'saved']);
d = get(t, one.id);
assert.deepEqual([d.cost, d.color, d.sync_at], [34000, 'синий', now + 24]);

q = await ask(t, 'note', one.id);
assert.equal((await L.answer(t.db, q, '  ', now)).status, 'retry');
const before = get(t, one.id).version;
assert.equal((await L.answer(t.db, q, 'забрал у вокзала', now + 25)).status, 'saved');
assert.equal((await L.answer(t.db, q, 'ещё раз', now + 26)).status, 'done');
assert.deepEqual([count(t, 'device_notes'), get(t, one.id).version], [1, before + 1]);
assert.equal((await L.addNote(t.db, 'ledger', 999, 'x', now)).status, 'done');

q = await ask(t, 'defects', one.id);
assert.equal((await L.cancelDevice(t.db, 'search', one.id, now + 30)).status, 'cancelled');
assert.equal((await L.cancelDevice(t.db, 'ledger', one.id, now + 31)).status, 'closed');
d = get(t, one.id);
assert.deepEqual([d.cancelled_at, d.remind_at, d.sync_at], [now + 30, null, now + 30]);
assert.equal(await L.findDialog(t.db, 'search', q.prompt, now), null);
assert.equal((await L.editDevice(t.db, 'ledger', one.id, 'cost', '1', now)).status, 'closed');
assert.equal(t.one("SELECT count(*) n FROM device_log WHERE device_id=? AND action='cancel'", one.id).n, 1);
// После отмены объявление можно купить снова, история остаётся.
assert.equal((await L.startBuy(t.db, 'ka:1')).status, 'ask');
const again = await L.buy(t.db, 'search', 'ka:1', 500, now + 40);
assert.equal(again.status, 'bought');
assert.notEqual(again.id, one.id);
assert.equal(t.one("SELECT count(*) n FROM devices WHERE source_key='ka:1'").n, 2);
assert.equal(t.one('SELECT count(*) n FROM device_photos WHERE device_id=?', again.id).n, 20);
// Проданное не правится и не отменяется, но комментарий добавить можно.
t.sqlite.prepare("UPDATE devices SET status='sold', sale=1000, month='2030-02' WHERE id=?").run(again.id);
assert.equal((await L.editDevice(t.db, 'ledger', again.id, 'cost', '1', now)).status, 'closed');
assert.equal((await L.cancelDevice(t.db, 'ledger', again.id, now)).status, 'closed');
assert.equal((await L.addNote(t.db, 'ledger', again.id, 'продал', now)).status, 'saved');
// Отмена проданного не трогает ожидаемый комментарий.
q = await ask(t, 'note', again.id);
assert.equal((await L.cancelDevice(t.db, 'ledger', again.id, now)).status, 'closed');
assert.ok(await L.findDialog(t.db, 'search', q.prompt, now));
console.log('PASS edit, notes, cancel');

// --- Старые ожидания не переписывают поле ---
t = database();
put(t, 'ka:1', sparse('ka:1'));
const stale = await L.buy(t.db, 'search', 'ka:1', 30000, now);
const open = () => t.all('SELECT kind,prompt FROM dialogs ORDER BY prompt').map((r) => r.kind);
// Переспросили после retry или дважды нажали «Исправить» — остаётся последний вопрос.
await ask(t, 'edit:cost', stale.id);
await ask(t, 'edit:cost', stale.id);
await ask(t, 'variant', stale.id);
await ask(t, 'edit:variant', stale.id);
await ask(t, 'edit:cost', stale.id, now, 'ledger');
assert.deepEqual(open(), ['edit:cost', 'edit:variant', 'edit:cost']);
// Правка поверх вопроса закрывает ожидания этого поля в обоих ботах.
await ask(t, 'battery', stale.id);
assert.equal((await L.editDevice(t.db, 'search', stale.id, 'battery', '90', now)).status, 'saved');
assert.equal((await L.editDevice(t.db, 'search', stale.id, 'cost', '310', now)).status, 'saved');
assert.deepEqual(open(), ['edit:variant']);
// «Не знаю» текстом — как кнопка: пометка остаётся, следующий вопрос.
q = await ask(t, 'variant', stale.id);
assert.deepEqual(await L.answer(t.db, q, 'не знаю', now), { status: 'saved', id: stale.id, next: 'defects' });
q = await ask(t, 'edit:color', stale.id);
assert.equal((await L.answer(t.db, q, 'не знаю', now)).status, 'retry');
assert.deepEqual([get(t, stale.id).color, get(t, stale.id).variant], [null, null]);
// Число без «Ответить» после ответа на последний вопрос не уходит в прежний, о другом устройстве.
put(t, 'ka:2', sparse('ka:2'));
const old = await ask(t, 'edit:cost', stale.id, now);
let price = await ask(t, 'price', 'ka:2', now + 1);
assert.equal((await L.findDialog(t.db, 'search', null, now + 2)).prompt, price.prompt);
assert.equal((await L.answer(t.db, price, '320', now + 2)).status, 'bought');
assert.equal(await L.findDialog(t.db, 'search', null, now + 3), null);
assert.equal((await L.findDialog(t.db, 'search', old.prompt, now + 3)).ref, String(stale.id));
// Запоздавший вопрос о цене исчезает вместе с отменой покупки.
const bought = t.one("SELECT id FROM devices WHERE source_key='ka:2'").id;
price = await ask(t, 'price', 'ka:2');
await L.cancelDevice(t.db, 'ledger', bought, now);
assert.equal(await L.findDialog(t.db, 'search', price.prompt, now), null);
// Отмена между конфликтом и повторным чтением — переспросить, а не упасть.
await L.buy(t.db, 'search', 'ka:2', 100, now);
const racing = {
  ...t.db,
  batch: async (list) => {
    const out = await t.db.batch(list);
    t.sqlite.exec("UPDATE devices SET cancelled_at=1 WHERE source_key='ka:2'");
    return out;
  },
};
assert.deepEqual(await L.buy(racing, 'search', 'ka:2', 100, now), { status: 'retry', kind: 'price', ref: 'ka:2' });
console.log('PASS stale dialogs');
