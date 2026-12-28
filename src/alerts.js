import { repairReason } from './repair.js';

// Цена покупки для рассылки учитывает сигналы самого объявления.
// Более низкая сумма в ручном черновике сама по себе не повод для уведомления.
const noBargain = /\b(?:preis\s+(?:ist\s+)?(?:fix|fest)|kein(?:e[ns]?)?\s+(?:vb|(?:preis)?verhandlung\w*|preisnachlass|handeln)|nicht\s+verhandelbar|nur\s+fp|fp)\b/i;
export function alignOffer({ decision, forecast: f, item, ad }) {
  if (noBargain.test([item.title, ad?.title, item.description].join(' '))) {
    f.fixed = true;
    f.offer = null;
  }
  if (f.offer && f.offer < decision.offer && decision.offer < item.price && decision.offer <= f.limit)
    f.offer = decision.offer;
}

// Используем тот же прогноз после расходов, который виден владельцу.
// Сначала ищем прибыль по текущей цене, затем при допустимом торге.
// При равных условиях предпочтительны реальные аналоги, потом большая сумма.
export function alertTerms(report) {
  const { item, decision: d, forecast: f, state } = report;
  if (!f?.markets || state.blocked || !(item.price > 0)) return null;
  const repair = report.repair === undefined ? repairReason(report) : report.repair;
  if (repair) return null;
  const prices = [item.price];
  if (f.allowHaggle && !f.fixed && f.offer === d.offer && d.offer > 0 && d.offer < item.price &&
      !noBargain.test([item.title, report.ad?.title, item.description].join(' '))) prices.push(d.offer);
  for (const price of prices) {
    let best = null;
    for (const country of ['DE', 'UA']) {
      const q = f.markets[country];
      if (!q || q.unsafe || !Number.isFinite(q.net) || !(price <= q.limit)) continue;
      const profit = Math.floor(q.net - price);
      if (!(profit >= Math.max(100, d.goal))) continue;
      const exact = !!report.markets[country];
      if (!best || (exact !== !!report.markets[best.country] ? exact : profit > best.profit))
        best = { country, price, profit };
    }
    if (best) return best;
  }
  return null;
}

const critical = /цена в 2\+|предоплат|без защиты покупателя|Western Union|MoneyGram|модель или версия не совпадает|объём памяти расходится/i;
const shipping = /только отправка почтой/i;
const serious = /просит перейти|за границей|в командировке|не уточнён тип дефекта|ёмкость аккумулятора расходится/i;
const labels = ['🟢 Низкий риск', '🟡 Средний риск', '🟠 Высокий риск', '🔴 Очень высокий риск'];
export function riskLevel(report, terms) {
  const { reasons, repeat, state, vision: v, sellerWeight, ad } = report;
  const mailOnly = reasons.some(r => shipping.test(r));
  if (repeat || state.blocked || reasons.some(r => critical.test(r)) || (mailOnly && (sellerWeight < 0 || v.conflict))) return 3;
  if (sellerWeight < 0 || mailOnly || ad?.reserved || !ad?.price || v.error || !v.total || v.photos.length !== v.total ||
      reasons.some(r => serious.test(r)) || state.faults.some(p => ['water', 'other', 'display', 'face'].includes(p))) return 2;
  const market = terms && report.markets[terms.country];
  if (report.originalDisplay || !market?.healthMatch || market.wide || report.forecast.markets[terms.country].confidence !== 'средняя' ||
      reasons.length || state.faults.length || v.conflict || v.photos.some(p => p.issues.length || !p.clear)) return 1;
  return 0;
}
export const riskLabel = level => labels[level];
