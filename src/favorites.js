// «⭐ В избранное»: владелец следит за объявлением, бот сообщает о снижении цены и снятии (docs/ledger-step1.md).
// Цену проверяет Review.run в каждую пятую минуту (при RESALE=strict — вместо карточки из очереди): одна страница за запуск,
// без ИИ и фильтров.
import { fetchAdPage } from './card.js';
import { FEEDS, itemKeyboard } from './feeds.js';
import { keyboard, quiet } from './inspection.js';
import { liveDevice } from './ledger.js';
import { strict } from './resale.js';
import { escapeHtml as esc, sendText } from './telegram.js';

export const FAVORITE_EVERY = 6 * 3600000;
const LIST = 20;

// Объявление из карточки: report свежее, data — то, что было в ленте.
const cardOf = (row) => {
  const report = JSON.parse(row?.report || 'null');
  return { report, item: report?.item ?? JSON.parse(row?.data || 'null') };
};
const itemOf = (row) => cardOf(row).item;
const readCard = async (db, id) => cardOf(await db.prepare('SELECT data,report FROM inspections WHERE id=?').bind(id).first());
const readItem = async (db, id) => (await readCard(db, id)).item;

// Кнопки карточки strict ведут в команды, которых в обычном режиме нет.
const cardButtons = (env, item, report, favorite) =>
  strict(env)
    ? keyboard(item, favorite)
    : itemKeyboard(item, FEEDS.find((f) => f.id === item.feed) ?? FEEDS[0], report?.defects, report?.health, favorite);

const nameOf = (item, id) =>
  [item?.model, item?.storage].filter(Boolean).join(' · ') || 'объявление ' + String(id).replace(/^ka:/, '');
const euros = (price) => (price > 0 ? price + ' €' : 'цена не указана');
const link = (item, text) => (item?.url ? '<a href="' + esc(item.url).replace(/"/g, '&quot;') + '">' + text + '</a>' : text);
const titled = (item, id) => link(item, esc(nameOf(item, id))) + (item?.title ? '\n' + esc(item.title.slice(0, 140)) : '');

/** Чистка карточек старше `before`. Избранное храним дольше: «Купил» должен работать и через месяц. */
export const expireInspections = (db, before) =>
  db.prepare('DELETE FROM inspections WHERE updated<? AND id NOT IN (SELECT id FROM favorites)').bind(before);

/** Кнопка «⭐» (и старая «📉 Следить»): первое нажатие добавляет, второе убирает. */
export async function toggleFavorite(env, id, now = Date.now()) {
  const db = env.DB;
  const item = await readItem(db, id);
  const removed = await db.prepare('DELETE FROM favorites WHERE id=? RETURNING id').bind(id).first();
  if (removed) return sendText(env, 'Убрал из избранного: ' + esc(nameOf(item, id)) + '.');
  if (await liveDevice(db, id)) return sendText(env, 'Это объявление уже куплено: /bought.');
  if (!item) return sendText(env, 'Карточка недоступна или ещё обрабатывается.');
  await db
    .prepare('INSERT OR IGNORE INTO favorites(id,added,price,next_at) VALUES(?,?,?,?)')
    .bind(id, now, item.price > 0 ? item.price : null, now + FAVORITE_EVERY)
    .run();
  return sendText(
    env,
    '⭐ В избранном: ' + esc(nameOf(item, id)) + ' · ' + euros(item.price) +
      '.\nПроверяю цену примерно раз в 6 часов. Нажмите «⭐» ещё раз, чтобы убрать. Список: /favorites.',
  );
}

/** /favorites: последние 20, у каждого «Купил» и «убрать». */
export async function sendFavorites(env) {
  const [total, rows] = await env.DB.batch([
    env.DB.prepare('SELECT count(*) n FROM favorites'),
    env.DB.prepare(
      `SELECT f.id,f.price,f.gone_at,x.data,x.report FROM favorites f LEFT JOIN inspections x ON x.id=f.id
       ORDER BY f.added DESC, f.id DESC LIMIT ${LIST}`,
    ),
  ]);
  const { n } = total.results[0];
  if (!n) return sendText(env, 'В избранном пусто. Нажмите «⭐ В избранное» под карточкой.');
  const lines = ['⭐ <b>Избранное: ' + n + '</b>' + (n > LIST ? '\nПоказаны последние ' + LIST + '.' : '')];
  const buttons = [];
  rows.results.forEach((row, i) => {
    const item = itemOf(row);
    lines.push(
      i + 1 + '. ' + link(item, esc(nameOf(item, row.id))) + ' · ' + euros(row.price) + (row.gone_at ? ' · ❌ снято' : ''),
    );
    buttons.push([
      { text: i + 1 + '. ✅ Купил', callback_data: 'buy:' + row.id },
      { text: '✖️ Убрать', callback_data: 'fav:' + row.id },
    ]);
  });
  return sendText(env, lines.join('\n'), { reply_markup: { inline_keyboard: buttons } });
}

async function deliver(send, undo) {
  try {
    await send();
  } catch (error) {
    if (error.errorCode === 429) await undo();
    throw error;
  }
}

/**
 * Проверяет одно просроченное объявление из избранного. true — запуск потрачен на него.
 * Новое состояние пишется до отправки: оборванный запуск не пришлёт то же сообщение дважды.
 * Только отказ 429 (сообщение точно не ушло) возвращает прежнее состояние.
 */
export async function checkFavorite(env, now = Date.now()) {
  const db = env.DB;
  const row = await db
    .prepare(
      `UPDATE favorites SET next_at=? WHERE id=(SELECT id FROM favorites
         WHERE next_at IS NOT NULL AND next_at<=? ORDER BY next_at LIMIT 1) RETURNING *`,
    )
    .bind(now + FAVORITE_EVERY, now)
    .first();
  if (!row) return false;
  const { item, report } = await readCard(db, row.id);
  if (!item?.url) return true;
  const fetched = await fetchAdPage(item);
  const silent = { disable_notification: quiet(now) };
  if (fetched.status === 'gone') {
    const gone = await db
      .prepare('UPDATE favorites SET next_at=NULL, gone_at=? WHERE id=? RETURNING id')
      .bind(now, row.id)
      .first();
    if (gone)
      await deliver(
        () =>
          sendText(env, '❌ <b>Объявление из избранного снято</b>\n' + titled(item, row.id) + '\nПоследняя цена: ' + euros(row.price), {
            ...silent,
            reply_markup: {
              inline_keyboard: [[
                { text: '✅ Купил', callback_data: 'buy:' + row.id },
                { text: '✖️ Убрать', callback_data: 'fav:' + row.id },
              ]],
            },
          }),
        () => db.prepare('UPDATE favorites SET next_at=?, gone_at=NULL WHERE id=?').bind(now + FAVORITE_EVERY, row.id).run(),
      );
    return true;
  }
  // Сбой сайта и объявление без цены — не снижение и не снятие.
  const price = fetched.status === 'ok' ? fetched.ad.price : null;
  if (!(price > 0) || price === row.price) return true;
  // Новая цена нужна и карточке: «Купил» и «Продавцу и торг» берут её оттуда.
  const write = (value) =>
    db.batch([
      db.prepare('UPDATE favorites SET price=? WHERE id=? RETURNING id').bind(value, row.id),
      db.prepare("UPDATE inspections SET report=json_set(report,'$.item.price',?) WHERE id=? AND report IS NOT NULL").bind(value, row.id),
    ]);
  const [changed] = await write(price);
  if (changed.results.length && price < row.price)
    await deliver(
      () =>
        sendText(env, '📉 <b>Подешевело: ' + row.price + ' € → ' + price + ' €</b>\n' + titled(item, row.id), {
          ...silent,
          reply_markup: cardButtons(env, { ...item, price }, report, '✖️ Убрать из избранного'),
        }),
      () => write(row.price),
    );
  return true;
}
