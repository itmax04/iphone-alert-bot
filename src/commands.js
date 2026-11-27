// Команды и кнопки Telegram: /feeds (ленты: просмотр и выключение), /mode, /price, /sell, /stats, сообщения продавцам.

import { feedUrl } from './kleinanzeigen.js';
import { getPriceFilter, savePriceFilter, applyPriceCommand, describePriceFilter, applySellCommand, describeSellTable, getMode, saveMode, getSelect, saveSelect, getUaSettings, saveUaSettings, applyDefectCommand, applyFeeCommand, describeDefects, describeFee } from './settings.js';
import { getSellTable, saveSellTable, eurRate, marketMedian, uaBasis } from './market.js';
import { parseSelectArg } from './select.js';
import { sellerMessages, decodeDefects } from './messages.js';
import { FEEDS, GROUPS, getFeedState, frequencyOf, berlinDay } from './feeds.js';
import { call, sendText, escapeHtml } from './telegram.js';
import { olxReport, olxText, olxHead } from './olx.js';
import { parseFoundArgs, decodeFilter, showFound, DEFAULT_FILTER, encodeFilter } from './found.js';

const HOUR = 3600 * 1000;
const FEED_ITEMS_LIMIT = 8;

export const COMMANDS = [
  { command: 'found', description: 'Давно висят: недельные и двухнедельные объявления' },
  { command: 'feeds', description: 'Ленты: последние объявления, вкл/выкл' },
  { command: 'mode', description: 'Режим: наблюдение или отправка' },
  { command: 'target', description: 'Цель: маржа к медиане рынка, %' },
  { command: 'haggle', description: 'Максимальный запас торга, %' },
  { command: 'minprofit', description: 'Минимальная маржа в € (off — выключить)' },
  { command: 'sell', description: 'Мои цены продажи в Украине (можно списком)' },
  { command: 'defect', description: 'Скидки за дефект, ₴' },
  { command: 'fee', description: 'Комиссия OLX' },
  { command: 'price', description: 'Фильтр цены' },
  { command: 'models', description: 'Какие модели распознаю и как их называть' },
  { command: 'stats', description: 'Статистика за сегодня' },
  { command: 'help', description: 'Что умеет бот' },
];

function berlinTime(ts) {
  return ts ? new Date(ts).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' }) : '—';
}

/** Начало сегодняшнего дня по Берлину, мс. */
function berlinDayStart(now = Date.now()) {
  const [h, m, sec] = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    .format(new Date(now))
    .split(':')
    .map(Number);
  return now - (((h % 24) * 60 + m) * 60 + sec) * 1000;
}

async function feedsMenu(env) {
  const states = Object.fromEntries((await env.DB.prepare('SELECT feed, muted FROM feeds').all()).results.map((s) => [s.feed, s]));
  const today = Object.fromEntries(
    (await env.DB.prepare('SELECT city, sent FROM stats WHERE day = ?').bind(berlinDay()).all()).results.map((r) => [r.city, r.sent]),
  );
  const button = (f) => ({
    text: `${states[f.id]?.muted ? '🔕' : f.group.icon} ${f.region.name}${today[f.id] ? ` (${today[f.id]})` : ''}`,
    callback_data: `feed:${f.id}`,
  });
  const mode = await getMode(env);
  await sendText(
    env,
    '🗂 <b>Ленты</b>\nНажмите на ленту — покажу последние объявления и дам выключить или включить её.\n' +
      `${GROUPS.map((g) => `${g.icon} ${g.name}`).join(' · ')} · 🔕 выключена · (N) — ${mode === 'send' ? 'прислано' : 'прислал бы'} сегодня`,
    { reply_markup: { inline_keyboard: [[{ text: '🕰 Давно висят', callback_data: encodeFilter(DEFAULT_FILTER) }], ...GROUPS.map((g) => FEEDS.filter((f) => f.group === g).map(button))] } },
  );
}

async function feedCard(env, id, editMessage) {
  const feed = FEEDS.find((f) => f.id === id);
  if (!feed) return;
  const [state, mode] = await Promise.all([getFeedState(env, feed), getMode(env)]);
  const stats = (await env.DB.prepare('SELECT * FROM stats WHERE day = ? AND city = ?').bind(berlinDay(), id).first()) || { sent: 0, checks: 0 };
  const items = (
    await env.DB.prepare("SELECT * FROM items WHERE city = ? AND class IN ('deal', 'haggle') ORDER BY sent_at DESC LIMIT ?").bind(id, FEED_ITEMS_LIMIT).all()
  ).results;

  const lines = [
    `${feed.group.icon} <b>${escapeHtml(feed.name)}</b>${state.muted ? ' — 🔕 <b>выключена</b>' : ''}`,
    `🔄 Проверка: ${frequencyOf(feed)} · последняя ${berlinTime(state.last_ok)}${state.last_error ? ` · ⚠️ ${escapeHtml(state.last_error)}` : ''}`,
    `📬 Сегодня ${mode === 'send' ? 'прислано' : 'прислал бы'}: ${stats.sent}, проверок: ${stats.checks}`,
    '',
    items.length ? `<b>Последние ${items.length}:</b>` : 'Пока в этой ленте ничего подходящего не было.',
  ];
  for (const i of items) {
    const head = [i.model, i.storage, i.price != null ? `${i.price} €${i.negotiable ? ' VB' : ''}` : null].filter(Boolean).join(' · ');
    lines.push(`${i.class === 'deal' ? '✅' : '🤝'} <a href="${escapeHtml(i.url)}">${escapeHtml(head)}</a>${i.battery ? ` · 🔋${i.battery}%` : ''} · ${berlinTime(i.sent_at)}`);
  }

  const markup = {
    inline_keyboard: [
      [
        { text: state.muted ? '🔔 Включить ленту' : '🔕 Выключить ленту', callback_data: `fmute:${id}` },
        { text: '🔗 Поиск', url: feedUrl(feed) },
      ],
      [{ text: '⬅️ Все ленты', callback_data: 'feeds' }],
    ],
  };
  const text = lines.join('\n');
  if (editMessage) {
    await call(
      env,
      'editMessageText',
      { chat_id: editMessage.chat.id, message_id: editMessage.message_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: markup },
      { withChat: false },
    ).catch(() => sendText(env, text, { reply_markup: markup }));
  } else {
    await sendText(env, text, { reply_markup: markup });
  }
}

function toggleMute(env, id) {
  return env.DB.prepare('INSERT INTO feeds (feed, muted) VALUES (?, 1) ON CONFLICT(feed) DO UPDATE SET muted = 1 - muted').bind(id).run();
}

const MODE_TEXT = {
  watch: '👀 <b>Режим: наблюдение</b>\nОбъявления не присылаю — только считаю, сколько прислал бы. Итоги — в /stats и в отчёте в 21:00.',
  send: '📬 <b>Режим: отправка</b>\nПрисылаю только ✅ «уже выгодно» и 🤝 «выгодно после торга» (/target, /haggle), прошедшие фильтр /price. Днём со звуком, с 22:00 до 08:00 — без звука.',
};

async function commandMode(env, text) {
  const arg = text.replace(/^\S+/, '').trim().toLowerCase();
  if (arg === 'send' || arg === 'watch') await saveMode(env, arg);
  const mode = await getMode(env);
  await sendText(env, `${arg === mode ? '✅ ' : ''}${MODE_TEXT[mode]}\n\nПереключить: <code>/mode ${mode === 'send' ? 'watch' : 'send'}</code>`);
}

/** Факты для аргументов в письме. Сколько висит — от первого показа до последней перепроверки, где оно было живо. */
async function letterFacts(env, item, defects, battery) {
  const market = await marketMedian(env, item.model, item.storage);
  let repairEur = 0;
  if (defects.length) {
    const [table, rate, ua] = await Promise.all([getSellTable(env), eurRate(env), getUaSettings(env)]);
    const basis = uaBasis(item.model, item.storage, defects, table, rate, ua);
    // Частичную сумму за ремонт не выдаём: скидка /defect должна быть задана на все названные дефекты.
    repairEur = basis && !basis.unpriced.length ? basis.defectEur : 0;
  }
  return { defects, battery, median: market?.median ?? null, days: item.checked_at && !item.gone ? Math.floor((item.checked_at - item.sent_at) / 86400000) : null, repairEur };
}

async function sendSellerMessage(env, arg) {
  const [itemId, codes] = arg.split('|');
  const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
  if (!item) {
    await sendText(env, 'Это объявление уже удалено из памяти бота (старше 30 дней).');
    return;
  }
  const place = (item.location || '').replace(/^\d{5}\s*/, '') || 'Rostock';
  const msg = sellerMessages(item, place, { facts: await letterFacts(env, item, decodeDefects(codes), codes?.includes('h') ? item.battery : null) });
  const head = [item.model, item.storage, item.price != null ? `${item.price} €${item.negotiable ? ' VB' : ''}` : null].filter(Boolean).join(' · ');
  const parts = [
    `✍️ <b>Сообщение продавцу: ${escapeHtml(head)} — ${escapeHtml(item.location || '')}</b>`,
    'Нажмите на текст — он скопируется, затем «🔗 Открыть» → «Nachricht schreiben» → вставить.',
    '',
    '<b>1. Ещё доступен?</b>',
    `<pre>${escapeHtml(msg.de)}</pre>`,
  ];
  if (msg.deOffer) parts.push('', `<b>2. С предложением цены: ${msg.offer} €</b> ${msg.fromCard ? '' : ' (−10%)'}`, `<pre>${escapeHtml(msg.deOffer)}</pre>`);
  parts.push(`<blockquote expandable>🇷🇺 Перевод:\n${escapeHtml(msg.ruOffer || msg.ru)}</blockquote>`);
  await sendText(env, parts.join('\n'), { reply_markup: { inline_keyboard: [[{ text: '🔗 Открыть объявление', url: item.url }]] } });
  if (item.status === 'new') await env.DB.prepare("UPDATE items SET status = 'opened' WHERE id = ?").bind(itemId).run();
}

/** Кнопка «🇺🇦 Цены OLX» — единственное место, откуда бот ходит на OLX. Отчёт — ответом на сообщение с кнопкой. */
async function sendOlxReport(env, arg, message) {
  const [itemId, codes] = arg.split('|');
  const reply = message?.message_id ? { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } } : {};
  const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first();
  if (!item) return sendText(env, 'Это объявление уже удалено из памяти бота (старше 30 дней).', reply);
  const [rate, ua] = await Promise.all([eurRate(env), getUaSettings(env)]);
  let data;
  try {
    data = await olxReport(env, item, rate);
  } catch (e) {
    console.error('olx failed', e);
    return sendText(env, `${olxHead(item)}\n⚠️ OLX не ответил (${escapeHtml(e.message)}). Повторно не спрашиваю — нажмите кнопку позже.`, reply);
  }
  return sendText(env, olxText(item, data, { rate, ua, defects: decodeDefects(codes) }), reply);
}

async function commandPrice(env, text) {
  const current = await getPriceFilter(env);
  const result = applyPriceCommand(text, current);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}`);
  if (result.message) await savePriceFilter(env, result.filter);
  await sendText(
    env,
    `${result.message ? `✅ ${escapeHtml(result.message)}\n\n` : ''}💶 <b>Фильтр цены</b>\n${escapeHtml(describePriceFilter(result.filter))}\n\n` +
      '<b>Как задать</b>\n' +
      '<code>/price 600</code> — максимум 600 €\n' +
      '<code>/price 100-600</code> — от 100 до 600 €\n' +
      '<code>/price min 80</code> — отсеять дешёвое (аксессуары, мусор)\n' +
      '<code>/price phones 300</code> — лимит для группы: phones, ipad, mac, watch (<code>/price mac off</code> — убрать)\n' +
      '<code>/price 15 Pro 550</code> — лимит для модели (важнее группы и общего)\n' +
      '<code>/price 15 Pro off</code> — убрать лимит модели\n' +
      '<code>/price off</code> — снять все ограничения\n\n' +
      '<i>Потолок — это сколько вы готовы заплатить: объявление дороже пройдёт, если после торга (🤝 «предложите X €») X в него входит. ' +
      'Объявления без цены не отсеиваются. Новый фильтр действует на новые объявления и на /found.</i>',
  );
}

const TABLE_CHUNK = 3500; // сообщение Telegram — не длиннее 4096 знаков

/** Длинный список — несколькими сообщениями, по целым строкам. */
export function splitText(text, limit = TABLE_CHUNK) {
  const chunks = [''];
  for (const line of text.split('\n')) {
    const last = chunks.length - 1;
    if (chunks[last] && chunks[last].length + line.length + 1 > limit) chunks.push(line);
    else chunks[last] += chunks[last] ? `\n${line}` : line;
  }
  return chunks;
}

const notUnderstood = (errors = []) =>
  errors.length ? `⚠️ Не понял строки (${errors.length}):\n${escapeHtml(errors.slice(0, 10).join('\n').slice(0, 1000))}\n\n` : '';

async function commandSell(env, text) {
  const [current, rate] = await Promise.all([getSellTable(env), eurRate(env)]);
  const result = applySellCommand(text, current);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}`);
  if (result.message) await saveSellTable(env, result.table);
  const parts = splitText(
    `${result.message ? `✅ ${escapeHtml(result.message)}\n\n` : ''}${notUnderstood(result.errors)}🇺🇦 <b>Цены продажи в Украине</b> (курс НБУ: ${rate?.uahPerEur ?? '?'} ₴ за €${rate?.date ? `, ${rate.date}` : ''})\n` +
      `${escapeHtml(describeSellTable(result.table, rate))}\n\n` +
      '<b>Как задать</b> (в гривнах, за сколько реально продаёте)\n' +
      '<code>/sell 15 Pro 256 32000</code> — модель и память\n' +
      '<code>/sell 13 Pro 15500</code> — для любой памяти\n' +
      '<code>/sell 15 Pro 256 off</code> — удалить\n' +
      'Списком: <code>/sell</code> и дальше по позиции в строке.\n\n' +
      '<i>Где цена задана, отбираю по чистой марже: продажа − скидки за дефект (/defect) − комиссия OLX (/fee) − цена покупки. ' +
      'Доставку и растаможку не вычитаю. Для остальных моделей — по медиане Kleinanzeigen.</i>',
  );
  for (const part of parts) await sendText(env, part);
}

/** /defect и /fee — настройки чистой маржи (settings.ua). */
async function commandDefect(env, text) {
  const ua = await getUaSettings(env);
  const result = applyDefectCommand(text, ua.defect);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}`);
  if (result.message) await saveUaSettings(env, { ...ua, defect: result.defect });
  await sendText(
    env,
    `${result.message ? `✅ ${escapeHtml(result.message)}\n\n` : ''}${notUnderstood(result.errors)}🔧 <b>Скидки за дефект</b> (насколько дешевле продадите, ₴)\n${describeDefects(result.defect)}\n\n` +
      '<code>/defect back 2500</code> · <code>/defect display off</code> · <code>/defect off</code>\n' +
      '<i>Действуют там, где задана цена /sell. Дефект ищу по словам в немецком тексте — проверяйте объявление. ' +
      'Аккумулятор ниже 80% считается дефектом. iCloud/MDM — пометка 🚨.</i>',
  );
}

async function commandFee(env, text) {
  const ua = await getUaSettings(env);
  const result = applyFeeCommand(text, ua.fee);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}`);
  if (result.message) await saveUaSettings(env, { ...ua, fee: result.fee });
  await sendText(
    env,
    `${result.message ? `✅ ${escapeHtml(result.message)}\n\n` : ''}🏷 <b>Комиссия OLX:</b> ${describeFee(result.fee)}\n\n` +
      '<code>/fee 2 20 499</code> — процент, фиксированная часть ₴, максимум ₴ · <code>/fee off</code> · <code>/fee default</code>',
  );
}

function describeSelect(sel) {
  return (
    '🎯 <b>Отбор</b>\n' +
    `Цель: маржа от <b>${sel.target}%</b> к цене покупки. С ценой /sell — чистая (продажа − дефекты − комиссия OLX − цена), без неё — медиана рынка − цена.\n` +
    `Запас торга: не больше <b>${sel.haggle}%</b> (VB 10%, срочность +5%, цена снижена или висит давно +5%, Festpreis 0%).\n` +
    `Минимальная маржа: <b>${sel.minprofit == null ? 'выключена' : `${sel.minprofit} €`}</b>.\n\n` +
    '✅ уже выгодно — цель достигается по цене объявления\n🤝 выгодно после торга — подскажу, сколько предложить\n\n' +
    'Изменить: <code>/target 20</code> · <code>/haggle 15</code> · <code>/minprofit 50</code> · <code>/minprofit off</code>'
  );
}

/** /target N, /haggle N, /minprofit N|off — настройки отбора (settings.select). */
async function commandSelect(env, name, text) {
  const sel = await getSelect(env);
  const result = parseSelectArg(name, text);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}\n\n${describeSelect(sel)}`);
  if (result.show) return sendText(env, describeSelect(sel));
  const next = { ...sel, [name]: result.value };
  await saveSelect(env, next);
  await sendText(env, `✅ Сохранено. Действует на новые объявления.\n\n${describeSelect(next)}`);
}

const CLASS_LINES = [
  ['deal', '✅ уже выгодно'],
  ['haggle', '🤝 выгодно после торга'],
  ['low', '▫️ не выше медианы, но цели нет'],
  ['high', '▫️ выше медианы'],
  ['nomed', '❔ медианы пока нет'],
  ['flag', '🧩 аксессуар'],
];

export async function statsText(env, day) {
  const today = day === berlinDay();
  const [mode, statRows, stateRows, classRows] = await Promise.all([
    getMode(env),
    env.DB.prepare('SELECT * FROM stats WHERE day = ?').bind(day).all(),
    env.DB.prepare('SELECT feed, last_ok, muted FROM feeds').all(),
    // Разбивка по классам — только за сегодня (items хранит время, а не день).
    today ? env.DB.prepare('SELECT class, COUNT(*) AS n FROM items WHERE sent_at >= ? GROUP BY class').bind(berlinDayStart()).all() : { results: [] },
  ]);
  const byFeed = Object.fromEntries(statRows.results.map((r) => [r.city, r]));
  const states = Object.fromEntries(stateRows.results.map((s) => [s.feed, s]));
  const word = mode === 'send' ? 'прислано' : 'прислал бы';
  const total = FEEDS.reduce((sum, f) => sum + (byFeed[f.id]?.sent || 0), 0);
  const out = [`${mode === 'send' ? '📬 Прислано объявлений' : '👀 Наблюдение: прислал бы объявлений'}: <b>${total}</b>`];

  const classes = Object.fromEntries(classRows.results.map((r) => [r.class, r.n]));
  const classLines = CLASS_LINES.filter(([key]) => classes[key]).map(([key, label]) => `${label}: ${classes[key]}`);
  if (classLines.length) out.push(classLines.join('\n'));

  for (const g of GROUPS) {
    const lines = [`<b>${g.icon} ${g.name}</b>`];
    for (const f of FEEDS.filter((x) => x.group === g)) {
      const r = byFeed[f.id] || { checks: 0, errors: 0, sent: 0 };
      const st = states[f.id] || {};
      const icon = st.muted ? '🔕' : st.last_ok && Date.now() - st.last_ok < HOUR ? '✅' : '❌';
      lines.push(`${icon} ${escapeHtml(f.region.name)}: ${word} ${r.sent}, проверок ${r.checks}${r.errors ? `, ошибок ${r.errors}` : ''}`);
    }
    out.push(lines.join('\n'));
  }
  return out.join('\n\n');
}

function commandModels(env) {
  return sendText(
    env,
    '📚 <b>Каталог моделей</b>\nНазвание модели — ключ для медианы рынка, /sell и /price. Заголовок объявления должен назвать модель однозначно; не распознано — не присылаю.\n\n' +
      '<b>iPhone 11+</b> — <code>iPhone 15 Pro Max</code> + память\n' +
      '<b>iPad</b> — <code>iPad 10</code>, <code>iPad mini 7</code>, <code>iPad Air 5</code>, <code>iPad Air 11" M2</code>, <code>iPad Pro 13" M4</code> + память (<code>256 GB</code> / <code>256 GB LTE</code>)\n' +
      '<b>MacBook</b> (только M1 и новее) — <code>MacBook Air 13" M2 8GB</code>, <code>MacBook Pro 14" M3 Pro 18GB</code> + SSD; без RAM в объявлении — не распознаётся\n' +
      '<b>Apple Watch</b> (Series 7+, Ultra) — <code>Apple Watch Series 9 45mm</code>, <code>Apple Watch Ultra 2 49mm</code> + <code>GPS</code> / <code>LTE</code>\n' +
      '<b>Samsung</b> (S21+, Z Fold/Flip 3+) — <code>Galaxy S24 Ultra</code>, <code>Galaxy Z Flip6</code> + память\n' +
      '<b>Pixel 6+</b> — <code>Pixel 8 Pro</code>, <code>Pixel 9a</code> + память\n\n' +
      '<b>Как писать в командах</b>\n' +
      '<code>/sell 15 Pro 256 32000</code>\n' +
      '<code>/sell s24 ultra 256 25000</code>\n' +
      '<code>/sell pixel 8 pro 18000</code>\n' +
      '<code>/sell ipad air 5 256 lte 20000</code>\n' +
      '<code>/sell watch 9 45mm lte 12000</code>\n' +
      '<code>/sell macbook air 13 m2 16/512 40000</code> — диагональ, чип, RAM/SSD\n' +
      '<code>/price macbook pro 14 m3 pro 18gb 1200</code>',
  );
}

async function commandHelp(env) {
  await sendText(
    env,
    '📱 <b>Alert Bot</b>\nСлежу за новыми объявлениями на Kleinanzeigen: только частные продавцы, только продажа, от 150 €.\n' +
      'Регионы: Berlin, Hamburg, вся Mecklenburg-Vorpommern, Schleswig-Holstein, Brandenburg.\n\n' +
      '📱 телефоны (iPhone 11+, Samsung, Pixel) — Berlin и Hamburg раз в ~3,5 минуты, остальные регионы раз в 7 минут\n📲 iPad · 💻 MacBook · ⌚ Apple Watch — раз в 30 минут\n\n' +
      'Присылаю только выгодные объявления, где модель распознана однозначно (/models):\n' +
      '✅ уже выгодно — маржа к медиане рынка не меньше цели (/target, по умолчанию 20%)\n' +
      '🤝 выгодно после торга — подсказываю, сколько предложить (/haggle)\n' +
      'Где задана цена /sell — считаю чистую маржу перепродажи на OLX (/defect, /fee), иначе — по медиане Kleinanzeigen.\n' +
      'Выгодные с дефектом или признаками обмана присылаю с пометкой 🔧 / 🚨. Аксессуары не присылаю. Днём со звуком, с 22:00 до 08:00 — без звука.\n\n' +
      '<b>В каждом объявлении</b>\n💰 сравнение с обычной ценой на Kleinanzeigen · 🇺🇦 расчёт по вашей цене продажи (/sell) · 🔧 дефект · 🔁 обмен\n' +
      '✍️ Написать продавцу — готовое сообщение на немецком (два варианта: «ещё доступен?» и с ценой −10%)\n' +
      '🇺🇦 Цены OLX — по нажатию смотрю похожие б/у объявления частников на OLX.ua и считаю маржу (/sell не меняю)\n\n' +
      '<b>Команды</b>\n/found — давно висящие, 7+ и 14+ дней (<code>/found 14 be mac</code>)\n/feeds — ленты: последние объявления, выключить/включить\n/mode — наблюдение (только считать) или отправка\n' +
      '/target — цель маржи, %\n/haggle — максимальный запас торга, %\n/minprofit — минимальная маржа в €\n' +
      '/sell — ваши цены продажи в Украине (₴, можно списком)\n/defect — скидки за дефект (₴)\n/fee — комиссия OLX\n/price — фильтр цены (общий и по моделям)\n' +
      '/models — какие модели распознаю\n/stats — статистика за сегодня\n\n' +
      'Каждый вечер в 21:00 — итоги дня.',
  );
}

export async function handleUpdate(env, update) {
  const chatId = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? '');
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return;

  const q = update.callback_query;
  if (q) {
    await call(env, 'answerCallbackQuery', { callback_query_id: q.id }, { withChat: false }).catch(() => {});
    const [kind, ...rest] = (q.data || '').split(':');
    const arg = rest.join(':');
    if (kind === 'feeds') return feedsMenu(env);
    if (kind === 'feed') return feedCard(env, arg, q.message);
    if (kind === 'fmute') {
      if (FEEDS.some((x) => x.id === arg)) await toggleMute(env, arg);
      return feedCard(env, arg, q.message);
    }
    if (kind === 'fd') return showFound(env, decodeFilter(arg), q.message);
    if (kind === 'lt') return sendSellerMessage(env, arg);
    if (kind === 'olx') return sendOlxReport(env, arg, q.message);
    return;
  }

  const text = (update.message?.text || '').trim();
  const cmd = text.toLowerCase().split(/[\s@]/)[0];
  if (['/feeds', '/cities', 'ленты'].includes(cmd)) return feedsMenu(env);
  if (['/found', '/найдено', 'найдено'].includes(cmd)) {
    const r = parseFoundArgs(text);
    return r.error ? sendText(env, `⚠️ ${escapeHtml(r.error)}`) : showFound(env, r.filter);
  }
  if (['/mode', 'режим'].includes(cmd)) return commandMode(env, text);
  if (['/price', 'цена'].includes(cmd)) return commandPrice(env, text);
  if (['/sell', 'продажа'].includes(cmd)) return commandSell(env, text);
  if (cmd === '/defect') return commandDefect(env, text);
  if (cmd === '/fee') return commandFee(env, text);
  if (['/models', 'модели'].includes(cmd)) return commandModels(env);
  if (['/target', '/haggle', '/minprofit'].includes(cmd)) return commandSelect(env, cmd.slice(1), text);
  if (['/stats', 'стат', '/стат'].includes(cmd)) return sendText(env, `📊 <b>Сегодня</b>\n\n${await statsText(env, berlinDay())}`);
  if (text) return commandHelp(env);
}
