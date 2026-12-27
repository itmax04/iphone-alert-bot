import { open, seal } from './vision-link.js';
import { publicPhoto, publicBatch } from './vision.js';
import { utcDay } from './vision-quota.js';

// Нет D1, cron, Telegram и произвольных моделей или адресов.
export default {
  async fetch(request, env) {
    const reject = (status) => new Response(null, { status });
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1' ||
        env.VISION_PLAN !== 'workers-free' || !env.AI || !env.VISION_KEY) return reject(404);
    const size = Number(request.headers.get('content-length'));
    if (!(size > 44 && size <= 32768)) return reject(413);
    let job;
    try {
      job = await open(env.VISION_KEY, await request.text());
    } catch {
      return reject(403);
    }
    const { nonce, at, data } = job;
    if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > 15000 || utcDay(at) !== utcDay() ||
        typeof nonce !== 'string' || !data) return reject(403);
    const respond = async (result) => new Response(await seal(env.VISION_KEY, { nonce, result }),
      { headers: { 'Cache-Control': 'no-store' } });
    if (data.ping === true) return respond({ ready: true });
    const { sources, model, text } = data;
    if (!Array.isArray(sources) || sources.length < 1 || sources.length > 3 || !sources.every(publicPhoto) ||
        typeof model !== 'string' || model.length > 128 || typeof text !== 'string' || text.length > 1500) return reject(400);
    try {
      return await respond(await publicBatch(env, { sources, model, text, day: utcDay(at) }));
    } catch {
      return reject(502);
    }
  },
};
