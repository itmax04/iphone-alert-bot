// Webhook бота-бухгалтера: команды, кнопки, ответы. Доставка, продажа, свободный текст и голос — шаг 2.
import { adoptCard } from './ledger.js';
import { ledgerCallback, ledgerReply, sendStock } from './ledger-chat.js';
import { syncDevice } from './ledger-sync.js';
import { claimUpdate } from './standby.js';
import { call, sendText } from './telegram.js';

const COMMANDS = [
  { command: 'stock', description: 'Купленные устройства' },
  { command: 'help', description: 'Что умеет бот' },
];
const HELP =
  '📒 <b>Бухгалтер</b>\nКарточка с фото приходит сюда после «✅ Купил» в поисковом боте. Под ней можно добавить комментарий, исправить данные или отменить покупку.\n' +
  '/stock — купленные устройства.\nДоставка, продажа и прибыль появятся позже.';

const push = (env, id) => syncDevice(env, { id }).catch((e) => console.error('ledger sync failed', e));

export async function handleLedgerUpdate(env, update) {
  const q = update.callback_query;
  if (q) {
    await call(env, 'answerCallbackQuery', { callback_query_id: q.id }, { withChat: false, timeoutMs: 6000 }).catch(() => {});
    const own = String(q.data).match(/^d:(?:note|edit|cancel):(\d{1,15})$/);
    // Те же кнопки есть у ответов /stock. Карточка — только сообщение «📦 №<id> · …».
    const isCard = own && q.message?.text?.startsWith('📦 №' + own[1] + ' ');
    const adopted = isCard && (await adoptCard(env.DB, Number(own[1]), q.message.message_id));
    const changed = await ledgerCallback(env, 'ledger', q.data);
    const id = changed ?? (adopted ? Number(own[1]) : null);
    if (id != null) await push(env, id);
    return;
  }
  const message = update.message;
  if (!message) return;
  const text = (message.text || '').trim();
  if (text.startsWith('/')) {
    const cmd = text.toLowerCase().split(/[\s@]/)[0];
    return cmd === '/stock' ? sendStock(env) : sendText(env, HELP);
  }
  if (!text) return sendText(env, 'Голос, фото и файлы пока не разбираю, это появится позже.');
  const r = await ledgerReply(env, 'ledger', message);
  if (r?.status === 'saved') return push(env, r.id);
  if (r) return;
  await sendText(
    env,
    message.reply_to_message
      ? 'Этот вопрос уже закрыт. Нажмите нужную кнопку под карточкой ещё раз.'
      : 'Свободный текст пока не разбираю: доставка и продажа появятся позже. Купленные — /stock.',
  );
}

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname === '/telegram' && request.method === 'POST') {
    if (!env.WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET)
      return new Response('forbidden', { status: 403 });
    const update = await request.json();
    const chat = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (!env.TELEGRAM_CHAT_ID || String(chat) !== String(env.TELEGRAM_CHAT_ID)) return new Response('ok');
    // Сбой D1: номер мог записаться, тогда повтор от Telegram пропадёт молча. Просим владельца повторить самому.
    // Не ушла и просьба — ошибка 500, Telegram повторит обновление.
    let claimed;
    try {
      claimed = await claimUpdate(env.DB, update.update_id, 'led:update:');
    } catch (e) {
      console.error('ledger claim failed', e);
      await sendText(env, '⚠️ База не ответила, сообщение не обработано. Повторите.');
    }
    if (!claimed) return new Response('ok');
    // Номер уже занят, повтора не будет: о сбое говорим сразу.
    const work = handleLedgerUpdate(env, update).catch(async (e) => {
      console.error('ledger update failed', e);
      await sendText(env, '⚠️ Не получилось. Проверьте карточку и повторите.').catch(() => {});
    });
    // Telegram может не дождаться ответа и закрыть соединение: начатую отправку доводим до конца.
    ctx?.waitUntil(work);
    await work;
    return new Response('ok');
  }
  if (url.pathname === '/setup' && env.RUN_KEY && url.searchParams.get('key') === env.RUN_KEY) {
    const webhook = await call(
      env,
      'setWebhook',
      { url: url.origin + '/telegram', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false },
      { withChat: false },
    );
    const commands = await call(env, 'setMyCommands', { commands: COMMANDS }, { withChat: false });
    return Response.json({ webhook: webhook.ok, commands: commands.ok });
  }
  return new Response('Not found', { status: 404 });
}
