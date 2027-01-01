import { cardLines, richHtml } from '../src/card.js';
import assert from 'node:assert/strict';
import { bid, profile, decide, quote, thresholds } from '../src/resale.js';
const now = Date.now();
const rows = [390, 400, 410, 420, 430, 440].map((price, i) => ({
  price,
  seen: now,
  health: null,
  ad: String(i),
  url: 'https://www.kleinanzeigen.de/s-anzeige/x/' + i,
}));
const q = quote(rows, 'DE', null, null, now);
assert.equal(q.n, 6);
assert.equal(q.net, 380);
assert.equal(quote(rows.slice(0, 4), 'DE', null, null, now), null);
assert.equal(quote(rows, 'UA', null, null, now), null);
assert.equal(quote(rows, 'UA', { uahPerEur: 50, fetchedAt: now - 3 * 86400000 }, null, now), null);
assert.deepEqual(thresholds(299, 100), { DE: 399, UA: 417 });
assert.deepEqual(thresholds(535, 100), { DE: 635, UA: 653 });
assert.equal(profile('Rückglas gesprungen').key, 'back');
assert.equal(profile('розбита задня кришка').key, 'back');
assert.equal(profile('Дисплей без тріщин').key, 'ok');
const input = { price: 280, goal: 100, cap: null, offer: 250, markets: { DE: q, UA: null }, reasons: [] };
assert.equal(decide(input).cls, 'deal');
assert.equal(decide({ ...input, price: 281 }).cls, 'haggle');
assert.equal(decide({ ...input, reasons: ['недостаточно фото'] }).cls, 'review');
assert.equal(decide({ ...input, markets: { DE: null, UA: null } }).cls, 'review');
console.log('PASS resale');
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { writeSamples, sample, quotes } from '../src/resale.js';
import { alertTerms, processOne, reportParts } from '../src/inspection.js';
import { reserve, parseVision } from '../src/vision.js';
import { runFeed, FEEDS } from '../src/feeds.js';
import { saveMode } from '../src/settings.js';
import { checkFavorite } from '../src/favorites.js';
import { handleUpdate } from '../src/commands.js';
import { saleSamples } from '../src/olx.js';
const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
sql.exec(readFileSync(new URL('../db/migrations/010_resale.sql', import.meta.url), 'utf8'));
const stmt = (query, args = []) => ({
  bind: (...v) => stmt(query, v),
  run: async () => sql.prepare(query).run(...args),
  first: async () => sql.prepare(query).get(...args) || null,
  all: async () => ({ results: sql.prepare(query).all(...args) }),
});
// Как DB.batch в D1: одна транзакция, по порядку, с результатами каждого запроса.
const dbBatch = async (writes) => {
  sql.exec('BEGIN');
  try {
    const out = [];
    for (const w of writes) out.push(await w.all());
    sql.exec('COMMIT');
    return out;
  } catch (e) {
    sql.exec('ROLLBACK');
    throw e;
  }
};
const db = { prepare: stmt, batch: dbBatch };
const env = { DB: db, RESALE: 'strict', VISION_PLAN: 'workers-free', AI: {}, TELEGRAM_CHAT_ID: 1, TELEGRAM_TOKEN: 'mock' };
const model = 'iPhone 14 Pro';
const ad = 'https://www.kleinanzeigen.de/s-anzeige/';
const gallery = ['1', '2', '3'].map((n) => 'https://img.kleinanzeigen.de/test/' + n);
const selection = rows.map((r, i) => sample('DE', i + 1, model, '256 GB', '', r.price, r.url, now));
await writeSamples(db, selection).run();
await writeSamples(db, selection).run();
const original = { model, storage: '256 GB', id: 'ka:999' };
assert.equal((await quotes(db, original, profile(''), null, now)).DE.n, 6);
assert.equal((await quotes(db, original, profile('Rückglas gesprungen'), null, now)).DE, null);
assert.equal((await quotes(db, { ...original, storage: null }, profile(''), null, now)).DE, null);
const uaOffers = rows.map((r, i) => ({
  id: 100 + i,
  title: 'iPhone 14 Pro 256 GB',
  description: 'розбита задня кришка',
  url: 'https://www.olx.ua/test' + i,
  params: [
    { key: 'price', value: { value: r.price * 50, currency: 'UAH' } },
    { key: 'condition_grade', value: { key: 'defects' } },
  ],
}));
const uaRows = saleSamples(uaOffers, original, null, now);
assert.equal(uaRows.length, 6);
await writeSamples(db, uaRows).run();
const rate = { uahPerEur: 50, fetchedAt: now };
assert.equal((await quotes(db, original, profile('Rückglas gesprungen'), rate, now)).UA.net, 362);
assert.equal((await quotes(db, original, profile(''), rate, now)).UA, null);
await saveMode(env, 'send');
sql.prepare("INSERT INTO settings VALUES ('rate',?)").run(JSON.stringify(rate));
sql.prepare('INSERT INTO market VALUES (?,?,?,?,?,?)').run(model, '256 GB', 335, 310, 6, now);
sql.prepare("INSERT INTO market VALUES ('_meta','*',0,0,0,?)").run(now);
const messages = [];
let current = 199;
let fullDescription = 'Gebraucht.';
const article = (n) =>
  '<article class="aditem" data-adid="' +
  n +
  '" data-href="/s-anzeige/x/' +
  n +
  '-173-1"><p>10115 Berlin</p><p>199 €</p><script type="application/ld+json">' +
  JSON.stringify({ title: model + ' 256 GB', description: 'gebraucht' }) +
  '</script></article>';
let page = article(10000);
globalThis.fetch = async (url, init) => {
  if (url.startsWith('https://api.telegram.org/')) {
    messages.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: messages.length } });
  }
  if (url.startsWith(ad))
    return new Response(
      '<div id="viewad-main">' +
        gallery.map((p) => '<img data-imgsrc="' + p + '">').join('') +
        '<h1 id="viewad-title">iPhone 14 Pro 256 GB</h1><p id="viewad-price">' +
        current +
        (typeof current === 'string' ? '' : ' €') + '</p><p id="viewad-description-text">' + fullDescription + '</p></div>',
    );
  if (url.startsWith('https://www.kleinanzeigen.de/')) return new Response(page);
  throw Error('unexpected request');
};
const vision = {
  photos: ['on', 'back', 'sides'].map((v, i) => ({
    n: i + 1,
    views: [v, 'camera'],
    clear: true,
    issues: [],
    battery: null,
    storage: null,
    cycles: null,
  })),
  conflict: false,
  summary: 'Б/у',
};
assert.throws(() => parseVision({ response: vision }, 2));
assert.throws(() => parseVision({ response: { ...vision, photos: [{}] } }, 1));
env.inspectBatch = async () => ({ ...parseVision({ response: vision }, 3), digests: ['x', 'y', 'z'] });
const feed = FEEDS[0];
await runFeed(env, feed);
page = article(10001) + page;
assert.equal((await runFeed(env, feed)).matched, 1);
assert.equal(messages.length, 0);
const start = Date.now() + 100;
assert.equal(await processOne(env, start), 'deal');
assert.equal(await processOne(env, start), undefined);
assert.equal(messages.length, 1);
assert.match(messages[0].rich_message.html, /🟢 Низкий риск/);
assert.match(messages[0].rich_message.html, /Прогноз \+\d+ €/);
const saved = (id) => JSON.parse(sql.prepare('SELECT report FROM inspections WHERE id=?').get(id).report);
const deal = saved('ka:10001');
const boundaryPrice = deal.markets.DE.net - 100;
const atGoal = { ...deal, item: { ...deal.item, price: boundaryPrice } };
assert.deepEqual(alertTerms(atGoal), { country: 'DE', price: boundaryPrice, profit: 100 });
// Сумма в начале берётся из условий отправки, а не из лучшего сценария.
const preview = reportParts(atGoal);
const firstLine = '<b>📍 Berlin · прибыль ≈ +100 €</b>';
assert.equal(cardLines(preview)[0].split('\n')[0], firstLine);
assert.ok(richHtml(preview, ['photo']).startsWith('<blockquote>' + firstLine + '<br><b>🟢'));
assert.ok(messages[0].rich_message.html.startsWith('<blockquote><b>📍 Berlin · прибыль ≈ +' + alertTerms(deal).profit + ' €</b><br>'));
const headerAt = (location, feed = 'ph-mv') => reportParts({ ...atGoal, item: { ...atGoal.item, feed, location } }).alert;
assert.match(headerAt('18055 Rostock'), /^<b>📍 Rostock ·/);
assert.match(headerAt('10115 Mitte', 'ph-be'), /^<b>📍 Berlin ·/);
assert.match(headerAt('  12345 A & <B>  '), /^<b>📍 A &amp; &lt;B&gt; ·/);
assert.match(headerAt(null), /Город не указан/);
assert.ok(headerAt('A'.repeat(38) + '&Bremen').includes('&amp;… · прибыль'));
assert.doesNotMatch(reportParts({ ...atGoal, state: { ...atGoal.state, blocked: true } }).alert, /прибыль|\+100/);

for (const patch of [
  { item: { ...atGoal.item, price: boundaryPrice + 1 } },
  { decision: { ...deal.decision, goal: 120 } },
  { state: { ...deal.state, blocked: true } },
  { forecast: { markets: { DE: { net: 380, limit: 280, unsafe: true } } } },
  { forecast: { markets: { DE: { net: 380, limit: 279 } } } },
  { forecast: { ...deal.forecast, markets: {} } },
]) assert.equal(alertTerms({ ...atGoal, ...patch }), null);
const risky = { ...atGoal, decision: { ...deal.decision, cls: 'review' }, reasons: ['только отправка почтой'], sellerWeight: -1 };
assert.deepEqual(alertTerms(risky), { country: 'DE', price: boundaryPrice, profit: 100 });
assert.match(reportParts(risky).alert, /🔴/);
assert.match(reportParts({ ...risky, reasons: ['низкая оценка продавца (NA JA)'] }).alert, /🟠/);
assert.match(reportParts({ ...atGoal, repeat: 'те же фото у другого продавца' }).alert, /🔴/);
const fallback = { ...atGoal, markets: {}, decision: { ...deal.decision, cls: 'low' },
  forecast: { markets: { UA: { ...deal.forecast.markets.DE, net: 379, limit: 279 },
    DE: { ...deal.forecast.markets.DE, source: 'медиана DE', confidence: 'низкая' } } } };
assert.equal(alertTerms(fallback).profit, 100);
assert.match(reportParts(fallback).alert, /🟡/);
assert.match(reportParts(fallback).body.join(' '), /[Пп]редварительн/);
assert.equal(alertTerms({ ...fallback, item: { ...atGoal.item, price: 281 } }), null);
// На украинском рынке вычет уже есть в котировке. Дорогу учитываем один раз.
const ua = quote(rows.map(r => ({ ...r, price: r.price * 50 })), 'UA', rate, null, now);
assert.equal(ua.net, 362);
const tripCase = (trip) => {
  const markets = { DE: null, UA: ua };
  const decision = decide({ ...input, markets, price: 250, offer: 250, extra: trip });
  return alertTerms({
    ...deal, decision, markets, item: { ...deal.item, price: 250 },
    forecast: { markets: { UA: { net: ua.net - trip, limit: decision.limit, unsafe: false } } },
  });
};
assert.deepEqual(tripCase(12), { country: 'UA', profit: 100, price: 250 });
assert.equal(tripCase(13), null);
const chat = { id: 1 };
const dispatch = (text) => handleUpdate(env, { message: { chat, text } });
const click = (data) => handleUpdate(env, { callback_query: { message: { chat }, id: 'q', data } });
// Старая кнопка «Следить» под уже присланными карточками добавляет в избранное.
await click('track:ka:10001');
assert.match(messages.at(-1).text, /В избранном/);
assert.ok(messages[0].reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'fav:ka:10001'));
current = 170;
assert.equal(await checkFavorite(env, Date.now() + 7 * 3600000), true);
assert.match(messages.at(-1).text, /199 € → 170 €/);
await click('ask:ka:10001');
assert.match(messages.at(-1).text, /Hallo/);
await click('buy:ka:10001');
assert.match(messages.at(-1).text, /За сколько купили/);
await dispatch('170');
assert.equal(sql.prepare("SELECT cost FROM devices WHERE source_key='ka:10001'").get().cost, 17000);
assert.equal(sql.prepare('SELECT count(*) n FROM favorites').get().n, 0);
for (const gone of ['/buy 10001 170', '/sold 10001 350 UA 7', '/portfolio']) {
  await dispatch(gone);
  assert.equal(messages.at(-1).text, 'Команды — /help');
}
await dispatch('/target 0');
await dispatch('/minprofit 50');
assert.match(messages.at(-1).text, /100 €/);
const before = messages.length;
await handleUpdate(env, { message: { chat: { id: 2 }, text: '/bought' } });
assert.equal(before, messages.length);
assert.equal(await reserve({ ...env, VISION_PLAN: 'paid' }, 1), false);
for (let i = 0; i < 27; i++) await reserve(env, 8);
while (await reserve(env, 1));
assert.equal(await reserve(env, 1), false);
page = article(10002) + page;
await runFeed(env, feed);
assert.equal(await processOne(env, Date.now() + 200), 'review');
assert.equal(messages.length, before + 1, 'quota exhaustion marks the risk without dropping the alert');
assert.match(messages.at(-1).rich_message.html, /🟠.*бесплатный лимит/s);
assert.match(messages.at(-1).rich_message.html, /0 из 3/);
assert.equal(messages.at(-1).disable_notification, true);
assert.equal(sql.prepare("SELECT sent FROM inspections WHERE id='ka:10002'").get().sent, messages.length);
assert.equal(sql.prepare('SELECT sum(deals) n FROM stats').get().n, 2);
assert.equal(await processOne(env, Date.now() + 400), undefined);
assert.doesNotMatch(readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8'), /\bdigest\(/);
const { digest } = await import('../src/trading.js');
await digest(env, Date.now() + 1000);
assert.match(messages.at(-1).text, /за сутки/);
assert.equal(messages.at(-1).disable_notification, true);
assert.match(messages.at(-1).text, /На проверку/);
await click('again:ka:10002');
assert.match(messages.at(-1).rich_message.html, /бесплатный лимит/);
assert.match(messages.at(-1).rich_message.html, /<tg-collage>/);
assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'ask:ka:10002'));
// В watch задача остаётся в очереди. В send проходят только сделки с расчётной прибылью от 100 €.
sql.exec('DELETE FROM free_usage; DELETE FROM photo_matches;');
env.inspectBatch = async () => ({ ...parseVision({ response: vision }, 3), digests: [] });
for (const [n, price, cls, label] of [[10003, '285 € VB', 'haggle', /после торга/], [10004, 430, 'low', /Ниже цели|условия торга/]]) {
  page = article(n) + page;
  current = price;
  assert.equal((await runFeed(env, feed)).matched, 1);
  const count = messages.length;
  const tick = Date.now() + 500;
  await saveMode(env, 'watch');
  assert.equal(await processOne(env, tick), undefined);
  assert.equal(messages.length, count);
  await saveMode(env, 'send');
  assert.equal(await processOne(env, tick), cls);
  if (cls === 'haggle') {
    assert.equal(messages.length, count + 1);
    assert.match(messages.at(-1).rich_message.html, label);
    assert.match(messages.at(-1).rich_message.html, /<tg-collage>/);
    assert.match(messages.at(-1).rich_message.html, /при покупке за 260 €/i);
    const negotiation = saved('ka:10003');
    assert.ok(alertTerms(negotiation).profit >= 100);
    assert.equal(negotiation.forecast.offer, 260);
    for (const text of ['kein VB', 'Keine Preisverhandlungen', 'Preis ist fix', 'Nur FP'])
      assert.equal(alertTerms({ ...negotiation, ad: { ...negotiation.ad, title: text } }), null);
    assert.equal(alertTerms({ ...negotiation, forecast: { ...negotiation.forecast, fixed: true } }), null);
    assert.equal(messages.at(-1).disable_notification, true);
  } else {
    assert.equal(messages.length, count, 'no automatic alert below target');
    assert.equal(sql.prepare("SELECT sent FROM inspections WHERE id='ka:10004'").get().sent, null);
  }
  assert.equal(await processOne(env, tick), undefined);
}
// Риск и класс диагностики не подменяют цену для уведомления и статистики.
const damage = { part: 'camera', certain: false, note: 'пятно <слева> & блик' };
env.inspectBatch = async () => ({ ...parseVision({ response: { ...vision, conflict: true,
  photos: vision.photos.map((p,i) => i === 1 ? { ...p, issues: [damage] } : p) } }, 3), digests: [] });
current = '300 € VB';
page = article(10005) + page;
await runFeed(env, feed);
const beforeRisk = messages.length;
assert.equal(await processOne(env, Date.now() + 800), 'review');
assert.equal(messages.length, beforeRisk + 1);
const riskyCard = messages.at(-1);
assert.match(riskyCard.rich_message.html, /^<blockquote><b>📍 Berlin · прибыль ≈ \+100 €<\/b><br><b>🟡 .*Только после торга до 270 €/);
assert.match(riskyCard.rich_message.html, /🟡.*после торга.*Прогноз \+100 €.*за 270 €/s);
assert.match(riskyCard.rich_message.html, /Фото №2.*камера.*пятно &lt;слева&gt; &amp; блик/s);
assert.match(riskyCard.rich_message.html, /противоречие/);
assert.equal(riskyCard.disable_notification, true);
assert.equal(sql.prepare('SELECT sum(haggles) n FROM stats').get().n, 2);
assert.equal(sql.prepare('SELECT sum(sent-deals-haggles) n FROM stats').get().n, 0);
assert.equal(saved('ka:10005').forecast.offer, 270);
assert.deepEqual(alertTerms(saved('ka:10005')), { country:'DE', price:270, profit:100 });
await click('ask:ka:10005');
assert.match(messages.at(-1).text, /270 €/);
// Долгая проверка перешагнула аренду. Два обработчика, отправить вправе только второй.
current = 180;
page = article(10006) + page;
await runFeed(env, feed);
const tick = Date.now() + 1000;
const hold = Promise.withResolvers();
const started = Promise.withResolvers();
const originalBatch = env.inspectBatch;
env.inspectBatch = async (data) => {
  started.resolve();
  await hold.promise;
  return originalBatch(data);
};
const slow = processOne(env, tick);
await started.promise;
env.inspectBatch = originalBatch;
const countBefore = messages.length;
await processOne(env, tick + 301000);
hold.resolve();
await slow;
assert.equal(messages.length, countBefore + 1);
// Сбой записи после принятия Telegram не возвращает задачу в очередь.
page = article(10007) + page;
await runFeed(env, feed);
const originalFetch = globalThis.fetch;
let sentOnce = 0;
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/sendRichMessage')) {
    sentOnce++;
    sql.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT,'write failed'); END");
  }
  return originalFetch(url, init);
};
await assert.rejects(processOne(env, tick + 1000), /write failed/);
sql.exec('DROP TRIGGER fail_write');
await processOne(env, tick + 302000);
assert.equal(sentOnce, 1);
// Подтверждённый 429 Telegram оставляет задачу, следующий вызов отправляет её один раз.
page = article(10008) + page;
await runFeed(env, feed);
const beforeFlood = messages.length;
globalThis.fetch = async (url, init) => url.endsWith('/sendRichMessage')
  ? Response.json({ ok: false, error_code: 429, description: 'flood' }, { status: 429 })
  : originalFetch(url, init);
await assert.rejects(processOne(env, tick + 2000), /flood/);
assert.equal(messages.length, beforeFlood);
globalThis.fetch = originalFetch;
await processOne(env, tick + 303000);
await processOne(env, tick + 604000);
assert.equal(messages.length, beforeFlood + 1);
// Одинаковый порог при первом обнаружении и падении цены. Без сетевых вызовов.
const priorSent = sql.prepare('SELECT sum(sent) n FROM stats').get().n;
const initial = messages.length;
current = 150;
const evidence = note => async () => ({
  ...parseVision({ response: { ...vision, photos: vision.photos.map((p, i) =>
    i === 1 ? { ...p, issues: [{ part: 'display', certain: true, note }] } : p) } }, 3),
  digests: [],
});
async function checkRepair(id, description, note) {
  fullDescription = description;
  env.inspectBatch = evidence(note);
  page = article(id) + page;
  await runFeed(env, feed);
  await processOne(env, Date.now() + 2000);
  return saved('ka:' + id);
}
const replaced = await checkRepair(10009, 'Display wurde ausgetauscht.', 'Царапина на дисплее');
assert.match(replaced.repair, /замена дисплея/);
assert.equal(alertTerms({ ...replaced, repair: null }).profit >= 100, true);
const lines = await checkRepair(10010, 'Gebraucht.', 'Вертикальная полоса на экране');
assert.match(lines.repair, /Фото №2/);
assert.equal(messages.length, initial);
assert.equal(sql.prepare("SELECT count(*) n FROM items WHERE class='repair'").get().n, 2);
assert.equal(sql.prepare('SELECT sum(sent) n FROM stats').get().n, priorSent);
const cosmetic = await checkRepair(10011, 'Display mit Kratzer.', 'Тонкая царапина в верхнем левом углу');
assert.equal(cosmetic.repair, null);
assert.deepEqual(cosmetic.state.faults, ['scratches']);
assert.equal(messages.length, initial + 1);
assert.match(messages.at(-1).rich_message.html, /Тонкая царапина/);
fullDescription = 'Face ID funktioniert nicht';
current = 145;
sql.prepare("UPDATE inspections SET due=? WHERE id='ka:10011'").run(now);
await processOne(env, Date.now() + 3000);
assert.match(saved('ka:10011').repair, /Face ID/);
assert.equal(messages.length, initial + 1);
assert.equal(sql.prepare('SELECT sum(sent) n FROM stats').get().n, priorSent + 1);
const genuine = await checkRepair(10012, 'Display wurde gegen ein originales Apple Display ausgetauscht.', 'Лёгкая царапина');
assert.equal(genuine.repair, null);
assert.equal(genuine.originalDisplay, true);
assert.ok(genuine.alert.risk >= 1);
assert.equal(messages.length, initial + 2);
assert.match(messages.at(-1).rich_message.html, /По словам продавца, дисплей заменён на оригинальный/);
fullDescription = 'Gebraucht.';

await saveMode(env, 'watch');
console.log('PASS D1, full feed, AI, price drop, OLX, limits, Telegram, purchase');
await dispatch('/haggle abc');
assert.match(messages.at(-1).text, /число/);
assert.equal(profile('Rückglas gesprungen. Weiterer Defekt, Ursache unbekannt.').key, 'back+other');
assert.equal(profile('Face ID defekt. Kamera funktioniert einwandfrei.').key, 'face');
assert.equal(profile('Крышка разбита. Ещё дефект.').key, 'back+other');
assert.equal(decide({ ...input, markets: { DE: q, UA: { ...q, net: 420, country: 'UA', wide: true } } }).country, 'DE');
await dispatch('/найдено');
assert.match(messages.at(-1).text, /review/);

// workerd не реализует redirect: 'error'. Не идём за редиректом ни для фото, ни для Telegram getFile.
const { visionBatch } = await import('../src/vision.js');
const fakeAI = { run: async () => ({ response: { ...vision, photos: vision.photos.slice(0, 1) } }) };
const batch = (source) => visionBatch({ ...env, AI: fakeAI }, { sources: [source], model, text: '' });
const upload = { file_id: 'test', file_size: 3 };
const file = { ok: true, result: { file_path: 'photos/test.jpg' } };
const requested = [];
globalThis.fetch = async (url, options) => {
  assert.equal(options.redirect, 'manual');
  requested.push(url);
  return url.endsWith('/getFile')
    ? Response.json(file)
    : new Response(new Uint8Array([255, 216, 255]), { headers: { 'Content-Type': 'image/jpeg' } });
};
assert.equal((await batch(gallery[0])).photos.length, 1);
assert.equal((await batch(upload)).photos.length, 1);
assert.equal(requested.length, 3);
// Реальные похожие фото Gemma сводила в одну запись даже при явном указании количества.
for (const count of [1, 2, 3]) {
  const AI = {
    async run(_, { response_format: format }) {
      assert.equal(format.type, 'json_schema');
      const { photos } = format.json_schema.properties;
      assert.equal(photos.minItems, count);
      assert.equal(photos.maxItems, count);
      return { response: { ...vision, photos: vision.photos.slice(0, count) } };
    },
  };
  const data = { sources: gallery.slice(0, count), model, text: '' };
  assert.equal((await visionBatch({ ...env, AI }, data)).photos.length, count);
  if (count > 1) await assert.rejects(visionBatch({ ...env, AI: fakeAI }, data), /format/);
}
let redirects = 0;
globalThis.fetch = async () => {
  redirects++;
  return Response.json(file, { status: 302, headers: { Location: 'https://example.org/ignored' } });
};
await assert.rejects(batch(gallery[0]), /photo/);
await assert.rejects(batch(upload), /file/);
assert.equal(redirects, 2);
console.log('PASS Workers photo fetch and redirect rejection');

for (const t of ['Екран без пошкоджень', 'без подряпин та тріщин', 'keine Kratzer oder Dellen', 'Заряд батареї 50%', 'Akku 20%'])
  assert.equal(profile(t).key, 'ok', t);
assert.equal(profile('Екран без пошкоджень, розбита задня кришка').key, 'back');
assert.equal(profile('Акумулятор 87%').health, 87);
assert.equal(profile('Заряд батареї 50%').health, null);
assert.equal(profile('не заблокований').blocked, false);
assert.equal(profile('заблокований').blocked, true);
assert.equal(profile('не вмикається').blocked, true);
const wrong = { ...uaOffers[0], params: [...uaOffers[0].params, { key: 'storage', value: { label: '128 ГБ' } }] };
assert.equal(saleSamples([wrong], { ...original, storage: '128 GB' }, rate, now).length, 0);
for (const description of ['kein VB', 'Preis ist fest', 'Preis ist fix', 'Nur FP', 'Keine Preisverhandlungen']) {
  assert.equal(bid({ price: 500, negotiable: true, description }, { haggle: 20 }), 500, description);
}
const boundary = decide({ ...input, price: 1000, offer: 1000, percent: 10, markets: { DE: { ...q, net: 1100 } } });
assert.equal(boundary.limit, 1000);
assert.equal(boundary.cls, 'deal');
assert.equal(bid({ price: 500, negotiable: true }, { haggle: 20 }, now, 'iPhone 15 Festpreis'), 500);
console.log('PASS condition, conflicting OLX storage, fixed price, exact target');
