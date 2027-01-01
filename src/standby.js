import { remoteDB } from './standby-db.js';
import { call } from './telegram.js';

const MINUTE = 60000;
const FAST = '* * * * *';
const SLOW = '*/2 * * * *';
const LATE_SLOW = '1-59/2 * * * *';
const primaryURL = 'https://iphone-alert-bot.lashkevych2004.workers.dev/telegram';
const standbyURL = 'https://iphone-alert-standby.photo-review-74e88554.workers.dev/telegram';
const encoder = new TextEncoder();
const context = encoder.encode('iphone-alert-standby/1');
const decode = (str) => Uint8Array.from(atob(str), c => c.charCodeAt(0));
const cipherKey = (env, use) => crypto.subtle.importKey('raw', decode(env.HA_KEY), 'AES-GCM', false, [use]);

// Разовая синхронизация администратором. В D1 только шифротекст, ключ
// устанавливается независимо в двух Worker. Никаких секретов в HTTP-ответе.
export async function syncStandby(env) {
  if (env.HA_ROLE !== 'primary' || !env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID || !env.VISION_BACKUP_2)
    throw Error('primary configuration');
  const payload = JSON.stringify([env.TELEGRAM_TOKEN, env.TELEGRAM_CHAT_ID, env.VISION_BACKUP_2]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context },
    await cipherKey(env, 'encrypt'), encoder.encode(payload));
  const value = btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
  await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('ha:config',?)").bind(value).run();
}

export const isStandby = (env) => env.HA_ROLE === 'standby';
export function database(env) {
  return isStandby(env) ? { ...env, DB: remoteDB(env) } : env;
}
export async function hydrate(env) {
  if (!isStandby(env)) return env;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='ha:config'").first();
  if (!row || !env.WEBHOOK_SECRET) throw Error('standby configuration');
  const data = decode(row.value);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData: context },
    await cipherKey(env, 'decrypt'), data.slice(12));
  const [TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, VISION_BACKUP_2] = JSON.parse(new TextDecoder().decode(plain));
  return { ...env, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, VISION_BACKUP_2 };
}

// Резерв смотрит на предыдущую минуту. Для медленной ленты его cron
// запускается по нечётным минутам. Более старые запуски уже не догоняем.
export async function claimTick(env, event) {
  const backup = isStandby(env);
  if (![FAST, backup ? LATE_SLOW : SLOW].includes(event.cron)) return null;
  const cron = event.cron === FAST ? FAST : SLOW;
  const minute = Math.floor(event.scheduledTime / MINUTE) - Number(backup);
  if (!Number.isSafeInteger(minute) || (cron === SLOW && minute % 2)) return null;
  const key = cron === FAST ? 'ha:fast' : 'ha:slow';
  const sql = backup
    ? `UPDATE settings SET value=? WHERE key=? AND CAST(value AS INTEGER)<?
       AND EXISTS(SELECT 1 FROM settings WHERE key='ha:enabled' AND value='1') RETURNING key`
    : `INSERT INTO settings(value,key) VALUES (?,?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<? RETURNING key`;
  const row = await env.DB.prepare(sql).bind(String(minute), key, minute).first();
  return row ? { cron, scheduledTime: minute * MINUTE } : null;
}

// Telegram хранит необработанные update до суток. Три календарных дня
// закрывают смену даты, включая повторы на старый и новый адрес.
// У каждого бота своя нумерация: у бухгалтера prefix = 'led:update:', иначе совпавший номер потеряет сообщение.
export async function claimUpdate(db, id, prefix = 'ha:update:') {
  if (!Number.isSafeInteger(id) || id < 0) return false;
  const suffix = ':' + id;
  return Boolean(await db.prepare(
    `INSERT OR IGNORE INTO settings(key,value)
     SELECT ?2||date('now')||?1,'1' WHERE NOT EXISTS (
       SELECT 1 FROM settings WHERE key IN (?2||date('now','-1 day')||?1, ?2||date('now','-2 days')||?1))
     RETURNING key`,
  ).bind(suffix, prefix).first());
}

export async function webhookInfo(env) {
  const answer = await call(env, 'getWebhookInfo', {}, { withChat: false, timeoutMs: 6000 });
  const url = answer.result?.url;
  if (url !== primaryURL && url !== standbyURL) throw Error('unknown webhook');
  return url === primaryURL ? 'primary' : 'standby';
}

export async function reconcileWebhook(env, scheduledTime) {
  if (await webhookInfo(env) === env.HA_ROLE) return;
  // Пока запрашивали Telegram, следующий запуск мог уже вернуться на основной.
  const current = await env.DB.prepare("SELECT value FROM settings WHERE key='ha:fast'").first();
  if (Number(current?.value) !== scheduledTime / MINUTE) return;
  await call(env, 'setWebhook', {
    url: isStandby(env) ? standbyURL : primaryURL, secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ['message', 'callback_query'], drop_pending_updates: false,
  }, { withChat: false, timeoutMs: 8000 });
}
