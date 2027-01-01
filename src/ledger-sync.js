// Передача покупки в чат бухгалтера: захват, карточка, копии фото, напоминание (docs/ledger-step1.md).
// Очереди нет: devices.version — что записано, shown — что показано, sync_at — когда показать.
// Всё время отправки, вместе с фото, card_state='sending': правки в это время растят version, но захват не снимают.
import { photoUrl } from './adpage.js';
import { cardKeyboard, clip, deviceName, euro, fieldButtons, fieldName } from './ledger-chat.js';
import { names } from './resale.js';
import { call, escapeHtml as esc, sendText } from './telegram.js';

const MINUTE = 60000;
export const LEASE = 5 * MINUTE;
export const RETRY = [5, 15, 60].map((m) => m * MINUTE);
export const PHOTO_TRIES = 3;
const ALBUM = 10;
const CARD_TIMEOUT = 15000;
const PHOTO_TIMEOUT = 40000; // Telegram сам скачивает фото
// Новую отправку фото не начинаем позже: захват должен пережить последний ответ Telegram.
const BUDGET = 100000;

// --- Карточка ---

const date = (iso) => iso.split('-').reverse().join('.');

function aiNotes(d) {
  return JSON.parse(d.defects_ai)
    .map((i) => 'фото ' + i.n + (i.certain ? ', ' : ', возможно, ') + (names[i.part] ?? i.part) + (i.note ? ' — ' + i.note : ''))
    .join('; ');
}

/** Текст карточки. Пределы полей в сумме меньше 4096 знаков Telegram. */
export function cardText(d, notes = [], photos = []) {
  const lines = [];
  if (d.cancelled_at) lines.push('❌ <b>Покупка отменена</b>');
  lines.push('📦 <b>' + deviceName(d) + '</b>');
  const saved = d.ad_price - d.cost;
  lines.push(
    '💶 <b>' + euro(d.cost) + '</b>' +
      (d.ad_price ? ' · в объявлении ' + euro(d.ad_price) + (saved > 0 ? ' · торг ' + euro(saved) : '') : ''),
  );
  const facts = [d.battery != null && '🔋 АКБ ' + d.battery + '%', d.color && '🎨 ' + esc(clip(d.color, 40))].filter(Boolean);
  if (facts.length) lines.push(facts.join(' · '));
  const where = [d.city && '📍 ' + esc(clip(d.city, 60)), d.bought_on && '📅 ' + date(d.bought_on)].filter(Boolean);
  if (where.length) lines.push(where.join(' · '));
  const seller = JSON.parse(d.defects_seller).map((f) => names[f] ?? f).join(', ');
  if (d.source === 'ad') lines.push('🔧 По словам продавца: ' + (esc(clip(seller, 200)) || 'дефекты не названы'));
  const ai = aiNotes(d);
  if (ai) lines.push('📷 ИИ по фото: ' + esc(clip(ai, 350)));
  if (d.defects_owner != null) lines.push('👤 По вашим словам: ' + (esc(clip(d.defects_owner, 500)) || 'дефектов нет'));
  if (notes.length) {
    // Новые важнее: старые не помещаются первыми.
    const shown = [];
    let left = 800;
    for (const n of notes) {
      if (left < 40) break;
      const text = clip(n.text, left);
      left -= text.length + 4; // значок и перевод строки: много коротких тоже должны поместиться
      shown.unshift('💬 ' + esc(text));
    }
    if (shown.length < notes.length) shown.unshift('💬 Прежних комментариев: ' + (notes.length - shown.length));
    lines.push(...shown);
  }
  const missing = JSON.parse(d.missing);
  if (missing.length) lines.push('❔ Дозаполнить: ' + missing.map((f) => fieldName(f, d)).join(', '));
  if (photos.some((p) => isLost(p)))
    lines.push('🖼 Фото: сохранено ' + photos.filter((p) => p.file_id).length + ' из ' + photos.length);
  if (d.url) lines.push('🔗 <a href="' + esc(d.url).replace(/"/g, '&quot;') + '">Объявление</a>');
  const quote = (icon, text, limit) => text && lines.push('<blockquote expandable>' + icon + ' ' + esc(clip(text, limit)) + '</blockquote>');
  quote('🇩🇪', d.text_de, 900);
  quote('🇷🇺', d.text_ru, 700);
  return lines.join('\n');
}

// --- Ответы Telegram ---

const isLost = (p) => !p.file_id && p.tries >= PHOTO_TRIES;
const isPending = (p) => !p.file_id && p.tries < PHOTO_TRIES;

/** refused — точно не дошло; blocked — и другие сообщения не пройдут; unsure — неизвестно. */
function verdict(e) {
  // «Chat not found» — владелец ещё не нажал /start: копии фото на это не тратим.
  if ([401, 403, 404, 429].includes(e.errorCode) || /chat not found/i.test(e.message)) return 'blocked';
  return e.errorCode >= 400 && e.errorCode < 500 ? 'refused' : 'unsure';
}

// --- Захват и завершение ---

/**
 * Берёт одну покупку: названную или самую просроченную. Второй одновременный вызов её не получит.
 * unsure — прежняя отправка оборвалась до ответа: дошла ли карточка, неизвестно.
 */
async function claim(db, id, now) {
  const due =
    id == null
      ? 'SELECT id FROM devices WHERE sync_at IS NOT NULL AND sync_at<=? ORDER BY sync_at, id LIMIT 1'
      : 'SELECT id FROM devices WHERE sync_at<=? AND id=?';
  const args = id == null ? [now] : [now, id];
  const [before, notes, photos, taken] = await db.batch([
    db.prepare(`SELECT card_state, card_msg FROM devices WHERE id=(${due})`).bind(...args),
    db.prepare(`SELECT text FROM device_notes WHERE device_id=(${due}) AND deleted_at IS NULL ORDER BY id DESC`).bind(...args),
    db.prepare(`SELECT n,url,file_id,tries FROM device_photos WHERE device_id=(${due}) ORDER BY n`).bind(...args),
    db
      .prepare(`UPDATE devices SET sync_at=?, sync_tries=sync_tries+1, card_state='sending' WHERE id=(${due}) RETURNING *`)
      .bind(now + LEASE, ...args),
  ]);
  const d = taken.results[0];
  if (!d) return null;
  const prior = before.results[0];
  return {
    d,
    notes: notes.results,
    photos: photos.results,
    unsure: prior.card_msg == null && ['sending', 'unknown'].includes(prior.card_state),
  };
}

// Условие на sync_at и sync_tries: опоздавший вызов не трогает чужой захват.
// Номер карточки мог записать опоздавший вызов: тогда она не «неизвестна», а ждёт обновления.
function finish(db, d, { state, shown, next, final }, now) {
  return db
    .prepare(
      `UPDATE devices SET card_state=CASE WHEN ?1='unknown' AND card_msg IS NOT NULL THEN 'shown' ELSE ?1 END, shown=CASE WHEN ?2 THEN ?3 ELSE shown END,
         sync_at=CASE WHEN (?2 AND version>?3) OR (?1='unknown' AND card_msg IS NOT NULL) THEN ?4 ELSE ?5 END,
         sync_tries=CASE WHEN ?6 OR (?2 AND version>?3) THEN 0 ELSE sync_tries END
       WHERE id=?7 AND sync_at=?8 AND sync_tries=?9 AND card_state='sending'`,
    )
    .bind(state, shown ? 1 : 0, d.version, now, next, final ? 1 : 0, d.id, d.sync_at, d.sync_tries)
    .run();
}

// --- Отправка ---

const GONE = /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i;

/** Результат: shown, refused, blocked, unsure или late (захват уже чужой); msg — номер карточки, если она есть. */
async function showCard(env, d, text, clock) {
  const reply_markup = { inline_keyboard: cardKeyboard(d) };
  if (d.card_msg) {
    try {
      await call(
        env,
        'editMessageText',
        { message_id: d.card_msg, text, link_preview_options: { is_disabled: true }, reply_markup },
        { timeoutMs: CARD_TIMEOUT },
      );
      return { result: 'shown', msg: d.card_msg };
    } catch (e) {
      if (/message is not modified/i.test(e.message)) return { result: 'shown', msg: d.card_msg };
      if (!GONE.test(e.message)) return { result: verdict(e), msg: d.card_msg };
      // Карточку удалили в чате. Сначала забываем её: обрыв после отправки новой не даст второй.
      const mine = await env.DB.prepare(
        'UPDATE devices SET card_msg=NULL WHERE id=? AND card_msg=? AND sync_at=? AND sync_tries=? RETURNING id',
      )
        .bind(d.id, d.card_msg, d.sync_at, d.sync_tries)
        .first();
      if (!mine) return { result: 'late', msg: null };
      if (d.cancelled_at) return { result: 'shown', msg: null };
    }
  }
  let sent;
  try {
    sent = await call(
      env,
      'sendMessage',
      { text, link_preview_options: { is_disabled: true }, reply_markup },
      { timeoutMs: CARD_TIMEOUT },
    );
  } catch (e) {
    return { result: verdict(e), msg: null };
  }
  const msg = sent.result.message_id;
  // Опоздали за захватом — номер всё равно нужен: по нему карточка обновляется, а не повторяется.
  // Правки за это время могли не показать, поэтому сразу назначаем обновление.
  await env.DB.prepare(
    `UPDATE devices SET card_msg=?, sync_at=CASE card_state WHEN 'unknown' THEN ? ELSE sync_at END,
       card_state=CASE card_state WHEN 'unknown' THEN 'shown' ELSE card_state END
     WHERE id=? AND card_msg IS NULL`,
  )
    .bind(msg, clock(), d.id)
    .run();
  return { result: 'shown', msg };
}

/** Копии фото. Меняет photos на месте; попытка записывается до отправки, чтобы обрывы не повторяли её без конца. */
async function copyPhotos(env, d, photos, msg, clock, deadline) {
  const db = env.DB;
  const count = async (group, by) => {
    if (!group.length) return;
    await db
      .prepare('UPDATE device_photos SET tries=tries+? WHERE device_id=? AND n IN (SELECT value FROM json_each(?))')
      .bind(by, d.id, JSON.stringify(group.map((p) => p.n)))
      .run();
    for (const p of group) p.tries += by;
  };
  const send = async (group) => {
    const caption = deviceName(d) + (group[0].n > 1 ? ' · фото ' + group[0].n : '');
    const extra = {
      disable_notification: true,
      ...(msg ? { reply_parameters: { message_id: msg, allow_sending_without_reply: true } } : {}),
    };
    const media = group.map((p) => photoUrl(p.url, '$_57.JPG'));
    let messages;
    try {
      const sent =
        group.length > 1
          ? await call(
              env,
              'sendMediaGroup',
              { media: media.map((m, i) => ({ type: 'photo', media: m, ...(i ? {} : { caption, parse_mode: 'HTML' }) })), ...extra },
              { timeoutMs: PHOTO_TIMEOUT },
            )
          : await call(env, 'sendPhoto', { photo: media[0], caption, ...extra }, { timeoutMs: PHOTO_TIMEOUT });
      messages = [].concat(sent.result);
    } catch (e) {
      return verdict(e);
    }
    const saved = group.filter((p, i) => (p.file_id = messages[i]?.photo?.at(-1)?.file_id ?? null));
    if (saved.length)
      await db.batch(
        saved.map((p) => db.prepare('UPDATE device_photos SET file_id=? WHERE device_id=? AND n=?').bind(p.file_id, d.id, p.n)),
      );
    return 'saved';
  };
  // Правка обнуляет sync_tries. Неудавшееся фото в таком показе не трогаем: частые правки исчерпали бы попытки за минуту.
  const queue = photos.filter((p) => isPending(p) && (!p.tries || d.sync_tries > 1));
  for (let i = 0; i < queue.length; i += ALBUM) {
    if (clock() > deadline) return;
    const group = queue.slice(i, i + ALBUM);
    await count(group, 1);
    let result = await send(group);
    let rest = group;
    // Одно битое фото — отказ на весь альбом: те же фото по одному.
    if (result === 'refused' && group.length > 1) {
      while (rest.length && result !== 'blocked' && clock() <= deadline) {
        result = await send([rest[0]]);
        if (result !== 'blocked') rest = rest.slice(1);
      }
      if (rest.length) return count(rest, -1);
    } else if (result === 'blocked') return count(group, -1);
  }
}

/** Показывает одну покупку: id — названную, без него — самую просроченную. null — показывать нечего. */
export async function syncDevice(env, { id = null, clock = Date.now } = {}) {
  const db = env.DB;
  const start = clock();
  const job = await claim(db, id, start);
  if (!job) return null;
  const { d, notes, photos, unsure } = job;
  // Отменена раньше, чем показана: бухгалтеру она не нужна.
  if (d.cancelled_at && d.card_msg == null) {
    await finish(db, d, { state: unsure ? 'unknown' : 'new', shown: true, next: null, final: true }, clock());
    return { id: d.id, card: 'skipped' };
  }
  const { result, msg } = unsure ? { result: 'unsure', msg: null } : await showCard(env, d, cardText(d, notes, photos), clock);
  if (result === 'late') return { id: d.id, card: 'late' };
  // Что карточка говорит о потерянных фото: изменилось за время копирования — показываем ещё раз.
  const savedLine = () => (photos.some(isLost) ? photos.filter((p) => p.file_id).length : null);
  const before = savedLine();
  // Копии не ждут карточку: фото на сайте живут недолго. Кроме случая, когда Telegram не принимает ничего.
  if (!d.cancelled_at && result !== 'blocked') await copyPhotos(env, d, photos, msg, clock, start + BUDGET);

  const now = clock();
  const shown = result === 'shown';
  // Неясная карточка без номера не повторяется; правка существующей безопасна.
  const unknown = result === 'unsure' && msg == null;
  const stale = savedLine() !== before;
  const again = (!shown && !unknown) || (!d.cancelled_at && photos.some(isPending));
  const next = shown && stale ? now : again ? now + RETRY[Math.min(d.sync_tries, RETRY.length) - 1] : null;
  await finish(db, d, { state: unknown ? 'unknown' : msg != null ? 'shown' : 'new', shown, next, final: next == null }, now);
  return { id: d.id, card: unknown ? 'unknown' : result, photos: photos.filter((p) => p.file_id).length };
}

/** Одно напоминание о незаполненном. Отметка снимается до отправки: повтора не будет, кроме явного отказа Telegram. */
export async function remindOne(env, now = Date.now()) {
  const db = env.DB;
  const d = await db
    .prepare(
      `UPDATE devices SET remind_at=NULL WHERE id=(SELECT id FROM devices
         WHERE remind_at IS NOT NULL AND remind_at<=? ORDER BY remind_at LIMIT 1) RETURNING *`,
    )
    .bind(now)
    .first();
  if (!d) return null;
  const missing = JSON.parse(d.missing);
  if (!missing.length || d.cancelled_at || d.status !== 'bought') return null;
  try {
    await sendText(env, '⏰ Дозаполните: ' + missing.map((f) => fieldName(f, d)).join(', ') + '\n' + deviceName(d), {
      reply_markup: { inline_keyboard: fieldButtons(d, missing) },
      ...(d.card_msg ? { reply_parameters: { message_id: d.card_msg, allow_sending_without_reply: true } } : {}),
    });
  } catch (e) {
    if (verdict(e) === 'unsure') throw e;
    await db
      .prepare("UPDATE devices SET remind_at=? WHERE id=? AND remind_at IS NULL AND missing<>'[]' AND cancelled_at IS NULL AND status='bought'")
      .bind(now + RETRY[2], d.id)
      .run();
  }
  return d.id;
}
