// Тяжёлую диагностику запускаем отдельно от парсинга ленты через внутреннюю привязку Workers.
import { WorkerEntrypoint } from 'cloudflare:workers';
import app from './index.js';
import { processOne, queueTrack } from './inspection.js';
import { routedBatch } from './vision.js';
import { DAY, strict } from './resale.js';

export class Photos extends WorkerEntrypoint {
  async check(data) {
    return routedBatch(this.env, data);
  }
}
const services = (env, ctx) => ({ ...env, dispatchBatch: (data) => ctx.exports.Photos.check(data) });
export class Review extends WorkerEntrypoint {
  async run(now) {
    const env = services(this.env, this.ctx);
    if (Math.floor(now / 60000) % 5 === 0) await queueTrack(env, now);
    return processOne(env, now);
  }
}
export default {
  async scheduled(event, env, ctx) {
    await app.scheduled(event, env);
    if (!strict(env)) return;
    const now = event.scheduledTime;
    if (event.cron === '* * * * *') {
      await ctx.exports.Review.run(now);
      if (Math.floor(now / 60000) % 1440 === 185) {
        await env.DB.batch([
          env.DB.prepare('DELETE FROM samples WHERE seen<?').bind(now - 30 * DAY),
          env.DB.prepare('DELETE FROM photo_matches WHERE seen<?').bind(now - 30 * DAY),
          env.DB.prepare('DELETE FROM inspections WHERE updated<?').bind(now - 30 * DAY),
          env.DB.prepare('DELETE FROM free_usage WHERE day<?').bind(new Date(now - 30 * DAY).toISOString().slice(0, 10)),
        ]);
      }
    }
  },
  fetch(request, env, ctx) {
    return app.fetch(request, services(env, ctx));
  },
};
