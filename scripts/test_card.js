// Локальная проверка этапа «карточка»: страница объявления (301/410/сбой), аккаунт продавца, перевод кусками,
// одно сообщение с коллажем и запасной путь без дублей, лимит страниц за запуск, повторная оценка по полному тексту, аргументы в письме (node:sqlite).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { MAX_PAGES_PER_RUN, fetchAdPage, sellerCheck, splitChunks, truncate, translate, richHtml, sendCard } from '../src/card.js';
import { sellerMessages, priceArguments, encodeDefects, decodeDefects } from '../src/messages.js';
import { saveMode } from '../src/settings.js';
import { runFeed, nextState, pickNew, FEEDS } from '../src/feeds.js';
import { defectsOf } from '../src/defects.js';
import { scamAndDeal } from '../src/market.js';
import { handleUpdate } from '../src/commands.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};
const quiet = async (fn) => {
  const real = console.error;
  console.error = () => {}; // ожидаемые ошибки
  try {
    return await fn();
  } finally {
    console.error = real;
  }
};

const NOW = Date.now();
const DAY = 86400000;
const deDate = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10).split('-').reverse().join('.');
const adPage = ({ title = 'iPhone 14 128GB', price = '350 €', desc = 'Hallo,<br />alles top.', since = deDate(900), photos = 7, extra = '' } = {}) => `
<div id="viewad-main">${Array.from({ length: photos }, (_, i) => `<img data-imgsrc="https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/p${i}?rule=$_59.AUTO" id="viewad-image">`).join('')}
<h1 id="viewad-title">${title}</h1><h2 id="viewad-price">${price}</h2>
<p id="viewad-description-text">${desc}</p></div>
<div id="viewad-contact" ><span>Aktiv seit ${since}</span><a>3 Anzeigen online</a></div>${extra}`;
const response = (status, body = '', location = null) => ({ status, ok: status === 200, text: async () => body, headers: { get: () => location } });

// --- Страница: статусы ---
const item = { id: 'ka:555', url: 'https://www.kleinanzeigen.de/s-anzeige/x/555-173-1' };
let seen = [];
const serve = (...list) => {
  seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    const next = list.shift();
    if (next instanceof Error) throw next;
    return next;
  };
};
serve(response(200, adPage()));
check('страница: ok', (await fetchAdPage(item)).status, 'ok');
serve(response(301, '', '/s-handy-telekom/c173'));
check('301 на категорию — снято', [(await fetchAdPage(item)).status, seen.length], ['gone', 1]);
serve(response(301, '', '/s-anzeige/neu/555-173-3331'), response(200, adPage()));
check('301 на канонический адрес того же номера — живое', [(await fetchAdPage(item)).status, seen[1]], ['ok', 'https://www.kleinanzeigen.de/s-anzeige/neu/555-173-3331']);
serve(response(301, ''), response(200, adPage()));
check('301 без Location — сбой, тот же адрес второй раз не спрашиваем', [(await fetchAdPage(item)).status, seen.length], ['error', 1]);
for (const [status, location] of [[302, '/sorry'], [307, '/s-handy-telekom/c173'], [301, '/consent']]) {
  serve(response(status, '', location));
  check(`${status} на ${location} — сбой, а не «снято»`, (await fetchAdPage(item)).status, 'error');
}
serve(response(410));
check('410 — снято', (await fetchAdPage(item)).status, 'gone');
serve(response(403));
check('403 — сбой', (await fetchAdPage(item)).status, 'error');
serve(response(200, '<html>Captcha</html>'));
check('не страница объявления — сбой', (await fetchAdPage(item)).status, 'error');
serve(response(200, adPage({ extra: '<script>showPausedVeil: false, showDeletedVeil: true,</script>' })));
check('плашка «удалено» — снято', (await fetchAdPage(item)).status, 'gone');
serve(new Error('сеть'));
check('сеть упала — сбой', await quiet(async () => (await fetchAdPage(item)).status), 'error');
serve(response(200, adPage({ desc: 'код &#99999999; цел' })));
check('битая HTML-сущность не роняет разбор', (await fetchAdPage(item)).ad.description, 'код &#99999999; цел');

// --- Аккаунт продавца ---
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);
const market = { median: 600 };
const who = (since, price = 500) => sellerCheck({ sellerSince: since, sellerAds: 3 }, price, market, NOW);
check('аккаунт 10 дней — предупреждение', [Boolean(who(iso(10)).warning), who(iso(10)).likelyScam], [true, false]);
check('аккаунт 10 дней и цена < 50 % медианы — вероятно обман', who(iso(10), 299).likelyScam, true);
check('старый аккаунт и дешёвая цена — без пометки аккаунта', [who(iso(400), 200).warning, who(iso(400), 200).likelyScam], [null, false]);
check('аккаунт 31 день — не новый', who(iso(31)).warning, null);
const seller = (days, rating, badges = {}) =>
  sellerCheck({ sellerSince: days == null ? null : iso(days), sellerRating: rating, ...badges }, 500, market, NOW);
const both = { friendly: 2, reliable: 3 };
check('усиленные отметки в карточке', seller(800, 'TOP', both).line.includes('очень дружелюбный · особенно надёжный'), true);
check('старый TOP с двумя отметками выше остальных', seller(800, 'TOP', both).weight > seller(800, 'TOP').weight, true);
check('дата учитывается при равной оценке', seller(800, 'OK').weight > seller(90, 'OK').weight, true);
check('низкий рейтинг без даты — предупреждение', Boolean(seller(null, 'NA JA', both).warning), true);
check('новый TOP остаётся риском', seller(5, 'TOP', both).weight < 0, true);
check('рейтинг не виден — не обвиняем', [seller(800, null).warning, seller(800, null).line.includes('оценка не видна')], [null, true]);
check('оценка и отметки в карточке', ['TOP', 'дружелюбный', 'надёжный'].every(x => seller(800, 'TOP', both).line.includes(x)), true);
check('даты нет — просим проверить', [who(null).warning, who(null).line.includes('не найдена')], [null, true]);

// --- Перевод ---
const long = `${'Das ist ein Satz über das Handy. '.repeat(30)}\n${'x'.repeat(800)}`;
const chunks = splitChunks(long);
check('куски не длиннее 350 и без потерь', [chunks.every((c) => c.length <= 350), chunks.join('').replace(/\s/g, '') === long.replace(/\s/g, '')], [true, true]);
check('обрезка не рвёт эмодзи', /[\uD800-\uDBFF]…$/.test(truncate(`${'a'.repeat(8)}😀😀`, 10)), false);
const ai = { run: async (model, { text }) => ({ translated_text: `RU(${text})` }) };
check('перевод по кускам', await translate({ AI: ai }, 'Erster Satz.\nZweiter Satz.'), 'RU(Erster Satz. Zweiter Satz.)');
let calls = 0;
await translate({ AI: { run: async () => ({ translated_text: String(++calls) }) } }, 'Ein langer Satz hier. '.repeat(200));
check('не больше 6 вызовов на описание', calls, 6);
check('без привязки AI — null', await translate({}, 'Hallo'), null);
check('сбой AI — null', await quiet(() => translate({ AI: { run: async () => { throw new Error('AI'); } } }, 'Hallo')), null);

// --- Письмо ---
check('коды дефектов туда и обратно', [encodeDefects(['back', 'battery']), decodeDefects('ba'), decodeDefects(undefined)], ['ba', ['back', 'battery'], []]);
const row = { model: 'iPhone 14', storage: '128 GB', price: 400, s_offer: 300 };
const plain = sellerMessages(row, 'Berlin');
const argued = sellerMessages(row, 'Berlin', { facts: { defects: ['back', 'battery'], battery: 78, median: 350, days: 9, repairEur: 50 } });
check('без фактов — шаблон как был', sellerMessages(row, 'Berlin', { facts: { defects: [] } }).deOffer, plain.deOffer);
check('аргументы — только во втором варианте', [argued.de === plain.de, argued.deOffer.includes('Rückseite ist beschädigt')], [true, true]);
check('все факты по-немецки', ['78 %', 'ca. 50 €', 'etwa 350 €', 'mindestens 9 Tagen', 'Wären Sie mit 300 € einverstanden?'].every((s) => argued.deOffer.includes(s)), true);
check('перевод с теми же фактами', ['78 %', '50 €', '350 €', '9 дней'].every((s) => argued.ruOffer.includes(s)), true);
check('медиана выше цены не называется', priceArguments({ median: 600, price: 400 }), []);
check('процент без дефекта аккумулятора не называем (заряд, лимит)', [20, 75, 80].map((battery) => priceArguments({ battery })), [[], [], []]);
for (const t of ['Panzerglas auf dem Display ist gesprungen, Display darunter wie neu', 'Die Hülle hat hinten einen Riss']) check(`аксессуар, не телефон: «${t}»`, defectsOf(t), []);
check('дефект телефона при аксессуаре остаётся', [defectsOf('Rückseite gesprungen trotz Hülle'), defectsOf('Panzerglas drauf, Display gesprungen')], [['back'], ['display']]);
const warn = (description) => scamAndDeal({ title: 'iPhone', description, price: 500 }, null).warnings.length;
check('отрицание: не обман', warn('Keine Vorkasse. Bitte kein WhatsApp.'), 0);
check('запятая не прячет признак', warn('Keine Abholung, nur Versand'), 1);

// --- runFeed в режиме отправки (node:sqlite) ---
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
const env = { DB: { prepare: (sql) => stmt(sql), batch: async (l) => l.forEach(run) }, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1', AI: ai };
sqlite.prepare("INSERT INTO market VALUES ('iPhone 14', '128 GB', 600, 520, 12, ?)").run(NOW);
sqlite.prepare("INSERT INTO market VALUES ('_meta', '*', 0, 0, 0, ?)").run(NOW);
// Курс в кэше: без него runFeed пошёл бы за ним в сеть.
sqlite.prepare("INSERT INTO settings (key, value) VALUES ('rate', ?)").run(JSON.stringify({ uahPerEur: 50, fetchedAt: Date.now() }));

const ad = (num, title = 'iPhone 14 128GB', price = 350) =>
  `<article class="aditem" data-adid="${num}" data-href="/s-anzeige/x/${num}-173-1"><p>10115 Berlin</p><p>${price} €</p><script type="application/ld+json">${JSON.stringify({ title, description: '', contentUrl: 'https://img/list.jpg' })}</script></article>`;
const old = Array.from({ length: 25 }, (_, i) => ad(10000 + i, 'iPhone 12 128GB', 300)).join('');
let feedHtml = old;
let pages = {}; // номер → ответ страницы объявления
let opened = [];
let telegram = [];
let tried = []; // все вызовы Telegram по порядку, включая неудачные
// метод → как он «ломается»: refuse (4xx), flood (429), server (502), timeout (нет ответа), html (ответ не JSON)
let fail = {};
const FAILURES = { refuse: [400, 'Bad Request'], flood: [429, 'Too Many Requests'], server: [502, 'Bad Gateway'] };
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('api.telegram.org')) {
    const method = u.split('/').pop();
    const body = JSON.parse(init.body);
    tried.push(method);
    const how = fail[method];
    if (how === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    if (how === 'html') return { status: 200, json: async () => { throw new SyntaxError('не JSON'); } };
    if (how) return { json: async () => ({ ok: false, error_code: FAILURES[how][0], description: FAILURES[how][1] }) };
    telegram.push({ method, ...body, signal: Boolean(init.signal) });
    return { json: async () => ({ ok: true, result: { message_id: telegram.length } }) };
  }
  if (u.includes('kleinanzeigen.de/s-handy')) return { ok: true, status: 200, text: async () => `<ul id="srchrslt-adtable">${feedHtml}</ul>` };
  const num = u.match(/\/(\d+)-173/)?.[1];
  opened.push(Number(num));
  return pages[num] ?? response(200, adPage());
};
const F = FEEDS.find((f) => f.id === 'ph-be');
const row2 = (n) => sqlite.prepare('SELECT class, msg_id, next_at, price, battery, s_offer FROM items WHERE id = ?').get(`ka:${n}`);
const feed = async (...ads) => {
  feedHtml = ads.join('') + feedHtml;
  opened = [];
  telegram = [];
  tried = [];
  return runFeed(env, F);
};
const html = (m) => m.rich_message.html;
const photosIn = (m) => [...html(m).matchAll(/<img src="([^"]*)"\/>/g)].map((x) => x[1]);
await runFeed(env, F); // первый запуск — молча

// Наблюдение: страницы не открываются.
let r = await feed(ad(10100));
check('наблюдение: страница не открывается', [r.matched, opened, telegram], [1, [], []]);

await saveMode(env, 'send');
// Невыгодное — без страницы.
r = await feed(ad(10101, 'iPhone 14 128GB', 900));
check('невыгодное: страница не открывается', [r.sent, opened.length], [0, 0]);

// Выгодное: страница → одно сообщение: шапка, коллаж из 5 фото, остальное и цитаты, кнопки.
pages = { 10102: response(200, adPage({ desc: 'Hallo,<br />alles top.' })) };
r = await feed(ad(10102));
const [message] = telegram;
check('отправка: одно сообщение sendRichMessage', [r.sent, tried], [1, ['sendRichMessage']]);
check('вызов: chat_id, без parse_mode и link_preview_options, с таймаутом и звуком по времени',
  [message.chat_id, 'parse_mode' in message, 'link_preview_options' in message, message.signal, typeof message.disable_notification], ['1', false, false, true, 'boolean']);
check('коллаж: 5 фото JPG', [html(message).includes('<tg-collage>'), photosIn(message).length, photosIn(message)[0].endsWith('/p0?rule=$_59.JPG')], [true, 5, true]);
const order = ['<tg-collage>', '<h3>iPhone 14 · 128 GB · 350 €</h3>', '<p><i>', '✅ <b>Уже выгодно', '📍', '💰', '👤 продавец на Kleinanzeigen с', '<blockquote expandable>🇩🇪 Hallo,<br>alles top.</blockquote>', '<blockquote expandable>🇷🇺 RU('].map((x) => html(message).indexOf(x));
check('порядок: фото, модель и цена, заголовок объявления, маржа, цифры, продавец, DE, RU', [order.every((i) => i >= 0), order.every((i, k) => !k || i > order[k - 1])], [true, true]);
check('без признаков обмана — без плашки 🚨', [html(message).startsWith('<tg-collage>'), html(message).includes('🚨')], [true, false]);
check('переводов строк не осталось (в rich HTML они теряются), цитаты не внутри абзацев', [html(message).includes('\n'), /<p>(?:(?!<\/p>).)*<blockquote/.test(html(message))], [false, false]);
check('кнопки под сообщением', message.reply_markup.inline_keyboard[0][0].callback_data, 'lt:ka:10102');
check('сообщение: msg_id сохранён', row2(10102).msg_id, 1);
check('rich HTML: адрес фото экранирован, без фото блока нет',
  [richHtml({ alert: '🚨 a', title: 't', subtitle: 's', body: ['b'] }, ['https://x/y?a=1&b="2"']), richHtml({ alert: null, title: 't', subtitle: 's', body: ['b'] }, [])],
  ['<blockquote>🚨 a</blockquote><img src="https://x/y?a=1&amp;b=&quot;2&quot;"/><h3>t</h3><p><i>s</i></p><p>b</p>', '<h3>t</h3><p><i>s</i></p><p>b</p>']);

// Лимит страниц: из трёх выгодных за запуск — MAX_PAGES_PER_RUN, третье в следующий запуск; невыгодное не ждёт.
r = await feed(ad(10110), ad(10111), ad(10112), ad(10113, 'iPhone 14 128GB', 900));
check(`лимит: ${MAX_PAGES_PER_RUN} страницы за запуск`, [r.sent, opened, row2(10112), row2(10113).class], [2, [10110, 10111], undefined, 'high']);
opened = [];
telegram = [];
r = await runFeed(env, F);
check('отложенное приходит в следующий запуск', [r.unseen, r.sent, opened], [1, 1, [10112]]);

// Полный текст страницы меняет оценку.
pages = { 10120: response(200, adPage({ price: '350 €', desc: 'Festpreis.<br />Das Rückglas ist gesprungen, Akku 78%.' })) };
await feed(ad(10120));
check('дефект и аккумулятор — из полного описания', [html(telegram[0]).includes('🔧 задняя крышка'), html(telegram[0]).includes('🔋 Akku 78%'), row2(10120).battery], [true, true, 78]);
check('дефектное — не в «давно висят», коды дефектов в кнопке', [row2(10120).next_at, telegram[0].reply_markup.inline_keyboard[0][0].callback_data], [null, 'lt:ka:10120|bah']);
telegram = [];
await handleUpdate(env, { callback_query: { id: 'q', data: 'lt:ka:10120|bah', message: { chat: { id: 1 } } } });
const letter = telegram.find((t) => t.method === 'sendMessage').text;
check('кнопка «✍️»: аргументы по фактам', [letter.includes('Rückseite ist beschädigt'), letter.includes('Akkukapazität bei 78 %')], [true, true]);

// Цена на странице выросла — уже не выгодно.
pages = { 10130: response(200, adPage({ price: '900 €' })) };
r = await feed(ad(10130));
check('цена со страницы: не присылаем, записываем класс', [r.matched, r.sent, telegram.length, row2(10130).class, row2(10130).msg_id, row2(10130).price], [0, 0, 0, 'high', null, 900]);

// Новый аккаунт: пометка и выход из очереди «давно висят».
pages = { 10140: response(200, adPage({ since: deDate(5) })), 10141: response(200, adPage({ since: deDate(5), price: '250 €' })) };
await feed(ad(10140), ad(10141, 'iPhone 14 128GB', 250));
const texts = telegram.map(html);
const created = `создан ${deDate(5)}`;
check('новый аккаунт: плашка над фото с причиной и датой создания, но присылаем',
  [texts.length, texts[0].startsWith(`<blockquote>🚨 <b>ОСТОРОЖНО: новый аккаунт продавца — ${created}</b></blockquote><tg-collage>`), texts[0].includes('ВЕРОЯТНО ОБМАН'), row2(10140).next_at],
  [2, true, false, null]);
check('причина не повторяется ниже плашки', texts[0].split('новый аккаунт продавца').length, 2);
check('новый аккаунт + < 50 % медианы: «вероятно обман» с обеими причинами, над фото',
  [texts[1].startsWith('<blockquote>🚨🚨🚨 <b>ВЕРОЯТНО ОБМАН: цена в 2+ раза ниже обычной ('), texts[1].includes(`новый аккаунт продавца — ${created}</b></blockquote><tg-collage>`)], [true, true]);

// Снято — молча; страница не открылась — прежняя карточка с пометкой.
pages = { 10150: response(410), 10151: response(403) };
r = await feed(ad(10150), ad(10151));
check('снятое не присылаем и запоминаем', [r.sent, row2(10150)], [1, undefined]);
check('сбой страницы: одно фото из ленты и пометка', [telegram.map((t) => t.method), telegram[0].caption.includes('страница объявления не открылась'), telegram[0].photo], [['sendPhoto'], true, 'https://img/list.jpg']);
check('после — новых нет', (await runFeed(env, F)).unseen, 0);

// Telegram отказал (4xx) — карточка точно не ушла: прежние два сообщения.
pages = {};
fail = { sendRichMessage: 'refuse' };
r = await quiet(() => feed(ad(10160)));
const [split, album] = telegram;
check('отказ: сообщение, затем альбом ответом на него', [r.sent, tried, album.reply_parameters], [1, ['sendRichMessage', 'sendMessage', 'sendMediaGroup'], { message_id: 1 }]);
check('запасной альбом: 5 фото, подпись у первого, без звука', [album.media.length, album.media[0].caption, album.media[1].caption, album.disable_notification],
  [5, 'iPhone 14 · 128 GB · 350 €', undefined, true]);
check('запасное сообщение: HTML, цитаты, кнопки, msg_id', [split.parse_mode, split.text.includes('🇩🇪 Hallo,\nalles top.'), split.reply_markup.inline_keyboard[0][0].callback_data, row2(10160).msg_id],
  ['HTML', true, 'lt:ka:10160', 1]);
fail = { sendRichMessage: 'refuse', sendMediaGroup: 'refuse' };
r = await quiet(() => feed(ad(10161)));
check('отказ и сбой альбома: сообщение уходит', [r.sent, telegram.map((t) => t.method)], [1, ['sendMessage']]);
fail = { sendRichMessage: 'refuse', sendMessage: 'refuse' };
r = await quiet(() => feed(ad(10162)));
check('отказ и сбой сообщения: не запоминаем, альбома нет', [r.sent, row2(10162), tried], [0, undefined, ['sendRichMessage', 'sendMessage']]);
fail = {};
check('повтор доставляет', (await runFeed(env, F)).sent, 1);

// 429 — не ушло; сейчас ничего не шлём, повтор в следующий запуск.
fail = { sendRichMessage: 'flood' };
r = await quiet(() => feed(ad(10163)));
check('429: без запасного пути, не запоминаем', [r.sent, row2(10163), tried], [0, undefined, ['sendRichMessage']]);
fail = {};
telegram = [];
check('429: повтор доставляет одной карточкой', [(await runFeed(env, F)).sent, telegram.map((t) => t.method)], [1, ['sendRichMessage']]);

// Неясно, дошла ли карточка: не повторяем и не шлём альбом — только короткое сообщение с кнопками.
for (const [num, how] of [[10170, 'timeout'], [10171, 'html'], [10172, 'server']]) {
  fail = { sendRichMessage: how };
  tried = [];
  const result = await quiet(() => sendCard(env, { automatic: true, photos: [],
    parts: { title: 'test', body: [] } }));
  check('автоматическая диагностика без повтора ' + how, [result, tried], [null, ['sendRichMessage']]);
  r = await quiet(() => feed(ad(num)));
  const [notice] = telegram;
  check(`неясный ответ (${how}): одно короткое сообщение, без повтора карточки и альбома`, [r.sent, tried, row2(num)?.msg_id], [1, ['sendRichMessage', 'sendMessage'], 1]);
  check(`неясный ответ (${how}): шапка, пометка, кнопки, без описания`,
    [notice.text.includes('iPhone 14 · 128 GB · 350 €'), notice.text.includes('не подтвердил карточку'), notice.text.includes('🇩🇪'), notice.reply_markup.inline_keyboard[0][0].callback_data],
    [true, true, false, `lt:ka:${num}`]);
  fail = {};
  check(`неясный ответ (${how}): в следующий запуск не повторяется`, (await runFeed(env, F)).unseen, 0);
}
pages = { 10174: response(200, adPage({ title: 'Reserviert iPhone 14 128GB', desc: 'Das Rückglas ist gesprungen.', since: deDate(5) })) };
fail = { sendRichMessage: 'timeout' };
await quiet(() => feed(ad(10174)));
check('неясный ответ: дефект, обман и «Reserviert» не теряются, цитат нет; у сообщения таймаут',
  [['🔧 задняя крышка', '🚨 <b>ОСТОРОЖНО: новый аккаунт продавца — создан', '⏸', '👤'].every((x) => telegram[0].text.includes(x)), telegram[0].text.includes('<blockquote'), telegram[0].signal], [true, false, true]);
pages = {};
// Telegram недоступен совсем — не запоминаем.
fail = { sendRichMessage: 'timeout', sendMessage: 'timeout' };
r = await quiet(() => feed(ad(10173)));
check('нет связи с Telegram: не запоминаем', [r.sent, row2(10173), tried], [0, undefined, ['sendRichMessage', 'sendMessage']]);
fail = {};
check('связь вернулась: доставляет', (await runFeed(env, F)).sent, 1);

// Галерея не разобралась — фото из ленты, одно — без коллажа.
pages = { 10165: response(200, adPage({ photos: 0 })) };
await feed(ad(10165));
check('без фото на странице — фото из ленты в том же сообщении', [tried, photosIn(telegram[0]), html(telegram[0]).includes('<tg-collage>')], [['sendRichMessage'], ['https://img/list.jpg'], false]);

// Отложенный номер (вышел с задержкой, ниже остальных) не уходит под порог.
const late = { floor: 0, recent: Array.from({ length: 40 }, (_, i) => 961 + i), page: 1, pending: 0 };
check('порог ниже отложенного номера', pickNew(nextState(late, 3, [1001, 1002], 500), [500, 1001, 1002]), [500]);
check('без отложенных порог растёт как раньше', nextState(late, 2, [1001, 1002]).floor, 962);

// Состояние пишется сразу после отправки: обрыв запуска (CPU) не присылает карточку повторно.
const batch = env.DB.batch;
env.DB.batch = async (list) => {
  if (list.some((s) => s.sql.includes('INSERT INTO stats'))) throw new Error('обрыв до конца запуска');
  return batch(list);
};
pages = {};
await feed(ad(10180)).catch(() => {});
env.DB.batch = batch;
check('обрыв после отправки: объявление записано', row2(10180)?.msg_id != null, true);
telegram = [];
r = await runFeed(env, F);
check('обрыв после отправки: повторной карточки нет', [r.unseen, telegram.length], [0, 0]);

// «Online не меньше N дней» — только по последней успешной перепроверке, а не по сегодняшней дате.
const letterFor = async (set) => {
  sqlite.prepare(`UPDATE items SET sent_at = ?, ${set} WHERE id = 'ka:10180'`).run(NOW - 20 * DAY);
  telegram = [];
  await handleUpdate(env, { callback_query: { id: 'q', data: 'lt:ka:10180', message: { chat: { id: 1 } } } });
  return telegram.find((t) => t.method === 'sendMessage').text.match(/mindestens (\d+) Tagen/)?.[1] ?? null;
};
check('не перепроверялось — дни не называем', await letterFor('checked_at = NULL, gone = 0'), null);
check('перепроверено на 10-й день — «не меньше 10»', await letterFor(`checked_at = ${NOW - 10 * DAY}, gone = 0`), '10');
check('снято — дни не называем', await letterFor(`checked_at = ${NOW - 10 * DAY}, gone = 1`), null);

// Обрыв после промежуточной записи не забывает, что страница ленты была переполнена.
const many = Array.from({ length: 25 }, (_, i) => ad(10200 + i));
env.DB.batch = async (list) => {
  if (list.some((s) => s.sql.includes('INSERT INTO stats'))) throw new Error('обрыв до конца запуска');
  return batch(list);
};
await feed(...many).catch(() => {});
env.DB.batch = batch;
check('обрыв при переполнении: pending сохранён', sqlite.prepare("SELECT pending FROM feeds WHERE feed = 'ph-be'").get().pending, 1);
sqlite.prepare("UPDATE feeds SET pending = 0, page = 1, floor = 10224 WHERE feed = 'ph-be'").run();

for (const t of ['Keine Abholung nur Versand', 'Ohne Abholung nur Versand', 'Abholung nicht möglich nur Versand']) check(`обман без запятой: «${t}»`, warn(t), 1);
for (const t of ['Keine Vorkasse', 'Kein Interesse an WhatsApp', 'Bitte kein Kontakt über WhatsApp', 'Keine Zahlung per Vorkasse']) check(`отрицание: «${t}»`, warn(t), 0);
for (const [t, want] of [
  ['Hülle ist dabei Rückseite hat einen Riss', ['back']],
  ['Die Hülle hat nichts gebracht Rückseite gebrochen', ['back']],
  ['Das Panzerglas ist gesprungen und das Display auch', ['display']],
  ['Das Schutzglas hat leider nichts gebracht Display gesprungen', ['display']],
]) check(`дефект рядом с аксессуаром: «${t}»`, defectsOf(t), want);

// Заряд и лимит зарядки не выдаём за ёмкость: процент идёт в письмо только с пометкой «h» в кнопке.
for (const [num, desc] of [[10300, 'Akku ist schwach. Akku 20% geladen'], [10301, 'Akku schwach, Ladelimit Akku auf 80%']]) {
  sqlite.prepare("UPDATE feeds SET pending = 0, page = 1 WHERE feed = 'ph-be'").run();
  pages = { [num]: response(200, adPage({ desc })) };
  await feed(ad(num));
  const data = telegram[0]?.reply_markup.inline_keyboard[0][0].callback_data;
  telegram = [];
  await handleUpdate(env, { callback_query: { id: 'q', data, message: { chat: { id: 1 } } } });
  const text = telegram.find((t) => t.method === 'sendMessage').text;
  check(`«${desc}»: в письме нет процента ёмкости`, [text.includes('Akkukapazität'), text.includes('Akku ist schwach')], [false, true]);
}

// Самая длинная карточка укладывается в лимиты Telegram (и rich, и запасного пути), без AI отправка не ломается.
delete env.AI;
pages = { 10400: response(200, adPage({ desc: 'Sehr langer Text <b>& "Zeichen" '.repeat(300), since: deDate(3), photos: 1, price: '200 €' })) };
fail = { sendRichMessage: 'refuse' };
await quiet(() => feed(ad(10400, 'iPhone 14 128GB', 200)));
const visible = telegram[0].text.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt);/g, 'x');
check('запасной путь: одно фото — sendPhoto; без AI — пометка; текст ≤ 4096', [telegram.map((t) => t.method), telegram[0].text.includes('перевод не получен'), visible.length <= 4096], [['sendMessage', 'sendPhoto'], true, true]);
fail = {};
pages = { 10402: pages[10400] };
await feed(ad(10402, 'iPhone 14 128GB', 200));
check('rich: одно фото без коллажа, чужие теги экранированы, ≤ 32768', [photosIn(telegram[0]).length, html(telegram[0]).includes('<tg-collage>'), html(telegram[0]).includes('Text &lt;b&gt;&amp;'), html(telegram[0]).length <= 32768], [1, false, true, true]);

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
