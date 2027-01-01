// «✅ Купил» в поисковом боте: цена, уточнения по одному, итоговая карточка и передача бухгалтеру
// (docs/ledger-step1.md). Пишет только src/ledger.js; правка, отмена и комментарии — общие с бухгалтером (ledger-chat.js).
import { answer, findDialog, QUESTIONS, saveDialog, skip, startBuy } from './ledger.js';
import {
  cardKeyboard,
  CLOSED,
  deviceName,
  euro,
  fieldName,
  ledgerCallback,
  ledgerReply,
  question,
  stored,
} from './ledger-chat.js';
import { escapeHtml as esc, sendText } from './telegram.js';

const NODATA = 'Данных об этом объявлении уже нет (карточки стираются через 30 дней) или оно ещё обрабатывается. Покупку не записал.';
const ANSWERED = 'На этот вопрос вы уже ответили.';

/** Карточку отправляет Worker бухгалтера. Сбой не важен: он подберёт покупку сам; на резерве привязки нет. */
export async function pushToLedger(env, id) {
  if (id == null || !env.LEDGER) return;
  const work = (async () => env.LEDGER.push(id))().catch((e) => console.error('ledger push failed', e));
  if (env.waitUntil) env.waitUntil(work);
  else await work;
}

const readDevice = (db, id) => db.prepare('SELECT * FROM devices WHERE id=?').bind(id).first();
const open = (env, id) => ledgerCallback(env, 'search', 'd:open:' + id);

async function askPrice(env, ref, hint = '') {
  const row = await env.DB.prepare('SELECT report FROM inspections WHERE id=?').bind(ref).first();
  const item = JSON.parse(row?.report || 'null')?.item;
  const name = item ? esc([item.model, item.storage, item.price > 0 ? item.price + ' €' : null].filter(Boolean).join(' · ')) : '';
  const sent = await sendText(env, hint + name + '\n' + question('cost'), { reply_markup: { force_reply: true } });
  await stored(env, () => saveDialog(env.DB, 'search', sent.result.message_id, 'price', ref));
}

// Уточнение с кнопками. Ответ — текстом (без «Ответить» берётся последний вопрос) или кнопкой под вопросом.
async function askQuestion(env, id, kind, hint = '') {
  const d = await readDevice(env.DB, id);
  const row = [{ text: 'Не знаю', callback_data: 'q:skip' }];
  if (kind === 'defects') row.unshift({ text: 'Дефектов нет', callback_data: 'q:none' });
  const sent = await sendText(env, hint + deviceName(d) + '\n' + question(kind, d), { reply_markup: { inline_keyboard: [row] } });
  await stored(env, () => saveDialog(env.DB, 'search', sent.result.message_id, kind, id));
}

async function summary(env, id) {
  const d = await readDevice(env.DB, id);
  const missing = JSON.parse(d.missing);
  await sendText(
    env,
    '✅ <b>Куплено</b>\n' + deviceName(d) + ' · ' + euro(d.cost) +
      (missing.length ? '\n❔ Дозаполнить: ' + missing.map((f) => fieldName(f, d)).join(', ') : ''),
    { reply_markup: { inline_keyboard: cardKeyboard(d) } },
  );
}

const proceed = (env, id, next, hint) => (next ? askQuestion(env, id, next, hint) : summary(env, id));

// Что делать после ответа на вопрос о цене или уточнение.
async function settle(env, r) {
  if (r.status === 'bought' || r.status === 'saved') {
    // Запись уже есть: передаём сразу, до сообщений в чат.
    await pushToLedger(env, r.id);
    return proceed(env, r.id, r.next, r.status === 'bought' ? '✅ Покупка записана.\n' : '');
  }
  if (r.status === 'retry')
    return r.kind === 'price' ? askPrice(env, r.ref, 'Не понял сумму.\n') : askQuestion(env, r.id, r.kind, 'Не понял ответ.\n');
  if (r.status === 'exists') {
    await sendText(env, 'Это объявление уже куплено, сумму не менял. Изменить — «✏️ Исправить».');
    return open(env, r.id);
  }
  if (r.status === 'nodata') return sendText(env, NODATA);
  return sendText(env, r.status === 'closed' ? CLOSED : ANSWERED);
}

/** «✅ Купил» под карточкой: уже купленное открывается, иначе спрашиваем цену. */
export async function buyButton(env, ref) {
  const r = await startBuy(env.DB, ref);
  if (r.status === 'exists') return open(env, r.id);
  if (r.status === 'nodata') return sendText(env, NODATA);
  return askPrice(env, ref);
}

/** «Не знаю» (skip) и «Дефектов нет» (none) под вопросом. */
export async function questionButton(env, action, messageId) {
  if (!messageId || !['skip', 'none'].includes(action)) return;
  const dialog = await findDialog(env.DB, 'search', messageId);
  if (!dialog || !QUESTIONS.includes(dialog.kind) || (action === 'none' && dialog.kind !== 'defects'))
    return sendText(env, ANSWERED);
  const r = await stored(env, () => (action === 'skip' ? skip(env.DB, dialog) : answer(env.DB, dialog, 'дефектов нет')));
  if (r) await settle(env, r);
}

/** «d:…» — исправить, отменить, комментарий, открыть. */
export async function deviceButton(env, data) {
  await pushToLedger(env, await ledgerCallback(env, 'search', data));
}

/** Текст владельца как ответ на вопрос. false — это не ответ. */
export async function purchaseReply(env, message) {
  const replied = message.reply_to_message;
  const dialog = await findDialog(env.DB, 'search', replied?.message_id);
  if (!dialog) {
    if (!replied?.from?.is_bot) return false;
    await sendText(env, 'Ответа на это сообщение не жду. Если это был вопрос, нажмите нужную кнопку ещё раз.');
    return true;
  }
  if (dialog.kind !== 'price' && !QUESTIONS.includes(dialog.kind)) {
    // Комментарий и «Исправить».
    const r = await ledgerReply(env, 'search', message);
    if (r?.status === 'saved') await pushToLedger(env, r.id);
    return true;
  }
  const r = await stored(env, () => answer(env.DB, dialog, message.text));
  if (r) await settle(env, r);
  return true;
}
