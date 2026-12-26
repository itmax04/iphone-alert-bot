// Строгий расчёт по сопоставимым предложениям. Оба рынка независимы.
import { defectsOf, lockWarning, isHealthFigure } from './defects.js';
import { batteryOf, tagsOf } from './filters.js';
import { haggleOf } from './select.js';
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
export const keyOf = (faults) => [...new Set(faults)].sort().join('+') || 'ok';
export const variantOf = (model, variant) => variant || (/^Apple Watch Ultra/.test(model) ? '*' : null);
export function profile(text, health = null) {
  const t = String(text || '')
    .toLowerCase()
    .slice(0, 6000);
  const battery =
    health ??
    (isHealthFigure(t)
      ? (batteryOf(t) ?? Number(t.match(/(?:акб|батаре[яїи]|ємність|емкость|здоров[’'ь])[^\d]{0,15}(\d{2,3})\s*%/)?.[1])) || null
      : null);
  const allFaults = new Set();
  if (battery && battery < 80) allFaults.add('battery');
  const clean = t
    .replace(/(?:без|немає|нет|не)\s+(?:тріщин|трещин|розбит|разбит|подряпин|царапин|скол|дефект)[а-яіїє]*/gu, '')
    .replace(
      /(?:kein\w*|ohne)\s+(?:(?:sichtbare|tiefe|starke)\w*\s+)?(?:kratzer|delle|macke|wasserschaden|beschädigung)\w*/g,
      '',
    );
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
    if (!faults.size && tagsOf({ title: '', description: part }, {}).some((x) => x.startsWith('🔧'))) faults.add('other');
    for (const f of faults) allFaults.add(f);
  }
  const faults = allFaults;
  const blocked = Boolean(
    lockWarning(t) ||
      /bypass|на запчаст|на розбір|на разбор|не включа|не вмика|заблок|frp lock|icloud[- ]?lock|айклауд|no power|geht nicht an|ersatzteilspender/.test(
        t,
      ),
  );
  return { key: keyOf(faults), faults: [...faults], health: battery >= 40 && battery <= 100 ? battery : null, blocked };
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
export function quote(rows, country, rate, health, now = Date.now()) {
  const ua = country === 'UA';
  if (ua && (!(rate?.uahPerEur > 0) || !(rate.fetchedAt <= now && now - rate.fetchedAt <= DAY))) return null;
  const recent = rows.filter((r) => r.seen <= now && now - r.seen <= (ua ? 4 : 14) * DAY && r.price > 0);
  const matched = recent.filter((r) => health == null || (r.health != null && Math.abs(health - r.health) <= 5));
  const same = matched.length >= MIN_OFFERS;
  const sorted = (same ? matched : recent).sort((a, b) => a.price - b.price);
  if (sorted.length < MIN_OFFERS) return null;
  const median = quantile(sorted, 0.5).price;
  const clean = sorted.filter((r) => r.price >= median * 0.5 && r.price <= median * 1.8);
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

export async function quotes(db, item, state, rate, now, freshUA = null) {
  const variant = variantOf(item.model, item.storage);
  const markets = { DE: null, UA: null };
  if (!variant || state.blocked || state.faults.includes('other')) return markets;
  for (const country of ['DE', 'UA']) {
    const rows =
      country === 'UA' && freshUA
        ? freshUA.filter((r) => r[4] === state.key).map((r) => ({ health: r[5], price: r[6], url: r[7], seen: r[8] }))
        : (
            await db
              .prepare(
                `SELECT health,price,url,seen FROM samples WHERE country=? AND model=? AND variant=? AND faults=? AND seen>=? AND ad<>? ORDER BY seen DESC LIMIT 120`,
              )
              .bind(country, item.model, variant, state.key, now - (country === 'UA' ? 4 : 14) * DAY, item.id)
              .all()
          ).results;
    markets[country] = quote(rows, country, rate, state.health, now);
  }
  return markets;
}
export function bid(item, sel, now) {
  const pct = Math.min(sel.haggle, haggleOf(item, now).percent);
  return pct > 0 ? Math.ceil((item.price * (100 - pct)) / 500) * 5 : item.price;
}
export function decide({ price, goal, cap, offer, markets, reasons, percent = 0, extra = 0 }) {
  const candidates = Object.values(markets)
    .filter(Boolean)
    .sort((a, b) => b.net - a.net);
  const best =
    candidates.find(
      (q) => !q.wide && q.healthMatch && q.net - extra - offer >= goal && q.net - extra >= offer * (1 + percent / 100),
    ) ?? candidates[0];
  const limit = best
    ? Math.floor(Math.min(best.net - extra - goal, (best.net - extra) / (1 + percent / 100), cap ?? Infinity))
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
