import {strict,goalOf} from './resale.js';
import {tradeCommands, tradeCommand, tradeCallback, extraPhoto, liveReport} from './trading.js';
import { sendFavorites, toggleFavorite } from './favorites.js';
import { sendStock } from './ledger-chat.js';
import { buyButton, deviceButton, purchaseReply, questionButton } from './purchase.js';
// Команды и кнопки Telegram: /feeds (ленты: просмотр и выключение), /mode, /price, /sell, /stats (src/daystats.js), сообщения продавцам.

import { feedUrl } from './kleinanzeigen.js';
import { getPriceFilter, savePriceFilter, applyPriceCommand, describePriceFilter, applySellCommand, describeSellTable, getMode, saveMode, getSelect, saveSelect, getUaSettings, saveUaSettings, applyDefectCommand, describeDefects } from './settings.js';
import { getSellTable, saveSellTable, eurRate, marketMedian } from './market.js';
import { defectDiscount, FIXED_COSTS_EUR } from './scenarios.js';
import { parseSelectArg } from './select.js';
import { sellerMessages, decodeDefects } from './messages.js';
import { FEEDS, GROUPS, getFeedState, frequencyOf, berlinDay } from './feeds.js';
import { call, sendText, escapeHtml } from './telegram.js';
import { olxReport, olxText, olxHead } from './olx.js';
import { parseFoundArgs, decodeFilter, showFound, DEFAULT_FILTER, encodeFilter } from './found.js';
import { sendDayStats, showDayStats } from './daystats.js';

const FEED_ITEMS_LIMIT = 8;

export const COMMANDS = [
  ...tradeCommands,
  { command: 'favorites', description: 'Избранное: слежу за ценой' },
  { command: 'bought', description: 'Купленные устройства' },
  { command: 'found', description: 'Давно висят: недельные и двухнедельные объявления' },
  { command: 'feeds', description: 'Ленты: последние объявления, вкл/выкл' },
  { command: 'mode', description: 'Режим: наблюдение или отправка' },
  { command: 'target', description: 'Цель: маржа к цене покупки, %' },
  { command: 'haggle', description: 'Максимальный запас торга, %' },
  { command: 'minprofit', description: 'Минимальная прибыль, от 100 €' },
  { command: 'sell', description: 'Мои цены продажи в Украине (можно списком)' },
  { command: 'defect', description: 'Скидки за дефект, ₴' },
  { command: 'price', description: 'Фильтр цены' },
  { command: 'models', description: 'Какие модели распознаю и как их называть' },
  { command: 'stats', description: 'Статистика за день: /stats, /stats вчера, /stats 28.11' },
  { command: 'help', description: 'Что умеет бот' },
];

function berlinTime(ts) {
  return ts ? new Date(ts).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' }) : '—';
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
  if(strict(env))return sendText(env,mode==='send'?'📬 Отправка включена. От 100 € по цене объявления или после торга. Дорогой ремонт исключён. После замены экрана продавец должен указать оригинальную деталь. Карточки с рисками и торгом приходят без звука. /mode watch отключает отправку.':'👀 Наблюдение. Карточки и AI выключены. /mode send включает отправку.');
  await sendText(env, `${arg === mode ? '✅ ' : ''}${MODE_TEXT[mode]}\n\nПереключить: <code>/mode ${mode === 'send' ? 'watch' : 'send'}</code>`);
}

/** Факты для аргументов в письме. Сколько висит — от первого показа до последней перепроверки, где оно было живо. */
async function letterFacts(env, item, defects, battery) {
  const market = await marketMedian(env, item.model, item.storage);
  let repairEur = 0;
  if (defects.length) {
    const [rate, ua] = await Promise.all([eurRate(env), getUaSettings(env)]);
    const discount = defectDiscount(defects, rate, ua);
    // Частичную сумму за ремонт не выдаём: скидка /defect должна быть задана на все названные дефекты.
    repairEur = discount.unpriced.length ? 0 : discount.defectEur;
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
  let report;
  if(strict(env)){
    report=JSON.parse((await env.DB.prepare('SELECT report FROM inspections WHERE id=?').bind(item.id).first())?.report||'null');
    // Карточка обычного режима тоже лежит в inspections, но диагностики (state) в ней нет.
    if(!report?.state)return sendText(env,'Для этой старой карточки нет диагностики. Маржу не считаю.',reply);
    item.storage=report.item.storage;
    item.strict=true;
  }
  let data;
  try {
    data = await olxReport(env, item, rate);
  } catch (e) {
    console.error('olx failed', e);
    if (strict(env)) return liveReport(env,report,{partial:true,unavailable:true});
    return sendText(env, `${olxHead(item)}\n⚠️ OLX не ответил (${escapeHtml(e.message)}). Повторно не спрашиваю — нажмите кнопку позже.`, reply);
  }
  if(strict(env))return liveReport(env,report,data);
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
      `<i>Отбираю по свежим ценам OLX из ночного обхода; эта таблица — там, где их нет. Из выручки вычитаю скидки за дефект (/defect) ` +
      `и ${FIXED_COSTS_EUR} € расходов. Растаможку не вычитаю. Без цен OLX и /sell — по медиане Kleinanzeigen.</i>`,
  );
  for (const part of parts) await sendText(env, part);
}

/** /defect — скидки за дефект (settings.ua). */
async function commandDefect(env, text) {
  const ua = await getUaSettings(env);
  const result = applyDefectCommand(text, ua.defect);
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}`);
  if (result.message) await saveUaSettings(env, { ...ua, defect: result.defect });
  await sendText(
    env,
    `${result.message ? `✅ ${escapeHtml(result.message)}\n\n` : ''}${notUnderstood(result.errors)}🔧 <b>Скидки за дефект</b> (насколько дешевле продадите, ₴)\n${describeDefects(result.defect)}\n\n` +
      '<code>/defect back 2500</code> · <code>/defect display off</code> · <code>/defect off</code>\n' +
      '<i>Вычитаются из всех сценариев: OLX, /sell и медианы. Дефект ищу по словам в немецком тексте — проверяйте объявление. ' +
      'Аккумулятор ниже 80% считается дефектом. iCloud/MDM — пометка 🚨.</i>',
  );
}

const commandFee = (env) =>
  sendText(env, `🏷 Отдельной комиссии OLX больше нет: она входит в фиксированные <b>${FIXED_COSTS_EUR} €</b> расходов, которые вычитаются из выручки.`);

function describeSelect(sel) {
  return (
    '🎯 <b>Отбор</b>\n' +
    `Цель: маржа от <b>${sel.target}%</b> к цене покупки по реалистичному сценарию: нижняя четверть OLX, без данных OLX — цена /sell, без неё — медиана Kleinanzeigen. ` +
    `Из выручки вычтены скидки /defect и ${FIXED_COSTS_EUR} € расходов.\n` +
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
  if(strict(env)){
    const msg=x=>'Минимум '+goalOf(x)+' €, дополнительно '+(x.resaleTarget||0)+'% от покупки. Торг до '+x.haggle+'%. /target 0 отключает процент, /minprofit 100 возвращает базовую цель.';
    if(result.show)return sendText(env,msg(sel));
    if(name==='target' && /^\/target\s+0$/.test(text))result.value=0;
    else if(result.error)return sendText(env,escapeHtml(result.error));
    if(name==='minprofit' && !(result.value>=100))return sendText(env,'Минимальная цель — 100 €.');
    const config={...sel,[name==='target'?'resaleTarget':name]:result.value};
    await saveSelect(env,config);return sendText(env,msg(config));
  }
  if (result.error) return sendText(env, `⚠️ ${escapeHtml(result.error)}\n\n${describeSelect(sel)}`);
  if (result.show) return sendText(env, describeSelect(sel));
  const next = { ...sel, [name]: result.value };
  await saveSelect(env, next);
  await sendText(env, `✅ Сохранено. Действует на новые объявления.\n\n${describeSelect(next)}`);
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
      '✅ уже выгодно — маржа реалистичного сценария не меньше цели (/target, по умолчанию 20%)\n' +
      '🤝 выгодно после торга — подсказываю, сколько предложить (/haggle)\n' +
      `Ночью смотрю цены OLX и считаю три сценария (позитивный, реалистичный, негативный) за вычетом /defect и ${FIXED_COSTS_EUR} € расходов. Нет данных OLX — по цене /sell, иначе по медиане Kleinanzeigen.\n` +
      'Выгодные с дефектом или признаками обмана присылаю с пометкой 🔧 / 🚨. Аксессуары не присылаю. Днём со звуком, с 22:00 до 08:00 — без звука.\n\n' +
      '<b>В каждом объявлении</b>\n💰 сравнение с обычной ценой на Kleinanzeigen · 🇺🇦 сценарии продажи (OLX, /sell или медиана) · 🔧 дефект · 🔁 обмен\n' +
      '✍️ Написать продавцу — готовое сообщение на немецком (два варианта: «ещё доступен?» и с ценой −10%)\n' +
      '🇺🇦 Цены OLX — по нажатию смотрю похожие б/у объявления частников на OLX.ua и считаю маржу (/sell не меняю)\n\n' +
      '<b>Команды</b>\n/found — давно висящие, 7+ и 14+ дней (<code>/found 14 be mac</code>)\n/feeds — ленты: последние объявления, выключить/включить\n/mode — наблюдение (только считать) или отправка\n' +
      '/target — цель маржи, %\n/haggle — максимальный запас торга, %\n/minprofit — минимальная маржа в €\n' +
      '/sell — ваши цены продажи в Украине (₴, можно списком)\n/defect — скидки за дефект (₴)\n/price — фильтр цены (общий и по моделям)\n' +
      '/favorites — избранное («⭐» под карточкой)\n/bought — купленные («✅ Купил»)\n' +
      '/models — какие модели распознаю\n/stats — статистика за день (<code>/stats вчера</code>, <code>/stats 28.11</code>)\n\n' +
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
    // «track» — кнопка «Следить» под старыми карточками, теперь это избранное.
    if (['fav', 'track', 'buy'].includes(kind)) {
      if (!/^ka:\d+$/.test(arg)) return;
      return kind === 'buy' ? buyButton(env, arg) : toggleFavorite(env, arg);
    }
    if (kind === 'd') return deviceButton(env, q.data);
    if (kind === 'q') return questionButton(env, arg, q.message?.message_id);
    if(strict(env) && ['refs','pics','again','ask','fb','like','broken','pricey','fraud'].includes(kind))return tradeCallback(env,kind,arg);
    if (kind === 'feeds') return feedsMenu(env);
    if (kind === 'feed') return feedCard(env, arg, q.message);
    if (kind === 'fmute') {
      if (FEEDS.some((x) => x.id === arg)) await toggleMute(env, arg);
      return feedCard(env, arg, q.message);
    }
    if (kind === 'st') return showDayStats(env, arg, q.message);
    if (kind === 'fd' && strict(env))return tradeCommand(env,'/review','/review');
    if (kind === 'fd') return showFound(env, decodeFilter(arg), q.message);
    if (kind === 'lt') return sendSellerMessage(env, arg);
    if (kind === 'olx') return sendOlxReport(env, arg, q.message);
    return;
  }

  const text = (update.message?.text || '').trim();
  const cmd = text.toLowerCase().split(/[\s@]/)[0];
  if (cmd === '/favorites') return sendFavorites(env);
  if (cmd === '/bought') return sendStock(env);
  // Ответ на вопрос о покупке. Команды с «/» и слова-команды без «Ответить» работают как прежде.
  const word = !update.message?.reply_to_message && ['ленты', 'найдено', 'режим', 'цена', 'продажа', 'модели', 'стат'].includes(cmd);
  if (text && !text.startsWith('/') && !word && (await purchaseReply(env, update.message))) return;
  if(strict(env)){
    if(update.message?.photo)return extraPhoto(env,update.message);
    if(tradeCommands.some(c=>'/'+c.command===cmd))return tradeCommand(env,cmd,text);
    if(['/found','/найдено','найдено'].includes(cmd))return sendText(env,'В режиме проверки фото старые расчёты скрыты. Кандидаты после проверки — /review.');
    if(cmd==='/defect' || cmd==='/sell')return sendText(env,'Для продажи как есть использую рыночные аналоги с совпадающими дефектами. Старые настройки сохранены, ручные скидки не применяются.');
    if(cmd==='/help'||cmd==='/start')return sendText(env,'📱 Прибыль от 100 € за 7–14 дней · самовывоз DE 0 €, UA 18 €. Учитываю торг. Цены и сроки ориентировочные.\nРиск: 🟢 низкий, 🟡 средний, 🟠 высокий, 🔴 очень высокий. Не присылаю устройства с разбитым дисплеем, неисправной платой, Face ID или камерой и следами залития. После замены дисплея нужно явное указание на оригинальную деталь. Царапины и разбитая задняя крышка допускаются.\n/review — сомнения и торг, /vision — лимит, /favorites — избранное, /bought — купленные, /trip — расходы.\n/minprofit · /target · /haggle · /price · /feeds · /mode · /stats · /models.\n«Продавцу и торг» — немецкие черновики. «Фото и замечания» — повторная диагностика.');
  }
  if (['/feeds', '/cities', 'ленты'].includes(cmd)) return feedsMenu(env);
  if (['/found', '/найдено', 'найдено'].includes(cmd)) {
    const r = parseFoundArgs(text);
    return r.error ? sendText(env, `⚠️ ${escapeHtml(r.error)}`) : showFound(env, r.filter);
  }
  if (['/mode', 'режим'].includes(cmd)) return commandMode(env, text);
  if (['/price', 'цена'].includes(cmd)) return commandPrice(env, text);
  if (['/sell', 'продажа'].includes(cmd)) return commandSell(env, text);
  if (cmd === '/defect') return commandDefect(env, text);
  if (cmd === '/fee') return commandFee(env);
  if (['/models', 'модели'].includes(cmd)) return commandModels(env);
  if (['/target', '/haggle', '/minprofit'].includes(cmd)) return commandSelect(env, cmd.slice(1), text);
  if (['/stats', 'стат', '/стат'].includes(cmd)) return sendDayStats(env, text.replace(/^\S+/, ''));
  if (text) return strict(env)?sendText(env,'Команды — /help'):commandHelp(env);
}
