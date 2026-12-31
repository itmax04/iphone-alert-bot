// Строгий расчёт по сопоставимым предложениям. Оба рынка независимы.
import { defectsOf, lockWarning, isHealthFigure } from './defects.js';
import { batteryOf, tagsOf } from './filters.js';
import { FIXED_RE, haggleOf } from './select.js';
import { MIN_OFFERS, FIXED_COSTS_EUR } from './scenarios.js';

export const DAY = 86400000;
export const strict = (env) => env.RESALE === 'strict';
export const goalOf = (sel) => Math.max(100, sel.minprofit || 0);
export const thresholds = (price, goal) => ({ DE: price + goal, UA: price + goal + FIXED_COSTS_EUR });
export const names = {
  back: 'заднее стекло',
  display: 'дисплей',
  face: 'биометрия',
  battery: 'аккумулятор',
  camera: 'камера',
  buttons: 'кнопки',
  frame: 'корпус',
  scratches: 'царапины',
  keyboard: 'клавиатура',
  hinges: 'шарнир',
  port: 'разъём',
  water: 'следы влаги',
  other: 'неуточнённый дефект',
};
export const unsafeForOffer = ({ state, reasons }) =>
  state.blocked || reasons.some((r) => /модель или версия не совпадает|объём памяти расходится/.test(r));
export const keyOf = (faults) => [...new Set(faults)].sort().join('+') || 'ok';
export const variantOf = (model, variant) => variant || (/^Apple Watch Ultra/.test(model) ? '*' : null);
const uaDamage = '(?:тріщин|трещин|подряпин|царапин|скол|дефект|пошкоджен|поврежден)\\p{L}*';
const uaNoDamage = new RegExp(
  '(?<!\\p{L})(?:без|немає|нет|не)\\s+' + uaDamage + '(?:\\s+(?:та|і|и|або|или)\\s+' + uaDamage + ')*',
  'gu',
);
const deDamage = '(?:(?:sichtbare|tiefe|starke)\\w*\\s+)?(?:kratzer|delle|macke|wasserschaden|beschädigung)\\w*';
const deNoDamage = new RegExp('(?:kein\\w*|ohne)\\s+' + deDamage + '(?:\\s+(?:oder|und)\\s+' + deDamage + ')*', 'g');
const uaHealth = /(?:акб|акк?умулятор|батаре[яїи]|ємність|емкость|здоров[’'ь])[^\d]{0,15}(\d{2,3})\s*%/;
const charge = /заряд(?:у|ж\p{L}*|к\p{L}*)?(?!\p{L})[^%.,;\n]{0,26}?\d{1,3}\s*%/gu;
export function profile(text, health = null) {
  const t = String(text || '')
    .toLowerCase()
    .slice(0, 6000);
  const capacityText = t.replace(charge, ' ');
  const figure =
    health ??
    (isHealthFigure(capacityText) ? (batteryOf(capacityText) ?? Number(capacityText.match(uaHealth)?.[1])) : null);
  const battery = figure >= 40 && figure <= 100 ? figure : null;
  const allFaults = new Set();
  if (battery && battery < 80) allFaults.add('battery');
  const clean = t
    .replace(/(?<!\p{L})не\s+(?:розбит|разбит|заблок)\p{L}*/gu, ' ')
    .replace(uaNoDamage, ' ')
    .replace(deNoDamage, ' ');
  for (const part of clean.split(/[.,;!\n]/)) {
    const faults = new Set(defectsOf(part));
    if (faults.delete('face')) {
      const camera = /kamera|camera/.test(part),
        buttons = /taste|button|knopf/.test(part);
      if (camera) faults.add('camera');
      if (buttons) faults.add('buttons');
      if (/face|touch|finger/.test(part) || (!buttons && !camera)) faults.add('face');
    }
    if (
      /пошкодж|поврежд|тріщин|трещин|разбит|розбит|зламан|сломан|не працю|не работа|скол|дефект|смужк|полос[ыа]|не вмика|не включа/.test(
        part,
      )
    ) {
      const before = faults.size;
      if (/задн|кришк|крышк|ззаду|сзади/.test(part)) faults.add('back');
      if (/екран|экран|диспл|матриц/.test(part)) faults.add('display');
      if (/камер/.test(part)) faults.add('camera');
      if (/face|touch|фейс/.test(part)) faults.add('face');
      if (/кноп/.test(part)) faults.add('buttons');
      if (/корпус|рамк/.test(part)) faults.add('frame');
      if (/клавіат|клавиат/.test(part)) faults.add('keyboard');
      if (before === faults.size && !faults.size) faults.add('other');
    }
    if (/delle|macke|вмятин|вм'ятин|verbogen/.test(part)) faults.add('frame');
    if (/kratzer|подряпин|царапин/.test(part)) faults.add('scratches');
    if (/wasserschaden|залит|утоплен/.test(part)) faults.add('water');
    if (
      /kaputt|defekt|gebrochen|beschädigt|funktioniert nicht/.test(part) &&
      !/nicht defekt|kein\w* (?:defekt|schaden)/.test(part)
    ) {
      if (/tastatur/.test(part)) faults.add('keyboard');
      if (/scharnier/.test(part)) faults.add('hinges');
      if (/ladebuchse|anschluss/.test(part)) faults.add('port');
    }
    if (!faults.size && tagsOf({ title: '', description: part }, {}).some((x) => x.startsWith('🔧')))
      faults.add('other');
    for (const f of faults) allFaults.add(f);
  }
  const faults = allFaults;
  const blocked = Boolean(
    lockWarning(t) ||
      /bypass|на запчаст|на розбір|на разбор|не включа|не вмика|заблок|frp lock|icloud[- ]?lock|айклауд|no power|geht nicht an|ersatzteilspender/.test(
        clean,
      ),
  );
  return { key: keyOf(faults), faults: [...faults], health: battery, blocked };
}

export function sample(country, ad, model, variant, text, price, url, now, condition = profile(text)) {
  const v = variantOf(model, variant);
  if (!v || !ad || !price || price < 1 || !url || condition.blocked || condition.faults.includes('other')) return null;
  if (country === 'DE' && !/^https:\/\/www\.kleinanzeigen\.de\/s-anzeige\//.test(url)) return null;
  return [country, String(ad), model, v, condition.key, condition.health, price, url, now];
}

// Один запрос D1 для ленты или целой страницы OLX. Повторные показы не увеличивают выборку.
export function writeSamples(db, rows) {
  return db
    .prepare(
      `INSERT INTO samples(country,ad,model,variant,faults,health,price,url,first_at,seen,initial)
    SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,value->>7,value->>8,value->>8,value->>6
    FROM json_each(?) WHERE 1
    ON CONFLICT(country,ad) DO UPDATE SET faults=excluded.faults,health=excluded.health,price=excluded.price,
    model=excluded.model,variant=excluded.variant,url=excluded.url,seen=excluded.seen`,
    )
    .bind(JSON.stringify(rows));
}

const quantile = (arr, q) => arr[Math.floor((arr.length - 1) * q)];
// Близкие АКБ имеют приоритет только при достаточном числе цен после очистки.
export function comparablePrices(rows, health) {
  const clean = (group) => {
    const sorted = [...group].sort((a, b) => a.price - b.price);
    if (!sorted.length) return [];
    const median = quantile(sorted, 0.5).price;
    return sorted.filter((r) => r.price >= median * 0.5 && r.price <= median * 1.8);
  };
  if (health != null) {
    const near = clean(rows.filter((r) => r.health != null && Math.abs(health - r.health) <= 5));
    if (near.length >= MIN_OFFERS) return { clean: near, same: true };
  }
  return { clean: clean(rows), same: health == null };
}
export function quote(rows, country, rate, health, now = Date.now()) {
  const ua = country === 'UA';
  if (ua && (!(rate?.uahPerEur > 0) || !(rate.fetchedAt <= now && now - rate.fetchedAt <= DAY))) return null;
  const recent = rows.filter((r) => r.seen <= now && now - r.seen <= (ua ? 4 : 14) * DAY && r.price > 0);
  const { clean, same } = comparablePrices(recent, health);
  if (clean.length < MIN_OFFERS) return null;
  const prices = clean.map((r) => r.price);
  const p25 = quantile(prices, 0.25);
  const fx = ua ? rate.uahPerEur : 1,
    fee = ua ? FIXED_COSTS_EUR : 0;
  // Скидка покупателю 5%, быстрая продажа −10%. Цены предложений, срок не гарантируется.
  const net = (discount) => Math.floor((p25 * discount) / fx) - fee;
  return {
    country,
    n: clean.length,
    net: net(0.95),
    fast: net(0.9),
    optimistic: Math.floor(quantile(prices, 0.5) / fx) - fee,
    p25,
    fee,
    healthMatch: same,
    wide: quantile(prices, 0.75) > 1.4 * p25,
    latest: Math.max(...clean.map((r) => r.seen)),
    links: clean.slice(0, 3).map((r) => [r.url, r.price]),
  };
}

const olxUrl = /^https:\/\/www\.olx\.ua\/[^\s"<>\\]+$/;
// Исключаем чужие дефекты до LIMIT и ищем по всем полям индекса sample_match.
// При множественных повреждениях ограничиваем число комбинаций.
function comparableKeys(state) {
  const parts = [...new Set(state.faults)].filter((k) => k !== 'other' && Object.hasOwn(names, k)).sort();
  if (parts.length > 6) return ['ok', ...parts, keyOf(parts)];
  const keys = ['ok'];
  for (const part of parts) keys.push(...keys.map((k) => (k === 'ok' ? part : k + '+' + part)));
  return keys;
}

export async function compareMarkets(db, item, state, rate, now, freshUA = null) {
  const variant = variantOf(item.model, item.storage);
  const markets = { DE: null, UA: null };
  const uaRows = [];
  if (!variant || state.blocked) return { markets, uaRows };
  const known = !state.faults.includes('other');
  if (known) {
    const de = await db
      .prepare(
        `SELECT health,price,url,seen FROM samples WHERE country='DE' AND model=? AND variant=? AND faults=?
       AND seen>=? AND ad<>? ORDER BY seen DESC LIMIT 120`,
      )
      .bind(item.model, variant, state.key, now - 14 * DAY, item.id)
      .all();
    markets.DE = quote(de.results, 'DE', rate, state.health, now);
  }
  const keys = comparableKeys(state);
  const rows = freshUA
    ? freshUA
        .filter((r) => r[0] === 'UA' && r[2] === item.model && r[3] === variant && keys.includes(r[4]))
        .map((r) => ({ ad: r[1], faults: r[4], health: r[5], price: r[6], url: r[7], seen: r[8] }))
    : (
        await db
          .prepare(
            `SELECT ad,faults,health,price,url,seen FROM samples WHERE country='UA' AND model=? AND variant=?
             AND faults IN (SELECT value FROM json_each(?)) AND seen BETWEEN ? AND ?
             ORDER BY (faults=?) DESC, seen DESC, ad LIMIT 120`,
          )
          .bind(item.model, variant, JSON.stringify(keys), now - 4 * DAY, now, state.key)
          .all()
      ).results;
  const ids = new Set(),
    links = new Set();
  for (const row of rows) {
    if (
      row.seen > now ||
      row.seen < now - 4 * DAY ||
      !Number.isFinite(row.seen) ||
      !(row.price > 0) ||
      !Number.isFinite(row.price) ||
      !olxUrl.test(row.url) ||
      !row.ad
    )
      continue;
    const link = row.url.split(/[?#]/)[0];
    if (ids.has(String(row.ad)) || links.has(link)) continue;
    ids.add(String(row.ad));
    links.add(link);
    uaRows.push({ ...row, url: link, health: row.health >= 40 && row.health <= 100 ? row.health : null });
  }
  if (known)
    markets.UA = quote(
      uaRows.filter((r) => r.faults === state.key),
      'UA',
      rate,
      state.health,
      now,
    );
  return { markets, uaRows };
}

export async function quotes(...args) {
  return (await compareMarkets(...args)).markets;
}
export function bid(item, sel, now, pageTitle = '') {
  if (pageTitle && FIXED_RE.test(pageTitle)) return item.price;
  const pct = Math.min(sel.haggle, haggleOf(item, now).percent);
  return pct > 0 ? Math.ceil((item.price * (100 - pct)) / 500) * 5 : item.price;
}
// Доли считаем в целых процентах: 1100 / 1.1 даёт 999.999… вместо 1000.
export function purchaseLimit(net, goal, percent, cap) {
  return Math.floor(Math.min(net - goal, (net * 100) / (100 + percent), cap ?? Infinity));
}
export function decide({ price, goal, cap, offer, markets, reasons, percent = 0, extra = 0 }) {
  const candidates = Object.values(markets)
    .filter(Boolean)
    .sort((a, b) => b.net - a.net);
  const best =
    candidates.find(
      (q) => !q.wide && q.healthMatch && offer <= purchaseLimit(q.net - extra, goal, percent, cap),
    ) ?? candidates[0];
  const limit = best
    ? purchaseLimit(best.net - extra, goal, percent, cap)
    : null;
  const marginEur = best ? Math.floor(best.net - extra - price) : null;
  let cls = 'review';
  if (price <= 0 || (cap != null && offer > cap) || (best && offer > limit)) cls = 'low';
  else if (best && !reasons.length && !best.wide && best.healthMatch) cls = price <= limit ? 'deal' : 'haggle';
  return {
    cls,
    goal,
    offer,
    limit,
    marginEur,
    extra,
    country: best?.country ?? null,
    marginPct: best && price > 0 ? Math.floor((marginEur / price) * 1000) / 10 : null,
  };
}
