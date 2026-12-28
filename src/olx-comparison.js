// Сопоставление уже собранных объявлений. Никаких сетевых запросов.
import { comparablePrices, names } from './resale.js';
import { MIN_OFFERS } from './scenarios.js';
import { escapeHtml as esc } from './telegram.js';

export function batteryWear(h) {
  return h == null || h >= 90 ? 0 : h >= 85 ? 2 : h >= 80 ? 5 : h >= 75 ? 10 : 15;
}

const parts = (key) => (key === 'ok' ? [] : key.split('+'));
const distance = (r, h) => (h == null ? 0 : r.health == null ? 101 : Math.abs(r.health - h));

// Берём цены с совпадающими дефектами. Если их мало, допускаем лучшее
// состояние, только с понижением за недостающие дефекты. Не повышаем цены.
export function olxGuide(rows, report, cuts) {
  const { state, reasons } = report;
  if (
    !rows?.length ||
    state.blocked ||
    reasons.some((r) => /модель или версия не совпадает|объём памяти расходится/.test(r))
  )
    return null;
  const exact = rows.filter((r) => r.faults === state.key);
  const sameFaults = comparablePrices(exact, state.health);
  const enough = sameFaults.clean.length >= MIN_OFFERS;
  const strict = enough && sameFaults.same;
  const pool = enough ? sameFaults.clean : rows;
  const prices = [];
  for (const r of pool) {
    const faults = parts(r.faults);
    if (faults.some((k) => !state.faults.includes(k) || k === 'other' || !Object.hasOwn(names, k))) continue;
    let price = r.price;
    const differences = [];
    if (!strict) {
      for (const [key, pct] of cuts) {
        // Мелкие следы на рамке могут быть учтены в cuts как scratches.
        if (
          (key !== 'battery' && faults.includes(key)) ||
          (key === 'scratches' && faults.includes('frame') && !state.faults.includes('scratches'))
        )
          continue;
        const wear = Math.max(batteryWear(r.health), faults.includes('battery') ? 10 : 0);
        const loss = key === 'battery' ? Math.max(0, pct - wear) : pct;
        if (!loss) continue;
        price *= 1 - loss / 100;
        differences.push(names[key] + ' −' + loss + '%');
      }
    }
    prices.push({ ...r, ask: r.price, price: Math.round(price), differences });
  }
  const clean = strict ? prices : comparablePrices(prices, null).clean;
  if (!clean.length) return null;
  const value = (p) => clean[Math.floor((clean.length - 1) * p)].price;
  const p25 = value(0.25),
    median = value(0.5),
    p75 = value(0.75);
  const same = clean.filter((r) => r.faults === state.key).length;
  const close = state.health == null ? null : clean.filter((r) => distance(r, state.health) <= 5).length;
  const examples = [...clean]
    .sort(
      (a, b) =>
        Number(a.faults !== state.key) - Number(b.faults !== state.key) ||
        a.differences.length - b.differences.length ||
        distance(a, state.health) - distance(b, state.health) ||
        Math.abs(a.price - p25) - Math.abs(b.price - p25) ||
        b.seen - a.seen ||
        (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
    )
    .slice(0, 3)
    .map(({ url, ask, health, faults, price }) => ({ url, ask, health, faults, price }));
  return {
    n: clean.length,
    same,
    close,
    p25,
    median,
    p75,
    strict,
    examples,
    adjustments: [...new Set(clean.flatMap((r) => r.differences))],
  };
}

export function olxLines(report) {
  const g = report.forecast.olx;
  if (!g) {
    if (!Object.hasOwn(report.forecast, 'olx')) return [];
    if (
      report.state.blocked ||
      report.reasons.some((r) => /модель или версия не совпадает|объём памяти расходится/.test(r))
    )
      return ['OLX · сначала проверьте версию и блокировки устройства.'];
    return [
      report.item.storage || report.item.category === 'watch'
        ? 'OLX · нет сопоставимых объявлений за 4 дня.'
        : 'OLX · версия не уточнена, ссылки на другие объёмы памяти не показаны.',
    ];
  }
  const lines = [
    '<b>OLX · ' +
      esc(report.item.storage || report.item.model) +
      '</b> · ' +
      g.n +
      ' предложений за 4 дня · те же признаки состояния у ' +
      g.same +
      ' из ' +
      g.n,
    g.close == null
      ? 'АКБ устройства неизвестна, совпадение не проверено.'
      : 'АКБ в пределах ±5 п. п. у ' + g.close + ' из ' + g.n,
  ];
  if (!g.used)
    lines.push(
      g.n < MIN_OFFERS
        ? 'Меньше 5 аналогов. Ссылки для сравнения, цена по ним не рассчитана.'
        : 'Ссылки для сравнения. Нет свежего курса для расчёта.',
    );
  else {
    lines.push(
      'Средние 50% запрошенных цен' +
        (g.adjustments.length ? ' после поправок' : '') +
        ' · ' +
        g.p25 +
        '–' +
        g.p75 +
        ' ₴ · медиана ' +
        g.median +
        ' ₴',
    );
    lines.push('Продажа ≈ нижняя граница этого диапазона минус 5% на торг.');
    if (g.adjustments.length) lines.push('Поправки при различиях · ' + esc(g.adjustments.join(', ')));
  }
  for (const [i, r] of g.examples.entries()) {
    const condition =
      parts(r.faults)
        .map((k) => names[k])
        .join(', ') || 'дефекты не указаны';
    lines.push(
      '<a href="' +
        esc(r.url).replace(/"/g, '&quot;') +
        '">№' +
        (i + 1) +
        ' · ' +
        r.ask +
        ' ₴</a> · АКБ ' +
        (r.health == null ? '?' : r.health + '%') +
        ' · ' +
        esc(condition) +
        (g.used && r.ask !== r.price ? ' → ' + r.price + ' ₴ с поправкой' : ''),
    );
  }
  return lines;
}
