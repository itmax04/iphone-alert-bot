import {
  profile,
  quote,
  quotes,
  keyOf,
  names,
  variantOf,
  thresholds,
  decide,
  bid,
  goalOf,
  sample,
  writeSamples,
  DAY,
} from './resale.js';
import { inspect, coverage } from './vision.js';
import { getSelect, getPriceFilter, priceCap, getMode } from './settings.js';
import { recognize, tagsOf } from './filters.js';
import { fetchAdPage, withPage, sellerCheck, sendCard, descriptionBlocks, truncate } from './card.js';
import { priceData, eurRate, scamAndDeal } from './market.js';
import { escapeHtml as esc, sendText } from './telegram.js';

const signed = (n) => (n > 0 ? '+' : '') + n + ' €';
const flag = { UA: '🇺🇦', DE: '🇩🇪' };
const stamp = (now) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const quiet = (now) => {
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false }).format(now);
  return h < 8 || h >= 22;
};
const fresh = (rate, now) => rate?.uahPerEur > 0 && rate.fetchedAt <= now && now - rate.fetchedAt <= DAY;
export function screening(item, rec, market, olx, ctx) {
  const { now, rate, sel, sellTable } = ctx;
  if (!(item.price > 0) || tagsOf(item, rec).some((t) => t.startsWith('🧩'))) return false;
  // Допуск к проверке. Эти ориентиры никогда не попадают в расчёт прибыли.
  const ua = fresh(rate, now)
    ? Math.max(olx?.updated_at >= now - 4 * DAY ? olx.median : 0, sellTable[rec.model + '|' + (rec.variant || '*')] || 0) /
        rate.uahPerEur -
      18
    : 0;
  return Math.max(market?.median || 0, ua) >= bid(item, sel, now) + goalOf(sel);
}
export function enqueue(db, item, rec, feed, now) {
  const data = {
    ...item,
    model: rec.model,
    storage: rec.variant ?? null,
    category: rec.category,
    feed: feed.id,
    description: (item.description || '').slice(0, 1500),
  };
  return db
    .prepare('INSERT OR IGNORE INTO inspections(id,data,due,updated) VALUES(?,?,?,?)')
    .bind(item.id, JSON.stringify(data), now, now);
}

async function duplicate(db, item, ad, vision, now) {
  if (!vision.digests.length) return null;
  const hashes = JSON.stringify(vision.digests);
  const hit = await db
    .prepare(`SELECT seller,ad FROM photo_matches WHERE digest IN (SELECT value FROM json_each(?)) AND ad<>? AND seen>=? LIMIT 1`)
    .bind(hashes, item.id, now - 30 * DAY)
    .first();
  await db
    .prepare(`INSERT OR REPLACE INTO photo_matches(digest,ad,seller,seen) SELECT value,?,?,? FROM json_each(?)`)
    .bind(item.id, ad?.sellerId || null, now, hashes)
    .run();
  if (!hit) return null;
  return hit.seller && ad?.sellerId && hit.seller !== ad.sellerId
    ? 'те же фото у другого продавца'
    : 'фото уже встречалось в другом объявлении';
}

export async function analyse(env, original, ad, now, previous = null, additional = null) {
  const item = ad ? withPage(original, ad) : { ...original };
  if (!(item.price > 0)) return null;
  const [sel, filter, rate] = await Promise.all([getSelect(env), getPriceFilter(env), eurRate(env)]);
  const reasons = [];
  if (!ad || !ad.description || !ad.price) reasons.push('нет полной страницы, цены или описания');
  if (ad?.reserved) reasons.push('возможно, уже забронировано');
  const rec = recognize(ad?.title || item.title, item.description);
  if (!rec || rec.model !== item.model || (rec.variant && item.storage && rec.variant !== item.storage))
    reasons.push('модель или версия не совпадает');
  else item.storage ||= rec.variant;
  const cap = priceCap(filter, item.model, item.feed.split('-')[0]);
  const offer = bid(item, sel, now);
  if ((filter.min != null && item.price < filter.min) || (cap != null && offer > cap)) return null;
  const text = item.title + '\n' + (ad?.title || '') + '\n' + item.description;
  const state = profile(text);
  const { market } = await priceData(env, item.model, item.storage);
  const seller = ad ? sellerCheck(ad, item.price, market, now) : null;
  if (seller?.warning) reasons.push(seller.warning);
  reasons.push(...scamAndDeal(item, market).warnings);
  if (state.blocked) reasons.push('возможны блокировка или нерабочее устройство');
  const vision = await inspect(env, additional ? [additional] : ad?.photos || [], item.model, text, previous?.vision);
  reasons.push(...coverage(item.category, vision));
  const repeat = additional ? previous.repeat : await duplicate(env.DB, item, ad, vision, now);
  if (repeat) reasons.push(repeat);
  const textFaults = [...state.faults];
  for (const p of vision.photos) {
    for (const issue of p.issues) if (issue.certain && !state.faults.includes(issue.part)) state.faults.push(issue.part);
    if (p.battery != null) {
      if (state.health != null && state.health !== p.battery) reasons.push('ёмкость аккумулятора расходится');
      state.health = p.battery;
      if (p.battery < 80 && !state.faults.includes('battery')) state.faults.push('battery');
    }
    if (p.storage && item.category !== 'watch') {
      const guess = recognize(item.title, p.storage + ' GB');
      const size = item.storage?.match(/^(\d+) (GB|TB)/);
      if (size && Number(size[1]) * (size[2] === 'TB' ? 1024 : 1) !== p.storage) reasons.push('объём памяти расходится');
      if (!size && guess?.model === item.model && ['samsung', 'iphone', 'pixel'].includes(item.category))
        item.storage = guess.variant;
    }
  }
  state.key = keyOf(state.faults);
  if (state.faults.includes('other')) reasons.push('не уточнён тип дефекта');
  if (!variantOf(item.model, item.storage)) reasons.push('не определена точная версия или память');
  const markets = await quotes(env.DB, item, state, rate, now);
  const goal = goalOf(sel);
  const extra = sel.trip || 0;
  const decision = decide({ price: item.price, cap, offer, goal, markets, reasons, percent: sel.resaleTarget || 0, extra });
  const best = markets[decision.country];
  if (!best) reasons.push('нет пяти сопоставимых предложений');
  if (best?.wide) reasons.push('большой разброс цен');
  if (best && !best.healthMatch) reasons.push('мало аналогов с такой батареей');
  const updated = sample('DE', item.id, item.model, item.storage, text, item.price, item.url, now, state);
  if (updated && ad) await writeSamples(env.DB, [updated]).run();
  else if (ad) await env.DB.prepare("DELETE FROM samples WHERE country='DE' AND ad=?").bind(item.id).run();
  return {
    item,
    ad,
    vision,
    repeat,
    seller: seller?.line,
    textFaults,
    state,
    markets,
    decision,
    reasons: [...new Set(reasons)],
    at: now,
  };
}

export function marketLines(report) {
  const { item, markets, decision: d } = report;
  const lines = [];
  for (const country of ['DE', 'UA']) {
    const q = markets[country];
    if (!q) {
      lines.push(
        flag[country] +
          ' Нет оценки · для +' +
          d.goal +
          ' € нужна продажа от ' +
          thresholds(item.price + d.extra, d.goal)[country] +
          ' €',
      );
      continue;
    }
    const profit = (v) => signed(v - d.extra - item.price);
    lines.push(
      flag[country] + ' ' + (country === 'DE' ? 'Kleinanzeigen' : 'OLX') + ' · ' + q.n + ' аналогов · ' + stamp(q.latest),
      (q.wide || !q.healthMatch ? 'Низкая точность · ' : '') +
        'Продажа ≈ ' +
        (q.net + q.fee) +
        ' €' +
        (country === 'UA' ? ' (ориентир ' + Math.floor(q.p25 * 0.95) + ' ₴)' : '') +
        ' · расходы ' +
        q.fee +
        ' €',
      '7 дней ' + profit(q.fast) + ' · 14 дней <b>' + profit(q.net) + '</b> · медиана ' + profit(q.optimistic),
    );
    if (d.offer < item.price) lines.push('Если уступят до ' + d.offer + ' € → ' + signed(q.net - d.extra - d.offer));
  }
  return lines;
}

export function reportParts(report) {
  const { item, ad, vision: v, decision: d, state, reasons } = report;
  const good = d.cls === 'deal';
  const status = good
    ? d.marginEur >= 150
      ? '💎 Отличная сделка'
      : '🟢 Проходит по цене'
    : d.cls === 'low'
      ? '🔴 Ниже цели'
      : d.cls === 'haggle'
        ? '🤝 Только после торга'
        : '🟡 На проверку';
  const lines = ['📍 ' + esc(item.location) + ' · цель ' + d.goal + ' €' + (d.extra ? ' · дорога −' + d.extra + ' €' : '')];
  if (d.cls !== 'deal') lines.push('Предварительный расчёт. Условия покупки нужно проверить.');
  if (report.drop) lines.push('📉 Цена снизилась с ' + report.drop + ' € до ' + item.price + ' €');
  if (reasons.length) lines.push('⚠️ ' + esc(reasons.join(' · ').slice(0, 480)));
  if (report.textFaults.length) lines.push('🔧 По описанию: ' + esc(report.textFaults.map((f) => names[f]).join(', ')));
  lines.push(
    '📷 Проверено ' + v.photos.length + ' из ' + v.total + ' фото' + (state.health ? ' · АКБ ' + state.health + '%' : ''),
  );
  const notes = v.photos.flatMap((p) =>
    p.issues.map((i) => '№' + p.n + (i.certain ? ' · ' : ' · возможно, ') + names[i.part] + ' — ' + i.note),
  );
  const cycles = v.photos.find((p) => p.cycles != null)?.cycles;
  if (cycles != null) lines.push('Циклы на фото: ' + cycles);
  if (notes.length) lines.push(esc(truncate(notes.join('\n'), 620)));
  else if (v.photos.length) lines.push('На проверенных фото явных дефектов не отмечено.');
  lines.push('Функции, блокировки и оригинальность требуют личной проверки.', ...marketLines(report));
  if (d.limit != null)
    lines.push(
      flag[d.country] + ' Расчётный потолок покупки ' + Math.max(0, d.limit) + ' €' + (good ? ' · ' + signed(d.marginEur) : ''),
    );
  else lines.push('Прибыль неизвестна. Сравнение только в том же состоянии.');
  lines.push('Ориентиры по ценам объявлений. Торг покупателя 5%, быстро 10%. Срок не гарантирован.');
  if (report.seller) lines.push(esc(report.seller));
  if (ad?.description) lines.push(...descriptionBlocks({ de: truncate(ad.description, 380), ru: v.summary }));
  return {
    alert: '<b>' + status + '</b>',
    title: esc([item.model, item.storage, item.price + ' €' + (item.negotiable ? ' VB' : '')].filter(Boolean).join(' · ')),
    subtitle: esc(truncate(item.title, 140)),
    icon: '🔎',
    body: lines,
  };
}

export function keyboard(item) {
  const btn = (text, key) => ({ text, callback_data: key + ':' + item.id });
  return {
    inline_keyboard: [
      [{ text: '🔗 Открыть', url: item.url }, btn('✍️ Спросить продавца', 'ask')],
      [btn('🇩🇪 Аналоги', 'refs'), btn('🇺🇦 OLX', 'olx')],
      [btn('📷 Фото и замечания', 'pics'), btn('📉 Следить', 'track')],
      [
        btn('✅ Купил', 'buy'),
        btn('💬 Оценить', 'fb'),
        {
          text: '🚆 Дорога',
          url:
            'https://www.bahn.de/buchung/fahrplan/suche#sts=true&so=Rostock%20Hbf&zo=' + encodeURIComponent(item.location || ''),
        },
      ],
    ],
  };
}

export async function deliver(env, report, manual = false) {
  const { item, ad, decision: d } = report;
  const parts = reportParts(report);
  const silent = manual || d.cls !== 'deal' || quiet(Date.now());
  const res = await sendCard(env, { parts, photos: ad?.photos || [], caption: item.model, markup: keyboard(item), silent });
  return res?.result?.message_id ?? null;
}

// Очередь в D1. Атомарная аренда не позволяет двум cron одновременно отправить одну карточку.
export async function processOne(env, now = Date.now()) {
  if ((await getMode(env)) !== 'send') return;
  const db = env.DB;
  const job = await db
    .prepare(
      `UPDATE inspections SET due=?,attempts=attempts+1
    WHERE id=(SELECT id FROM inspections WHERE due IS NOT NULL AND due<=? ORDER BY due LIMIT 1)
    RETURNING *`,
    )
    .bind(now + 5 * 60000, now)
    .first();
  if (!job) return;
  const original = JSON.parse(job.data);
  const finish = (cls, track = null) =>
    db.batch([
      db.prepare('UPDATE inspections SET due=NULL,track=?,updated=? WHERE id=?').bind(track, now, job.id),
      db.prepare('UPDATE items SET class=? WHERE id=?').bind(cls, job.id),
    ]);
  if (job.attempts > 3 || now - job.updated > DAY) {
    await finish('expired');
    return;
  }
  const fetched = await fetchAdPage(original);
  if (fetched.status === 'gone') {
    await finish('gone');
    return;
  }
  if (job.track && (!fetched.ad?.price || fetched.ad.price >= job.last_price)) {
    await finish('tracked', now + 6 * 3600000);
    return;
  }
  const report = await analyse(env, original, fetched.ad || null, now);
  if (!report) {
    await finish('low');
    return;
  }
  const { item, decision: d } = report;
  const nextTrack = job.track ? now + 6 * 3600000 : null;
  let sent = null;
  if ((d.cls === 'deal' || (job.track && d.cls !== 'low')) && (await getMode(env)) === 'send') {
    if (job.track) report.drop = job.last_price;
    sent = await deliver(env, report);
  }
  const stats = 'deals';
  const writes = [
    db
      .prepare(
        'UPDATE inspections SET report=?,due=NULL,sent=COALESCE(?,sent),updated=?,last_price=?,track=?,attempts=0 WHERE id=?',
      )
      .bind(JSON.stringify(report), sent, now, item.price, nextTrack, job.id),
    db
      .prepare(
        `UPDATE items SET class=?,msg_id=COALESCE(?,msg_id),storage=?,battery=?,cur_price=?,s_offer=?,m_eur=?,m_pct=?,sent_at=? WHERE id=?`,
      )
      .bind(
        d.cls === 'haggle' ? 'negotiation' : d.cls,
        sent,
        item.storage ?? null,
        report.state.health,
        item.price,
        d.cls === 'haggle' ? d.offer : null,
        d.marginEur,
        d.marginPct,
        now,
        job.id,
      ),
  ];
  if (sent && d.cls === 'deal')
    writes.push(
      db
        .prepare(
          `INSERT INTO stats(day,city,sent,${stats}) VALUES(?,?,1,1)
    ON CONFLICT(day,city) DO UPDATE SET sent=sent+1,${stats}=${stats}+1`,
        )
        .bind(stamp(now), item.feed),
    );
  await db.batch(writes);
  return d.cls;
}

export async function queueTrack(env, now) {
  await env.DB.prepare(
    `UPDATE inspections SET due=?,updated=?,attempts=0 WHERE id=(SELECT id FROM inspections
    WHERE track IS NOT NULL AND track<=? AND due IS NULL ORDER BY track LIMIT 1)`,
  )
    .bind(now, now, now)
    .run();
}
