// Локальный тест (node:sqlite, без сети): избранное и «✅ Купил» в поисковом боте.
// Все данные вымышленные: репозиторий публичный.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleUpdate } from '../src/commands.js';
import { checkFavorite, expireInspections, FAVORITE_EVERY } from '../src/favorites.js';
import { saveMode } from '../src/settings.js';

const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
console.error = () => {};

// Заглушки: Telegram и страница объявления. page — { price } | статус HTTP.
let messages = [];
let page = { price: 450 };
let telegram = null;
let pages = 0;
let nextMessage = 100;
globalThis.fetch = async (uri, init) => {
  if (uri.startsWith('https://api.telegram.org/')) {
    const method = uri.split('/').at(-1);
    if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
    assert.equal(method, 'sendMessage');
    if (telegram) return Response.json({ ok: false, error_code: telegram, description: 'x' }, { status: telegram });
    const body = JSON.parse(init.body);
    messages.push({ ...body, id: ++nextMessage });
    return Response.json({ ok: true, result: { message_id: nextMessage } });
  }
  assert.ok(uri.startsWith('https://www.kleinanzeigen.de/s-anzeige/'), uri);
  pages++;
  if (typeof page === 'number') return new Response(null, { status: page });
  return new Response(
    '<div id="viewad-main"><h1 id="viewad-title">iPhone 14 Pro 256 GB</h1><p id="viewad-price">' +
      page.price + ' €</p><p id="viewad-description-text">Keine Mängel.</p></div>',
  );
};

function setup({ ledger = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const run = (q, a) => ({ results: sqlite.prepare(q).all(...a).map((r) => ({ ...r })) });
  const stmt = (q, a = []) => ({
    q, a,
    bind: (...v) => stmt(q, v),
    run: async () => run(q, a),
    all: async () => run(q, a),
    first: async () => run(q, a).results[0] ?? null,
  });
  const batch = async (list) => {
    sqlite.exec('BEGIN');
    try {
      const out = list.map((s) => run(s.q, s.a));
      sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      sqlite.exec('ROLLBACK');
      throw e;
    }
  };
  const pushed = [];
  const env = { DB: { prepare: (q) => stmt(q), batch }, RESALE: 'strict', TELEGRAM_TOKEN: 'synthetic', TELEGRAM_CHAT_ID: '1' };
  if (ledger) env.LEDGER = { push: async (id) => pushed.push(id) };
  const chat = { id: 1 };
  const t = {
    env,
    pushed,
    sqlite,
    one: (q, ...a) => run(q, a).results[0],
    click: (data, message_id = 1) => handleUpdate(env, { callback_query: { id: 'q', data, message: { chat, message_id } } }),
    say: (text, reply) =>
      handleUpdate(env, { message: { chat, text, ...(reply ? { reply_to_message: { message_id: reply, from: { is_bot: true } } } : {}) } }),
    card(id, { item, ...rest } = {}) {
      const report = {
        item: {
          id, model: 'iPhone 14 Pro', storage: '256 GB', category: 'iphone', price: 450, location: '18055 Rostock', feed: 'ph-mv',
          url: 'https://www.kleinanzeigen.de/s-anzeige/x/' + id.slice(3), title: 'iPhone <14> Pro', description: 'Keine Mängel.', ...item,
        },
        ad: { title: 'iPhone 14 Pro', description: 'Keine Mängel.', photos: [] },
        state: { faults: [], health: 90 },
        textFaults: [],
        vision: { photos: [], summary: 'Б/у' },
        ...rest,
      };
      sqlite
        .prepare('INSERT OR REPLACE INTO inspections(id,data,report,updated) VALUES(?,?,?,?)')
        .run(id, JSON.stringify(report.item), JSON.stringify(report), Date.now());
    },
  };
  messages = [];
  page = { price: 450 };
  telegram = null;
  pages = 0;
  return t;
}
const last = () => messages.at(-1);
const data = (m = last()) => (m.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data).filter(Boolean);
const favorite = (t, id = 'ka:1') => t.one('SELECT * FROM favorites WHERE id=?', id);

// --- «⭐»: добавить, убрать, старая кнопка «Следить» ---
let t = setup();
t.card('ka:1');
await t.click('fav:ka:1');
assert.match(last().text, /В избранном: iPhone 14 Pro · 256 GB · 450 €/);
assert.deepEqual([favorite(t).price, favorite(t).gone_at], [450, null]);
assert.ok(favorite(t).next_at > Date.now());
await t.click('fav:ka:1');
assert.match(last().text, /Убрал из избранного/);
assert.equal(favorite(t), undefined);
await t.click('track:ka:1');
assert.equal(favorite(t).price, 450);
await t.click('fav:ka:999');
assert.match(last().text, /недоступна/);
const sentBefore = messages.length;
await t.click('fav:nonsense');
assert.equal(messages.length, sentBefore);
console.log('PASS toggle');

// --- Проверка цены ---
await saveMode(t.env, 'watch'); // избранное не зависит от /mode
let now = Date.UTC(2030, 0, 15, 12);
const due = () => t.sqlite.prepare('UPDATE favorites SET next_at=? WHERE next_at IS NOT NULL').run(now);
const check = async () => {
  messages = [];
  due();
  return checkFavorite(t.env, now);
};
t.sqlite.prepare('UPDATE favorites SET next_at=?').run(now + 1);
assert.equal(await checkFavorite(t.env, now), false);
assert.equal(pages, 0);
page = { price: 400 };
assert.equal(await check(), true);
assert.equal(messages.length, 1);
assert.match(last().text, /450 € → 400 €/);
assert.match(last().text, /iPhone &lt;14&gt; Pro/);
assert.ok(data().includes('buy:ka:1') && data().includes('fav:ka:1'));
assert.equal(last().disable_notification, false);
assert.deepEqual([favorite(t).price, favorite(t).next_at], [400, now + FAVORITE_EVERY]);
// Повторный запуск в тот же момент: не просрочено, дубля нет.
assert.equal(await checkFavorite(t.env, now), false);
assert.equal(await check(), true);
assert.equal(messages.length, 0);
page = { price: 430 };
await check();
assert.equal(messages.length, 0);
assert.equal(favorite(t).price, 430);
// Сбой сайта — не снижение и не снятие.
page = 403;
assert.equal(await check(), true);
assert.equal(messages.length, 0);
assert.deepEqual([favorite(t).price, favorite(t).next_at, favorite(t).gone_at], [430, now + FAVORITE_EVERY, null]);
// Telegram не принял сообщение: цена уже записана, повтора не будет.
page = { price: 420 };
telegram = 500;
await assert.rejects(check());
telegram = null;
assert.equal(favorite(t).price, 420);
await check();
assert.equal(messages.length, 0);
// 429: сообщение точно не ушло — придёт при следующей проверке.
page = { price: 400 };
telegram = 429;
await assert.rejects(check());
telegram = null;
assert.equal(favorite(t).price, 420);
await check();
assert.match(last().text, /420 € → 400 €/);
assert.ok(last().reply_markup.inline_keyboard.flat().some((b) => b.text === '✖️ Убрать из избранного'));
assert.equal(JSON.parse(t.one("SELECT report FROM inspections WHERE id='ka:1'").report).item.price, 400);
// Ночью без звука.
now = Date.UTC(2030, 0, 15, 22, 30);
page = { price: 380 };
await check();
assert.equal(last().disable_notification, true);
// Снято: одно сообщение, проверки прекращаются, строка остаётся.
page = 404;
telegram = 429;
await assert.rejects(check());
telegram = null;
assert.equal(favorite(t).gone_at, null);
assert.equal(await check(), true);
assert.equal(messages.length, 1);
assert.match(last().text, /снято[\s\S]*380 €/);
assert.deepEqual([favorite(t).next_at, favorite(t).gone_at], [null, now]);
assert.equal(await check(), false);
assert.equal(messages.length, 0);
await t.say('/favorites');
assert.match(last().text, /Избранное: 1/);
assert.match(last().text, /380 € · ❌ снято/);
assert.deepEqual(data(), ['buy:ka:1', 'fav:ka:1']);
console.log('PASS price checks');

// --- Миграция 011 переносит «Следить» в избранное ---
{
  const m = setup();
  m.sqlite.exec(
    "INSERT INTO inspections(id,data,due,sent,track,last_price,updated) VALUES ('ka:7','{}',5,1,100,450,50),('ka:8','{}',5,NULL,NULL,NULL,50)",
  );
  const sql = readFileSync(new URL('../db/migrations/011_ledger.sql', import.meta.url), 'utf8');
  m.sqlite.exec(sql);
  m.sqlite.exec(sql);
  assert.deepEqual({ ...favorite(m, 'ka:7') }, { id: 'ka:7', added: 50, price: 450, next_at: 100, gone_at: null });
  assert.equal(m.one('SELECT count(*) n FROM favorites').n, 1);
  assert.deepEqual({ ...m.one("SELECT due,track FROM inspections WHERE id='ka:7'") }, { due: null, track: null });
  assert.equal(m.one("SELECT due FROM inspections WHERE id='ka:8'").due, 5);
  console.log('PASS migration');
}

// --- Чистка через 30 дней: избранное остаётся, «Купил» по нему работает ---
t.card('ka:2');
t.sqlite.exec('UPDATE inspections SET updated=0');
await expireInspections(t.env.DB, Date.now()).run();
assert.deepEqual(t.sqlite.prepare('SELECT id FROM inspections').all().map((r) => r.id), ['ka:1']);
await t.click('buy:ka:1');
assert.match(last().text, /За сколько купили/);
await t.click('buy:ka:2');
assert.match(last().text, /Покупку не записал/);
console.log('PASS cleanup');

// --- «✅ Купил»: полное объявление — один вопрос ---
t = setup();
t.card('ka:1');
await t.click('fav:ka:1');
await t.click('buy:ka:1');
assert.equal(last().reply_markup.force_reply, true);
let question = last().id;
await t.say('четыреста', question);
assert.match(last().text, /Не понял сумму/);
assert.equal(t.one('SELECT count(*) n FROM devices').n, 0);
await t.say('400,50 €');
let device = t.one('SELECT * FROM devices');
assert.deepEqual([device.cost, device.missing], [40050, '[]']);
assert.match(last().text, /Куплено[\s\S]*400,50 €/);
assert.deepEqual(data(), ['d:note:' + device.id, 'd:edit:' + device.id, 'd:cancel:' + device.id]);
assert.deepEqual(t.pushed, [device.id]);
assert.equal(favorite(t), undefined);
// Второй раз «Купил» открывает ту же запись; «⭐» на купленном не добавляет.
await t.click('buy:ka:1');
assert.deepEqual(data(), ['d:note:' + device.id, 'd:edit:' + device.id, 'd:cancel:' + device.id]);
await t.click('fav:ka:1');
assert.match(last().text, /уже куплено/);
assert.equal(t.one('SELECT count(*) n FROM devices').n, 1);
// Исправить и комментарий из поиска.
await t.click('d:edit:' + device.id);
await t.click('d:set:' + device.id + ':battery');
await t.say('87');
assert.match(last().text, /АКБ: 87%/);
await t.click('d:note:' + device.id);
await t.say('ленты не трогать', last().id);
assert.match(last().text, /Комментарий записан/);
assert.equal(t.pushed.length, 3);
await t.say('/bought');
assert.match(last().text, /Купленные: 1 · 400,50 €/);
await t.click('d:cancel:' + device.id);
await t.click('d:drop:' + device.id);
assert.match(last().text, /отменена/);
assert.equal(t.pushed.length, 4);
console.log('PASS purchase');

// --- Уточнения по одному ---
t = setup();
t.card('ka:3', {
  item: { storage: null, description: '' },
  ad: { title: 'iPhone 14 Pro', description: 'Top', photos: [] },
  state: { faults: [], health: null },
});
await t.click('buy:ka:3');
await t.say('300');
assert.match(last().text, /Покупка записана[\s\S]*Сколько памяти/);
assert.deepEqual(data(), ['q:skip']);
assert.equal(t.pushed.length, 1);
const variant = last().id;
// Слово-команда без «Ответить» — команда, а не ответ на вопрос.
await t.say('ленты');
assert.match(last().text, /Ленты/);
await t.click('q:skip', variant);
assert.match(last().text, /процентов у аккумулятора/);
await t.click('q:skip', variant);
assert.match(last().text, /уже ответили/);
const battery = messages.findLast((m) => /процентов/.test(m.text)).id;
await t.click('q:none', battery);
assert.match(last().text, /уже ответили/);
await t.say('много');
assert.match(last().text, /Не понял ответ/);
await t.say('88');
assert.match(last().text, /Какие дефекты/);
assert.deepEqual(data(), ['q:none', 'q:skip']);
await t.click('q:none', last().id);
assert.match(last().text, /Куплено[\s\S]*Дозаполнить: память/);
device = t.one('SELECT * FROM devices');
assert.deepEqual([device.battery, device.defects_owner, device.missing], [88, '', '["variant"]']);
assert.equal(t.pushed.length, 4);
// Ответ на закрытый вопрос и обычный текст.
await t.say('512', 7);
assert.match(last().text, /не жду/);
t.sqlite.exec('DELETE FROM dialogs');
await t.say('привет');
assert.equal(last().text, 'Команды — /help');
console.log('PASS questions');

// --- Без привязки бухгалтера и без strict покупка записывается ---
t = setup({ ledger: false });
delete t.env.RESALE;
t.card('ka:4');
await t.click('buy:ka:4');
await t.say('200');
assert.equal(t.one('SELECT cost FROM devices').cost, 20000);
assert.match(last().text, /Куплено/);
console.log('PASS without ledger');
