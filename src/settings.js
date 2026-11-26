// Фильтр цены. Хранится в D1 (settings, key = 'price'), задаётся в боте командой /price.
//   min / max — общий диапазон цены, € (null — без ограничения);
//   groups — максимальная цена для группы лент (ph / tab / mac / aw), например { "ph": 300, "mac": 600 };
//   models — максимальная цена для конкретной модели, например { "iPhone 15 Pro": 550 }.
// Потолок: модель → группа → общий max. Он сравнивается с ценой, которую реально заплатить: для 🤝 — с ценой
// предложения после торга (select.js), иначе с ценой объявления. Объявления без цены не отсеиваются.

import { identifyQuery } from './catalog.js';
import { DEFAULT_SELECT } from './select.js';
import { DEFECT_TYPES } from './defects.js';

const DEFAULT = { min: null, max: null, groups: {}, models: {} };

// Группы лент для /price: ключ (src/feeds.js GROUPS) → слова в команде.
export const PRICE_GROUPS = {
  ph: { name: 'Телефоны', words: ['ph', 'phone', 'phones', 'телефоны', 'телефон'] },
  tab: { name: 'Планшеты', words: ['tab', 'ipad', 'tablet', 'tablets', 'планшеты', 'планшет'] },
  mac: { name: 'MacBook', words: ['mac', 'macbook', 'макбук'] },
  aw: { name: 'Apple Watch', words: ['aw', 'watch', 'часы'] },
};

export async function getPriceFilter(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'price'").first();
  return row ? { ...DEFAULT, ...JSON.parse(row.value) } : { ...DEFAULT };
}

export function savePriceFilter(env, filter) {
  return env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES ('price', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(filter))
    .run();
}

/** Режим лент: 'watch' — наблюдение (считаем, но не присылаем), 'send' — присылаем. По умолчанию — наблюдение. */
export async function getMode(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'mode'").first();
  return row && JSON.parse(row.value) === 'send' ? 'send' : 'watch';
}

export function saveMode(env, mode) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES ('mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(mode))
    .run();
}

/** Настройки отбора (src/select.js): { target %, haggle % — максимум запаса торга, minprofit € или null }. */
export async function getSelect(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'select'").first();
  return row ? { ...DEFAULT_SELECT, ...JSON.parse(row.value) } : { ...DEFAULT_SELECT };
}

export function saveSelect(env, select) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES ('select', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(select))
    .run();
}

/** Потолок цены для модели и группы (ph/tab/mac/aw): модель → группа → общий max; null — без потолка. */
export function priceCap(filter, model, group) {
  return filter.models?.[model] ?? filter.groups?.[group] ?? filter.max ?? null;
}

/**
 * Причина отказа по цене или null. maxHaggle — наибольший возможный запас торга, %, defectEur — скидка за дефект
 * в предложении: объявление дороже потолка не отсеивается сразу, если после торга цена может в него войти
 * (окончательно решает budgetReject после evaluate).
 */
export function priceRejectReason(item, model, filter, group, maxHaggle = 0, defectEur = 0) {
  if (item.price == null) return null;
  if (filter.min != null && item.price < filter.min) return `${item.price} € < ${filter.min} €`;
  const cap = priceCap(filter, model, group);
  if (cap != null && Math.round((item.price * (1 - maxHaggle / 100) - defectEur) / 5) * 5 > cap) return `${item.price} € > ${cap} €`;
  return null;
}

/** После оценки: цена, которую реально заплатить (для 🤝 — предложение), выше потолка → причина отказа. */
export function budgetReject(item, ev, cap) {
  if (cap == null || item.price == null) return null;
  const pay = ev.cls === 'haggle' ? ev.offer : item.price;
  return pay > cap ? `${pay} € > ${cap} €` : null;
}

/**
 * Разбор команды /price. Возвращает { filter, message } или { error }.
 *   /price            — показать
 *   /price 600        — максимум 600 €
 *   /price 100-600    — от 100 до 600 €
 *   /price min 80     — только минимум
 *   /price 15 Pro 550 — максимум для модели (iPhone 15 Pro)
 *   /price 15 Pro off — убрать лимит модели
 *   /price s24 ultra 500 · /price ipad air 5 300 — другие категории (ключи — src/catalog.js, /models)
 *   /price off        — убрать все ограничения
 */
export function applyPriceCommand(text, current) {
  const args = text.replace(/^\/price(@\w+)?/i, '').replace(/^цена/i, '').trim();
  const f = { ...current, models: { ...(current.models || {}) } };
  if (!args) return { filter: f, message: null };
  if (/^(off|выкл|сброс|reset)$/i.test(args)) return { filter: { ...DEFAULT, groups: {}, models: {} }, message: 'Все ограничения цены сняты.' };

  let m = args.match(/^(\d+)\s*[-–]\s*(\d+)$/);
  if (m) {
    const [min, max] = [parseInt(m[1], 10), parseInt(m[2], 10)].sort((a, b) => a - b);
    return { filter: { ...f, min, max }, message: `Цена: от ${min} до ${max} €.` };
  }
  m = args.match(/^(min|мин)\s+(\d+|off)$/i);
  if (m) {
    const min = /off/i.test(m[2]) ? null : parseInt(m[2], 10);
    return { filter: { ...f, min }, message: min == null ? 'Минимум цены снят.' : `Минимум: ${min} €.` };
  }
  m = args.match(/^(max|макс)?\s*(\d+)$/i);
  if (m) return { filter: { ...f, max: parseInt(m[2], 10) }, message: `Максимум: ${parseInt(m[2], 10)} €.` };

  m = args.match(/^(.+?)\s+(\d+|off)$/i);
  const group = m && Object.keys(PRICE_GROUPS).find((k) => PRICE_GROUPS[k].words.includes(m[1].toLowerCase()));
  if (group) {
    const groups = { ...(f.groups || {}) };
    const name = PRICE_GROUPS[group].name;
    if (/off/i.test(m[2])) {
      delete groups[group];
      return { filter: { ...f, groups }, message: `Лимит для группы «${name}» снят.` };
    }
    groups[group] = parseInt(m[2], 10);
    return { filter: { ...f, groups }, message: `${name}: максимум ${groups[group]} €.` };
  }
  if (m) {
    const model = identifyQuery(m[1])?.model;
    if (!model) return { error: `Не понял модель «${m[1]}». Пример: /price 15 Pro 550 · список моделей: /models` };
    if (/off/i.test(m[2])) {
      delete f.models[model];
      return { filter: f, message: `Лимит для ${model} снят.` };
    }
    f.models[model] = parseInt(m[2], 10);
    return { filter: f, message: `${model}: максимум ${f.models[model]} €.` };
  }
  return { error: 'Не понял. Примеры: /price 600 · /price 100-600 · /price 15 Pro 550 · /price off' };
}

// --- Чистая маржа UA: комиссия OLX и скидки за дефект (settings, key = 'ua') ---

// help.olx.ua: частный продавец, OLX Доставка — 2 % + 20 ₴, не больше 499 ₴.
export const DEFAULT_FEE = { percent: 2, fixed: 20, max: 499 };

export async function getUaSettings(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'ua'").first();
  const v = row ? JSON.parse(row.value) : {};
  return { fee: v.fee ?? DEFAULT_FEE, defect: v.defect ?? {} };
}

export function saveUaSettings(env, ua) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES ('ua', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(ua))
    .run();
}

/** Строки команды: список в одном сообщении (по строке на позицию, можно через «;», с маркерами «•» и повтором /команды). */
function commandLines(text, re) {
  return text
    .split(/[\n;]+/)
    .map((l) => l.trim().replace(re, '').replace(/^[•*]\s*/, '').replace(/\s*≈\s*[\d\s]+€$/, '').trim())
    .filter(Boolean);
}

/**
 * Разбор /defect (скидка с цены продажи за дефект, ₴). Возвращает { defect, message, errors } или { error }.
 *   /defect · /defect back 2500 · /defect display off · /defect off · несколько строк сразу
 */
export function applyDefectCommand(text, current) {
  const lines = commandLines(text, /^\/defect(@\w+)?/i);
  let defect = { ...current };
  if (!lines.length) return { defect, message: null, errors: [] };
  if (lines.length === 1 && /^(off|сброс|reset)$/i.test(lines[0])) return { defect: {}, message: 'Все скидки за дефекты убраны.', errors: [] };
  const done = [];
  const errors = [];
  for (const line of lines) {
    const m = line.match(/^(.+?)(?:\s*[—–:=-]\s*|\s+)([1-9]\d{1,5}|off)\s*(₴|грн|uah)?$/i);
    const type = m && Object.keys(DEFECT_TYPES).find((k) => DEFECT_TYPES[k].words.includes(m[1].trim().toLowerCase()));
    if (!type) {
      errors.push(line);
      continue;
    }
    const { name } = DEFECT_TYPES[type];
    if (/off/i.test(m[2])) {
      delete defect[type];
      done.push(`${name}: скидка убрана.`);
    } else {
      defect[type] = parseInt(m[2], 10);
      done.push(`${name}: −${defect[type].toLocaleString('ru-RU')} ₴.`);
    }
  }
  if (!done.length) return { error: `Не понял «${errors[0]}». Пример: /defect back 2500 · типы: back, display, battery, face` };
  return { defect, message: done.join('\n'), errors };
}

/** /fee · /fee 2 20 499 (процент, фиксированная часть ₴, максимум ₴) · /fee off · /fee default. */
export function applyFeeCommand(text, current) {
  const args = text.replace(/^\/fee(@\w+)?/i, '').trim().toLowerCase();
  if (!args) return { fee: current, message: null };
  if (/^(off|выкл|0)$/.test(args)) return { fee: { percent: 0, fixed: 0, max: 0 }, message: 'Комиссия не вычитается.' };
  if (/^(default|reset|сброс)$/.test(args)) return { fee: { ...DEFAULT_FEE }, message: 'Комиссия по умолчанию.' };
  const m = args.match(/^(\d{1,2}(?:[.,]\d{1,2})?)\s*%?\s+(\d{1,4})\s+(\d{1,5})$/);
  const fee = m && { percent: parseFloat(m[1].replace(',', '.')), fixed: parseInt(m[2], 10), max: parseInt(m[3], 10) };
  if (!fee || fee.percent > 50 || fee.max < fee.fixed) {
    return { error: 'Не понял. Пример: /fee 2 20 499 (процент, фиксированная часть ₴, максимум ₴) · /fee off · /fee default' };
  }
  return { fee, message: 'Комиссия сохранена.' };
}

export const describeFee = (fee) => (fee.max > 0 ? `${String(fee.percent).replace('.', ',')}% + ${fee.fixed} ₴, не больше ${fee.max} ₴` : 'не вычитается');

export function describeDefects(defect) {
  return Object.entries(DEFECT_TYPES)
    .map(([k, t]) => `• ${t.name} (<code>${k}</code>) — ${defect[k] != null ? `−${defect[k].toLocaleString('ru-RU')} ₴` : 'не задана'}`)
    .join('\n');
}

// Цена — от 1 000 ₴ и не с нуля. С пробелом («32 000») — но «256 900» это память и чужое число, а не цена.
const SELL_LINE =
  /^(.+?)(?:\s*[—–:=]\s*|\s+-\s+|,?\s+)([1-9]\d{3,5}|(?!(?:64|128|256|512)\D)[1-9]\d{0,2}[ \u00a0\u202f]\d{3}|off)\s*(₴|грн|uah)?$/i;
const MEMORY_RE = /(?<![\d./])(?:64|128|256|512)(?![\d./])|\d\s*[gt]b(?![a-z])/i;

/**
 * Разбор одной позиции /sell. Меняет table; возвращает текст результата или { error }.
 */
function applySellLine(line, table) {
  // Цена не начинается с нуля: иначе «32 000» прочиталось бы как модель «… 32» за 0 ₴.
  const m = line.match(SELL_LINE);
  if (!m) return { error: 'Не понял: нужна цена от 1 000 ₴ в конце. Пример: /sell 15 Pro 256 32000' };
  const name = m[1].replace(/(\d)\s*гб(?![а-я])/gi, '$1 GB').replace(/(\d)\s*тб(?![а-я])/gi, '$1 TB').replace(/,(?=\s)/g, ' ');
  const q = identifyQuery(name);
  if (!q) return { error: `Не понял модель «${m[1]}». Пример: /sell 15 Pro 256 32000 · список моделей: /models` };
  // Лучше переспросить, чем молча сохранить цену не туда: от неё зависит отбор.
  if ((name.match(/\d{4,}/g) || []).some((n) => !/^(20[12]\d|1024|2048)$/.test(n))) return { error: `Две цены или лишнее число в «${line}» — оставьте одну цену.` };
  // У MacBook «18GB» — это RAM из ключа модели, а не потерянная память.
  const ram = q.model.startsWith('MacBook') && q.model.match(/(\d+)GB$/)?.[1];
  const rest = ram ? name.replace(new RegExp(`\\b${ram}\\s*gb`, 'i'), '') : name;
  if (!q.variant && MEMORY_RE.test(rest)) return { error: `Не разобрал память в «${m[1]}». Пример: /sell 15 Pro 256 32000` };
  const { model } = q;
  const storage = q.variant || '*';
  const key = `${model}|${storage}`;
  const label = `${model}${storage === '*' ? ' (любой вариант)' : ` ${storage}`}`;
  if (/off/i.test(m[2])) {
    delete table[key];
    return `${label}: удалено.`;
  }
  table[key] = parseInt(m[2].replace(/\D/g, ''), 10);
  return `${label}: продаю за ${table[key].toLocaleString('ru-RU')} ₴.`;
}

/**
 * Разбор команды /sell (цены продажи в Украине, в гривнах). Возвращает { table, message, errors } или { error }.
 * Можно списком: по позиции в строке; непонятые строки — в errors, остальные сохраняются.
 *   /sell                      — показать
 *   /sell 15 Pro 256 32000     — iPhone 15 Pro 256 GB продаю за 32 000 ₴
 *   /sell 13 Pro 15500         — для любого объёма памяти
 *   /sell 15 Pro 256 off       — удалить
 *   /sell macbook air 13 m2 16/512 40000 — MacBook: диагональ, чип, RAM/SSD (RAM входит в ключ модели)
 *   /sell watch 9 45mm lte 12000 · /sell ipad air 5 256 lte 20000 · /sell s24 ultra 256 25000
 *   /sell off                  — очистить таблицу
 */
export function applySellCommand(text, current) {
  const lines = commandLines(text, /^(\/sell(@\w+)?|продажа)/i);
  const table = { ...current };
  if (!lines.length) return { table, message: null, errors: [] };
  if (lines.length === 1 && /^(off|сброс|reset)$/i.test(lines[0])) return { table: {}, message: 'Таблица цен продажи очищена.', errors: [] };
  const done = [];
  const errors = [];
  let firstError = null;
  for (const line of lines) {
    const r = applySellLine(line, table);
    if (typeof r === 'string') done.push(r);
    else {
      errors.push(line);
      firstError ??= r.error;
    }
  }
  if (!done.length) return { error: firstError };
  const message = done.length > 10 ? `Обновлено позиций: ${done.length}.` : done.join('\n');
  return { table, message, errors };
}

export function describeSellTable(table, rate) {
  const rows = Object.entries(table).sort();
  if (!rows.length) return 'Пока пусто.';
  return rows
    .map(([key, uah]) => {
      const [model, storage] = key.split('|');
      const eur = rate?.uahPerEur ? ` ≈ ${Math.round(uah / rate.uahPerEur)} €` : '';
      return `• ${model}${storage === '*' ? '' : ` ${storage}`} — ${uah.toLocaleString('ru-RU')} ₴${eur}`;
    })
    .join('\n');
}

export function describePriceFilter(f) {
  const lines = [];
  if (f.min == null && f.max == null) lines.push('Общий диапазон: без ограничений');
  else lines.push(`Общий диапазон: ${f.min != null ? `от ${f.min} €` : ''}${f.min != null && f.max != null ? ' ' : ''}${f.max != null ? `до ${f.max} €` : ''}`);
  const groups = Object.keys(PRICE_GROUPS).filter((k) => f.groups?.[k] != null);
  if (groups.length) {
    lines.push('Лимиты групп:');
    for (const k of groups) lines.push(`  • ${PRICE_GROUPS[k].name} — до ${f.groups[k]} €`);
  }
  const models = Object.entries(f.models || {}).sort();
  if (models.length) {
    lines.push('Лимиты моделей:');
    for (const [model, cap] of models) lines.push(`  • ${model} — до ${cap} €`);
  }
  return lines.join('\n');
}
