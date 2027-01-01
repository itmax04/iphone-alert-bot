// Диалоги о покупке в Telegram: кнопки под карточкой, вопросы, ответы (docs/ledger-step1.md).
// Общие для двух ботов: bot — 'search' или 'ledger', env.TELEGRAM_TOKEN — токен этого бота.
// Записывает только src/ledger.js. Функции возвращают id изменённой покупки: вызывающий передаёт её бухгалтеру.
import { answer, cancelDevice, findDialog, resendCard, saveDialog } from './ledger.js';
import { escapeHtml as esc, sendText } from './telegram.js';

export const FIELDS = { cost: 'цена', variant: 'память', battery: 'АКБ', defects: 'дефекты', color: 'цвет' };
export const fieldName = (field, d) => (field === 'variant' && d.category === 'watch' ? 'версия' : FIELDS[field]);

const button = (text, callback_data) => ({ text, callback_data });
const markup = (rows) => ({ reply_markup: { inline_keyboard: rows } });

/** Обрезка по длине Telegram (UTF-16). Половина эмодзи в тексте — отказ на всё сообщение. */
export function clip(text, limit) {
  const t = String(text ?? '').trim();
  return (t.length <= limit ? t : t.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…').toWellFormed();
}

/** Центы → «400 €», «400,50 €». */
export const euro = (cents) =>
  Math.floor(cents / 100) + (cents % 100 ? ',' + String(cents % 100).padStart(2, '0') : '') + ' €';

export const deviceName = (d) => '№' + d.id + ' · ' + esc(clip([d.model, d.variant].filter(Boolean).join(' · '), 80));

export const isOpen = (d) => d.status === 'bought' && !d.cancelled_at;

/** Кнопки карточки: после продажи остаётся комментарий, у отменённой кнопок нет. */
export function cardKeyboard(d) {
  if (d.cancelled_at) return [];
  const note = [button('💬 Комментарий', 'd:note:' + d.id)];
  return isOpen(d) ? [note, [button('✏️ Исправить', 'd:edit:' + d.id), button('❌ Отменить', 'd:cancel:' + d.id)]] : [note];
}

/** По кнопке на поле, по две в ряд. */
export function fieldButtons(d, fields) {
  const rows = [];
  fields.forEach((f, i) => {
    if (i % 2 === 0) rows.push([]);
    const name = fieldName(f, d);
    rows.at(-1).push(button(name[0].toUpperCase() + name.slice(1), 'd:set:' + d.id + ':' + f));
  });
  return rows;
}

function fieldValue(field, d) {
  if (field === 'cost') return euro(d.cost);
  if (field === 'battery') return d.battery == null ? 'не указан' : d.battery + '%';
  if (field === 'defects') return d.defects_owner === '' ? 'нет' : esc(clip(d.defects_owner ?? 'не указаны', 300));
  return esc(d[field] ?? 'не указано');
}

export function question(kind, d) {
  const field = kind.replace(/^edit:/, '');
  if (field === 'note') return 'Напишите комментарий.';
  if (field === 'cost') return 'За сколько купили? Например, 300 или 300,50.';
  if (field === 'battery') return 'Сколько процентов у аккумулятора? Число от 1 до 100.';
  if (field === 'defects') return 'Какие дефекты? Опишите словами или напишите «нет».';
  if (field === 'color') return 'Какой цвет? Чтобы убрать, напишите «нет».';
  if (d.category === 'watch') return 'Какая версия? GPS или LTE, для стали и титана — «LTE сталь», «LTE титан».';
  return d.category === 'ipad' ? 'Сколько памяти? Например, 256 или 256 LTE.' : 'Сколько памяти? Например, 256 или 1 ТБ.';
}

// Вопрос с force_reply: ответ привязан к нему через dialogs.prompt.
async function ask(env, bot, kind, d, hint = '') {
  const sent = await sendText(env, hint + deviceName(d) + '\n' + question(kind, d), { reply_markup: { force_reply: true } });
  await saveDialog(env.DB, bot, sent.result.message_id, kind, d.id);
}

const readDevice = (db, id) => db.prepare('SELECT * FROM devices WHERE id=?').bind(id).first();
export const CLOSED = 'Покупка уже отменена или продана, изменить её нельзя.';
// Номер обновления уже занят, Telegram его не повторит: о сбое записи говорим сразу.
const FAILED = '⚠️ База не ответила, запись не подтверждена. Проверьте карточку и повторите.';

export async function stored(env, write) {
  try {
    return await write();
  } catch (e) {
    console.error('ledger write failed', e);
    await sendText(env, FAILED);
    return null;
  }
}

/** Кнопка «d:<действие>:<id>[:<поле>]». Возвращает id, если покупка изменилась. */
export async function ledgerCallback(env, bot, data) {
  const [, action, rawId, field] = String(data).match(/^d:([a-z]+):(\d{1,15})(?::([a-z]+))?$/) || [];
  if (!action) return null;
  const id = Number(rawId);
  const d = await readDevice(env.DB, id);
  const say = async (text, rows, extra = {}) => {
    await sendText(env, text, { ...(rows ? markup(rows) : {}), ...extra });
    return null;
  };
  if (!d) return say('Такой покупки нет.');
  const name = deviceName(d);
  if (action === 'note') {
    await ask(env, bot, 'note', d);
    return null;
  }
  if (action === 'open') {
    if (d.card_msg && bot === 'ledger')
      return say(name + ' · ' + euro(d.cost), cardKeyboard(d), {
        reply_parameters: { message_id: d.card_msg, allow_sending_without_reply: true },
      });
    if (d.card_state === 'unknown')
      return say(name + '\nTelegram не подтвердил карточку. Если её нет в чате бухгалтера, пришлю ещё раз.', [
        [button('Прислать ещё раз', 'd:again:' + id)],
      ]);
    return say(name + ' · ' + euro(d.cost) + (d.card_msg ? '' : '\nКарточка ещё отправляется бухгалтеру.'), cardKeyboard(d));
  }
  if (action === 'again') {
    const again = await stored(env, () => resendCard(env.DB, id));
    if (again === null) return null;
    await say(again ? 'Отправляю карточку ещё раз.' : 'Карточка уже дошла или сейчас отправляется.');
    return again ? id : null;
  }
  if (!isOpen(d)) return say(CLOSED);
  if (action === 'edit') return say(name + '\nЧто исправить?', fieldButtons(d, Object.keys(FIELDS)));
  if (action === 'set' && Object.hasOwn(FIELDS, field ?? '')) {
    await ask(env, bot, 'edit:' + field, d);
    return null;
  }
  if (action === 'cancel')
    return say('Отменить покупку?\n' + name + ' · ' + euro(d.cost) + '\nЗапись останется в истории, объявление можно будет купить снова.', [
      [button('Да, отменить', 'd:drop:' + id), button('Нет', 'd:keep:' + id)],
    ]);
  if (action === 'keep') return say('Покупка остаётся.\n' + name);
  if (action === 'drop') {
    const r = await stored(env, () => cancelDevice(env.DB, bot, id));
    if (!r) return null;
    await say(r.status === 'cancelled' ? '❌ Покупка отменена.\n' + name : CLOSED).catch((e) => console.error('ledger reply failed', e));
    return r.status === 'cancelled' ? id : null;
  }
  return null;
}

/**
 * Текст владельца как ответ на вопрос. null — такого вопроса нет, иначе результат answer()
 * (status 'failed' — сбой D1, владельцу уже сказано). Покупку передаёт вызывающий при status 'saved' и 'bought'.
 */
export async function ledgerReply(env, bot, message) {
  const db = env.DB;
  const dialog = await findDialog(db, bot, message.reply_to_message?.message_id);
  if (!dialog) return null;
  const r = await stored(env, () => answer(db, dialog, message.text));
  if (!r) return { status: 'failed' };
  // Запись уже есть: сбой Telegram или чтения не должен помешать передаче.
  try {
    // Ответы о цене новой покупки оформляет поисковый бот: у них своё продолжение.
    if (dialog.kind === 'price') return r;
    const d = await readDevice(db, r.id);
    if (r.status === 'saved') {
      const field = dialog.kind.replace(/^edit:/, '');
      await sendText(env, '✅ ' + deviceName(d) + '\n' + (field === 'note' ? 'Комментарий записан.' : esc(fieldName(field, d)) + ': ' + fieldValue(field, d)));
    } else if (r.status === 'retry') await ask(env, bot, r.kind, d, 'Не понял ответ.\n');
    else if (r.status === 'closed') await sendText(env, CLOSED);
    else if (r.status === 'done') await sendText(env, 'На этот вопрос вы уже ответили.');
  } catch (e) {
    console.error('ledger reply failed', e);
  }
  return r;
}

/** «Купленные»: последние 30 с кнопками, число и сумма — по всем. */
export async function sendStock(env) {
  const [total, rows] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) n, sum(cost) cost FROM devices WHERE status='bought' AND cancelled_at IS NULL"),
    env.DB.prepare("SELECT * FROM devices WHERE status='bought' AND cancelled_at IS NULL ORDER BY id DESC LIMIT 30"),
  ]);
  const { n, cost } = total.results[0];
  if (!n) return sendText(env, 'Купленных устройств пока нет.');
  return sendText(
    env,
    '📦 <b>Купленные: ' + n + ' · ' + euro(cost) + '</b>' + (n > 30 ? '\nПоказаны последние 30.' : ''),
    markup(rows.results.map((d) => [button(clip('№' + d.id + ' · ' + [d.model, d.variant].filter(Boolean).join(' ') + ' · ' + euro(d.cost), 60), 'd:open:' + d.id)])),
  );
}
