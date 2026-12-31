// Цены на OLX.ua. Запросы — только из трёх мест (решения владельца 27.11 и 28.11): кнопка «🇺🇦 Цены OLX» (commands.js),
// ночной обход (olxsweep.js, таблица olx) и MCP по запросу владельца (mcp.js). /sell не заполняется. Публичный JSON сайта /api/v1/offers — внутренний
// адрес, не документированный API (проверено 27.11: из Cloudflare этого аккаунта — 200, с домашнего IP — 403).
// Не ответил — сообщаем код, без повторов и без обхода защиты. Отчёт кнопки кэшируется на 6 ч (caches.default).
import { sample, profile, variantOf } from './resale.js';
import { identify } from './catalog.js';
import { saleBasis, MIN_OFFERS, FIXED_COSTS_EUR } from './scenarios.js';
import { DEFECT_TYPES } from './defects.js';
import { escapeHtml } from './telegram.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const OFFSETS = [0, 50]; // две страницы: третья не укладывается в CPU
const TIMEOUT_MS = 10000;
const CACHE_SECONDS = 6 * 3600;
const CHEAPEST = 3;
export { MIN_OFFERS }; // меньше — «мало данных», маржу не считаем

// Разделы OLX по началу ключа модели: телефоны 85, планшеты 3731, ноутбуки 80, смарт-часы 3806.
const SECTIONS = [
  ['iPhone', 'phone', 85],
  ['Galaxy', 'phone', 85],
  ['Pixel', 'phone', 85],
  ['iPad', 'ipad', 3731],
  ['MacBook', 'macbook', 80],
  ['Apple Watch', 'watch', 3806],
];

// Не то (укр/рус/англ): запчасти, битое, блокировки, копии, коробки и аксессуары, обмен, скупка, рассрочка.
// \b в JS не работает с кириллицей — границы слова через \p{L}.
const BAD_TITLE =
  /запчаст|на деталі|на детали|на розбір|на разбор|під ремонт|под ремонт|під заміну|под замену|розбит|разбит|зламан|сломан|не вмика|не включа|дефект\p{L}*\s+(екран|экран|диспле)|тріщин|трещин|потух|icloud|айклауд|bypass|(?<![a-z])mdm(?![a-z])|(?<!never[\s-]?)(?<![a-z])lock(ed)?(?![a-z])|заблок|блокован|неробоч|не прац|не работает|копія|копия|реплік|реплик|муляж|корпус для|чохол|чехол|ремін(ець|ці)|ремешок|ремешки|тільки коробка|только коробка|коробка від|коробка от|обмін|обмен|обміняю|обменяю|куплю|викуп|выкуп|r-?sim|кредит|розстроч|рассроч|(?<!\p{L})лот(?!\p{L})/iu;
// «без тріщин», «не розбитий», «без обміну», «не заблокований» — это не брак: убираем до проверки BAD_TITLE.
const NEGATED = /(?<!\p{L})(без|не)\s+(тріщин|трещин|розбит|разбит|обмін|обмен|заблок|блокован)\p{L}*/giu;
// Аксессуар: «… для Apple Watch» или слово-аксессуар раньше названия устройства («Захисне скло Apple Watch»).
const DEVICE = '(?:apple|iphone|ipad|samsung|galaxy|pixel|macbook|watch|айфон|айпад|макбук)';
const ACCESSORY = new RegExp(
  `(?<!\\p{L})для\\s+${DEVICE}|(?:скло|стекло|захисн|защитн|плівк|пленк|зарядк|зарядн|кабел|клавіатур|клавиатур|ремін|ремеш|браслет|бампер|накладк|підставк|подставк|коробк).*?${DEVICE}`,
  'iu',
);
export const isRejected = (title) => BAD_TITLE.test((title || '').replace(NEGATED, ' ')) || ACCESSORY.test(title || '');

// Суффиксы моделей и сотовый модуль кириллицей: без перевода «15 Про Макс» распознался бы как iPhone 15.
const CYRILLIC_WORDS = [
  ['про', 'Pro'], ['макс', 'Max'], ['плюс', 'Plus'], ['міні', 'mini'], ['мини', 'mini'], ['ультра', 'Ultra'], ['фе', 'FE'], ['лте', 'LTE'],
].map(([from, to]) => [new RegExp(`(?<!\\p{L})${from}(?!\\p{L})`, 'giu'), to]);
// «iPhone 15 Рro» (кириллическая Р) — буквы двух алфавитов вплотную: модель по такому заголовку не угадываем.
const MIXED_SCRIPT = /\p{Script=Latin}\p{Script=Cyrillic}|\p{Script=Cyrillic}\p{Script=Latin}/u;
// iPad и часы: намёк на SIM при варианте без LTE и «сталь/титан» кириллицей — вариант неясен.
const SIM_HINT = /(?<!\p{L})(e-?sim|sim|сім|сим)(?!\p{L})|cell|сотов|стільник/iu;
const METAL_HINT = /титан(?!ов\p{L}*\s+колір)|сталь|стальн|сталев|нержав/iu;

export function sectionOf(model) {
  const hit = SECTIONS.find(([prefix]) => (model || '').startsWith(prefix));
  return hit ? { kind: hit[1], id: hit[2] } : null;
}

/** Поисковая строка OLX: у телефонов с памятью, у остального вариант отбираем по заголовкам. */
export function searchQuery(model, storage) {
  const kind = sectionOf(model)?.kind;
  let q = model.replace(/"/g, '').replace(/\+/g, ' plus');
  if (kind === 'macbook') q = q.replace(/ \d+GB$/, ''); // RAM пишут как «8/256»
  if (kind === 'watch') q = q.replace(/(\d{2})mm$/, '$1').replace(/(Ultra( \d)?) 49$/, '$1');
  if (model.startsWith('Galaxy')) q = `Samsung ${q}`;
  if (model.startsWith('Pixel')) q = `Google ${q}`;
  if (kind === 'phone' && storage) q += ` ${storage.replace(' GB', '').replace(' TB', 'tb')}`;
  return q.toLowerCase();
}

/** Каталог писался под немецкие заголовки: приводим кириллические единицы и местное написание диагонали. */
export function normalizeTitle(title) {
  const text = (title || '')
    .replace(/(\d)\s?гб(?![а-яіїєґ])/gi, '$1 GB')
    .replace(/(\d)\s?тб(?![а-яіїєґ])/gi, '$1 TB')
    .replace(/(\d)\s?мм(?![а-яіїєґ])/gi, '$1mm')
    .replace(/ʼʼ|’’|′′/g, '"')
    .replace(/((?:air|pro)\s+1[3-6])[.,]\d(?![\d.,]|\s?(?:gb|tb))\s?(?:["”″]|'')?/gi, '$1" ');
  return CYRILLIC_WORDS.reduce((t, [re, to]) => t.replace(re, to), text);
}

/** true — по заголовку нельзя уверенно назвать вариант iPad или часов. */
function unclearVariant(title, r) {
  if (r.category !== 'ipad' && !(r.category === 'watch' && r.variant)) return false;
  if (SIM_HINT.test(title) && !/LTE/.test(r.variant || '')) return true;
  return r.category === 'watch' && METAL_HINT.test(title) && !/Edelstahl|Titan/.test(r.variant);
}

const param = (offer, key) => (offer.params || []).find((p) => p.key === key)?.value;

/** Модель и вариант объявления OLX по каталогу. Память телефона — из поля storage, если оно заполнено. */
export function recognizeOffer(offer) {
  const size = param(offer, 'size')?.key; // часы: «45»
  const title = normalizeTitle(offer.title);
  if (MIXED_SCRIPT.test(title)) return null;
  const r = identify(title, /^4\d$/.test(size || '') ? `${size}mm` : '');
  if (!r || unclearVariant(title, r)) return null;
  if (!['iphone', 'samsung', 'pixel'].includes(r.category)) return r;
  const field = param(offer, 'storage')?.label?.replace(/\s?ГБ/i, ' GB').replace(/\s?ТБ/i, ' TB');
  // Конфликт между заголовком и полем памяти не разрешаем догадкой.
  if (field && r.variant && field !== r.variant) return null;
  // В заголовках OLX единицы часто опускают («iphone 15 pro 256»).
  // Голое число может опровергнуть поле, но само по себе не задаёт память.
  if (field && !r.variant) {
    for (const match of title.matchAll(/(?:^|[\s/])(64|128|256|512)(?:\s?gb)?(?=$|[\s,/])/gi)) {
      if (field !== match[1] + ' GB') return null;
    }
  }
  return field ? { ...r, variant: field } : r;
}

/** Цена в гривнах или null (обмен, «договорная» без суммы, неизвестная валюта). */
function priceUah(offer, rate) {
  const p = param(offer, 'price');
  if (!p?.value) return null;
  if (p.currency === 'UAH') return Math.round(p.value);
  if (p.converted_currency === 'UAH' && p.converted_value) return Math.round(p.converted_value);
  return p.currency === 'EUR' && rate?.uahPerEur ? Math.round(p.value * rate.uahPerEur) : null;
}

const safeUrl = (url) => (/^https:\/\/www\.olx\.ua\/[^\s"<>]*$/.test(url || '') ? url : null);

/** Только б/у от частников, та же модель и вариант (storage null — любой вариант), без запчастей и битых. */
export function comparables(offers, model, storage, rate) {
  const seen = new Set();
  const out = [];
  for (const o of offers) {
    if (o.business || seen.has(o.id)) continue; // первым — самый дешёвый отсев: identify только для частников
    seen.add(o.id);
    if (isRejected(o.title)) continue;
    const state = param(o, 'state')?.key;
    if (state && state !== 'used') continue;
    const grade = param(o, 'condition_grade')?.key;
    if (grade === 'defects' || grade === 'for_parts') continue;
    const uah = priceUah(o, rate);
    const url = safeUrl(o.url);
    if (!uah || !url) continue;
    const r = recognizeOffer(o);
    if (!r || r.model !== model || (storage && r.variant !== storage)) continue;
    out.push({ uah, url, city: String(o.location?.city?.name || '').slice(0, 40) });
  }
  return out;
}

// Отдельная выборка для продажи в текущем состоянии. Учитываем также описание.
export function saleSamples(offers, item, rate, now) {
  const seen=new Set(), rows=[];
  for(const o of offers){
    if(!o.id || o.business || seen.has(o.id) || ACCESSORY.test(o.title||'')) continue;
    seen.add(o.id);
    const state=param(o,'state')?.key, grade=param(o,'condition_grade')?.key;
    if((state && state!=='used') || grade==='for_parts') continue;
    const title=(o.title||'').replace(NEGATED,' ');
    if(/запчаст|на детал|на розбір|на разбор|обмін|обмен|реплік|копія|копия|викуп|скуп|рассроч|розстроч|куплю|чохол|чехол|коробка від|r-sim|icloud|bypass|mdm|заблок|lock(?!ed never)/iu.test(title.replace(/never[ -]?lock/ig,'')))continue;
    const r=recognizeOffer(o);
    if(!r || r.model!==item.model || variantOf(r.model,r.variant)!==variantOf(item.model,item.storage))continue;
    const text=title+' '+String(o.description||'').slice(0,1200).replace(/<[^>]*>/g,' ');
    const cond=profile(text);
    if((grade==='defects'||isRejected(title)) && cond.key==='ok')continue;
    const row=sample('UA',o.id,r.model,r.variant,text,priceUah(o,rate),safeUrl(o.url),now,cond);
    if(row)rows.push(row);
  }
  return rows;
}

function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return Math.round(sorted[lo] + (sorted[Math.ceil(pos)] - sorted[lo]) * (pos - lo));
}

/** Без выбросов (< 0,5 и > 1,8 медианы): n, нижняя четверть, медиана, самые дешёвые. */
export function summarize(items) {
  if (!items.length) return { n: 0, p25: null, median: null, cheapest: [] };
  const sorted = [...items].sort((a, b) => a.uah - b.uah);
  const rough = quantile(sorted.map((x) => x.uah), 0.5);
  const clean = sorted.filter((x) => x.uah >= rough * 0.5 && x.uah <= rough * 1.8);
  const prices = clean.map((x) => x.uah);
  return { n: clean.length, p25: quantile(prices, 0.25), median: quantile(prices, 0.5), cheapest: clean.slice(0, CHEAPEST) };
}

async function fetchPage(query, section, offset) {
  const url = `https://www.olx.ua/api/v1/offers/?query=${encodeURIComponent(query)}&category_id=${section}&limit=50&offset=${offset}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) return { error: `HTTP ${r.status}` };
    const data = (await r.json())?.data;
    return Array.isArray(data) ? { data } : { error: 'непонятный ответ' };
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? 'нет ответа за 10 с' : 'ошибка сети или разбора' };
  }
}

const cacheKey = (model, storage) => `https://olx-cache.invalid/v1/${encodeURIComponent(model)}/${encodeURIComponent(storage || 'any')}`;

/**
 * Запрос OLX без кэша: { n, p25, median, cheapest, partial, refused, codes } (refused — 'HTTP 403' / 'HTTP 429' одной из
 * страниц; codes — ответ каждой страницы). Бросает Error (с codes), если OLX не ответил ни на одну страницу, или без codes,
 * если раздел для модели неизвестен.
 */
export async function olxMarket(item, rate = null) {
  const section = sectionOf(item.model);
  if (!section) throw new Error('для этой модели нет раздела OLX');
  const query = searchQuery(item.model, item.storage);
  const pages = await Promise.all(OFFSETS.map((offset) => fetchPage(query, section.id, offset)));
  const codes = pages.map((p) => p.error ?? 'HTTP 200');
  const refused = pages.find((p) => p.error === 'HTTP 403' || p.error === 'HTTP 429')?.error ?? null;
  if (pages.every((p) => p.error)) throw Object.assign(new Error(refused || pages[0].error), { codes });
  const offers=pages.flatMap((p) => p.data || []);
  const found = comparables(offers, item.model, item.storage, rate);
  const samples = item.strict && !pages.some((p) => p.error) ? saleSamples(offers, item, rate, Date.now()) : undefined;
  return { ...summarize(found), ...(samples ? {samples} : {}), partial: pages.some((p) => p.error), refused, codes };
}

/** Отчёт для кнопки: olxMarket с кэшем на 6 ч — { …, at, cached? }. */
export async function olxReport(env, item, rate = null, now = Date.now()) {
  const cache = globalThis.caches?.default;
  const key = cacheKey(item.model, item.storage)+(item.strict?'/strict':'');
  const hit = await cache?.match(key).then((r) => r?.json()).catch(() => null);
  if (hit && now - hit.at < CACHE_SECONDS * 1000) return { ...hit, cached: true };

  const { partial, refused, codes, ...market } = await olxMarket(item, rate);
  const result = { ...market, at: now };
  // Неполный ответ не кэшируем: следующее нажатие спросит заново.
  if (!partial) {
    await cache?.put(key, new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${CACHE_SECONDS}` } })).catch(() => {});
  }
  return { ...result, partial };
}

const uah = (n) => `${n.toLocaleString('ru-RU')} ₴`;
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)}`;

/** Заголовок отчёта и сообщения об ошибке. */
export const olxHead = (item) => `🇺🇦 <b>OLX · ${escapeHtml([item.model, item.storage].filter(Boolean).join(' '))}</b>`;

/**
 * Короткий отчёт (HTML). Маржа — реалистичный сценарий saleBasis (нижняя четверть этого отчёта): те же расходы 18 €
 * и скидки /defect, что при отборе. Ручная таблица /sell не читается и не меняется.
 */
export function olxText(item, data, { rate = null, ua, defects = [], now = Date.now() }) {
  const lines = [`${olxHead(item)} — объявлений частников: ${data.n}`];
  const kind = sectionOf(item.model)?.kind;
  if (!item.storage && kind !== 'watch') lines.push('⚠️ в объявлении не указана память — на OLX взяты все варианты');
  if (data.n < MIN_OFFERS) {
    lines.push(`Мало данных (нужно от ${MIN_OFFERS}) — цену и маржу не считаю.`);
  } else {
    const eur = (n) => (rate?.uahPerEur ? ` (≈ ${Math.round(n / rate.uahPerEur)} €)` : '');
    lines.push(`Нижняя четверть <b>${uah(data.p25)}</b>${eur(data.p25)}`, `Медиана ${uah(data.median)}${eur(data.median)}`);
    const basis = saleBasis({ model: item.model, storage: item.storage, defects, olx: { ...data, updated_at: now }, rate, ua, now });
    const price = item.cur_price ?? item.price;
    if (basis.source !== 'olx') {
      lines.push('Маржу не считаю: нет курса НБУ.');
    } else if (price > 0) {
      const margin = (buy) => {
        const gain = basis.scenarios.realistic - buy;
        return `<b>${signed(Math.round(gain))} €</b> (${signed(Math.round((gain / buy) * 100))}%)`;
      };
      lines.push(
        '',
        `Чистая маржа от нижней четверти (− расходы ${FIXED_COSTS_EUR} €${basis.dedUah ? `, − дефекты ${uah(basis.dedUah)}` : ''}):`,
        `• по цене ${price} €: ${margin(price)}`,
      );
      if (item.s_offer > 0 && item.s_offer < price) lines.push(`• при предложении ${item.s_offer} €: ${margin(item.s_offer)}`);
      const unpriced = basis.unpriced.map((d) => DEFECT_TYPES[d].name);
      if (unpriced.length) lines.push(`🔧 скидка не задана, маржа не учитывает: ${escapeHtml(unpriced.join(', '))}`);
    }
  }
  if (data.cheapest.length) {
    lines.push('', 'Самые дешёвые: ' + data.cheapest.map((x) => `<a href="${escapeHtml(x.url)}">${uah(x.uah)}${x.city ? ` · ${escapeHtml(x.city)}` : ''}</a>`).join(' | '));
  }
  const age = data.cached ? Math.floor((now - data.at) / 60000) : 0;
  lines.push(
    '',
    `<i>Это цены объявлений, не продаж.${data.cached ? ` Из кэша, ${age < 60 ? `${age} мин` : `${Math.floor(age / 60)} ч`} назад.` : ''}${data.partial ? ' OLX отдал только одну из двух страниц.' : ''}</i>`,
  );
  return lines.join('\n');
}
