// Статистика за день (/stats, кнопки ◀ ▶, сводка в 21:00): выгодные ✅/🤝, подозрительные 🚨 и дефекты 🔧 по регионам,
// регион-лидер и топ-5 выгодных. Счётчики — stats (пишет runFeed, хранятся навсегда), топ — items (30 дней).
// День — по Europe/Berlin. Тест — scripts/test_daystats.js.

import { FEEDS, REGIONS, berlinDay } from './feeds.js';
import { getMode } from './settings.js';
import { call, sendText, escapeHtml } from './telegram.js';

const DAY = 24 * 3600 * 1000;
const KEEP_DAYS = 30; // столько хранится items (index.js)
const TOP_SIZE = 5;
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

// --- Даты (день — строка 'YYYY-MM-DD') ---

const utcOf = (day) => Date.parse(`${day}T00:00:00Z`);
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
export const shiftDay = (day, n) => isoDay(utcOf(day) + n * DAY);
/** Строка — настоящая дата (31.02 — нет). */
export const isDay = (day) => /^2\d{3}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(utcOf(day)) && isoDay(utcOf(day)) === day;
const short = (day) => `${day.slice(8)}.${day.slice(5, 7)}`;
export const dayTitle = (day) => `${WEEKDAYS[new Date(utcOf(day)).getUTCDay()]}, ${short(day)}.${day.slice(0, 4)}`;

// Полночь по Берлину — это 22:00 (лето, UTC+2) или 23:00 (зима) предыдущего дня по UTC; часы переводят позже полуночи.
function berlinMidnight(day) {
  const summer = utcOf(day) - 2 * 3600 * 1000;
  return berlinDay(new Date(summer)) === day ? summer : summer + 3600 * 1000;
}

/** [начало, конец) суток по Берлину, мс. Сутки бывают 23 и 25 часов. */
export const berlinDayRange = (day) => [berlinMidnight(day), berlinMidnight(shiftDay(day, 1))];

/** Аргумент /stats: пусто, «сегодня», «вчера», ДД.ММ (ближайшая прошедшая), ДД.ММ.ГГГГ → { day } или { error }. */
export function parseStatsDate(arg, now = Date.now()) {
  const text = String(arg || '').trim().toLowerCase();
  const today = berlinDay(new Date(now));
  if (!text || text === 'сегодня' || text === 'today') return { day: today };
  if (text === 'вчера' || text === 'yesterday') return { day: shiftDay(today, -1) };
  const m = text.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\.?$/);
  if (m) {
    const tail = `${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    // Без года: этот год, а если дата ещё впереди (или это 29.02) — ближайший прошедший.
    const years = m[3] ? [Number(m[3])] : Array.from({ length: 9 }, (_, i) => Number(today.slice(0, 4)) - i);
    const day = years.map((y) => `${y}-${tail}`).find((d) => isDay(d) && (m[3] || d <= today));
    if (day) return { day };
  }
  return { error: 'Не понял дату. Примеры: /stats · /stats вчера · /stats 28.11 · /stats 28.11.2026' };
}

// --- Текст (чистые функции) ---

const sum = (rows, key) => rows.reduce((total, r) => total + (r[key] || 0), 0);
const goodWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'выгодное' : 'выгодных');

function topLine(r, i) {
  const region = FEEDS.find((f) => f.id === r.city)?.region.name ?? r.city;
  let price = `${r.price} €`;
  // У 🤝 маржа посчитана при цене предложения. После перепроверки «давно висят» s_offer уже другой — его не показываем.
  if (r.class === 'haggle') price += r.checked_at == null && r.s_offer != null ? ` → предложить ${r.s_offer} €` : ' (после торга)';
  const head = [r.model, r.storage].filter(Boolean).join(' ');
  return (
    `${i + 1}. ${r.class === 'deal' ? '✅' : '🤝'} ${escapeHtml(head)} · ${price} · +${Math.round(r.m_pct)} % (+${r.m_eur} €) · ` +
    `${escapeHtml(region)} — <a href="${escapeHtml(r.url).replace(/"/g, '&quot;')}">открыть</a>`
  );
}

/** Отчёт за день. rows — строки stats за день, top — лучшие из items, topStored — items за этот день ещё хранятся, asOf — «HH:MM» сводки. */
export function buildDayReport({ day, today, mode, rows, top = [], topStored = true, asOf = null }) {
  const word = mode === 'send' ? 'прислано' : 'прислал бы';
  const modeName = mode === 'send' ? '📬 отправка' : '👀 наблюдение';
  const out = [`📊 <b>${dayTitle(day)}</b>${asOf ? ` на ${asOf}` : ''} · ${day === today ? `${modeName} (цифры — «${word}»)` : `режим сейчас: ${modeName}`}`];
  // Строки с названиями городов (до региональных лент) в отчёт не идут.
  const known = new Set(FEEDS.map((f) => f.id));
  const feedRows = day > today ? [] : rows.filter((r) => known.has(r.city));
  if (!feedRows.length) return `${out[0]}\n\nЗа этот день данных нет.`;

  const good = sum(feedRows, 'sent');
  const split = sum(feedRows, 'deals') + sum(feedRows, 'haggles');
  // Дни до подробных счётчиков: есть только sent. В день обновления счётчики неполные.
  // Нули без счётчиков правдивы только для сегодня, пока ничего не оценено.
  const detailed = sum(feedRows, 'assessed') > 0 || (day === today && good === 0);
  const partial = detailed && split < good;
  const marks = (list) => `✅ ${sum(list, 'deals')}, 🤝 ${sum(list, 'haggles')}`;

  // В старые дни неизвестно, был ли отбор и какой режим: число не называем «выгодными».
  let totals = detailed ? `Выгодных <b>${good}</b>` : `Прислано (или «прислал бы») <b>${good}</b>`;
  if (detailed) {
    totals +=
      `${partial ? ` (с разбивкой ${split}: ${marks(feedRows)})` : ` (${marks(feedRows)})`} · 🚨 подозрительных ${sum(feedRows, 'suspicious')}` +
      ` (из них среди выгодных ${sum(feedRows, 'suspicious_good')}) · 🔧 с дефектами ${sum(feedRows, 'defective')}`;
  }
  out.push(totals);

  const regions = REGIONS.map((region) => {
    const ids = new Set(FEEDS.filter((f) => f.region === region).map((f) => f.id));
    const list = feedRows.filter((r) => ids.has(r.city));
    return { name: region.name, list, good: sum(list, 'sent') };
  });
  const best = Math.max(...regions.map((r) => r.good));
  const leaders = regions.filter((r) => r.good === best);
  if (best > 0) {
    out[1] += `\n🏆 Больше всего${detailed ? ' выгодных' : ''}: ${leaders.map((r) => r.name).join(', ')} — ${leaders.length > 1 ? 'по ' : ''}${best}`;
  }

  out.push(
    regions
      .map(({ name, list, good: n }) => {
        if (!detailed) return `<b>${name}</b>: ${n}`;
        const line = `<b>${name}</b>: ${n} ${goodWord(n)}`;
        // При неполной разбивке (✅, 🤝) по региону не складывается в число выгодных — не показываем.
        return `${line}${partial ? '' : ` (${marks(list)})`}, 🚨 ${sum(list, 'suspicious')}, 🔧 ${sum(list, 'defective')}`;
      })
      .join('\n'),
  );

  if (good > 0) {
    if (!topStored) out.push(`Список лучших за этот день уже не хранится (объявления — ${KEEP_DAYS} дней).`);
    else if (top.length) out.push(`🔝 <b>Лучшие за день</b>\n${top.map(topLine).join('\n')}`);
  }

  const notes = [];
  if (!detailed) notes.push('Подробных счётчиков за этот день нет.');
  else {
    if (partial) notes.push('Разбивка, 🚨 и 🔧 — не за весь день: подробные счётчики появились позже.');
    notes.push('🚨 и 🔧 — среди распознанных объявлений, прошедших /price.');
  }
  notes.push(`Проверок ${sum(feedRows, 'checks')}, ошибок ${sum(feedRows, 'errors')}.`);
  out.push(`<i>${notes.join('\n')}</i>`);
  return out.join('\n\n');
}

/** Кнопки ◀ ▶; дальше сегодняшнего дня не листаем. */
export function dayKeyboard(day, today) {
  const row = [{ text: `◀ ${short(shiftDay(day, -1))}`, callback_data: `st:${shiftDay(day, -1)}` }];
  if (day < today) row.push({ text: `${short(shiftDay(day, 1))} ▶`, callback_data: `st:${shiftDay(day, 1)}` });
  // Дата из будущего — одна кнопка назад, к сегодняшнему дню.
  if (day > today) row[0] = { text: `◀ ${short(today)}`, callback_data: `st:${today}` };
  return { inline_keyboard: [row] };
}

// --- D1 и Telegram ---

/** Текст и кнопки отчёта за день. Запросы D1: режим, stats за день и, если items ещё хранятся, топ (индекс items_good). */
export async function dayStats(env, day, now = Date.now(), asOf = null) {
  const today = berlinDay(new Date(now));
  const [from, to] = berlinDayRange(day);
  // Чистка идёт раз в сутки по «сейчас − 30 дней»: день, начавшийся раньше, уже неполный.
  const topStored = from >= now - KEEP_DAYS * DAY;
  const [mode, stats, top] = await Promise.all([
    getMode(env),
    env.DB.prepare('SELECT * FROM stats WHERE day = ?').bind(day).all(),
    topStored && day <= today
      ? env.DB.prepare(
          `SELECT city, model, storage, price, url, class, s_offer, checked_at, m_pct, m_eur FROM items
           WHERE class IN ('deal','haggle') AND sent_at >= ? AND sent_at < ? AND m_pct IS NOT NULL ORDER BY m_pct DESC LIMIT ${TOP_SIZE}`,
        )
          .bind(from, to)
          .all()
      : { results: [] },
  ]);
  return {
    text: buildDayReport({ day, today, mode, rows: stats.results, top: top.results, topStored, asOf }),
    markup: dayKeyboard(day, today),
  };
}

const CLOCK = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });

/** Сводка в 21:00 (и /run?feed=report): сегодняшний день неполный, поэтому в заголовке «на HH:MM». */
export async function sendDailySummary(env, now = Date.now()) {
  const { text, markup } = await dayStats(env, berlinDay(new Date(now)), now, CLOCK.format(new Date(now)));
  return sendText(env, text, { reply_markup: markup });
}

/** /stats [дата]; без аргумента — сегодня. */
export async function sendDayStats(env, arg = '', now = Date.now()) {
  const parsed = parseStatsDate(arg, now);
  if (parsed.error) return sendText(env, `⚠️ ${escapeHtml(parsed.error)}`);
  const { text, markup } = await dayStats(env, parsed.day, now);
  return sendText(env, text, { reply_markup: markup });
}

/** Кнопки ◀ ▶ (callback st:YYYY-MM-DD) — меняют то же сообщение. */
export async function showDayStats(env, day, message, now = Date.now()) {
  if (!isDay(day) || !message) return;
  const { text, markup } = await dayStats(env, day, now);
  try {
    await call(
      env,
      'editMessageText',
      { chat_id: message.chat.id, message_id: message.message_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: markup },
      { withChat: false },
    );
  } catch (e) {
    // Двойное нажатие — сообщение уже такое; иначе (старое сообщение нельзя изменить) — присылаем новым.
    if (!/message is not modified/.test(e.message)) await sendText(env, text, { reply_markup: markup });
  }
}
