import { strict, writeSamples } from './resale.js';
// Ночной обход OLX (решение владельца 27.11): в слотах 00:00–01:00 и 06:00–07:00 по Берлину каждый второй запуск
// вместо ленты спрашивает OLX об одной паре модель+вариант — той, к которой дольше всего не обращались.
// Результат — в таблице olx; днём runFeed читает его вместе с медианой (market.js, priceData).
// Отказы без повторов и обхода: 3 отказа подряд за календарный день (Берлин) останавливают обход до следующего дня.
// Тест — scripts/test_olxsweep.js.

import { olxMarket } from './olx.js';
import { eurRate } from './market.js';
import { MIN_OFFERS } from './scenarios.js';
import { berlinDayRange } from './daystats.js';
import { berlinDay } from './feeds.js';

const HOURS = [0, 6]; // 00:00–01:00 и 06:00–07:00 по Берлину (01:00–06:00 занимают перепроверки, src/stale.js)
const MIN_COUNT = 5; // пара в market хотя бы с таким числом цен
const AGAIN_AFTER_MS = 20 * 3600 * 1000; // одна пара — не чаще раза за ночь
const STOP_AFTER = 3;
// Столько неудач подряд — ключ «хронический» (сломан сам запрос). Пока сегодня был хоть один чистый ответ OLX, такой ключ
// пробуется в свою очередь и обход не останавливает. Без успеха за сегодня считаются все: при общем отказе — 3 попытки в день.
const CHRONIC_FAILS = 3;

const HOUR_FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false });

/** Та же чётность, что у isRecheckSlot: каждый второй запуск каждого расписания. Всего 90 ключей за ночь. */
export function isOlxSlot(slow, date) {
  if (!HOURS.includes(Number(HOUR_FORMAT.format(date)) % 24)) return false;
  const minute = Math.floor(date.getTime() / 60000);
  return (slow ? Math.floor(minute / 2) : minute) % 2 === 1;
}

// ?1 — начало дня по Берлину: сегодня OLX ещё не отвечал без ошибок.
const NO_CLEAN_TODAY = "NOT EXISTS (SELECT 1 FROM olx WHERE updated_at >= ?1 AND (error IS NULL OR error = 'partial'))";

/** Обход стоит: последние 3 учитываемые попытки за сегодня — отказы. 'partial' (страница не открылась не из-за 403/429) — не отказ. */
async function isHalted(env, dayStart) {
  const { results } = await env.DB.prepare(
    `SELECT error FROM olx WHERE tried_at >= ?1 AND (fails < ${CHRONIC_FAILS} OR ${NO_CLEAN_TODAY})
     ORDER BY tried_at DESC LIMIT ${STOP_AFTER}`,
  )
    .bind(dayStart)
    .all();
  return results.length === STOP_AFTER && results.every((r) => r.error && r.error !== 'partial');
}

// Очередь — по последней попытке, а не по последнему успеху: иначе ключ с вечной ошибкой навсегда остался бы первым.
// У Apple Watch Ultra вариантов нет, в market у них только строка '*'. Пока сегодня нет чистого ответа, хронические — в конце:
// иначе их группа в начале очереди останавливала бы обход несколько ночей подряд.
const NEXT_KEY = `SELECT m.model, m.storage FROM market m LEFT JOIN olx o ON o.model = m.model AND o.storage = m.storage
  WHERE m.model <> '_meta' AND (m.storage <> '*' OR m.model LIKE 'Apple Watch Ultra%') AND m.count >= ${MIN_COUNT}
    AND (o.tried_at IS NULL OR o.tried_at < ?2)
  ORDER BY (COALESCE(o.fails, 0) >= ${CHRONIC_FAILS} AND ${NO_CLEAN_TODAY}), COALESCE(o.tried_at, 0), m.count DESC LIMIT 1`;

/**
 * Один ключ за запуск. null — спрашивать нечего; { halted: true } — обход стоит до завтра.
 * До 7 запросов D1: остановка, очередь, отметка попытки, курс (раз в 12 ч ещё запись), результат и образцы.
 */
export async function sweepOne(env, now = Date.now()) {
  const [dayStart] = berlinDayRange(berlinDay(new Date(now)));
  if (await isHalted(env, dayStart)) return { halted: true };
  const key = await env.DB.prepare(NEXT_KEY).bind(dayStart, now - AGAIN_AFTER_MS).first();
  if (!key) return null;
  const { model, storage } = key;
  // Попытку записываем до запроса: если запуск оборвут (CPU), ключ всё равно уйдёт в конец очереди.
  await env.DB.prepare(
    `INSERT INTO olx (model, storage, n, tried_at, error, fails) VALUES (?, ?, 0, ?, 'interrupted', 1)
     ON CONFLICT(model, storage) DO UPDATE SET tried_at = excluded.tried_at, error = excluded.error, fails = fails + 1`,
  )
    .bind(model, storage, now)
    .run();
  let data;
  try {
    data = await olxMarket({ model, strict: strict(env), storage: storage === '*' ? null : storage }, await eurRate(env));
  } catch (e) {
    const error = String(e?.message || e).slice(0, 100);
    await env.DB.prepare('UPDATE olx SET error = ? WHERE model = ? AND storage = ?').bind(error, model, storage).run();
    return { model, storage, error };
  }
  // Даже если другая страница полна, отказ не продлевает срок жизни старых цен.
  if (data.refused) {
    await env.DB.prepare('UPDATE olx SET error = ? WHERE model = ? AND storage = ?').bind(data.refused, model, storage).run();
    return { model, storage, error: data.refused };
  }
  if (data.partial && data.n < MIN_OFFERS) {
    await env.DB.prepare("UPDATE olx SET error = 'partial', fails = 0 WHERE model = ? AND storage = ?").bind(model, storage).run();
  } else {
    const summary = env.DB.prepare(
      'UPDATE olx SET n = ?, p25 = ?, median = ?, updated_at = ?, error = ?, fails = 0 WHERE model = ? AND storage = ?',
    ).bind(data.n, data.p25, data.median, now, data.partial ? 'partial' : null, model, storage);
    // Один снимок. При сбое записи образцов ключ остаётся interrupted.
    if (!data.partial && data.samples?.length) await env.DB.batch([summary, writeSamples(env.DB, data.samples)]);
    else await summary.run();
  }
  return { model, storage, n: data.n, p25: data.p25, median: data.median, partial: data.partial };
}
