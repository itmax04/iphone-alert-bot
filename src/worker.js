// Тяжёлую диагностику запускаем отдельно от парсинга ленты через внутреннюю привязку Workers.
import { WorkerEntrypoint } from 'cloudflare:workers';
import app from './index.js';
import { claimTick, database, hydrate, isStandby, reconcileWebhook, syncStandby, webhookInfo } from './standby.js';
import { processOne } from './inspection.js';
import { checkFavorite, expireInspections } from './favorites.js';
import { routedBatch } from './vision.js';
import { DAY, strict } from './resale.js';

export class Photos extends WorkerEntrypoint {
  async check(data) {
    return routedBatch(await hydrate(database(this.env)), data);
  }
}
const services = (env, ctx) => ({
  ...env,
  dispatchBatch: (data) => ctx.exports.Photos.check(data),
  waitUntil: (work) => ctx.waitUntil(work),
});
export class Review extends WorkerEntrypoint {
  async run(now) {
    const env = services(await hydrate(database(this.env)), this.ctx);
    // Каждая пятая минута — избранное; в strict оно идёт вместо карточки: на запуск всё равно одна страница объявления.
    if (Math.floor(now / 60000) % 5 === 0 && (await checkFavorite(env, now))) return;
    if (strict(env)) return processOne(env, now);
  }
}
export default {
  async scheduled(raw, bindings, ctx) {
    const base = database(bindings);
    const event = await claimTick(base, raw);
    if (!event) return;
    const env = await hydrate(base);
    if (event.cron === '* * * * *') {
      ctx.waitUntil(reconcileWebhook(env, event.scheduledTime).catch(() => console.error('webhook check failed')));
      // Своего cron у бухгалтера нет. На резерве привязки нет: карточку отправит основной.
      if (env.LEDGER) ctx.waitUntil(env.LEDGER.tick().catch((e) => console.error('ledger tick failed', e)));
    }
    await app.scheduled(event, env);
    const now = event.scheduledTime;
    if (event.cron === '* * * * *') {
      // Отдельный запуск: очередь карточек (strict) каждую минуту, избранное — каждую пятую.
      if (strict(env) || Math.floor(now / 60000) % 5 === 0) await ctx.exports.Review.run(now);
      if (Math.floor(now / 60000) % 1440 === 185) {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM settings WHERE key>='ha:update:' AND key<'ha:update:'||date('now','-2 days')"),
          env.DB.prepare("DELETE FROM settings WHERE key>='led:update:' AND key<'led:update:'||date('now','-2 days')"),
          env.DB.prepare('DELETE FROM dialogs WHERE at<?').bind(now - 7 * DAY),
          env.DB.prepare('DELETE FROM samples WHERE seen<?').bind(now - 30 * DAY),
          env.DB.prepare('DELETE FROM photo_matches WHERE seen<?').bind(now - 30 * DAY),
          expireInspections(env.DB, now - 30 * DAY),
          env.DB.prepare('DELETE FROM free_usage WHERE day<?').bind(new Date(now - 30 * DAY).toISOString().slice(0, 10)),
        ]);
      }
    }
  },
  async fetch(request, bindings, ctx) {
    const env = database(bindings);
    const path = new URL(request.url).pathname;
    if (path === '/ha' && request.method === 'POST' && env.HA_CHECK &&
        request.headers.get('X-Standby-Check') === env.HA_CHECK) {
      try {
        if (!isStandby(env)) await syncStandby(env);
        const ready = await hydrate(env);
        const webhook = await webhookInfo(ready);
        const rows = await env.DB.prepare("SELECT key,value FROM settings WHERE key IN ('ha:fast','ha:slow','ha:enabled')").all();
        return Response.json({ role: env.HA_ROLE, webhook, slots: rows.results }, { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (isStandby(env)) {
      if (path !== '/telegram' || request.method !== 'POST' || !env.WEBHOOK_SECRET ||
          request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET)
        return new Response(null, { status: 404 });
    }
    return app.fetch(request, services(await hydrate(env), ctx));
  },
};
