// Сценарии продажи в Украине: за сколько продадим и сколько останется в € (чистые функции, тест — scripts/test_scenarios.js).
// Источник цены по порядку: свежий рынок OLX (ночной обход, три сценария) → ваша цена /sell → медиана Kleinanzeigen.
// Из каждого вычитаются скидки /defect и фиксированные расходы. Растаможку и дорогу не вычитаем.

export const FIXED_COSTS_EUR = 18; // 8 перевозка + 10 комиссия (решение владельца 27.11); в сообщениях не расписываем
export const MIN_OFFERS = 5; // меньше похожих объявлений OLX — «мало данных»
const OLX_FRESH_MS = 4 * 24 * 3600 * 1000;
const NEGATIVE_FACTOR = 0.9; // негативный сценарий — нижняя четверть минус 10 %

/** Цена продажи в гривнах: сначала точная модель+память, потом модель с любой памятью. */
export function sellPriceUah(table, model, storage) {
  if (!model) return null;
  return table[`${model}|${storage || '*'}`] ?? table[`${model}|*`] ?? null;
}

/** Строка таблицы olx годится: не старше 4 суток и не меньше MIN_OFFERS объявлений. */
export function usableOlx(row, now = Date.now()) {
  return Boolean(row && row.n >= MIN_OFFERS && row.p25 > 0 && row.median > 0 && row.updated_at != null && now - row.updated_at <= OLX_FRESH_MS);
}

/**
 * Скидки /defect за найденные дефекты. unpriced — дефекты, которые расчёт не учитывает: скидка не задана,
 * а без курса перевести в € нечем — тогда все.
 */
export function defectDiscount(defects, rate, ua) {
  if (!rate?.uahPerEur) return { dedUah: 0, defectEur: 0, unpriced: [...defects] };
  const dedUah = defects.reduce((sum, d) => sum + (ua.defect[d] ?? 0), 0);
  return { dedUah, defectEur: Math.round(dedUah / rate.uahPerEur), unpriced: defects.filter((d) => ua.defect[d] == null) };
}

/**
 * @param olx строка таблицы olx { n, p25, median, updated_at, variant? } или null; market — медиана Kleinanzeigen или null.
 * @returns {{ source: 'olx'|'sell'|'ka', scenarios: { positive, realistic, negative }, dedUah, defectEur, unpriced,
 *   sellUah?: number, olx?: { n, updatedAt } }} — выручка в € после расходов и скидок. positive/negative есть только
 *   у OLX; realistic === null — сравнивать не с чем. Без курса — только медиана Kleinanzeigen.
 */
export function saleBasis({ model, storage, defects = [], olx = null, sellTable = {}, market = null, rate = null, ua = { defect: {} }, now = Date.now() }) {
  const discount = defectDiscount(defects, rate, ua);
  const only = (realistic) => ({ positive: null, realistic, negative: null });
  const revenue = (uah) => Math.max(0, uah - discount.dedUah) / rate.uahPerEur - FIXED_COSTS_EUR;
  if (rate?.uahPerEur) {
    if (usableOlx(olx, now)) {
      const scenarios = { positive: revenue(olx.median), realistic: revenue(olx.p25), negative: revenue(Math.round(olx.p25 * NEGATIVE_FACTOR)) };
      // Память не распознана — цены младшего варианта (priceData); какого именно, пишем в сообщении.
      const assumed = !storage && olx.variant && olx.variant !== '*' ? { assumed: olx.variant } : {};
      return { source: 'olx', scenarios, ...discount, olx: { n: olx.n, updatedAt: olx.updated_at, ...assumed } };
    }
    const sellUah = sellPriceUah(sellTable, model, storage);
    if (sellUah != null) return { source: 'sell', scenarios: only(revenue(sellUah)), ...discount, sellUah };
  }
  return { source: 'ka', scenarios: only(market ? market.median - discount.defectEur - FIXED_COSTS_EUR : null), ...discount };
}
