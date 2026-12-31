// Отбор объявлений: маржа к цене покупки и запас торга. Чистые функции, тест — scripts/test_select.js.
//   «За сколько продадим» даёт src/scenarios.js (saleBasis): реалистичный сценарий — нижняя четверть OLX, без данных
//   OLX — цена /sell, без неё — медиана Kleinanzeigen; из всех вычтены 18 € расходов и скидки /defect.
//   Маржа = эта выручка − цена покупки. Растаможку и дорогу не вычитаем нигде.
//   deal  — уже выгодно: маржа ≥ target % при цене объявления;
//   haggle — выгодно после торга: offer = цена × (1 − запас торга) − скидка за дефект в €;
//   low / high — цена не выше / выше выручки, но цели нет; nomed — нет цены или не с чем сравнить;
//   flag — аксессуар. Дефекты и признаки обмана класс не меняют: такие объявления присылаются с пометкой.
// Присылаются только deal и haggle. Настройки — settings (D1, ключ 'select'), команды /target /haggle /minprofit.

export const DEFAULT_SELECT = { target: 20, haggle: 20, minprofit: null };
export const SEND_CLASSES = ['deal', 'haggle'];

// Запас торга, % от цены: VB — 10, срочность +5, давно висит или цена уже снижена +5, Festpreis — 0; не больше MAX_HAGGLE.
const MAX_HAGGLE = 20;
const URGENT_RE = /muss\s+weg|umzug|dringend|schnell/i;
export const FIXED_RE = /(?<!kein\s)(?:festpreis|fixpreis)|\b(?:kein(?:e[ns]?)?\s+(?:vb|(?:preis)?verhandlung(?:en|sspielraum|sbasis)?|preisnachlass|handeln)|nicht\s+verhandelbar|preis\s+(?:ist\s+)?(?:fest|fix)|nur\s+fp)\b/i;
const STALE_DAYS = 7;

/** Сколько дней объявлению: «Heute, …» — 0, «Gestern, …» — 1, «дд.мм.гггг» — по дате; неизвестно — null. */
export function ageDays(posted, now = Date.now()) {
  if (!posted) return null;
  if (posted.startsWith('Heute')) return 0;
  if (posted.startsWith('Gestern')) return 1;
  const m = posted.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  return m ? Math.max(0, Math.floor((now - Date.UTC(+m[3], +m[2] - 1, +m[1])) / 86400000)) : null;
}

/** Запас торга по сигналам объявления: { percent, reasons }. */
export function haggleOf(item, now = Date.now()) {
  const text = `${item.title || ''} ${item.description || ''}`;
  if (FIXED_RE.test(text)) return { percent: 0, reasons: ['Festpreis'] };
  let percent = 0;
  const reasons = [];
  if (item.negotiable) {
    percent += 10;
    reasons.push('VB');
  }
  if (URGENT_RE.test(text)) {
    percent += 5;
    reasons.push('срочно');
  }
  const age = ageDays(item.posted, now);
  if (item.oldPrice != null && item.price != null && item.oldPrice > item.price) {
    percent += 5;
    reasons.push('цена снижена');
  } else if (age != null && age > STALE_DAYS) {
    percent += 5;
    reasons.push('висит давно');
  }
  return { percent: Math.min(percent, MAX_HAGGLE), reasons };
}

export const round5 = (n) => Math.round(n / 5) * 5;
const gain = (value, buy) => ({ marginEur: Math.round(value - buy), marginPct: Math.round(((value - buy) / buy) * 1000) / 10 });

/**
 * Класс и расчёт для объявления. basis — расчёт saleBasis (или null): выручка basis.scenarios.realistic и defectEur.
 * Возвращает { cls, marginEur?, marginPct?, offer?, percent?, defectEur?, reasons? }; для haggle маржа — при цене offer.
 */
export function evaluate(item, basis, tags, sel = DEFAULT_SELECT, now = Date.now()) {
  if (tags.some((t) => t.startsWith('🧩'))) return { cls: 'flag' };
  const value = basis?.scenarios.realistic ?? null; // за сколько продадим
  if (value == null || item.price == null || item.price <= 0) return { cls: 'nomed' };
  const price = item.price;
  const ok = (buy) => ((value - buy) / buy) * 100 >= sel.target && (sel.minprofit == null || value - buy >= sel.minprofit);
  if (ok(price)) return { cls: 'deal', ...gain(value, price) };
  const { percent, reasons } = haggleOf(item, now);
  const cap = Math.min(percent, sel.haggle);
  const defectEur = basis.defectEur;
  // Festpreis и /haggle 0 выключают торг целиком, включая скидку за дефект.
  if (sel.haggle > 0 && reasons[0] !== 'Festpreis' && (cap > 0 || defectEur > 0)) {
    const offer = round5(price * (1 - cap / 100) - defectEur);
    if (offer > 0 && offer < price && ok(offer)) return { cls: 'haggle', offer, percent: cap, defectEur, reasons, ...gain(value, offer) };
  }
  return { cls: price <= value ? 'low' : 'high' };
}

/**
 * Разбор аргумента команд /target, /haggle, /minprofit.
 * Возвращает { show: true } | { value } | { error }. value null — выключено (только minprofit).
 */
export function parseSelectArg(name, text) {
  const arg = text.replace(/^\/\S+/, '').trim().toLowerCase();
  if (!arg) return { show: true };
  if (name === 'minprofit' && /^(off|выкл|0)$/.test(arg)) return { value: null };
  if (!/^\d{1,4}$/.test(arg)) return { error: `Нужно целое число${name === 'minprofit' ? ' или off' : ''}.` };
  const n = parseInt(arg, 10);
  if (name === 'target' && (n < 1 || n > 500)) return { error: 'Цель — от 1 до 500 %.' };
  if (name === 'haggle' && n > MAX_HAGGLE) return { error: `Запас торга — от 0 до ${MAX_HAGGLE} %.` };
  return { value: n };
}
