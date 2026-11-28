// Локальная проверка сценариев продажи (src/scenarios.js) и их строк в сообщении: формулы, порядок источников,
// свежесть OLX, скидки /defect, 18 € расходов, округление, убыток.
import { FIXED_COSTS_EUR, MIN_OFFERS, saleBasis, usableOlx, defectDiscount, sellPriceUah } from '../src/scenarios.js';
import { scenarioLines, formatItem, FEEDS } from '../src/feeds.js';
import { evaluate, DEFAULT_SELECT } from '../src/select.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};

const NOW = Date.UTC(2026, 10, 27, 12);
const DAY = 86400000;
const rate = { uahPerEur: 50 };
const ua = { defect: { back: 2500 } };
const olx = { n: 23, p25: 25400, median: 27900, updated_at: NOW - DAY };
const sellTable = { 'iPhone 14|128 GB': 20000, 'iPhone 13|*': 15000 };
const market = { median: 600 };
const base = { model: 'iPhone 14', storage: '128 GB', olx, sellTable, market, rate, ua, now: NOW };

check('расходы 18 €', FIXED_COSTS_EUR, 18);
const full = saleBasis(base);
check('OLX: позитивный — медиана, реалистичный — p25, негативный — p25 − 10 %',
  [full.source, full.scenarios, full.olx],
  ['olx', { positive: 27900 / 50 - 18, realistic: 25400 / 50 - 18, negative: Math.round(25400 * 0.9) / 50 - 18 }, { n: 23, updatedAt: NOW - DAY }]);
const broken = saleBasis({ ...base, defects: ['back', 'display'] });
check('скидка /defect — из всех сценариев; без скидки — в unpriced',
  [broken.scenarios, broken.dedUah, broken.defectEur, broken.unpriced],
  [{ positive: 25400 / 50 - 18, realistic: 22900 / 50 - 18, negative: 20360 / 50 - 18 }, 2500, 50, ['display']]);
check('годность OLX: 4 суток и 5 объявлений',
  [MIN_OFFERS, usableOlx({ ...olx, updated_at: NOW - 4 * DAY }, NOW), usableOlx({ ...olx, updated_at: NOW - 4 * DAY - 1 }, NOW), usableOlx({ ...olx, n: 4 }, NOW), usableOlx({ n: 0, p25: null, median: null, updated_at: null }, NOW), usableOlx(null, NOW)],
  [5, true, false, false, false, false]);

const sell = saleBasis({ ...base, olx: { ...olx, n: 4 }, defects: ['back'] });
check('мало объявлений OLX — цена /sell, один сценарий', [sell.source, sell.sellUah, sell.scenarios], ['sell', 20000, { positive: null, realistic: 17500 / 50 - 18, negative: null }]);
check('цена /sell «для любой памяти»', [sellPriceUah(sellTable, 'iPhone 13', '256 GB'), sellPriceUah(sellTable, 'iPhone 12', '64 GB'), sellPriceUah(sellTable, null)], [15000, null, null]);
const ka = saleBasis({ ...base, olx: null, sellTable: {}, defects: ['back'] });
check('без OLX и /sell — медиана − скидка − 18', [ka.source, ka.scenarios, ka.defectEur], ['ka', { positive: null, realistic: 600 - 50 - 18, negative: null }, 50]);
const noRate = saleBasis({ ...base, rate: null, defects: ['back'] });
check('без курса — только медиана; скидку перевести нечем', [noRate.source, noRate.scenarios.realistic, noRate.defectEur, noRate.unpriced], ['ka', 582, 0, ['back']]);
const nothing = saleBasis({ ...base, olx: null, sellTable: {}, market: null, defects: ['back'] });
check('сравнить не с чем — realistic null, defectEur всё равно есть', [nothing.source, nothing.scenarios.realistic, nothing.defectEur], ['ka', null, 50]);
check('скидки больше цены — выручка 0 − 18', saleBasis({ ...base, defects: ['back'], ua: { defect: { back: 90000 } } }).scenarios.realistic, -18);
check('defectDiscount без курса', defectDiscount(['back'], null, ua), { dedUah: 0, defectEur: 0, unpriced: ['back'] });

// Отбор — по реалистичному сценарию (p25), а не по медиане OLX.
const item = { price: 440, negotiable: false, title: 't', description: '' };
check('отбор по реалистичному: 440 € при p25 490 € — цели 20 % нет, хотя позитивный дал бы +23 %', evaluate(item, full, [], DEFAULT_SELECT, NOW).cls, 'low');
check('реалистичный 490 € при покупке 400 € — deal', evaluate({ ...item, price: 400 }, full, [], DEFAULT_SELECT, NOW), { cls: 'deal', marginEur: 90, marginPct: 22.5 });

// --- Строки сообщения ---
check('три сценария с маржей к цене покупки', scenarioLines(full, 400), [
  '🇺🇦 OLX · 23 объявл. · 26.11',
  '😊 позитивный: 540 € → +140 € (+35 %)',
  '😐 реалистичный: 490 € → +90 € (+23 %)',
  '😟 негативный: 439 € → +39 € (+10 %)',
]);
check('убыток со знаком «−»', scenarioLines(full, 500).slice(2), ['😐 реалистичный: 490 € → −10 € (−2 %)', '😟 негативный: 439 € → −61 € (−12 %)']);
check('без цены покупки — только выручка', scenarioLines(full, null)[1], '😊 позитивный: 540 €');
check('/sell — одна строка, скидка названа', scenarioLines(sell, 300), ['🇺🇦 ваша цена /sell: 332 € → +32 € (+11 %) · дефекты −50 € учтены']);
check('медиана — «нет данных OLX»', scenarioLines(saleBasis({ ...base, olx: null, sellTable: {} }), 400), ['ℹ️ нет данных OLX — по медиане Kleinanzeigen: 582 € → +182 € (+46 %)']);
check('нечем сравнить', scenarioLines(nothing, 400), ['ℹ️ нет данных OLX и медианы Kleinanzeigen']);

const young = saleBasis({ ...base, storage: null, olx: { ...full.olx, p25: 24000, median: 26500, n: 23, updated_at: full.olx.updatedAt, variant: '128 GB' } });
check('без памяти: в сообщении назван младший вариант', [young.olx.assumed, scenarioLines(young, 400)[1], scenarioLines(young, 400).length], ['128 GB', '❔ память не распознана — цены OLX за младший вариант, 128 GB', 5]);
check('память известна или строка «*» — пометки нет', [saleBasis({ ...base, olx: { n: 23, p25: 24000, median: 26500, updated_at: full.olx.updatedAt, variant: '128 GB' } }).olx?.assumed, saleBasis({ ...base, storage: null, olx: { n: 23, p25: 24000, median: 26500, updated_at: full.olx.updatedAt, variant: '*' } }).olx?.assumed], [undefined, undefined]);

const insight = (basis, ev) => ({ warnings: [], tags: [], defects: [], ev, cap: null, market: null, basis });
const text = formatItem({ price: 400, title: 't', location: '10115 Berlin' }, FEEDS[0], { model: 'iPhone 14', variant: '128 GB' }, null, insight(full, evaluate({ ...item, price: 400 }, full, [], DEFAULT_SELECT, NOW)));
check('сообщение: ✅ называет реалистичный сценарий, разбивки расходов нет',
  [text.includes('✅ <b>Уже выгодно: реалистичный сценарий +22.5% (+90 €)</b>'), text.includes('😟 негативный'), /перевоз|комисс|18 €/.test(text)], [true, true, false]);
const haggle = formatItem({ price: 450, negotiable: true, title: 't' }, FEEDS[0], { model: 'iPhone 14' }, null, insight(full, evaluate({ ...item, price: 450, negotiable: true }, full, [], DEFAULT_SELECT, NOW)));
check('🤝: маржа сценариев — к цене предложения', [haggle.includes('предложите 405 €'), haggle.includes('😐 реалистичный: 490 € → +85 € (+21 %)')], [true, true]);

console.log(failed ? `\nFAIL: ${failed}` : '\nALL PASS');
process.exit(failed ? 1 : 0);
