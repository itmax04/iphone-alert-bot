// Оценки для карточки и порога рассылки. Риск оценивается отдельно.
import { eurRate, getSellTable, priceData } from './market.js';
import { getSelect, getPriceFilter, priceCap } from './settings.js';
import { DAY, names, purchaseLimit, unsafeForOffer, variantOf } from './resale.js';
import { batteryWear, olxGuide } from './olx-comparison.js';
import { FIXED_COSTS_EUR, MIN_OFFERS, sellPriceUah } from './scenarios.js';
import { FIXED_RE } from './select.js';

// Относительный резерв при отсутствии аналогов в том же состоянии.
// Это допущения для продажи как есть, не смета ремонта.
const discount = {
  display: 27,
  back: 12,
  face: 15,
  camera: 15,
  buttons: 8,
  frame: 6,
  scratches: 4,
  keyboard: 12,
  hinges: 15,
  port: 10,
  water: 40,
  other: 18,
};
const cosmetic = /царап|пот[её]рт|скол краски/i;
const structural = /вмят|деформ|погнут|трес|трещ|разбит/i;

export function adjustments({ state, textFaults = [], vision }) {
  const parts = new Set(state.faults);
  const photos = vision.photos.flatMap((p) => p.issues).filter((x) => x.certain && x.part === 'frame');
  if (
    parts.has('frame') &&
    photos.length &&
    !textFaults.includes('frame') &&
    photos.every((x) => cosmetic.test(x.note) && !structural.test(x.note))
  ) {
    parts.delete('frame');
    parts.add('scratches');
  }
  const cuts = [...parts].filter((k) => k !== 'battery').map((k) => [k, discount[k]]);
  const wear = batteryWear(state.health);
  const battery = Math.max(wear, parts.has('battery') ? 10 : 0);
  if (battery) cuts.push(['battery', battery]);
  return cuts;
}

// Выводим соотношение цен по общим вариантам одной категории, не запрашивая OLX.
const prefixes = {
  iphone: 'iPhone ',
  samsung: 'Galaxy ',
  pixel: 'Pixel ',
  ipad: 'iPad',
  macbook: 'MacBook ',
  watch: 'Apple Watch ',
};
async function regionRatio(db, item, fx, now) {
  const prefix = prefixes[item.category];
  if (!prefix || !fx) return null;
  const { results } = await db
    .prepare(
      `SELECT o.median / (m.median * ?) AS ratio FROM olx o JOIN market m USING(model,storage)
     WHERE o.model GLOB ? AND o.updated_at BETWEEN ? AND ? AND o.n>=5 AND o.error IS NULL
       AND o.median>0 AND m.median>0 AND m.count>=5 ORDER BY o.n DESC LIMIT 60`,
    )
    .bind(fx, prefix + '*', now - 4 * DAY, now)
    .all();
  const ratios = results
    .map((r) => r.ratio)
    .filter((n) => n >= 0.5 && n <= 1.8)
    .sort((a, b) => a - b);
  return ratios.length >= 3 ? ratios[Math.floor((ratios.length - 1) / 2)] : null;
}

function projected(country, base, report, cuts, fx, cap, percent) {
  const ua = country === 'UA';
  const fee = ua ? FIXED_COSTS_EUR : 0;
  const { decision, item, state } = report;
  const goal = decision.goal;
  const trip = decision.extra || 0;
  const exact = base.matched;
  // У сопоставимых аппаратов дефекты уже в цене. Если АКБ не удалось
  // сопоставить, учитываем только износ, не учтённый ключом battery.
  const matched = exact || base.alreadyMatched;
  const applied = base.adjusted
    ? []
    : cuts.filter(
        ([key]) => !matched || (key === 'battery' && !matched.healthMatch && !state.faults.includes('battery')),
      );
  let value = base.eur;
  const notes = [];
  for (const [key, pct] of applied) {
    value *= 1 - pct / 100;
    notes.push(names[key] + ' −' + pct + '%');
  }
  const anchor = base.anchor ?? exact?.p25;
  const gross = anchor && !applied.length ? Math.floor((anchor * 0.95) / (ua ? fx : 1)) : Math.floor(value * 0.95);
  const fast = anchor && !applied.length ? Math.floor((anchor * 0.9) / (ua ? fx : 1)) : Math.floor(value * 0.9);
  const net = gross - fee - trip;
  const unsafe = unsafeForOffer(report);
  const limit = purchaseLimit(net, goal, percent, cap);
  const reliable =
    exact &&
    exact.healthMatch &&
    !(ua && state.health == null) &&
    !exact.wide &&
    !unsafe &&
    !report.reasons.length &&
    !report.vision.error &&
    !report.vision.conflict &&
    !report.vision.photos.some((p) => p.issues.some((i) => !i.certain));
  return {
    country,
    source: base.source,
    n: base.n,
    fee,
    gross,
    fast,
    net,
    uah: ua && fx ? Math.floor((anchor && !applied.length ? anchor : value * fx) * 0.95) : null,
    margin: unsafe ? null : net - item.price,
    limit: unsafe || limit <= 0 ? null : limit,
    confidence: reliable ? 'средняя' : 'низкая',
    notes,
    unsafe,
  };
}

export async function forecast(env, report, now = Date.now(), live = null, context = {}) {
  const { item, markets } = report;
  const [pair, rate, sel, filter, sell] = await Promise.all([
    priceData(env, item.model, item.storage),
    'rate' in context ? context.rate : eurRate(env),
    context.sel ?? getSelect(env),
    context.filter ?? getPriceFilter(env),
    getSellTable(env),
  ]);
  // Новый курс мог прийти после запуска cron.
  const fx =
    rate?.uahPerEur > 0 && rate.fetchedAt <= Math.max(now, Date.now()) && now - rate.fetchedAt <= DAY
      ? rate.uahPerEur
      : null;
  const fallback = !pair.market && item.storage ? await priceData(env, item.model, null) : null;
  const market = pair.market || fallback?.market;
  const olx =
    live?.median > 0 && live.n > 0 && !live.partial
      ? { ...live, updated_at: live.at ?? now, variant: item.storage }
      : pair.olx;
  const owner = sellPriceUah(sell, item.model, item.storage);
  const bases = {};
  if (market?.median > 0)
    bases.DE = {
      eur: market.median,
      n: market.count,
      source: 'медиана DE' + (fallback || !variantOf(item.model, item.storage) ? ' по модели' : ''),
    };
  if (fx && olx?.median > 0 && olx.n > 0 && olx.updated_at <= now && now - olx.updated_at <= 4 * DAY) {
    bases.UA = {
      eur: olx.median / fx,
      n: olx.n,
      source: 'медиана OLX' + (!item.storage && olx.variant && olx.variant !== '*' ? ' · ' + olx.variant : ''),
    };
  } else if (fx && owner > 0) bases.UA = { eur: owner / fx, source: 'ваш ориентир /sell' };

  for (const country of ['DE', 'UA']) {
    const q = markets[country];
    const currency = country === 'UA' ? fx : 1;
    const age = (country === 'UA' ? 4 : 14) * DAY;
    if (q && currency && q.latest <= now && now - q.latest <= age) {
      bases[country] = { eur: q.p25 / currency, matched: q, source: 'нижний квартиль аналогов', n: q.n };
    }
  }
  const cuts = adjustments(report);
  const guide = olxGuide(context.uaRows, report, cuts);
  if (guide) {
    guide.used = Boolean(fx && guide.n >= MIN_OFFERS);
    if (guide.used && (!guide.strict || !bases.UA?.matched)) {
      bases.UA = {
        eur: guide.p25 / fx,
        anchor: guide.p25,
        adjusted: true,
        n: guide.n,
        source: 'OLX по версии с учётом состояния',
      };
    }
  }
  // Не переносим цену уже повреждённого устройства в другую страну с повторным вычетом.
  if (!bases.UA || !bases.DE) {
    const ratio = await regionRatio(env.DB, item, fx, now);
    const from = bases.DE ? 'DE' : 'UA';
    const to = from === 'DE' ? 'UA' : 'DE';
    if (bases[from])
      bases[to] = {
        eur: bases[from].eur * (from === 'DE' ? ratio || 1 : 1 / (ratio || 1)),
        alreadyMatched: bases[from].matched,
        adjusted: bases[from].adjusted,
        source: ratio
          ? 'по рынку ' + from + ' и соотношению цен категории'
          : 'сценарий по цене ' + from + ' без местных данных',
      };
  }
  const cap = priceCap(filter, item.model, item.feed.split('-')[0]);
  const result = {};
  for (const country of ['DE', 'UA']) {
    const base = bases[country];
    if (base) result[country] = projected(country, base, report, cuts, fx, cap, sel.resaleTarget || 0);
  }
  const limits = Object.values(result)
    .map((q) => q.limit)
    .filter((n) => n > 0);
  const limit = limits.length ? Math.max(...limits) : null;
  const text = [item.title, item.description, report.ad?.title].join(' ');
  const fixed = FIXED_RE.test(text);
  const floor = Math.ceil((item.price * (100 - sel.haggle)) / 500) * 5;
  const target = Math.floor(Math.min(limit ?? 0, item.price * 0.95, report.decision.offer) / 5) * 5;
  const wanted = Math.max(target, floor);
  const offer = !fixed && sel.haggle > 0 && wanted > 0 && wanted < item.price && wanted <= limit ? wanted : null;
  // Если цель достижима в обеих странах, сначала показываем подтверждённые аналоги.
  const offerCountry = offer
    ? Object.values(result)
        .filter((q) => q.limit >= offer)
        .sort((a, b) => Number(b.country === report.decision.country) - Number(a.country === report.decision.country) || b.net - a.net)[0].country
    : null;
  return { markets: result, olx: guide, offer, offerCountry, fixed, allowHaggle: sel.haggle > 0, limit, at: now };
}
