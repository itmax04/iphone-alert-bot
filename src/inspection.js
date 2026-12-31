import { alertTerms, alignOffer, riskLevel, riskLabel } from './alerts.js';
export { alertTerms } from './alerts.js';
import { conditionRank, reportRank, priorityLabel } from './priority.js';
import { repairReason, issuePart, originalReplacement } from './repair.js';
import { olxLines } from './olx-comparison.js';
import { forecast } from './forecast.js';
import { profile, compareMarkets, keyOf, names, variantOf, decide, bid, goalOf, sample, writeSamples, DAY } from './resale.js';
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
export function enqueue(db, item, rec, feed, now, condition, sel, warnings) {
  const discounted = bid(item, sel, now) < item.price || item.oldPrice > item.price;
  const data = {
    ...item,
    queueRank: warnings.length ? 5 : conditionRank(condition, item, discounted),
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

function classify(item, sel, cap, offer, markets, reasons) {
  const goal = goalOf(sel);
  const extra = sel.trip || 0;
  const decision = decide({ price: item.price, cap, offer, goal, markets, reasons, percent: sel.resaleTarget || 0, extra });
  const best = markets[decision.country];
  if (!best) reasons.push('нет пяти сопоставимых предложений');
  if (best?.wide) reasons.push('большой разброс цен');
  if (best && !best.healthMatch) reasons.push('мало аналогов с такой батареей');
  return decision;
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
  const offer = bid(item, sel, now, ad?.title);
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
    for (const issue of p.issues) {
      if (!issue.certain) continue;
      const part = issuePart(issue);
      if (!state.faults.includes(part)) state.faults.push(part);
    }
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
  const { markets, uaRows } = await compareMarkets(env.DB, item, state, rate, now);
  const decision = classify(item, sel, cap, offer, markets, reasons);
  const updated = sample('DE', item.id, item.model, item.storage, text, item.price, item.url, now, state);
  if (updated && ad) await writeSamples(env.DB, [updated]).run();
  else if (ad) await env.DB.prepare("DELETE FROM samples WHERE country='DE' AND ad=?").bind(item.id).run();
  const report = {
    item,
    ad,
    vision,
    repeat,
    seller: seller?.line,
    sellerWeight: seller?.weight ?? 0,
    textFaults,
    state,
    markets,
    decision,
    reasons: [...new Set(reasons)],
    at: now,
  };
  report.originalDisplay = originalReplacement(report);
  report.repair = repairReason(report, report.originalDisplay);
  report.forecast = await forecast(env, report, now, null, { rate, sel, filter, uaRows });
  alignOffer(report);
  report.conditionRank = reportRank(report);
  return report;
}

export function marketLines(report) {
  const { decision: d, forecast: f } = report;
  const lines = [];
  for (const country of ['DE', 'UA']) {
    const q = f.markets[country];
    if (!q) {
      lines.push(flag[country] + ' Нет рыночных данных по модели. Нужны аналоги.');
      continue;
    }
    lines.push(
      (country === 'UA' ? (f.olx?.used ? 'Прогноз по OLX · ' : 'Предварительно · ') : '') + flag[country] +
        ' <b>' +
        (country === 'DE' ? 'Германия' : 'Украина') +
        ' ≈ ' +
        q.gross +
        ' €</b>' +
        (q.uah ? ' · ' + q.uah + ' ₴' : '') +
        ' за 14 дней',
      'Быстро, 7 дней ≈ ' + q.fast + ' € · расходы ' + (q.fee + d.extra) + ' €',
      q.unsafe
        ? 'Только если модель верна, устройство включается и нет блокировок. До проверки не покупать.'
        : 'Прибыль <b>' + signed(q.margin) + '</b> · ' + (q.limit ? 'покупка до ' + q.limit + ' €' : 'цель недостижима'),
      esc(q.source) + (q.n ? ' · ' + q.n + ' цен' : '') + ' · точность ' + q.confidence,
    );
    if (q.notes.length) lines.push('Поправки ≈ ' + esc(q.notes.join(', ')));
    if (!q.unsafe && f.offer) lines.push('При покупке за ' + f.offer + ' € → ' + signed(q.net - f.offer));
  }
  lines.push(...olxLines(report));
  return lines;
}

export function offerNote(f) {
  const q = f.markets[f.offerCountry];
  if (!q) return '';
  const market = q.country === 'UA' ? 'Украина' : 'Германия';
  const label = q.confidence === 'низкая' ? 'Условный расчёт' : 'Расчёт';
  return label + ' · ' + market + ' · ' + signed(q.net - f.offer) + ' после расходов.';
}

export function reportParts(report) {
  const { item, ad, vision: v, decision: d, state, reasons } = report;
  const terms = alertTerms(report);
  const risk = riskLevel(report, terms);
  const haggle = terms && terms.price < item.price;
  // В городах-землях в поле объявления часто указан только район.
  const region = item.feed?.split('-')[1];
  const place = (item.location || '').trim().replace(/^\d{5}\s*/, '').replace(/\s+/g, ' ');
  const city = region === 'be' ? 'Berlin' : region === 'hh' ? 'Hamburg' : place || 'Город не указан';
  const headline = '📍 ' + esc(truncate(city, 40)) + (terms ? ' · прибыль ≈ ' + signed(terms.profit) : '');
  const status = terms
    ? riskLabel(risk) +
      (haggle ? ' · 🤝 Только после торга до ' + terms.price + ' €' : ' · По текущей цене') +
      (risk ? ' · Нужна проверка' : '')
    : d.cls === 'low' && report.forecast.offer ? '🟡 Проверить условия торга'
      : 'На проверку · ' + (d.cls === 'low' ? 'ниже цели' : 'нет подходящего расчёта');
  const lines = ['📍 ' + esc(item.location) + ' · цель ' + d.goal + ' €' + (d.extra ? ' · дорога −' + d.extra + ' €' : '')];
  if (terms) {
    const mark = terms.profit >= 150 && !risk ? '💎 ' : '';
    const q = report.forecast.markets[terms.country];
    lines.unshift(mark + flag[terms.country] + ' <b>Прогноз +' + terms.profit + ' €</b> при покупке за ' + terms.price + ' €' +
      (haggle ? ' · только если продавец согласится' : ''));
    if (q.confidence === 'низкая') lines.push('Предварительный расчёт · ' + esc(q.source) + '. Проверьте цену продажи.');
    if (risk >= 2) lines.push('Сначала проверьте устройство и продавца лично. Не вносите предоплату.');
  }
  if (report.originalDisplay) lines.push('⚠️ По словам продавца, дисплей заменён на оригинальный. Проверьте историю деталей и чек.');
  if (report.repair) lines.push('🔧 Вне рассылки. ' + esc(report.repair));
  const rank = reportRank(report);
  if (!risk && rank <= 3) lines.push(priorityLabel(rank, state.health) + 'приоритет по состоянию');
  if (report.drop) lines.push('📉 Цена снизилась с ' + report.drop + ' € до ' + item.price + ' €');
  if (reasons.length)
    lines.push(
      '⚠️ ' +
        esc(
          reasons
            .map((r) => (r === 'нет пяти сопоставимых предложений' ? 'меньше 5 аналогов в том же состоянии' : r))
            .join(' · ')
            .slice(0, 480),
        ),
    );
  if (report.textFaults.length) lines.push('🔧 По описанию: ' + esc(report.textFaults.map((f) => names[f]).join(', ')));
  lines.push(
    '📷 ИИ проверил ' +
      v.photos.length +
      ' из ' +
      v.total +
      ' фото' +
      (state.health ? ' · АКБ ' + state.health + '%' : ' · износ АКБ неизвестен'),
  );
  const notes = v.photos.flatMap((p) =>
    p.issues.map((i) => 'Фото №' + p.n + (i.certain ? ' · ИИ отметил: ' : ' · возможно, ') + names[i.part] + ' — ' + i.note),
  );
  const cycles = v.photos.find((p) => p.cycles != null)?.cycles;
  if (cycles != null) lines.push('Циклы на фото: ' + cycles);
  if (notes.length) {
    const text = notes.join('\n');
    lines.push(esc(truncate(text, 620)));
    if (text.length > 620) lines.push('Все пометки доступны по кнопке «Фото и замечания».');
  } else if (v.photos.length && !v.conflict) lines.push('На проверенных фото ИИ не отметил явных дефектов.');
  if (v.error || v.photos.length !== v.total) lines.push('Проверка ИИ неполная. Проверьте остальные снимки вручную.');
  lines.push(...marketLines(report));
  lines.push(
    'Оценка по объявлениям с торгом 5% или 10% при быстрой продаже. Поправки условные. Подозрения не вычтены. Проверьте функции и блокировки.',
  );
  if (report.forecast.offer) {
    if (d.cls === 'low') lines.push('Строгий отбор не пройден. Проверьте цену продажи и возможность скидки.');
    lines.push('🤝 Предложить ' + report.forecast.offer + ' €. ' + offerNote(report.forecast));
  }
  if (report.seller) lines.push(esc(report.seller));
  if (ad?.description) lines.push(...descriptionBlocks({ de: truncate(ad.description, 380), ru: v.summary }));
  return {
    alert: '<b>' + headline + '</b>\n<b>' + status + '</b>',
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
      [{ text: '🔗 Открыть', url: item.url }, btn('✍️ Продавцу и торг', 'ask')],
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

// Старые сообщения в Telegram ссылаются на сохранённую диагностику. Обновляем
// цены и настройки без загрузки фото, отправки и изменения записи в D1.
export async function refreshReport(env, report, live = null) {
  const { item, state } = report;
  const [sel, filter, rate] = await Promise.all([getSelect(env), getPriceFilter(env), eurRate(env)]);
  const now = Date.now();
  const { markets, uaRows } = await compareMarkets(env.DB, item, state, rate, now, live?.partial ? null : live?.samples);
  const reasons = report.reasons.filter(
    (r) => !['нет пяти сопоставимых предложений', 'большой разброс цен', 'мало аналогов с такой батареей'].includes(r),
  );
  const cap = priceCap(filter, item.model, item.feed.split('-')[0]);
  const decision = classify(item, sel, cap, bid(item, sel, now, report.ad?.title), markets, reasons);
  if (now - report.at > DAY) reasons.push('цена покупки и наличие требуют повторной проверки');
  if (['deal', 'haggle'].includes(decision.cls) && (decision.cls !== report.decision.cls || reasons.length))
    decision.cls = 'review';
  const originalDisplay = originalReplacement(report);
  const current = { ...report, markets, decision, reasons, originalDisplay, repair: repairReason(report, originalDisplay) };
  current.forecast = await forecast(env, current, now, live, { rate, sel, filter, uaRows });
  alignOffer(current);
  return current;
}

export async function deliver(env, report, manual = false) {
  const { item, ad } = report;
  const current = manual || !report.forecast ? await refreshReport(env, report) : report;
  const terms = alertTerms(current);
  if (!manual && !terms) return null;
  const parts = reportParts(current);
  const silent = manual || !terms || terms.price < item.price || riskLevel(current, terms) > 0 || quiet(Date.now());
  const res = await sendCard(env, { parts, photos: ad?.photos || [], fallback: item.image, caption: item.model, markup: keyboard(item), silent, automatic: !manual });
  return res?.result?.message_id ?? null;
}

// Очередь в D1. Атомарная аренда не позволяет двум cron одновременно отправить одну карточку.
export async function processOne(env, now = Date.now()) {
  if ((await getMode(env)) !== 'send') return;
  const db = env.DB;
  // Четыре из пяти минут начинаем с приоритетных, в пятую — с остальных.
  // Только готовые задачи по inspect_queue. Пустая группа не задерживает обработку.
  const otherFirst = Math.floor(now / 60000) % 5 === 4;
  const job = await db
    .prepare(
      `UPDATE inspections SET due=?,attempts=attempts+1
    WHERE id=(SELECT id FROM inspections WHERE due IS NOT NULL AND due<=?
      ORDER BY CASE WHEN (COALESCE(json_extract(report,'$.conditionRank'),json_extract(data,'$.queueRank'),4)>3)=?
        THEN 1 ELSE 2 END, track IS NULL,
        COALESCE(json_extract(report,'$.conditionRank'),json_extract(data,'$.queueRank'),4), due, id LIMIT 1)
    RETURNING *`,
    )
    .bind(now + 5 * 60000, now, Number(otherFirst))
    .first();
  if (!job) return;
  const original = JSON.parse(job.data);
  const finish = (cls, track = null) =>
    db.batch([
      db.prepare(`UPDATE items SET class=? WHERE id=? AND EXISTS
        (SELECT 1 FROM inspections WHERE id=? AND due=? AND attempts=?)`).bind(cls, job.id, job.id, job.due, job.attempts),
      db.prepare('UPDATE inspections SET due=NULL,track=?,updated=? WHERE id=? AND due=? AND attempts=?')
        .bind(track, now, job.id, job.due, job.attempts),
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
  // Тот же порог действует и для отслеживаемого снижения цены.
  const terms = alertTerms(report);
  const haggle = terms && terms.price < item.price;
  const notify = terms && (await getMode(env)) === 'send';
  if (notify && job.track) report.drop = job.last_price;
  // Закрываем именно свою аренду ДО Telegram. Если обработчик прерван после
  // отправки, следующий cron не должен отправить ту же карточку ещё раз.
  const claimed = await db.prepare(
    `UPDATE inspections SET report=?,due=NULL,updated=?,last_price=?,track=?,attempts=0
     WHERE id=? AND due=? AND attempts=? RETURNING id`,
  ).bind(JSON.stringify(report), now, item.price, nextTrack, job.id, job.due, job.attempts).first();
  if (!claimed) return;
  if (notify) {
    try {
      sent = await deliver(env, report);
    } catch (error) {
      // Только подтверждённый отказ разрешает вернуть задачу в очередь.
      if (error.errorCode === 429) {
        await db.prepare(
          `UPDATE inspections SET due=?,attempts=?,updated=?,last_price=?,track=?,report=?
           WHERE id=? AND due IS NULL AND updated=?`,
        ).bind(job.due, job.attempts, job.updated, job.last_price, job.track, job.report, job.id, now).run();
      }
      throw error;
    }
    if (sent) report.alert = { ...terms, risk: riskLevel(report, terms), at: now };
  }
  const stats = haggle ? 'haggles' : 'deals';
  // Диагностика остаётся в decision. В items и stats записываем условия карточки.
  const cls = report.repair ? 'repair' : !terms ? (d.cls === 'low' ? 'low' : 'review')
    : haggle ? 'negotiation' : riskLevel(report, terms) ? 'review' : 'deal';
  const writes = [
    db
      .prepare(
        `UPDATE items SET class=?,msg_id=COALESCE(?,msg_id),storage=?,battery=?,cur_price=?,s_offer=?,m_eur=?,m_pct=?,sent_at=? WHERE id=?`,
      )
      .bind(
        cls,
        sent,
        item.storage ?? null,
        report.state.health,
        item.price,
        haggle ? terms.price : null,
        terms?.profit ?? d.marginEur,
        terms ? Math.floor(1000 * terms.profit / terms.price) / 10 : d.marginPct,
        now,
        job.id,
      ),
  ];
  // В stats.sent учитываются только выгодные варианты, включая сделки после торга.
  if (sent)
    writes.push(
      db.prepare('UPDATE inspections SET report=?,sent=? WHERE id=? AND updated=? AND due IS NULL')
        .bind(JSON.stringify(report), sent, job.id, now),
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
