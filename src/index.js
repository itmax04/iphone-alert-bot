import { claimUpdate } from './standby.js';
import { strict } from './resale.js';
// Alert Bot: следит за новыми объявлениями на Kleinanzeigen (iPhone 11+, iPad, MacBook, Apple Watch, Samsung, Pixel)
// в пяти регионах — Берлин, Гамбург, вся Mecklenburg-Vorpommern, Schleswig-Holstein, Brandenburg — и присылает их в Telegram.
//
// Один запуск — одна страница одной ленты (лимит бесплатного тарифа: 10 мс CPU на запуск). Два расписания:
//  • каждую минуту: 5 лент телефонов по циклу из 7 слотов (Берлин и Гамбург ≈ раз в 3,5 мин, остальные раз в 7 мин);
//  • каждые 2 минуты: 15 остальных лент (планшеты, MacBook, Apple Watch), каждая раз в 30 минут.
// Ленты, расписание и разбор новых объявлений — src/feeds.js. Данные — в D1.

import { fetchFeed, feedUrl, parseArticle } from './kleinanzeigen.js';
import { recognize } from './filters.js';
import { describeSellTable } from './settings.js';
import { eurRate, getSellTable, recomputeMarket } from './market.js';
import { handleUpdate, splitText, COMMANDS } from './commands.js';
import { sendDailySummary } from './daystats.js';
import { FEEDS, CRON_FAST, feedFor, runFeed } from './feeds.js';
import { isRecheckSlot, recheckOne, staleReport, expireQueue } from './stale.js';
import { isOlxSlot, sweepOne } from './olxsweep.js';
import { sendText, call, escapeHtml } from './telegram.js';
import { handleMcp, notFound } from './mcp.js';

const KEEP_DAYS = 30;
const DAILY_REPORT_HOUR = 21;
const NIGHT_HOUR = 3; // пересчёт медиан и чистка (Europe/Berlin)
const DAY = 24 * 3600 * 1000;

function berlinParts(date = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t) => f.find((p) => p.type === t).value;
  return { hour: parseInt(get('hour'), 10), minute: parseInt(get('minute'), 10) };
}

async function sellReminder(env) {
  const [table, rate] = await Promise.all([getSellTable(env), eurRate(env)]);
  const parts = splitText(
    `🗓 <b>Понедельник: проверьте цены продажи на OLX</b>\nБот считает по этой таблице там, где нет свежих данных ночного обхода OLX. Курс НБУ сегодня: ${rate?.uahPerEur ?? '?'} ₴ за €.\n\n` +
      `${escapeHtml(describeSellTable(table, rate))}\n\nИзменить: <code>/sell 15 Pro 256 32000</code>`,
  );
  for (const part of parts) await sendText(env, part, { disable_notification: true });
}

export default {
  async scheduled(event, env) {
    const date = new Date(event.scheduledTime);
    // Ночью каждый второй запуск вместо ленты: 01:00–06:00 — перепроверка давно висящего объявления (src/stale.js),
    // 00:00–01:00 и 06:00–07:00 — один ключ обхода OLX (src/olxsweep.js).
    const slow = event.cron !== CRON_FAST;
    if (isRecheckSlot(slow, date)) await recheckOne(env).catch((e) => console.error('recheck failed', e));
    else if (isOlxSlot(slow, date)) await sweepOne(env).catch((e) => console.error('olx sweep failed', e));
    else await runFeed(env, feedFor(event.cron, date)).catch((e) => console.error('run failed', e));
    if (event.cron !== CRON_FAST) return; // отчёты и чистка — только в основном расписании

    const { hour, minute } = berlinParts(date);
    if (hour === DAILY_REPORT_HOUR && minute === 0) {
      await sendDailySummary(env).catch((e) => console.error('report failed', e));
      if(!strict(env))await staleReport(env).catch((e) => console.error('stale report failed', e));
    }
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', weekday: 'short' }).format(date);
    if (!strict(env) && weekday === 'Mon' && hour === 10 && minute === 0) await sellReminder(env).catch((e) => console.error('reminder failed', e));
    // Раз в сутки ночью (Берлин): пересчёт медиан рынка, затем чистка старых записей.
    if (hour === NIGHT_HOUR && minute === 20) await recomputeMarket(env).catch((e) => console.error('market failed', e));
    if (hour === NIGHT_HOUR && minute === 30) {
      const cutoff = Date.now() - KEEP_DAYS * DAY;
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE sent_at < ?').bind(cutoff),
        env.DB.prepare('DELETE FROM prices WHERE seen_at < ?').bind(cutoff),
        expireQueue(env),
      ]);
    }
  },

  // /telegram — команды и кнопки (секрет в заголовке знает только Telegram).
  // /mcp/<MCP_SECRET> — MCP для Claude (src/mcp.js).
  // /setup?key=<RUN_KEY> — подключить webhook и меню. /run?key=<RUN_KEY>&feed=<id ленты>|report|stale|recheck|market|olx — ручной запуск.
  async fetch(request, env) {
    const url = new URL(request.url);
    // Клиенты MCP ищут здесь настройки OAuth; входа нет, а ответ 200 мог бы сбить их с толку.
    if (url.pathname.startsWith('/.well-known/')) return notFound();
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) return handleMcp(request, env);
    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (!env.WEBHOOK_SECRET || request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json();
      if (env.HA_ROLE) {
        const chat = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
        if (String(chat) !== String(env.TELEGRAM_CHAT_ID)) return new Response('ok');
        // Ошибку D1 до захвата возвращаем Telegram для последующего повтора.
        if (!(await claimUpdate(env.DB, update.update_id))) return new Response('ok');
      }
      try {
        await handleUpdate(env, update);
      } catch (e) {
        console.error('telegram update failed', e);
      }
      return new Response('ok');
    }
    const authorized = env.RUN_KEY && url.searchParams.get('key') === env.RUN_KEY;
    if (!authorized) return new Response('Alert Bot');
    if(url.pathname==='/menu' && request.method==='POST'){
      const menu=await call(env,'setMyCommands',{commands:COMMANDS.filter(c=>!strict(env)||!['defect','sell','found'].includes(c.command))},{withChat:false});
      return Response.json({commands:menu.ok});
    }
    if (url.pathname === '/setup') {
      const webhook = await call(
        env,
        'setWebhook',
        { url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false },
        { withChat: false },
      );
      const commands = await call(env, 'setMyCommands', { commands: COMMANDS.filter(c=>!strict(env)||!['defect','sell','found'].includes(c.command)) }, { withChat: false });
      return Response.json({ webhook: webhook.ok, commands: commands.ok });
    }
    if (url.pathname === '/run') {
      const id = url.searchParams.get('feed');
      if (id === 'report') {
        await sendDailySummary(env);
        return Response.json({ report: 'sent' });
      }
      if(id==='stale' && strict(env))return Response.json({disabled:true});
      if (id === 'stale') return Response.json(await staleReport(env)); // отчёт «давно висят» сейчас
      if (id === 'recheck') return Response.json((await recheckOne(env)) ?? { queue: 'empty' }); // перепроверить одно объявление сейчас
      if (id === 'olx') return Response.json((await sweepOne(env)) ?? { queue: 'empty' }); // один ключ обхода OLX сейчас
      if (id === 'market') return Response.json(await recomputeMarket(env).then(() => ({ market: 'recomputed' })));
      const feed = FEEDS.find((f) => f.id === id);
      if (!feed) return Response.json({ error: 'unknown feed', feeds: FEEDS.map((f) => f.id) }, { status: 400 });
      // debug=1: только показать разобранные объявления, без записи в базу и без Telegram.
      if (url.searchParams.get('debug')) {
        const parsed = (await fetchFeed(feed)).map(parseArticle);
        return Response.json(
          parsed
            .slice(0, 6)
            .map((i) => {
              const rec = recognize(i.title, i.description);
              return { id: i.id, price: i.price, vb: i.negotiable, location: i.location, title: i.title.slice(0, 60), model: rec?.model ?? null, variant: rec?.variant ?? null, img: Boolean(i.image) };
            })
            .concat([{ total: parsed.length, url: feedUrl(feed) }]),
        );
      }
      return Response.json(await runFeed(env, feed));
    }
    return new Response('Alert Bot');
  },
};
