import { strict, sample, writeSamples, bid, profile } from './resale.js';
import { enqueue, screening } from './inspection.js';
// Региональные ленты: 5 регионов × 4 группы = 20 лент Kleinanzeigen (частные продавцы, продажа, от 150 €, сначала новые).
// Один запуск — одна страница одной ленты. Вместо таблиц seen у каждой ленты одна строка в `feeds`:
// порог (floor) и последние ~40 номеров объявлений выше порога (recent).
//
// Почему не один «последний номер»: объявления в ленте идут по времени публикации, а не по номеру.
// Часть публикуется с задержкой (номер меньше, чем у соседей) — с одним номером такие терялись бы.
// Закреплённые сверху и поднятые старые объявления имеют номер ниже порога и не считаются новыми.

import { fetchFeed, parseArticle } from './kleinanzeigen.js';
import { recognize, batteryOf, tagsOf } from './filters.js';
import { getPriceFilter, priceRejectReason, priceCap, budgetReject, getMode, getSelect, getUaSettings } from './settings.js';
import { DEFECT_TYPES, defectsOf, isHealthFigure, lockWarning } from './defects.js';
import { eurRate, getSellTable, recordPrice, priceData, scamAndDeal } from './market.js';
import { saleBasis, defectDiscount } from './scenarios.js';
import { evaluate, SEND_CLASSES } from './select.js';
import { staleCandidateAt } from './stale.js';
import { sendText, sendItem, escapeHtml } from './telegram.js';
import { MAX_PAGES_PER_RUN, fetchAdPage, withPage, sellerCheck, describeAd, descriptionBlocks, sendCard, cardLines } from './card.js';
import { encodeDefects } from './messages.js';

export const REGIONS = [
  { key: 'be', slug: 'berlin', loc: 'l3331', name: 'Berlin' },
  { key: 'hh', slug: 'hamburg', loc: 'l9409', name: 'Hamburg' },
  { key: 'mv', slug: 'mecklenburg-vorpommern', loc: 'l61', name: 'MV' },
  { key: 'sh', slug: 'schleswig-holstein', loc: 'l408', name: 'SH' },
  { key: 'bb', slug: 'brandenburg', loc: 'l7711', name: 'Brandenburg' },
];

// query — поисковое слово: без него в ноутбуках и носимой электронике почти всё чужое.
export const GROUPS = [
  { key: 'ph', name: 'Телефоны', icon: '📱', path: 's-handy-telekom', cat: 173, query: '' },
  { key: 'tab', name: 'Планшеты', icon: '📲', path: 's-tablets-reader', cat: 285, query: '' },
  { key: 'mac', name: 'MacBook', icon: '💻', path: 's-notebooks', cat: 278, query: 'macbook' },
  { key: 'aw', name: 'Apple Watch', icon: '⌚', path: 's-wearables', cat: 405, query: 'apple-watch' },
];

export const FEEDS = GROUPS.flatMap((group) =>
  REGIONS.map((region) => ({ id: `${group.key}-${region.key}`, name: `${group.name} · ${region.name}`, group, region })),
);

// Расписание. Телефоны — ~90 % всех объявлений (Берлин — до 21 в час), остальное приходит редко.
// Быстрое расписание (каждую минуту): цикл из 7 слотов, Берлин и Гамбург — по два раза (≈ раз в 3,5 мин), SH, Brandenburg и MV — раз в 7 мин.
// Длина цикла нечётная: ночью каждый второй запуск уходит на перепроверки (src/stale.js), и каждая лента всё равно попадает в свободные слоты.
// Медленное (каждые 2 минуты): 15 остальных лент по кругу, каждая раз в 30 минут.
export const CRON_FAST = '* * * * *';
export const CRON_SLOW = '*/2 * * * *';
const PHONE_CYCLE = ['be', 'hh', 'sh', 'be', 'hh', 'bb', 'mv'];
const FAST = PHONE_CYCLE.map((key) => FEEDS.find((f) => f.id === `ph-${key}`));
const SLOW = FEEDS.filter((f) => f.group.key !== 'ph');

/** Какую ленту проверять в этот запуск. */
export function feedFor(cron, date) {
  const minute = Math.floor(date.getTime() / 60000);
  return cron === CRON_SLOW ? SLOW[Math.floor(minute / 2) % SLOW.length] : FAST[minute % FAST.length];
}

/** Дневная частота. Ночью (00:00–07:00 по Берлину) каждый второй запуск занят перепроверками и обходом OLX — вдвое реже. */
export function frequencyOf(feed) {
  const day = feed.group.key !== 'ph' ? 'раз в 30 мин' : PHONE_CYCLE.filter((k) => k === feed.region.key).length === 2 ? 'раз в ~3,5 мин' : 'раз в 7 мин';
  return `${day} (с 00:00 до 07:00 вдвое реже)`;
}

// --- Состояние ленты: какие номера новые (чистые функции, тест — scripts/test_feeds.js) ---

const RECENT_KEEP = 40; // столько последних номеров помним между проверками (страница — 25–27)
const RECENT_MAX = 200; // во время дочитывания страниц порог заморожен, список растёт
const INIT_RANK = 20; // первый запуск: порог — 20-й по величине номер страницы (ниже — закреплённые и старые)
const MAX_PAGES = 5; // дочитываем не дальше 5-й страницы
const OVERFLOW_FIRST = 20; // на первой странице столько новых — значит, вышло больше страницы
const OVERFLOW_NEXT = 10; // на следующих страницах: пока новых хотя бы столько, идём дальше

const desc = (a, b) => b - a;

/** Первый запуск ленты: запоминаем страницу молча. */
export function initState(state, nums) {
  const sorted = [...new Set(nums)].sort(desc);
  const floor = sorted.length >= INIT_RANK ? sorted[INIT_RANK - 1] : 0;
  return { ...state, initialized: 1, page: 1, pending: 0, floor, recent: sorted.filter((n) => n > floor) };
}

/** Новые номера страницы, от старых к новым. */
export function pickNew(state, nums) {
  const known = new Set(state.recent);
  return [...new Set(nums)].filter((n) => n > state.floor && !known.has(n)).sort((a, b) => a - b);
}

const overflowed = (state, unseen) => Boolean(state.pending) || unseen >= (state.page === 1 ? OVERFLOW_FIRST : OVERFLOW_NEXT);

/**
 * Состояние после проверки. unseen — число новых на странице, done — обработанные номера.
 * Необработанные (лимит за запуск, сбой отправки) не запоминаются и придут в следующий раз;
 * oldestLeft — наименьший из них: порог не поднимается выше, иначе вышедшее с задержкой потерялось бы.
 */
export function nextState(state, unseen, done, oldestLeft = Infinity) {
  let recent = [...state.recent, ...done].sort(desc);
  let { floor, page } = state;
  // pending: страница была переполнена, но обработана не вся (лимит за запуск) — помним, что после неё нужна следующая.
  const more = overflowed(state, unseen);
  let pending = 0;
  if (done.length < unseen) {
    pending = more ? 1 : 0; // остаёмся на этой же странице
  } else if (more && page < MAX_PAGES) {
    page += 1; // за интервал вышло больше страницы — дочитываем следующую
  } else {
    page = 1;
  }
  if (page === 1) {
    if (recent.length > RECENT_KEEP) floor = Math.max(floor, Math.min(recent[RECENT_KEEP], oldestLeft - 1));
    recent = recent.filter((n) => n > floor);
  } else {
    recent = recent.slice(0, RECENT_MAX);
  }
  return { ...state, floor, page, pending, recent };
}

// --- D1 ---

const EMPTY = { floor: 0, recent: [], page: 1, pending: 0, initialized: 0, last_ok: null, fail_count: 0, last_error: null, alerted: 0, muted: 0 };

export async function getFeedState(env, feed) {
  const row = await env.DB.prepare('SELECT * FROM feeds WHERE feed = ?').bind(feed.id).first();
  return row ? { ...row, recent: JSON.parse(row.recent) } : { feed: feed.id, ...EMPTY };
}

// muted здесь не трогаем: его меняет только кнопка в /feeds.
function saveState(env, s) {
  return env.DB.prepare(
    `INSERT INTO feeds (feed, floor, recent, page, pending, initialized, last_ok, fail_count, last_error, alerted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(feed) DO UPDATE SET floor = excluded.floor, recent = excluded.recent, page = excluded.page, pending = excluded.pending,
       initialized = excluded.initialized, last_ok = excluded.last_ok, fail_count = excluded.fail_count,
       last_error = excluded.last_error, alerted = excluded.alerted`,
  ).bind(s.feed, s.floor, JSON.stringify(s.recent), s.page, s.pending, s.initialized, s.last_ok, s.fail_count, s.last_error, s.alerted);
}

export function berlinDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Счётчики дня по оценённым объявлениям (src/daystats.js): те же, что колонки stats.
const COUNTERS = ['deals', 'haggles', 'suspicious', 'suspicious_good', 'defective', 'assessed'];

/** Учесть объявление, которое записывается в items: a — итоговая оценка (assess). */
function countItem(counts, a) {
  const good = SEND_CLASSES.includes(a.ev.cls);
  counts.assessed += 1;
  if (a.ev.cls === 'deal') counts.deals += 1;
  if (a.ev.cls === 'haggle') counts.haggles += 1;
  if (a.warnings.length) {
    counts.suspicious += 1;
    if (good) counts.suspicious_good += 1;
  }
  if (a.defects.length || a.tags.some((t) => t.startsWith('🔧'))) counts.defective += 1;
}

// now — время начала запуска (то же, что items.sent_at): день счётчиков и топа не расходится на стыке суток.
function statsUpsert(env, feed, now, { errors = 0, sent = 0, counts = {} }) {
  return env.DB.prepare(
    `INSERT INTO stats (day, city, checks, errors, sent, ${COUNTERS.join(', ')}) VALUES (?, ?, 1, ?, ?, ${COUNTERS.map(() => '?').join(', ')})
     ON CONFLICT(day, city) DO UPDATE SET checks = checks + 1, errors = errors + excluded.errors, sent = sent + excluded.sent,
       ${COUNTERS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}`,
  ).bind(berlinDay(new Date(now)), feed.id, errors, sent, ...COUNTERS.map((c) => counts[c] ?? 0));
}

// --- Оценка и сообщение ---

// Класс объявления (items.class) и расчёт маржи — src/select.js (evaluate). Присылаются только deal и haggle.

// Ночью (22:00–08:00 по Берлину) объявления приходят без звука.
const HOUR_FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false });
export function isNight(now = Date.now()) {
  const hour = Number(HOUR_FORMAT.format(new Date(now))) % 24;
  return hour >= 22 || hour < 8;
}

function placeOf(item, feed) {
  return (item.location || '').replace(/^\d{5}\s*/, '').trim() || feed.region.name;
}

export function bahnUrl(place) {
  return `https://www.bahn.de/buchung/fahrplan/suche#sts=true&so=Rostock%20Hbf&zo=${encodeURIComponent(place)}`;
}

/** Кнопки под объявлением. defects едут в кнопке «✍️»: по ним строятся аргументы в тексте продавцу. */
export function itemKeyboard(item, feed, defects = [], health = false, favorite = '⭐ В избранное') {
  const facts = `${encodeDefects(defects)}${health && defects.includes('battery') ? 'h' : ''}`;
  return {
    inline_keyboard: [
      [{ text: '✍️ Написать продавцу', callback_data: `lt:${item.id}${facts ? `|${facts}` : ''}` }],
      [{ text: '🔗 Открыть', url: item.url }, { text: '🚆 Дорога', url: bahnUrl(placeOf(item, feed)) }],
      [{ text: '🇺🇦 Цены OLX', callback_data: `olx:${item.id}|${encodeDefects(defects)}` }],
      [{ text: favorite, callback_data: `fav:${item.id}` }, { text: '✅ Купил', callback_data: `buy:${item.id}` }],
    ],
  };
}

const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}`;
const SHORT_DAY = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit' });

/** Строки расчёта продажи (src/scenarios.js): выручка после расходов и скидок и маржа к цене покупки buy. */
export function scenarioLines(basis, buy) {
  const money = (revenue) => {
    const out = `${signed(Math.round(revenue))} €`.replace('+', '');
    if (!(buy > 0)) return out;
    return `${out} → ${signed(Math.round(revenue - buy))} € (${signed(Math.round(((revenue - buy) / buy) * 100))} %)`;
  };
  const ded = basis.defectEur ? ` · дефекты −${basis.defectEur} € учтены` : '';
  const { positive, realistic, negative } = basis.scenarios;
  if (basis.source === 'olx') {
    return [
      `🇺🇦 OLX · ${basis.olx.n} объявл. · ${SHORT_DAY.format(new Date(basis.olx.updatedAt)).replace(/\.$/, '')}${ded}`,
      ...(basis.olx.assumed ? [`❔ память не распознана — цены OLX за младший вариант, ${basis.olx.assumed}`] : []),
      `😊 позитивный: ${money(positive)}`,
      `😐 реалистичный: ${money(realistic)}`,
      `😟 негативный: ${money(negative)}`,
    ];
  }
  if (basis.source === 'sell') return [`🇺🇦 ваша цена /sell: ${money(realistic)}${ded}`];
  return [realistic == null ? 'ℹ️ нет данных OLX и медианы Kleinanzeigen' : `ℹ️ нет данных OLX — по медиане Kleinanzeigen: ${money(realistic)}${ded}`];
}

export function formatItem(item, feed, rec, battery, insight) {
  return cardLines(formatParts(item, feed, rec, battery, insight)).join('\n');
}

/**
 * Части сообщения (HTML, уже экранированы): alert — 🚨 с причинами (в карточке — плашка над фото), title — модель и цена,
 * subtitle — заголовок объявления, body — маржа, цифры, продавец, цитаты. Текстом их склеивает cardLines, карточкой — richHtml.
 */
export function formatParts(item, feed, rec, battery, insight) {
  const title = [rec.model, rec.variant, item.price != null ? `${item.price} €${item.negotiable ? ' VB' : ''}` : 'цена не указана']
    .filter(Boolean)
    .join(' · ');
  // page — данные страницы объявления (src/card.js); в наблюдении и при сбое загрузки их нет.
  const { page } = insight;
  // Причины — прямо в предупреждении (новый аккаунт с датой, цена, iCloud…), ниже они не повторяются.
  const reasons = insight.warnings.map(escapeHtml).join('; ');
  const alert = page?.likelyScam
    ? `🚨🚨🚨 <b>ВЕРОЯТНО ОБМАН: ${reasons}</b>`
    : reasons
      ? `🚨 <b>ОСТОРОЖНО: ${reasons}</b>`
      : null;
  const lines = [];
  const { ev, basis } = insight;
  const margin = { olx: 'реалистичный сценарий', sell: 'маржа по цене /sell', ka: 'маржа по медиане' }[basis?.source] ?? 'маржа';
  if (ev.cls === 'deal') lines.push(`✅ <b>Уже выгодно: ${margin} +${ev.marginPct}% (+${ev.marginEur} €)</b>`);
  if (ev.cls === 'haggle') {
    lines.push(
      `🤝 <b>Выгодно после торга: предложите ${ev.offer} €</b>`,
      `при ${ev.offer} € ${margin} +${ev.marginPct}% (+${ev.marginEur} €) · запас торга ~${ev.percent}%` +
        `${ev.reasons.length ? ` (${escapeHtml(ev.reasons.join(', '))})` : ''}${ev.defectEur ? ` + ${ev.defectEur} € за дефект` : ''}`,
    );
    if (insight.cap != null && item.price > insight.cap) lines.push(`💶 В бюджет ${insight.cap} € — только после торга`);
  }
  lines.push(`📍 ${escapeHtml(item.location || feed.region.name)} · ${escapeHtml(feed.name)}`);
  if (battery) lines.push(`🔋 Akku ${battery}%`);
  // Для 🤝 маржа сценариев — к цене предложения, иначе к цене объявления.
  if (basis) lines.push(...scenarioLines(basis, ev.cls === 'haggle' ? ev.offer : item.price));
  for (const d of insight.defects) {
    const note = !basis?.unpriced.includes(d) ? '' : insight.noRate ? ' — нет курса НБУ, маржа её не учитывает' : ` — скидка не задана, маржа её не учитывает (/defect ${d} …)`;
    lines.push(`🔧 ${DEFECT_TYPES[d].name}${note}`);
  }
  if (insight.market) {
    const d = insight.dealPercent;
    const rel = d > 0 ? `на ${d}% дешевле` : d < 0 ? `на ${-d}% дороже` : 'как';
    lines.push(`💰 ${rel} обычной цены (медиана ${insight.market.median} € по ${insight.market.count} объявл.)`);
  }
  for (const tag of insight.tags) lines.push(escapeHtml(tag));
  if (page) lines.push(escapeHtml(page.seller), ...(page.reserved ? ['⏸ в заголовке «Reserviert» — возможно, уже зарезервировано'] : []), ...descriptionBlocks(page));
  if (insight.pageNote) lines.push(escapeHtml(insight.pageNote));
  return { alert, icon: feed.group.icon, title: escapeHtml(title), subtitle: escapeHtml(item.title), body: lines };
}

// --- Проверка ленты ---

/**
 * Присланная карточка для «⭐» и «✅ Купил» (src/favorites.js, src/ledger.js). due не ставим: очередь strict её не берёт.
 * Состояние устройства по тексту считает ledger.js при покупке — не здесь: CPU запуска ленты на пределе.
 */
function cardWrite(env, feed, item, rec, ad, a, now) {
  const saved = {
    ...item,
    model: rec.model,
    storage: rec.variant ?? null,
    category: rec.category,
    feed: feed.id,
    description: (item.description || '').slice(0, 1500),
  };
  const report = { item: saved, ad, defects: a.defects, health: a.health };
  return env.DB.prepare('INSERT OR REPLACE INTO inspections(id,data,report,updated) VALUES(?,?,?,?)').bind(
    item.id,
    JSON.stringify(saved),
    JSON.stringify(report),
    now,
  );
}

// Лимиты бесплатного тарифа: 50 подзапросов и 50 запросов D1 на запуск. На объявление — чтение цен (market и olx одним
// запросом) и 2 записи (у присланного ещё карточка для «⭐» и «Купил»); на запуск — состояние ленты, 5 чтений настроек, курс (раз в 12 ч ещё запись), отметка _meta,
// состояние и статистика: в наблюдении не больше 47. Присылаемое — ещё до 2 запросов страницы, 6 переводов и 3 вызовов Telegram,
// поэтому карточек за запуск не больше MAX_PAGES_PER_RUN (src/card.js); при сбое страницы — до 2 вызовов Telegram.
// Обычно новых 0–2, лимиты нужны после простоя (остальные — в следующий запуск).
const MAX_SEND_PER_RUN = 6;
const MAX_WATCH_PER_RUN = 12;

/**
 * Оценка объявления по тому тексту, что есть (из ленты, а перед отправкой — со страницы).
 * null — не проходит /price. risky — дефект или признаки обмана: в «давно висят» не берём.
 */
async function assess(env, feed, item, rec, ctx) {
  // Дефекты — по немецкому тексту (src/defects.js).
  const text = `${item.title}\n${item.description}`;
  const battery = batteryOf(text);
  const defects = defectsOf(text, battery);
  // Скидка за дефект известна без чтения цен — отсеиваем по /price до запроса D1.
  const { defectEur } = defectDiscount(defects, ctx.rate, ctx.uaSettings);
  if (priceRejectReason(item, rec.model, ctx.priceFilter, feed.group.key, ctx.sel.haggle, defectEur)) return null;
  const { market, olx } = await priceData(env, rec.model, rec.variant);
  const basis = saleBasis({ model: rec.model, storage: rec.variant, defects, olx, sellTable: ctx.sellTable, market, rate: ctx.rate, ua: ctx.uaSettings, now: ctx.now });
  const { warnings, dealPercent } = scamAndDeal(item, market);
  const lock = lockWarning(text);
  if (lock) warnings.push(lock);
  const tags = tagsOf(item, rec);
  const ev = evaluate(item, basis, tags, ctx.sel, ctx.now);
  // Потолок /price — по цене, которую реально заплатить (для 🤝 — по предложению после торга).
  const cap = priceCap(ctx.priceFilter, rec.model, feed.group.key);
  if (budgetReject(item, ev, cap)) return null;
  const risky = warnings.length > 0 || defects.length > 0 || tags.some((t) => t.startsWith('🔧'));
  return { battery, health: isHealthFigure(text), defects, basis, noRate: !ctx.rate, market, warnings, dealPercent, tags, ev, cap, risky };
}

export async function runFeed(env, feed) {
  const state = await getFeedState(env, feed);
  if (state.muted) return { feed: feed.id, muted: true };
  const now = Date.now();

  let articles;
  try {
    articles = await fetchFeed(feed, state.page);
  } catch (e) {
    state.fail_count += 1;
    state.last_error = String(e.message || e);
    if (state.fail_count >= 2 && !state.alerted) {
      await sendText(env, `⚠️ <b>${escapeHtml(feed.name)}: сбой проверки</b>\n${escapeHtml(state.last_error)}\nОстальные ленты проверяются как обычно.`, {
        disable_notification: true,
      }).catch(() => {});
      state.alerted = 1;
    }
    await env.DB.batch([saveState(env, state), statsUpsert(env, feed, now, { errors: 1 })]);
    return { feed: feed.id, error: state.last_error };
  }

  if (state.alerted) await sendText(env, `✅ <b>${escapeHtml(feed.name)} снова проверяется.</b>`, { disable_notification: true }).catch(() => {});
  Object.assign(state, { fail_count: 0, alerted: 0, last_error: null, last_ok: now });
  const nums = articles.map((a) => a.num);

  // Первая проверка ленты: запоминаем текущие объявления молча — присылаем только новые.
  if (!state.initialized) {
    await env.DB.batch([saveState(env, initState(state, nums)), statsUpsert(env, feed, now, {})]);
    return { feed: feed.id, initialized: true, items: articles.length };
  }

  const unseen = pickNew(state, nums);
  const writes = [];
  const samples=[];
  const done = [];
  let sent = 0;
  let matched = 0;
  const counts = Object.fromEntries(COUNTERS.map((c) => [c, 0]));
  if (unseen.length) {
    const byNum = new Map(articles.map((a) => [a.num, a]));
    const [mode, priceFilter, sel, sellTable, uaSettings] = await Promise.all([getMode(env), getPriceFilter(env), getSelect(env), getSellTable(env), getUaSettings(env)]);
    const send = mode === 'send';
    // От цен OLX и /sell зависит класс, поэтому курс нужен и в наблюдении. Нет курса — отбор по медиане.
    const rate = await eurRate(env);
    const silent = isNight(now);
    const ctx = { priceFilter, sel, sellTable, uaSettings, rate, now };
    let pages = 0;
    const limit=strict(env)?7:(send ? MAX_SEND_PER_RUN : MAX_WATCH_PER_RUN);

    // Полностью разбираем только новые объявления — это экономит большую часть процессорного времени.
    for (const num of unseen.slice(0,limit)) {
      let item = parseArticle(byNum.get(num));
      const rec = recognize(item.title, item.description);
      if (!rec) {
        done.push(num); // модель не распознана — не присылаем
        continue;
      }
      // Цены всех распознанных — в статистику рынка (даже если по фильтру цены не пришлём).
      const priceWrite = recordPrice(env, item, rec.model, rec.variant, now);
      if (priceWrite) writes.push(priceWrite);
      if(strict(env)){
        const text=item.title+'\n'+item.description;
        const condition=profile(text);
        const row=sample('DE',item.id,rec.model,rec.variant,text,item.price,item.url,now,condition);
        if(row) samples.push(row);
        if(!priceRejectReason(item,rec.model,priceFilter,feed.group.key,sel.haggle)){
          const {market,olx}=await priceData(env,rec.model,rec.variant);
          const cap=priceCap(priceFilter,rec.model,feed.group.key);
          const candidate=screening(item,rec,market,olx,ctx) && (cap==null || bid(item,sel,now)<=cap);
          const cls=candidate?(send?'pending':'candidate'):'low';
          const defects=defectsOf(text,batteryOf(text));
          const warnings=scamAndDeal(item,market).warnings;
          countItem(counts,{ev:{cls},warnings,defects,tags:tagsOf(item,rec)});
          if(candidate && send)writes.push(enqueue(env.DB,item,rec,feed,now,condition,sel,warnings));
          if(candidate)matched++;
          writes.push(env.DB.prepare(`INSERT OR IGNORE INTO items(id,city,model,storage,price,negotiable,title,location,url,sent_at,class,next_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(item.id,feed.id,rec.model,rec.variant||null,item.price,item.negotiable?1:0,item.title.slice(0,200),item.location,item.url,now,cls,
              !candidate && item.price>0 && market?.median>=item.price*.7+100 && !warnings.length && !defects.length ? now+7*86400000:null));
        }
        done.push(num);
        continue;
      }
      let a = await assess(env, feed, item, rec, ctx);
      if (!a) {
        done.push(num);
        continue;
      }

      // Только то, что собираемся прислать (✅/🤝): открываем страницу объявления и оцениваем заново по полному тексту.
      let ad = null;
      let seller = null;
      let pageNote = null;
      if (send && SEND_CLASSES.includes(a.ev.cls)) {
        if (pages >= MAX_PAGES_PER_RUN) continue; // номер не запоминаем — возьмём в следующий запуск
        pages += 1;
        const res = await fetchAdPage(item);
        if (res.status === 'gone') {
          done.push(num); // уже снято — присылать нечего
          continue;
        }
        if (res.status === 'ok') {
          ad = res.ad;
          item = withPage(item, ad);
          a = await assess(env, feed, item, rec, ctx);
          if (!a) {
            done.push(num);
            continue;
          }
          seller = sellerCheck(ad, item.price, a.market, now);
          if (seller.warning) {
            a.warnings.push(seller.warning);
            a.risky = true;
          }
        } else {
          pageNote = '⚠️ страница объявления не открылась: продавец, фото и полный текст не проверены';
        }
      }

      const { battery, basis, ev, risky } = a;
      const wanted = SEND_CLASSES.includes(ev.cls); // ✅ уже выгодно или 🤝 выгодно после торга
      let msgId = null;
      if (send && wanted) {
        try {
          const page = ad && { seller: seller.line, likelyScam: seller.likelyScam, reserved: ad.reserved, ...(await describeAd(env, ad.description)) };
          const insight = { ...a, page, pageNote };
          const markup = itemKeyboard(item, feed, a.defects, a.health);
          // Днём со звуком, ночью без. Без страницы — прежний вид: одно фото из ленты с подписью.
          const caption = [rec.model, rec.variant, item.price != null ? `${item.price} €` : null].filter(Boolean).join(' · ');
          const res = ad
            ? await sendCard(env, { parts: formatParts(item, feed, rec, battery, insight), photos: ad.photos, fallback: item.image, caption, markup, silent })
            : await sendItem(env, formatItem(item, feed, rec, battery, insight), item.image, markup, silent);
          msgId = res?.result?.message_id ?? null;
          sent += 1;
        } catch (e) {
          console.error('send failed', item.id, e); // номер не запоминаем — попробуем в следующий раз
          continue;
        }
      }
      done.push(num);
      if (wanted) matched += 1;
      countItem(counts, a);
      // items: все оценённые объявления с классом; msg_id — только у присланных.
      const itemWrite = env.DB.prepare(
          `INSERT OR REPLACE INTO items (id, city, model, storage, battery, price, negotiable, title, location, url, sent_at, msg_id, class, next_at, s_offer, m_pct, m_eur)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(item.id, feed.id, rec.model, rec.variant, battery, item.price, item.negotiable ? 1 : 0, item.title.slice(0, 200), item.location, item.url, now, msgId, ev.cls, risky ? null : staleCandidateAt(item, basis.scenarios.realistic == null ? null : { median: basis.scenarios.realistic }, ev.cls, sel, now), ev.cls === 'haggle' ? ev.offer : null, ev.marginPct ?? null, ev.marginEur ?? null);
      // Карточка уже в чате — запоминаем сразу: обрыв запуска (CPU) не должен прислать её повторно.
      // Порог и страницу не трогаем, их считает nextState в конце; pending — чтобы после обрыва не забыть про переполнение
      // (новых в следующий раз будет меньше порога). Не больше MAX_PAGES_PER_RUN лишних batch за запуск.
      const midState = { ...state, pending: overflowed(state, unseen.length) ? 1 : 0, recent: [...state.recent, ...done] };
      const card = send && wanted ? [cardWrite(env, feed, item, rec, ad, a, now)] : [];
      if (msgId != null) await env.DB.batch([itemWrite, ...card, saveState(env, midState)]);
      else writes.push(itemWrite, ...card);
    }
  }

  if(samples.length)writes.push(writeSamples(env.DB,samples));
  const handled = new Set(done);
  const next = nextState(state, unseen.length, done, unseen.find((n) => !handled.has(n))); // unseen — по возрастанию
  // «Прислано» — число ✅ и 🤝; в режиме наблюдения — сколько прислали бы.
  writes.push(saveState(env, next), statsUpsert(env, feed, now, { sent: strict(env)?0:matched, counts }));
  await env.DB.batch(writes);
  return { feed: feed.id, page: state.page, items: articles.length, unseen: unseen.length, matched, sent, nextPage: next.page };
}
