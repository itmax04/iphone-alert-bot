// Локальный тест бухгалтера (node:sqlite, заглушка Telegram): передача без дублей, фото, напоминание, кнопки и ответы.
// Все данные вымышленные: репозиторий публичный.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import * as L from '../src/ledger.js';
import { cardText, LEASE, PHOTO_TRIES, remindOne, RETRY, syncDevice } from '../src/ledger-sync.js';
import { handleRequest } from '../src/ledger-bot.js';
import { clip, euro } from '../src/ledger-chat.js';
import { claimUpdate } from '../src/standby.js';

const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const quietError = console.error;
console.error = () => {};

function setup() {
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
  const t = {
    sqlite,
    env: { DB: { prepare: (q) => stmt(q), batch }, TELEGRAM_TOKEN: 'synthetic', TELEGRAM_CHAT_ID: '1', WEBHOOK_SECRET: 'hook', RUN_KEY: 'run' },
    all: (q, ...a) => run(q, a).results,
    one: (q, ...a) => run(q, a).results[0],
    get: (id) => run('SELECT * FROM devices WHERE id=?', [id]).results[0],
    now: Date.UTC(2030, 0, 15, 12),
  };
  t.sync = (id = null) => syncDevice(t.env, { id, clock: () => t.now });
  t.photos = (id) => t.all('SELECT n,file_id,tries FROM device_photos WHERE device_id=? ORDER BY n', id);
  return t;
}

// Заглушка Telegram: rule(method, body) → undefined (успех), {code, text}, 'timeout' или 'lost' (дошло, но ответа нет).
let calls = [];
let rule = () => undefined;
let nextMessage = 1000;
globalThis.fetch = async (uri, init) => {
  assert.ok(uri.startsWith('https://api.telegram.org/botsynthetic/'), uri);
  const method = uri.split('/').at(-1);
  const body = JSON.parse(init.body);
  const answer = await rule(method, body);
  calls.push({ method, body, answer });
  if (answer === 'timeout' || answer === 'lost') throw new DOMException('timed out', 'TimeoutError');
  if (answer) return Response.json({ ok: false, error_code: answer.code, description: answer.text ?? 'x' }, { status: answer.code });
  const message = (photo) => ({ message_id: ++nextMessage, ...(photo ? { photo: [{ file_id: 'small' }, { file_id: 'copy:' + photo }] } : {}) });
  if (method === 'sendMediaGroup') {
    assert.ok(body.media.length >= 2 && body.media.length <= 10, 'album size');
    return Response.json({ ok: true, result: body.media.map((m) => message(m.media)) });
  }
  return Response.json({ ok: true, result: method === 'answerCallbackQuery' ? true : message(body.photo) });
};
const reset = (r = () => undefined) => ((calls = []), (rule = r));
const made = (...methods) => calls.filter((c) => methods.includes(c.method));
const methods = () => calls.map((c) => c.method);

function purchase(t, { ref = 'ka:1', photos = 2, storage = '256 GB', text = 'Keine Mängel.', health = 90 } = {}) {
  const report = {
    item: { id: ref, model: 'iPhone 14 Pro', storage, category: 'iphone', price: 450, location: '18055 Rostock', url: 'https://www.kleinanzeigen.de/s-anzeige/x/1?a="b"', title: 'iPhone 14 Pro' },
    ad: { title: 'iPhone 14 Pro Schwarz', description: text, photos: Array.from({ length: photos }, (_, i) => 'https://img.kleinanzeigen.de/' + ref.slice(3) + '/' + (i + 1)) },
    state: { health }, textFaults: [], vision: { photos: [], summary: 'Без <дефектов>' }, reasons: [], alert: { country: 'DE', price: 430, profit: 120 },
  };
  t.sqlite.prepare('INSERT INTO inspections(id,data,report,updated) VALUES(?,?,?,?)').run(ref, '{}', JSON.stringify(report), t.now);
  return L.buy(t.env.DB, 'search', ref, 40050, t.now).then((r) => r.id);
}

// --- Карточка ---
assert.deepEqual([euro(40000), euro(40050), euro(5)], ['400 €', '400,50 €', '0,05 €']);
assert.equal(clip('ab😀cd', 4), 'ab…');
assert.ok(clip('x\ud83d', 10).isWellFormed());
let t = setup();
let id = await purchase(t);
reset();
assert.deepEqual(await t.sync(id), { id, card: 'shown', photos: 2 });
assert.deepEqual(methods(), ['sendMessage', 'sendMediaGroup']);
let text = calls[0].body.text;
for (const part of ['№1 · iPhone 14 Pro · 256 GB', '400,50 €', 'торг 49,50 €', 'АКБ 90%', 'чёрный', '18055 Rostock', '15.01.2030', 'дефекты не названы', 'Без &lt;дефектов&gt;', 'a=&quot;b&quot;', '<blockquote expandable>🇩🇪 Keine Mängel.'])
  assert.ok(text.includes(part), part + '\n' + text);
assert.ok(!/Дозаполнить|сохранено|отменена/.test(text));
assert.deepEqual(calls[0].body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['d:note:1', 'd:edit:1', 'd:cancel:1']);
assert.ok(calls[1].body.media.every((m) => m.media.endsWith('?rule=$_57.JPG')));
assert.equal(calls[1].body.disable_notification, true);
let d = t.get(id);
assert.deepEqual([d.card_state, d.shown, d.version, d.sync_at, d.sync_tries], ['shown', 1, 1, null, 0]);
assert.equal(calls[1].body.reply_parameters.message_id, d.card_msg);
assert.deepEqual(t.photos(id).map((p) => p.file_id), [1, 2].map((n) => 'copy:https://img.kleinanzeigen.de/1/' + n + '?rule=$_57.JPG'));
// Показывать нечего — ни одного запроса.
reset();
assert.equal(await t.sync(id), null);
assert.equal(await t.sync(), null);
assert.equal(calls.length, 0);
// Самая длинная карточка укладывается в предел Telegram.
const long = 'ж'.repeat(5000);
const huge = cardText(
  { ...d, model: long, variant: long, color: long, city: long, defects_owner: long, text_de: long, text_ru: long, missing: '["variant","battery","defects"]',
    defects_seller: JSON.stringify(['back', 'display', 'face', 'battery', 'camera', 'buttons', 'frame', 'scratches', 'water', 'other', 'port']),
    defects_ai: JSON.stringify([{ n: 1, part: 'back', certain: true, note: long }]), cancelled_at: 1 },
  Array.from({ length: 40 }, () => ({ text: 'ж'.repeat(300) })),
  [{ file_id: null, tries: 3 }],
);
assert.ok(huge.replace(/<[^>]+>/g, '').length < 4096, String(huge.length));
assert.ok(huge.includes('Прежних комментариев: 37') && huge.includes('сохранено 0 из 1'));
for (const [n, len] of [[100, 8], [400, 2], [1000, 1]])
  assert.ok(cardText({ ...d, model: long, variant: long, color: long, city: long, defects_owner: long, text_de: long, text_ru: long, missing: '["variant","battery","defects"]',
    defects_ai: JSON.stringify([{ n: 1, part: 'back', certain: true, note: long }]) }, Array.from({ length: n }, () => ({ text: 'ж'.repeat(len) }))).replace(/<[^>]+>/g, '').length < 4000);
console.log('PASS card');

// --- Правка, комментарий, отмена обновляют ту же карточку ---
const cardMsg = d.card_msg;
await L.editDevice(t.env.DB, 'ledger', id, 'cost', '380', t.now);
await L.addNote(t.env.DB, 'search', id, 'забрал <у вокзала>', t.now);
reset();
await t.sync(id);
assert.deepEqual(methods(), ['editMessageText']);
assert.equal(calls[0].body.message_id, cardMsg);
assert.ok(calls[0].body.text.includes('380 €') && calls[0].body.text.includes('💬 забрал &lt;у вокзала&gt;'));
assert.deepEqual([t.get(id).shown, t.get(id).version], [3, 3]);
// «Не изменилось» — успех.
await L.addNote(t.env.DB, 'search', id, 'ещё', t.now);
reset(() => ({ code: 400, text: 'Bad Request: message is not modified' }));
assert.equal((await t.sync(id)).card, 'shown');
assert.equal(t.get(id).sync_at, null);
// Правка не подтверждена — повтор безопасен, карточка остаётся своей.
await L.editDevice(t.env.DB, 'ledger', id, 'cost', '381', t.now);
reset(() => 'timeout');
await t.sync(id);
d = t.get(id);
assert.deepEqual([d.card_state, d.card_msg, d.sync_at], ['shown', cardMsg, t.now + RETRY[0]]);
t.now += RETRY[0];
reset();
await t.sync();
assert.deepEqual([methods().join(), t.get(id).shown === t.get(id).version], ['editMessageText', true]);
// Карточку удалили в чате — одна новая.
await L.editDevice(t.env.DB, 'ledger', id, 'cost', '382', t.now);
reset((m) => (m === 'editMessageText' ? { code: 400, text: 'Bad Request: message to edit not found' } : undefined));
await t.sync(id);
assert.deepEqual(methods(), ['editMessageText', 'sendMessage']);
assert.notEqual(t.get(id).card_msg, cardMsg);
await L.cancelDevice(t.env.DB, 'search', id, t.now);
reset();
await t.sync(id);
assert.ok(calls[0].body.text.startsWith('❌'));
assert.deepEqual([methods().join(), calls[0].body.reply_markup.inline_keyboard], ['editMessageText', []]);
// Отменена до первой передачи — бухгалтеру не показываем, фото не копируем.
id = await purchase(t, { ref: 'ka:2' });
await L.cancelDevice(t.env.DB, 'search', id, t.now);
reset();
assert.equal((await t.sync(id)).card, 'skipped');
assert.deepEqual([calls.length, t.get(id).sync_at], [0, null]);
console.log('PASS updates');

// --- Одновременные вызовы и сбои ---
t = setup();
id = await purchase(t);
reset(() => new Promise((r) => setTimeout(r, 5)));
await Promise.all([t.sync(id), t.sync(id), t.sync()]);
assert.deepEqual(methods(), ['sendMessage', 'sendMediaGroup']);
// Правка во время показа: захват не снимается, показ повторяется сразу после.
id = await purchase(t, { ref: 'ka:2' });
reset(async (m) => {
  if (m !== 'sendMediaGroup') return;
  await L.editDevice(t.env.DB, 'search', id, 'cost', '390', t.now);
  assert.equal(await t.sync(id), null, 'second sync during photos');
});
await t.sync(id);
d = t.get(id);
assert.deepEqual([d.shown, d.version, d.sync_at, d.card_state], [1, 2, t.now, 'shown']);
reset();
await t.sync();
assert.deepEqual([methods().join(), t.get(id).shown], ['editMessageText', 2]);
// Явные отказы: карточка не дошла, повторы через 5, 15, 60 и дальше по 60 минут.
for (const code of [429, 403]) {
  id = await purchase(t, { ref: 'ka:' + code });
  reset(() => ({ code }));
  for (const delay of [...RETRY, RETRY[2]]) {
    assert.equal((await t.sync(id)).card, 'blocked');
    d = t.get(id);
    assert.deepEqual([d.card_state, d.sync_at - t.now, d.shown], ['new', delay, 0]);
    t.now = d.sync_at;
  }
  assert.deepEqual([made('sendMessage').length, calls.length], [4, 4]);
  assert.deepEqual(t.photos(id).map((p) => p.tries), [0, 0]);
  reset();
  await t.sync(id);
  assert.deepEqual([methods().join(), t.get(id).card_state], ['sendMessage,sendMediaGroup', 'shown']);
}
// Владелец не нажал /start: попытки фото не тратятся.
id = await purchase(t, { ref: 'ka:5' });
reset(() => ({ code: 400, text: 'Bad Request: chat not found' }));
await t.sync(id);
assert.deepEqual([calls.length, t.photos(id)[0].tries, t.get(id).card_state], [1, 0, 'new']);
// 400 на карточку: фото всё равно копируются, карточка придёт повтором.
id = await purchase(t, { ref: 'ka:6' });
reset((m) => (m === 'sendMessage' ? { code: 400 } : undefined));
await t.sync(id);
assert.deepEqual([t.get(id).card_state, t.photos(id).every((p) => p.file_id)], ['new', true]);
t.now = t.get(id).sync_at;
reset();
await t.sync(id);
assert.deepEqual([methods().join(), t.get(id).card_state], ['sendMessage', 'shown']);
// Таймаут и 5xx: неизвестно, дошла ли. Карточка не повторяется, фото копируются.
for (const [ref, failure] of [['ka:7', 'timeout'], ['ka:8', { code: 502 }]]) {
  id = await purchase(t, { ref });
  reset((m) => (m === 'sendMessage' ? failure : undefined));
  assert.equal((await t.sync(id)).card, 'unknown');
  d = t.get(id);
  assert.deepEqual([d.card_state, d.card_msg, d.sync_at, d.shown], ['unknown', null, null, 0]);
  assert.ok(t.photos(id).every((p) => p.file_id));
  await L.editDevice(t.env.DB, 'search', id, 'cost', '391', t.now);
  reset();
  await t.sync(id);
  t.now += LEASE;
  await t.sync(id);
  assert.deepEqual([calls.length, t.get(id).card_state, t.get(id).sync_at], [0, 'unknown', null]);
}
// «Прислать ещё раз» — одна новая карточка, второе нажатие не действует.
assert.equal(await L.resendCard(t.env.DB, id, t.now), true);
assert.equal(await L.resendCard(t.env.DB, id, t.now), false);
await t.sync(id);
assert.deepEqual([methods().join(), t.get(id).card_state], ['sendMessage', 'shown']);
assert.equal(await L.resendCard(t.env.DB, id, t.now), false);
// Обрыв после отправки, до записи номера: карточка не повторяется.
id = await purchase(t, { ref: 'ka:9' });
reset();
const db = t.env.DB;
t.env.DB = { ...db, prepare: (q) => { if (/SET card_msg=\?, sync_at/.test(q)) throw new Error('D1'); return db.prepare(q); } };
await assert.rejects(t.sync(id));
t.env.DB = db;
assert.equal(t.get(id).card_state, 'sending');
assert.equal(await t.sync(id), null, 'lease');
t.now += LEASE;
await t.sync(id);
assert.deepEqual([made('sendMessage').length, t.get(id).card_state, t.photos(id).every((p) => p.file_id)], [1, 'unknown', true]);
// Обрыв во время фото: карточка известна, обновляется, фото досылаются.
id = await purchase(t, { ref: 'ka:10' });
reset();
t.env.DB = { ...db, prepare: (q) => { if (/SET file_id/.test(q)) throw new Error('D1'); return db.prepare(q); } };
await assert.rejects(t.sync(id));
t.env.DB = db;
t.now += LEASE;
await t.sync(id);
assert.deepEqual(methods(), ['sendMessage', 'sendMediaGroup', 'editMessageText', 'sendMediaGroup']);
assert.deepEqual([t.get(id).card_state, t.get(id).sync_at], ['shown', null]);
// Опоздавший вызов не снимает чужой захват и сохраняет номер дошедшей карточки.
id = await purchase(t, { ref: 'ka:11', photos: 0 });
let late;
reset(async () => {
  if (late) return;
  late = true;
  t.now += LEASE;
  assert.equal((await t.sync(id)).card, 'unknown');
});
await t.sync(id);
d = t.get(id);
assert.deepEqual([calls.length, d.card_state, d.sync_at, d.card_msg > 0], [1, 'shown', t.now, true]);
await t.sync(id);
assert.deepEqual([methods().join(), t.get(id).shown, t.get(id).sync_at], ['sendMessage,editMessageText', 1, null]);
// Опоздал с номером, пока второй вызов ещё держит захват: карточка известна, правка доходит.
id = await purchase(t, { ref: 'ka:14', photos: 1 });
let first, second, sendFirst, sendSecond;
reset((m) => {
  if (m === 'sendMessage') return new Promise((r) => (sendFirst = r));
  if (m === 'sendPhoto' && !sendSecond) return new Promise((r) => (sendSecond = r));
});
const until = async (ready) => { while (!ready()) await new Promise((r) => setImmediate(r)); };
first = t.sync(id);
await until(() => sendFirst);
await L.editDevice(t.env.DB, 'search', id, 'cost', '395', t.now);
t.now += LEASE;
second = t.sync(id);
await until(() => sendSecond);
sendFirst();
await first;
sendSecond();
await second;
d = t.get(id);
assert.deepEqual([d.card_state, d.card_msg > 0, d.sync_at], ['shown', true, t.now]);
await t.sync(id);
assert.deepEqual([made('sendMessage').length, t.get(id).shown, t.get(id).sync_at], [1, 2, null]);
// Карточку удалили, а захват просрочен и взят другим: новую отправляет только он.
await L.editDevice(t.env.DB, 'search', id, 'cost', '396', t.now);
let again;
reset(async (m) => {
  if (m !== 'editMessageText') return;
  if (!again) {
    again = true;
    t.now += LEASE;
    assert.equal((await t.sync(id)).card, 'shown');
  }
  return { code: 400, text: 'Bad Request: message to edit not found' };
});
assert.equal((await t.sync(id)).card, 'late');
assert.deepEqual([made('sendMessage').length, t.get(id).shown, t.get(id).sync_at], [1, 3, null]);
// Карточки без номера не мешают остальным: захват берёт самую просроченную.
t.sqlite.exec('UPDATE devices SET sync_at=NULL');
id = await purchase(t, { ref: 'ka:12' });
t.now += 1;
const other = await purchase(t, { ref: 'ka:13' });
reset();
assert.deepEqual([(await t.sync()).id, (await t.sync()).id, await t.sync()], [id, other, null]);
for (const sql of ['SELECT id FROM devices WHERE sync_at IS NOT NULL AND sync_at<=1 ORDER BY sync_at, id LIMIT 1', 'SELECT id FROM devices WHERE remind_at IS NOT NULL AND remind_at<=1 ORDER BY remind_at LIMIT 1'])
  assert.match(t.one('EXPLAIN QUERY PLAN ' + sql).detail, /USING.*INDEX devices_(sync|remind)/);
console.log('PASS delivery');

// --- Фото ---
t = setup();
for (const [n, expected] of [[0, []], [1, ['sendPhoto']], [10, ['sendMediaGroup']], [11, ['sendMediaGroup', 'sendPhoto']], [20, ['sendMediaGroup', 'sendMediaGroup']]]) {
  id = await purchase(t, { ref: 'ka:' + (100 + n), photos: n });
  reset();
  await t.sync(id);
  assert.deepEqual(methods().slice(1), expected, String(n));
  assert.ok(t.photos(id).every((p, i) => p.file_id === 'copy:https://img.kleinanzeigen.de/' + (100 + n) + '/' + (i + 1) + '?rule=$_57.JPG'));
}
// Одно битое в альбоме: остальные сохранены сразу, битое — до трёх попыток, потом пометка в карточке.
id = await purchase(t, { ref: 'ka:200', photos: 4 });
const broken = (m, b) => (JSON.stringify(b).includes('/200/3?') ? { code: 400, text: 'Bad Request: failed to get HTTP URL content' } : undefined);
reset(broken);
await t.sync(id);
assert.deepEqual(methods(), ['sendMessage', 'sendMediaGroup', 'sendPhoto', 'sendPhoto', 'sendPhoto', 'sendPhoto']);
assert.deepEqual(t.photos(id).map((p) => [Boolean(p.file_id), p.tries]), [[true, 1], [true, 1], [false, 1], [true, 1]]);
// Частые правки не тратят попытки: фото ждёт своей паузы.
for (const cost of ['100', '101', '102']) {
  await L.editDevice(t.env.DB, 'ledger', id, 'cost', cost, t.now);
  await t.sync(id);
}
assert.equal(t.photos(id)[2].tries, 1);
assert.equal(t.get(id).sync_at, t.now + RETRY[0]);
for (let i = 2; i <= PHOTO_TRIES; i++) {
  t.now = t.get(id).sync_at;
  await t.sync();
  assert.equal(t.photos(id)[2].tries, i);
}
assert.equal(t.get(id).sync_at, t.now, 'card needs the note');
reset(broken);
await t.sync();
assert.deepEqual(methods(), ['editMessageText']);
assert.ok(calls[0].body.text.includes('Фото: сохранено 3 из 4'));
assert.deepEqual([t.get(id).sync_at, t.get(id).sync_tries], [null, 0]);
// Альбом не подтверждён: повтор позже, по одному не рассыпаем.
id = await purchase(t, { ref: 'ka:201', photos: 3 });
reset((m) => (m === 'sendMediaGroup' ? 'lost' : undefined));
await t.sync(id);
assert.deepEqual(methods(), ['sendMessage', 'sendMediaGroup']);
assert.deepEqual([t.photos(id)[0].tries, t.get(id).sync_at], [1, t.now + RETRY[0]]);
t.now = t.get(id).sync_at;
reset();
await t.sync();
assert.deepEqual([methods().join(), t.get(id).sync_at], ['editMessageText,sendMediaGroup', null]);
// 429 посреди фото: попытки возвращаются, сохранённое остаётся.
id = await purchase(t, { ref: 'ka:202', photos: 12 });
reset((m, b) => (JSON.stringify(b).includes('/202/11?') ? { code: 429 } : undefined));
await t.sync(id);
assert.deepEqual(t.photos(id).map((p) => p.tries), [...Array(10).fill(1), 0, 0]);
assert.deepEqual([t.photos(id).filter((p) => p.file_id).length, t.get(id).sync_at], [10, t.now + RETRY[0]]);
// Одно фото потеряно, второе сохранено позже: число в карточке обновляется.
id = await purchase(t, { ref: 'ka:204', photos: 2 });
t.sqlite.prepare('UPDATE device_photos SET tries=3 WHERE device_id=? AND n=1').run(id);
reset();
await t.sync(id);
assert.ok(calls[0].body.text.includes('сохранено 0 из 2'));
await t.sync(id);
assert.ok(calls.at(-1).body.text.includes('сохранено 1 из 2'));
assert.equal(t.get(id).sync_at, null);
// Предел времени: новую отправку не начинаем, попытки не тратим.
id = await purchase(t, { ref: 'ka:203', photos: 20 });
reset((m) => void (m === 'sendMediaGroup' && (t.now += 101000)));
await t.sync(id);
assert.deepEqual([made('sendMediaGroup').length, t.photos(id).filter((p) => !p.file_id && !p.tries).length], [1, 10]);
t.now = t.get(id).sync_at;
reset();
await t.sync(id);
assert.ok(t.photos(id).every((p) => p.file_id));
console.log('PASS photos');

// --- Напоминание ---
t = setup();
id = await purchase(t, { storage: null, health: null, text: 'Top' });
const filled = await purchase(t, { ref: 'ka:2' });
assert.equal(t.get(filled).remind_at, null);
reset();
assert.equal(await remindOne(t.env, t.now), null);
t.now += 86400000;
assert.equal(await remindOne(t.env, t.now), id);
assert.ok(calls[0].body.text.includes('Дозаполните: память, АКБ, дефекты'));
assert.deepEqual(calls[0].body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['variant', 'battery', 'defects'].map((f) => 'd:set:1:' + f));
assert.equal(await remindOne(t.env, t.now + 86400000), null);
// Явный отказ — позже ещё раз; неясный ответ — без повтора.
const remindAt = (at) => t.sqlite.prepare('UPDATE devices SET remind_at=? WHERE id=?').run(at, id);
remindAt(1);
reset(() => ({ code: 429 }));
await remindOne(t.env, t.now);
assert.equal(t.get(id).remind_at, t.now + RETRY[2]);
remindAt(1);
reset(() => 'timeout');
await assert.rejects(remindOne(t.env, t.now));
assert.equal(t.get(id).remind_at, null);
// Заполнили до срока — не приходит.
remindAt(t.now + 5);
for (const [f, v] of [['variant', '256'], ['battery', '88'], ['defects', 'нет']]) await L.editDevice(t.env.DB, 'ledger', id, f, v, t.now);
reset();
assert.equal(await remindOne(t.env, t.now + 10), null);
assert.equal(calls.length, 0);
console.log('PASS reminder');

// --- Бот ---
t = setup();
let updateId = 0;
const post = (body, secret = 'hook', update = ++updateId) =>
  handleRequest(new Request('https://ledger.test/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify({ update_id: update, ...body }) }), t.env);
const press = (data, message_id = 1, chat = 1, text = '№1 · x') => post({ callback_query: { id: 'q', data, message: { message_id, text, chat: { id: chat } } } });
const say = (text, reply) => post({ message: { chat: { id: 1 }, text, ...(reply ? { reply_to_message: { message_id: reply } } : {}) } });
const lastText = () => calls.filter((c) => c.body.text).at(-1)?.body.text;
t.now = Date.now();
id = await purchase(t);
reset();
await t.sync(id);
// Чужой секрет, чужой чат, повтор обновления.
reset();
assert.equal((await post({ message: { chat: { id: 1 }, text: '/stock' } }, 'bad')).status, 403);
await press('d:drop:' + id, 1, 2);
assert.equal(calls.length, 0);
await post({ message: { chat: { id: 1 }, text: '/stock' } }, 'hook', 500);
await post({ message: { chat: { id: 1 }, text: '/stock' } }, 'hook', 500);
assert.equal(calls.length, 1);
assert.ok(lastText().includes('Купленные: 1 · 400,50 €'));
assert.equal(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data, 'd:open:1');
// Номер записан, но ответ D1 потерян: владельца просим повторить, молча сообщение не пропадает.
const whole = t.env.DB;
t.env.DB = { ...whole, prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1'); } }) }) };
reset();
assert.equal((await post({ message: { chat: { id: 1 }, text: '/stock' } }, 'hook', 502)).status, 200);
assert.ok(lastText().includes('Повторите'));
reset(() => 'timeout');
await assert.rejects(post({ message: { chat: { id: 1 }, text: '/stock' } }, 'hook', 503));
t.env.DB = whole;
reset();
// Одинаковый update_id у двух ботов: обрабатываются оба.
assert.equal(await claimUpdate(t.env.DB, 500), true);
assert.equal(await claimUpdate(t.env.DB, 500), false);
assert.equal(await claimUpdate(t.env.DB, 500, 'led:update:'), false);
t.sqlite.exec("INSERT INTO settings SELECT 'led:update:'||date('now','-1 day')||':501','1'");
assert.deepEqual([await claimUpdate(t.env.DB, 501, 'led:update:'), await claimUpdate(t.env.DB, 501)], [false, true]);
// «Исправить»: поле, вопрос, ответ, карточка обновилась.
reset();
await press('d:edit:1');
assert.deepEqual(calls.at(-1).body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data.split(':')[3]), ['cost', 'variant', 'battery', 'defects', 'color']);
await press('d:set:1:variant');
assert.equal(calls.at(-1).body.reply_markup.force_reply, true);
let asked = nextMessage;
await say('много', asked);
assert.ok(lastText().startsWith('Не понял'));
asked = nextMessage;
reset();
await say('512', asked);
assert.ok(calls[0].body.text.includes('память: 512 GB'));
assert.equal(calls[1].method, 'editMessageText');
assert.deepEqual([t.get(1).variant, t.get(1).shown === t.get(1).version], ['512 GB', true]);
// Ответ на закрытый вопрос и свободный текст ничего не меняют.
const version = t.get(1).version;
await say('128', asked);
assert.ok(lastText().includes('уже закрыт'));
await say('доставка 30');
assert.ok(lastText().includes('появятся позже'));
await post({ message: { chat: { id: 1 }, voice: {} } });
assert.ok(lastText().includes('Голос'));
assert.equal(t.get(1).version, version);
// Комментарий без «Ответить», если вопрос последний.
await press('d:note:1');
await say('забрал <сам>');
assert.equal(t.one('SELECT text FROM device_notes').text, 'забрал <сам>');
assert.equal(calls.at(-1).method, 'editMessageText');
// Сбой записи: владелец узнаёт, покупка не меняется.
await press('d:set:1:cost');
asked = nextMessage;
const real = t.env.DB;
t.env.DB = { ...real, batch: async () => { throw new Error('D1'); } };
await say('300', asked);
t.env.DB = real;
assert.ok(lastText().includes('не подтверждена'));
assert.equal(t.get(1).cost, 40050);
// Подтверждение не ушло, а запись есть: карточка всё равно обновляется.
reset((m) => (m === 'sendMessage' ? { code: 429 } : undefined));
await say('300', asked);
assert.deepEqual([t.get(1).cost, made('editMessageText').length], [30000, 1]);
// Неподтверждённая карточка дошла: нажатие на её кнопку делает её известной.
const lostId = await purchase(t, { ref: 'ka:3', photos: 0 });
reset((m) => (m === 'sendMessage' ? 'lost' : undefined));
await t.sync(lostId);
reset();
await press('d:open:' + lostId, 1);
assert.equal(calls.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data, 'd:again:' + lostId);
// Кнопки ответа /stock карточкой его не делают, чужая карточка тоже.
await press('d:edit:' + lostId, 776, 1, '№' + lostId + ' · iPhone 14 Pro · 400,50 €');
await press('d:edit:' + lostId, 776, 1, '📦 №' + lostId + '0 · iPhone');
assert.equal(t.get(lostId).card_msg, null);
await press('d:edit:' + lostId, 777, 1, '📦 №' + lostId + ' · iPhone 14 Pro');
assert.deepEqual([t.get(lostId).card_msg, t.get(lostId).card_state, calls.at(-1).method], [777, 'shown', 'editMessageText']);
await press('d:again:' + lostId);
assert.ok(lastText().includes('уже дошла'));
await press('d:open:1');
assert.equal(calls.at(-1).body.reply_parameters.message_id, t.get(1).card_msg);
// Отмена — с подтверждением, один раз.
await press('d:cancel:1');
assert.equal(t.get(1).cancelled_at, null);
await press('d:keep:1');
reset();
await press('d:drop:1');
assert.ok(t.get(1).cancelled_at);
assert.ok(calls.at(-1).body.text.startsWith('❌ <b>Покупка отменена'));
await press('d:drop:1');
assert.ok(lastText().includes('уже отменена'));
await press('d:edit:1');
assert.ok(lastText().includes('уже отменена'));
for (const data of ['d:set:' + lostId + ':toString', 'd:zzz:1', 'x', 'd:note:999']) await press(data);
// Настройка webhook — только с ключом.
const get = (path) => handleRequest(new Request('https://ledger.test' + path), t.env);
assert.equal((await get('/setup?key=bad')).status, 404);
assert.equal((await get('/')).status, 404);
reset();
assert.deepEqual(await (await get('/setup?key=run')).json(), { webhook: true, commands: true });
assert.deepEqual([calls[0].body.url, calls[0].body.secret_token, calls[0].body.drop_pending_updates], ['https://ledger.test/telegram', 'hook', false]);
console.error = quietError;
console.log('PASS bot');
