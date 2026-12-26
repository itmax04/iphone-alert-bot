import { inspectionDrafts } from './messages.js';
import { getMode, getSelect, saveSelect } from './settings.js';
import { sendText, escapeHtml as esc } from './telegram.js';
import { photoUrl } from './adpage.js';
import { analyse, deliver, marketLines, refreshReport } from './inspection.js';
import { DAY, names } from './resale.js';
import { mixByCondition, priorityLabel, reportRank } from './priority.js';

export const tradeCommands = [
  ['review', 'Отдельные карточки на проверку'],
  ['portfolio', 'Мои покупки, прибыль и сроки'],
  ['buy', 'Записать покупку по номеру и цене'],
  ['sold', 'Закрыть сделку по фактической цене'],
  ['trip', 'Расходы на дорогу в евро'],
  ['vision', 'Бесплатный лимит и очередь фото'],
].map(([command, description]) => ({ command, description }));
const symbols = { DE: '🇩🇪', UA: '🇺🇦' };
const stages = { bought: 'Купил', transit: 'В пути', listed: 'На продаже', sold: 'Продано' };
const buttons = (rows) => ({
  reply_markup: { inline_keyboard: rows.map((row) => row.map(([text, callback_data]) => ({ text, callback_data }))) },
});
const num = (id) => id.replace(/^ka:/, '');
const load = async (db, id) =>
  JSON.parse((await db.prepare('SELECT report FROM inspections WHERE id=?').bind(id).first())?.report || 'null');
async function portfolio(env) {
  const db = env.DB;
  const rows = (await db.prepare('SELECT * FROM trades WHERE sold IS NULL ORDER BY bought DESC LIMIT 15').all()).results;
  const hist = (
    await db
      .prepare(
        `SELECT country,count(*) n,round(sum(revenue-cost-extra),2) profit,round(avg(sold-bought)/86400000,1) days,round(avg(abs(revenue-cost-extra-forecast)),1) error FROM trades WHERE sold IS NOT NULL GROUP BY country`,
      )
      .all()
  ).results;
  const lines = [
    '📊 <b>Фактические сделки</b>',
    ...hist.map(
      (r) =>
        symbols[r.country] +
        ' ' +
        r.n +
        ' продаж · ' +
        r.profit +
        ' € · ' +
        r.days +
        ' дн.' +
        (r.error != null ? ' · средняя ошибка ' + r.error + ' €' : ''),
    ),
  ];
  const total = await db.prepare('SELECT sum(cost) total FROM trades WHERE sold IS NULL').first();
  const leaders = (
    await db
      .prepare(
        'SELECT model,city,round(sum(revenue-cost-extra),2) gain FROM trades WHERE sold IS NOT NULL GROUP BY model,city ORDER BY gain DESC LIMIT 3',
      )
      .all()
  ).results;
  lines.push(
    ...leaders.map((r) => '• ' + esc(r.model) + ' · ' + esc(r.city) + ' · ' + r.gain + ' €'),
    'В товаре ' + (total.total || 0) + ' €',
    ...rows.map((r) => num(r.id) + ' · ' + esc(r.model) + ' · ' + r.cost + ' € · ' + stages[r.stage]),
  );
  lines.push(
    'Продажа в евро: <code>/sold 123 495 UA 5</code>. Последнее число — дополнительные расходы сверх 18 € в Украине или 0 € в Германии.',
  );
  return sendText(
    env,
    lines.join('\n'),
    rows.length
      ? buttons(
          rows.map((r) => [
            [num(r.id) + ' 🚚', 'transit:' + r.id],
            ['На продаже', 'listed:' + r.id],
            ['Продано', 'sold:' + r.id],
          ]),
        )
      : {},
  );
}

export async function tradeCommand(env, cmd, text) {
  const args = text.trim().split(/\s+/).slice(1),
    db = env.DB;
  const reply = (t) => sendText(env, t);
  if (cmd === '/portfolio') return portfolio(env);
  if (cmd === '/vision') {
    const calls =
      (await db.prepare('SELECT calls FROM free_usage WHERE day=?').bind(new Date().toISOString().slice(0, 10)).first())?.calls ||
      0;
    const n = (await db.prepare('SELECT count(*) n FROM inspections WHERE due IS NOT NULL').first()).n;
    return reply(
      'Проверка фото · ' +
        (env.VISION_PLAN === 'workers-free' ? 'Workers Free' : 'отключена') +
        ' · зарезервировано ' +
        calls +
        '/216 пакетов за сутки UTC. В очереди ' +
        n +
        '. При сбое или исчерпании лимита — только на проверку.',
    );
  }
  if (cmd === '/trip') {
    const sel = await getSelect(env);
    if (args.length === 1 && /^\d{1,3}$/.test(args[0])) {
      sel.trip = +args[0];
      await saveSelect(env, sel);
    }
    return reply('На поездку при покупке вычитаю ' + (sel.trip || 0) + ' €. Изменить: <code>/trip 5</code>');
  }
  if (cmd === '/review') return digest(env, Date.now(), false);
  const id = 'ka:' + args[0],
    price = Number(args[1]?.replace(',', '.'));
  const valid = /^\d+$/.test(args[0] || '') && /^\d{1,6}([.,]\d{1,2})?$/.test(args[1] || '') && price > 0;
  if (cmd === '/buy') {
    const report = valid ? await load(db, id) : null;
    if (!report) return reply('Укажите номер из карточки и цену в евро, например <code>/buy 123 270</code>.');
    const i = report.item;
    const forecast = report.decision.marginEur == null ? null : report.decision.marginEur + i.price - price;
    await db
      .prepare("INSERT OR IGNORE INTO trades(id,model,variant,city,bought,cost,forecast,stage) VALUES(?,?,?,?,?,?,?,'bought')")
      .bind(id, i.model, i.storage ?? null, i.location || '', Date.now(), price, forecast)
      .run();
    return portfolio(env);
  }
  if (cmd === '/sold') {
    const country = args[2]?.toUpperCase();
    if (!valid || !['DE', 'UA'].includes(country) || !/^\d{1,5}([.,]\d{1,2})?$/.test(args[3] ?? '0') || args.length > 4)
      return reply('Пример <code>/sold 123 495 UA 5</code>. Цена продажи и дополнительные расходы в евро. Страна UA или DE.');
    const extra = Number((args[3] || '0').replace(',', '.')) + (country === 'UA' ? 18 : 0);
    const result = await db
      .prepare("UPDATE trades SET stage='sold',sold=?,country=?,revenue=?,extra=? WHERE id=? AND sold IS NULL RETURNING id")
      .bind(Date.now(), country, price, extra, id)
      .first();
    return result ? portfolio(env) : reply('Открытая покупка не найдена. Проверьте /portfolio.');
  }
}
export async function digest(env, until, auto = true) {
  if (auto && (await getMode(env)) !== 'send') return;
  const candidates = (
    await env.DB.prepare(
      `SELECT i.id,i.model,i.storage,COALESCE(i.cur_price,i.price) price,i.class,i.sent_at,
    json_extract(x.report,'$.state.health') health, json_extract(x.report,'$.conditionRank') rank,
    json_extract(x.report,'$.sellerWeight') sellerWeight,
    CASE WHEN json_extract(x.report,'$.conditionRank') IS NULL THEN x.report END legacy FROM items i
    JOIN inspections x ON x.id=i.id WHERE i.sent_at>=? AND i.sent_at<? AND i.class IN ('review','negotiation')
    AND x.report IS NOT NULL AND x.sent IS NULL ORDER BY i.sent_at DESC`,
    )
      .bind(until - (auto ? 3600000 : DAY), until)
      .all()
  ).results;
  for (const row of candidates) {
    if (row.rank == null) row.rank = reportRank(JSON.parse(row.legacy));
  }
  const rows = mixByCondition(candidates).slice(0, 60);
  if (!rows.length) return auto ? undefined : sendText(env, 'За сутки нет кандидатов на проверку.');
  for (let i = 0; i < rows.length; i += 15) {
    const page = rows.slice(i, i + 15);
    await sendText(
      env,
      '🟡 На проверку · ' +
        (auto ? 'за час' : 'за сутки') +
        ' · ' +
        (i + 1) +
        '–' +
        (i + page.length) +
        ' из ' +
        rows.length +
        '\n⭐ — приоритет по состоянию, прибыль проверьте в карточке. 🤝 — только после торга.',
      {
        disable_notification: true,
        ...buttons(
          page.map((r) => [
            [
              priorityLabel(r.rank, r.health) + (r.class === 'negotiation' ? '🤝 ' : '') + [r.model, r.storage, r.price + ' €'].filter(Boolean).join(' · '),
              'again:' + r.id,
            ],
          ]),
        ),
      },
    );
  }
}

export async function tradeCallback(env, kind, id) {
  const db = env.DB;
  const reply = (msg, btn = {}) => sendText(env, msg, btn);
  if (!/^ka:\d+$/.test(id)) return;
  if (kind === 'sold')
    return reply(
      'Укажите страну и фактическую цену в евро, например <code>/sold ' +
        num(id) +
        ' 495 DE</code>. Расходы на дорогу и ремонт добавьте последним числом.',
    );
  if (['transit', 'listed'].includes(kind)) {
    await db.prepare('UPDATE trades SET stage=? WHERE id=? AND sold IS NULL').bind(kind, id).run();
    return portfolio(env);
  }
  const r = await load(db, id);
  if (!r) return reply('Карточка недоступна или ещё обрабатывается.');
  if (kind === 'again') return deliver(env, r, true);
  if (kind === 'ask') {
    const current = await refreshReport(env, r);
    const f = current.forecast;
    const { ask, negotiation } = inspectionDrafts(current, f);
    const lines = ['<b>1. Уточнить состояние</b>', '<pre>' + esc(ask) + '</pre>'];
    if (negotiation) {
      lines.push(
        '<b>2. Торг' + (f.offer ? ' · ' + f.offer + ' €' : ' · уточнить цену') + '</b>',
        '<pre>' + esc(negotiation) + '</pre>',
      );
      if (!f.offer) lines.push('Нет подходящей суммы в пределах настроек торга и цели. Сначала уточните цену.');
    } else
      lines.push(
        f.fixed
          ? 'Указан Festpreis. Продавец исключил торг.'
          : !f.allowHaggle
            ? 'Торг отключён в /haggle.'
            : 'Перед торгом проверьте модель и блокировки.',
      );
    lines.push('Проверьте факты перед отправкой. Бот продавцу не пишет.');
    return reply(lines.join('\n'));
  }
  if (kind === 'buy') return reply('Укажите фактическую цену, например <code>/buy ' + num(id) + ' ' + r.item.price + '</code>');
  if (kind === 'track') {
    const row = await db
      .prepare('UPDATE inspections SET track=CASE WHEN track IS NULL THEN ? ELSE NULL END WHERE id=? RETURNING track')
      .bind(Date.now(), id)
      .first();
    return reply(
      row.track ? 'Проверяю снижение цены примерно раз в 6 часов. Нажмите повторно, чтобы отключить.' : 'Отслеживание отключено.',
    );
  }
  if (kind === 'fb')
    return reply(
      'Как оценить объявление?',
      buttons([
        [
          ['👍', 'like:' + id],
          ['Дорого', 'pricey:' + id],
          ['Битый', 'broken:' + id],
          ['Скам', 'fraud:' + id],
        ],
      ]),
    );
  if (['like', 'pricey', 'broken', 'fraud'].includes(kind)) {
    await db.prepare('INSERT OR REPLACE INTO feedback VALUES(?,?,?)').bind(id, kind, Date.now()).run();
    return reply('Оценка записана.');
  }
  if (kind === 'refs') return reply(refs((await refreshReport(env, r)).markets.DE));
  if (kind === 'pics') {
    const notes = r.vision.photos.map((p) => {
      const link = r.ad?.photos?.[p.n - 1];
      return (
        (link ? '<a href="' + esc(photoUrl(link, '$_57.JPG')) + '">Фото ' + p.n + '</a>' : 'Фото ' + p.n) +
        ' · ' +
        (p.issues.map((i) => (i.certain ? '' : 'возможно, ') + names[i.part] + ' — ' + esc(i.note)).join(', ') ||
          (p.clear ? 'замечаний нет' : 'нечётко'))
      );
    });
    await reply(
      'Ответьте на это сообщение дополнительным фото для повторной проверки. В анализ уйдёт само изображение.\n#photo' + num(id),
    );
    for (const note of notes) if (note.length > 3800) return reply('Слишком длинная подпись.');
    let chunk = [];
    for (const note of notes) {
      if (chunk.join('\n').length + note.length > 3800) {
        await reply(chunk.join('\n'));
        chunk = [];
      }
      chunk.push(note);
    }
    if (chunk.length) await reply(chunk.join('\n'));
  }
}

function refs(q) {
  if (!q) return 'Меньше пяти подходящих аналогов или данные устарели.';
  return q.links
    .map(
      ([url, price]) =>
        '<a href="' + esc(url).replace(/"/g, '&quot;') + '">' + price + (q.country === 'UA' ? ' ₴' : ' €') + '</a>',
    )
    .join(' · ');
}
export async function liveReport(env, report, data) {
  if (!report) return sendText(env, 'Нет сохранённой диагностики.');
  const refreshed = await refreshReport(env, report, data);
  return sendText(
    env,
    [
      ...(data.partial
        ? [
            data.unavailable
              ? 'OLX не ответил. Показываю сохранённые данные.'
              : 'OLX ответил частично. Использую сохранённые ориентиры.',
          ]
        : []),
      ...marketLines(refreshed),
      refs(refreshed.markets.UA),
      'Цены предложений. Фактические сделки могут отличаться.',
    ].join('\n'),
  );
}

export async function extraPhoto(env, message) {
  const db = env.DB;
  const parent = message.reply_to_message;
  const n = parent?.from?.is_bot && parent.text?.match(/#photo(\d+)$/)?.[1];
  const row = n
    ? await db
        .prepare('SELECT * FROM inspections WHERE id=?')
        .bind('ka:' + n)
        .first()
    : parent?.message_id
      ? await db.prepare('SELECT * FROM inspections WHERE sent=?').bind(parent.message_id).first()
      : null;
  if (!row?.report) return sendText(env, 'Нажмите «Фото и замечания» и ответьте на запрос одним фото.');
  const old = JSON.parse(row.report);
  const photo = message.photo.filter((p) => p.width <= 1600 && p.height <= 1600).at(-1) ?? message.photo[0];
  const report = await analyse(env, old.item, old.ad, Date.now(), old, photo);
  if (!report) return sendText(env, 'Цена больше не проходит фильтр.');
  if (report.vision.error) return sendText(env, 'Проверка не завершена. ' + esc(report.vision.error));
  const changed = await db
    .prepare('UPDATE inspections SET report=?,updated=? WHERE id=? AND updated=? RETURNING id')
    .bind(JSON.stringify(report), Date.now(), row.id, row.updated)
    .first();
  if (!changed) return sendText(env, 'Карточка изменилась, повторите отправку по одному фото.');
  await deliver(env, report, true);
}
