// Worker бота-бухгалтера. Поиск вызывает Sync через service binding LEDGER, снаружи доступны /telegram и /setup.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { handleRequest } from './ledger-bot.js';
import { remindOne, syncDevice } from './ledger-sync.js';

export class Sync extends WorkerEntrypoint {
  /** Сразу после записи покупки или правки. */
  push(id) {
    return this.#keep(syncDevice(this.env, { id }));
  }

  /** Раз в минуту: одна просроченная передача и одно напоминание. */
  tick() {
    return this.#keep(
      Promise.allSettled([syncDevice(this.env), remindOne(this.env)]).then((results) => {
        for (const r of results) if (r.status === 'rejected') console.error('ledger tick failed', r.reason);
      }),
    );
  }

  // Вызвавший Worker может закончиться раньше: начатую отправку доводим до конца.
  async #keep(work) {
    this.ctx.waitUntil(work.catch(() => {}));
    await work;
  }
}

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
};
