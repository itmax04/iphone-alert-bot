import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import app from '../src/index.js';
import { claimTick, claimUpdate, hydrate, reconcileWebhook, syncStandby } from '../src/standby.js';
import { remoteDB } from '../src/standby-db.js';
import { routedBatch } from '../src/vision.js';
import { utcDay } from '../src/vision-quota.js';

const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
const execute = ({sql: query, params}) => ({ success: true, results: sql.prepare(query).all(...params) });
function prepare(query, params = []) {
  const statement = { sql: query, params };
  const all = async () => execute(statement);
  return { ...statement, bind: (...values) => prepare(query, values), all, run: all,
    first: async () => (await all()).results[0] || null };
}
const primary = {
  DB: {prepare}, HA_ROLE: 'primary', HA_KEY: btoa('a'.repeat(32)), WEBHOOK_SECRET: 'primary-webhook',
  TELEGRAM_TOKEN: 'synthetic-bot-token', TELEGRAM_CHAT_ID: '1', VISION_BACKUP_2: 'synthetic-config',
};
const base = {
  HA_ROLE: 'standby', HA_KEY: primary.HA_KEY, WEBHOOK_SECRET: 'standby-webhook',
  D1_ID: '0'.repeat(36), D1_ACCOUNT: '1'.repeat(32), D1_TOKEN: 'synthetic-d1-token',
  VISION_PLAN: 'workers-free', AI: {}, RESALE: 'strict',
};
let url = 'https://iphone-alert-bot.lashkevych2004.workers.dev/telegram';
const origin = url;
const changes = [];
let sent = 0;
let queries = 0;
let broken = false;
globalThis.fetch = async (uri, init) => {
  if (uri.startsWith('https://api.cloudflare.com/')) {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer ' + base.D1_TOKEN);
    queries++;
    if (broken) return new Response(null, { status: 429 });
    const { batch } = JSON.parse(init.body);
    return Response.json({ success: true, result: batch.map(execute) });
  }
  assert.ok(uri.startsWith('https://api.telegram.org/bot' + primary.TELEGRAM_TOKEN + '/'));
  const body = JSON.parse(init.body);
  if (uri.endsWith('/getWebhookInfo')) return Response.json({ ok:true, result:{ url } });
  if (uri.endsWith('/setWebhook')) {
    assert.equal(body.drop_pending_updates, false);
    changes.push(body.secret_token);
    url = body.url;
  } else {
    if (uri.endsWith('/answerCallbackQuery')) return Response.json({ ok:true, result:true });
    assert.ok(uri.endsWith('/sendMessage'));
    sent++;
  }
  return Response.json({ ok:true, result:{ message_id: sent } });
};
const standby = { ...base, DB: remoteDB(base) };
await assert.rejects(hydrate(standby));
await syncStandby(primary);
const sealed = sql.prepare("SELECT value FROM settings WHERE key='ha:config'").get().value;
assert.ok(!sealed.includes(primary.TELEGRAM_TOKEN));
await assert.rejects(hydrate({ ...standby, HA_KEY: btoa('x'.repeat(32)) }));
const backup = await hydrate(standby);
assert.equal(backup.TELEGRAM_TOKEN, primary.TELEGRAM_TOKEN);
assert.equal(backup.WEBHOOK_SECRET, base.WEBHOOK_SECRET);
assert.equal(backup.VISION_BACKUP_2, primary.VISION_BACKUP_2);
const fast = '* * * * *', slow = '*/2 * * * *', late = '1-59/2 * * * *';
const tick = (n, cron = fast) => ({ scheduledTime: 60000 * n, cron });
const claim = (env, n, cron) => claimTick(env, tick(n, cron));
assert.deepEqual(await claim(primary, 10), tick(10));
assert.deepEqual(await claim(primary, 10, slow), tick(10, slow));
assert.equal(await claim(backup, 12), null, 'standby disabled');
sql.exec("INSERT INTO settings VALUES ('ha:enabled','1')");
assert.equal(await claim(backup, 11), null);
assert.equal(await claim(backup, 11, late), null);
assert.equal(await claim(backup, 11, slow), null);
assert.equal(await claim(backup, 12, late), null);
await reconcileWebhook(primary, 600000);
assert.equal(changes.length, 0);
// Основной полностью остановлен. Резерв продолжает со следующим слотом.
assert.deepEqual(await claim(backup, 12), tick(11));
await reconcileWebhook(backup, 11 * 60000);
assert.ok(url.startsWith('https://iphone-alert-standby.'));
assert.equal(await claim(primary, 11), null, 'late primary');
assert.deepEqual(await claim(backup, 13, late), tick(12, slow));
assert.equal(await claim(primary, 12, slow), null);
assert.deepEqual(await claim(backup, 13), tick(12));
await reconcileWebhook(backup, 12 * 60000);
assert.deepEqual(changes, [base.WEBHOOK_SECRET]);
// Восстановление и запоздалый вызов резерва.
assert.deepEqual(await claim(primary, 13), tick(13));
await reconcileWebhook(primary, 13 * 60000);
await reconcileWebhook(backup, 12 * 60000);
assert.deepEqual(changes, [base.WEBHOOK_SECRET, primary.WEBHOOK_SECRET]);
assert.equal(url, origin);
assert.equal((await Promise.all([claim(primary, 14), claim(backup, 15), claim(primary, 14)])).filter(Boolean).length, 1);
// Старый setWebhook может завершиться уже после восстановления. Первичный
// обработчик исправляет адрес на следующей минуте без сброса обновлений.
const normalFetch = globalThis.fetch;
const delayed = Promise.withResolvers();
const entered = Promise.withResolvers();
globalThis.fetch = async (uri, init) => {
  if (uri.endsWith('/setWebhook')) {
    entered.resolve();
    await delayed.promise;
  }
  return normalFetch(uri, init);
};
assert.deepEqual(await claim(backup, 16), tick(15));
const lateHook = reconcileWebhook(backup, 15 * 60000);
await entered.promise;
assert.deepEqual(await claim(primary, 16), tick(16));
await reconcileWebhook(primary, 16 * 60000);
delayed.resolve();
await lateHook;
assert.notEqual(url, origin);
globalThis.fetch = normalFetch;
assert.deepEqual(await claim(primary, 17), tick(17));
await reconcileWebhook(primary, 17 * 60000);
assert.equal(url, origin);
// Одна команда с тем же update_id пришла по двум адресам.
const update = (env) => app.fetch(new Request(url, { method: 'POST',
  headers: { 'X-Telegram-Bot-Api-Secret-Token': env.WEBHOOK_SECRET },
  body: JSON.stringify({ update_id: 17, message: { chat: {id:1}, text: '/mode' } }) }),env);
await Promise.all([update(primary),update(backup)]);
assert.equal(sent, 1);
sql.exec("INSERT INTO settings SELECT 'ha:update:'||date('now','-1 day')||':18','1'");
assert.equal(await claimUpdate(backup.DB, 18), false);
assert.equal(await claimUpdate(backup.DB, null), false);
// 1 REST-вызов на пакет. При отказе общего арбитра ничего не исполняем.
const prev = queries;
const pair = await backup.DB.batch([backup.DB.prepare('SELECT ? AS a').bind(5), backup.DB.prepare('SELECT 2 AS b')]);
assert.equal(pair[0].results[0].a, 5);
assert.equal(pair[1].results[0].b, 2);
assert.equal(queries, prev + 1);
broken = true;
await assert.rejects(claim(backup, 19), /429/);
assert.equal(sent, 1);
broken = false;
assert.deepEqual(await claim(primary, 18), tick(18));
const batch = { sources:['https://img.kleinanzeigen.de/public'], model:'phone', text:'' };
await routedBatch({ ...backup, inspectBatch:async()=>({photos:[]}) },batch);
assert.equal(sql.prepare('SELECT calls FROM free_usage WHERE day=?').get(utcDay()+':ai1').calls,1);
assert.equal(sql.prepare('SELECT calls FROM free_usage WHERE day=?').get(utcDay()),undefined);
// На резерве привязки бухгалтера нет: «Купил» пишет в общую D1, карточку позже отправит основной.
const card = { item: { id: 'ka:5', model: 'iPhone 14 Pro', storage: '256 GB', category: 'iphone', price: 450 },
  ad: { description: 'Keine Mängel.' }, state: { faults: [], health: 90 }, textFaults: [] };
sql.prepare('INSERT INTO inspections(id,data,report,updated) VALUES(?,?,?,?)').run('ka:5', '{}', JSON.stringify(card), Date.now());
const send = (id, body) => app.fetch(new Request(url, { method: 'POST',
  headers: { 'X-Telegram-Bot-Api-Secret-Token': backup.WEBHOOK_SECRET },
  body: JSON.stringify({ update_id: id, ...body }) }), backup);
await send(20, { callback_query: { id: 'q', data: 'buy:ka:5', message: { chat: {id:1}, message_id: 1 } } });
await send(21, { message: { chat: {id:1}, text: '300' } });
assert.equal(sql.prepare("SELECT cost FROM devices WHERE source_key='ka:5'").get().cost, 30000);
console.log('PASS standby: shared D1, takeover, return, webhook, update deduplication, account quota, fail closed');
