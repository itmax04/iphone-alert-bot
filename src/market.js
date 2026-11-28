// Рынок: медиана цен на Kleinanzeigen (вместе с рынком OLX), ваши цены продажи в Украине, курс НБУ, признаки мошенничества.
// Расчёт выручки по этим данным — src/scenarios.js.

const MARKET_DAYS = 30;
const MIN_SAMPLES = 5; // меньше — медиана ненадёжна, не показываем
const RATE_TTL = 12 * 3600 * 1000;
const DEFAULT_MARGIN_THRESHOLD = 80; // €, для 🔥 и звука

// --- Курс НБУ (bank.gov.ua, официальный открытый сервис) ---

export async function eurRate(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'rate'").first();
  const cached = row ? JSON.parse(row.value) : null;
  if (cached && Date.now() - cached.fetchedAt < RATE_TTL) return cached;
  try {
    const r = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=EUR&json');
    const [data] = await r.json();
    if (!data?.rate) throw new Error('нет курса');
    const fresh = { uahPerEur: data.rate, date: data.exchangedate, fetchedAt: Date.now() };
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('rate', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(fresh))
      .run();
    return fresh;
  } catch {
    return cached; // старый курс лучше, чем никакого
  }
}

// --- Ваши цены продажи (settings 'sell'): { "iPhone 15 Pro|256 GB": 32000, "iPhone 13|*": 14000 } в гривнах ---

export async function getSellTable(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'sell'").first();
  return row ? JSON.parse(row.value) : {};
}

export function saveSellTable(env, table) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES ('sell', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(table))
    .run();
}

export async function getMarginThreshold(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'margin'").first();
  return row ? JSON.parse(row.value).min : DEFAULT_MARGIN_THRESHOLD;
}

export function saveMarginThreshold(env, min) {
  return env.DB.prepare("INSERT INTO settings (key, value) VALUES ('margin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({ min }))
    .run();
}

// --- Медиана рынка (все увиденные объявления той же модели и памяти за 30 дней) ---

export function recordPrice(env, item, model, storage, now) {
  if (!model || item.price == null || item.price < 50) return null;
  return env.DB.prepare('INSERT OR IGNORE INTO prices (id, model, storage, price, seen_at) VALUES (?, ?, ?, ?, ?)').bind(
    item.id,
    model,
    storage || null,
    item.price,
    now,
  );
}

// Честная медиана и нижний квартиль по каждой паре модель+память и по модели целиком.
// Окно: n — число цен ключа, rn — место цены по возрастанию; медиана — среднее двух средних (для нечётного n — одна).
const RECOMPUTE_SELECT = (storageExpr, partition) => `
  SELECT model, ${storageExpr} AS storage,
         AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN price END) AS median,
         MAX(CASE WHEN rn = (n + 3) / 4 THEN price END) AS p25,
         MAX(n) AS count
  FROM (
    SELECT model, storage, price,
           ROW_NUMBER() OVER (PARTITION BY ${partition} ORDER BY price) AS rn,
           COUNT(*) OVER (PARTITION BY ${partition}) AS n
    FROM prices WHERE seen_at > ?1 ${partition === 'model' ? '' : 'AND storage IS NOT NULL'}
  )
  GROUP BY ${partition}
  HAVING MAX(n) >= ?2`;

/** Операторы пересчёта таблицы market (выполнять одним batch: старое удаляется, новое пишется атомарно). */
export function recomputeStatements(db, now = Date.now()) {
  const since = now - MARKET_DAYS * 24 * 3600 * 1000;
  return [
    db.prepare('DELETE FROM market'),
    db
      .prepare(`INSERT INTO market (model, storage, median, p25, count, updated_at)
        SELECT model, storage, median, p25, count, ?3 FROM (${RECOMPUTE_SELECT('storage', 'model, storage')})`)
      .bind(since, MIN_SAMPLES, now),
    db
      .prepare(`INSERT INTO market (model, storage, median, p25, count, updated_at)
        SELECT model, storage, median, p25, count, ?3 FROM (${RECOMPUTE_SELECT("'*'", 'model')})`)
      .bind(since, MIN_SAMPLES, now),
    db.prepare("INSERT INTO market (model, storage, median, p25, count, updated_at) VALUES ('_meta', '*', 0, 0, 0, ?)").bind(now),
  ];
}

export async function recomputeMarket(env) {
  await env.DB.batch(recomputeStatements(env.DB));
}

let marketReady = false; // true — ночной пересчёт уже был, читаем только таблицу market
const marketCache = new Map(); // на время жизни запуска
const CACHE_TTL = 10 * 60 * 1000;

// Строка olx — третьей/второй частью того же запроса: отдельное чтение вывело бы runFeed за 50 запросов D1.
const olxPart = (storageExpr) => `SELECT 'olx' AS src, NULL AS price, median, p25, n, updated_at, storage AS variant FROM olx WHERE model = ?1 AND storage = ${storageExpr}`;
// Память не распознана — цены OLX младшего варианта модели (решение владельца 28.11): по объёму, без LTE раньше LTE.
// Варианты — из market (≥ 5 цен), как в очереди обхода; нет их (Apple Watch Ultra) — строка '*'. Вариант с долей < 2 % цен
// модели — ошибки в объявлениях (iPhone 13 на 64 GB не бывает), не младший.
const YOUNGEST = `COALESCE((SELECT storage FROM market WHERE model = ?1 AND storage <> '*' AND count >= 5
    AND count * 50 >= COALESCE((SELECT count FROM market WHERE model = ?1 AND storage = '*'), 0)
  ORDER BY CAST(storage AS INTEGER) * (CASE WHEN storage LIKE '% TB%' THEN 1024 ELSE 1 END), storage LIKE '% LTE%', storage LIMIT 1), '*')`;
const OLX_PART = olxPart('?2');
const OLX_YOUNGEST_PART = olxPart(YOUNGEST);
const marketSql = (storage) => `SELECT 'market' AS src, NULL AS price, median, p25, count AS n, NULL AS updated_at, NULL AS variant FROM market WHERE model = ?1 AND storage = ?2
  UNION ALL ${storage ? OLX_PART : OLX_YOUNGEST_PART}`;
// Старый способ (до первого пересчёта): 400 самых дешёвых цен — медиана занижена; только пока market пуста.
const legacySql = (storage) => `SELECT 'price' AS src, price, NULL AS median, NULL AS p25, NULL AS n, NULL AS updated_at, NULL AS variant FROM
  (SELECT price FROM prices WHERE model = ?1 ${storage ? 'AND storage = ?2' : ''} AND seen_at > ?3 ORDER BY price LIMIT 400)
  UNION ALL ${storage ? OLX_PART : OLX_YOUNGEST_PART}`;

function legacyMedian(rows) {
  const prices = rows.filter((r) => r.src === 'price').map((r) => r.price).sort((a, b) => a - b);
  if (prices.length < MIN_SAMPLES) return null;
  const mid = Math.floor(prices.length / 2);
  const median = prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  return { median: Math.round(median), count: prices.length };
}

const olxRow = (rows) => {
  const row = rows.find((r) => r.src === 'olx');
  return row ? { n: row.n, p25: row.p25, median: row.median, updated_at: row.updated_at, variant: row.variant } : null;
};

/**
 * Всё о ценах пары модель+вариант одним запросом D1: медиана Kleinanzeigen и строка ночного обхода OLX
 * (свежесть и число объявлений проверяет saleBasis). Без storage медиана — по модели целиком, а olx — младшего варианта.
 * @returns {{ market: { median: number, p25: number|null, count: number }|null, olx: object|null }}
 */
export async function priceData(env, model, storage) {
  if (!model) return { market: null, olx: null };
  const variant = storage || '*';
  const key = `${model}|${variant}`;
  const hit = marketCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;
  if (!marketReady) {
    marketReady = Boolean(await env.DB.prepare("SELECT 1 AS ok FROM market WHERE model = '_meta'").first());
  }
  if (!marketReady) {
    const since = Date.now() - MARKET_DAYS * 24 * 3600 * 1000;
    const { results } = await env.DB.prepare(legacySql(storage)).bind(model, variant, since).all();
    return { market: legacyMedian(results), olx: olxRow(results) }; // до первого ночного пересчёта не кэшируем надолго
  }
  const { results } = await env.DB.prepare(marketSql(storage)).bind(model, variant).all();
  const row = results.find((r) => r.src === 'market');
  const value = {
    market: row ? { median: Math.round(row.median), p25: Math.round(row.p25), count: row.n } : null,
    olx: olxRow(results),
  };
  marketCache.set(key, { at: Date.now(), value });
  return value;
}

/** @returns {{ median: number, p25: number|null, count: number }|null} */
export async function marketMedian(env, model, storage) {
  return (await priceData(env, model, storage)).market;
}

// --- Признаки мошенничества ---

const SCAM_PHRASES = [
  ['nur versand', 'только отправка почтой'],
  ['nur per versand', 'только отправка почтой'],
  ['versand only', 'только отправка почтой'],
  ['paypal freunde', 'PayPal «для друзей» — без защиты покупателя'],
  ['freunde und familie', 'PayPal «для друзей» — без защиты покупателя'],
  ['friends and family', 'PayPal «для друзей» — без защиты покупателя'],
  ['vorkasse', 'предоплата'],
  ['zahlung im voraus', 'предоплата'],
  ['vorauszahlung', 'предоплата'],
  ['überweisung vorab', 'предоплата переводом'],
  ['western union', 'Western Union'],
  ['moneygram', 'MoneyGram'],
  ['whatsapp', 'просит перейти в WhatsApp'],
  ['telegram', 'просит перейти в Telegram'],
  ['bin im ausland', 'продавец «за границей»'],
  ['zurzeit im ausland', 'продавец «за границей»'],
  ['derzeit im ausland', 'продавец «за границей»'],
  ['bin beruflich unterwegs', 'продавец «в командировке»'],
];

// «Keine Vorkasse», «bitte kein WhatsApp». Знаки препинания не пропускаем: «keine Abholung, nur Versand» — признак.
// Между отрицанием и признаком — только связки: «keine Abholung nur Versand» остаётся признаком.
const SCAM_NEGATION = /(?<![a-zäöü])(?:kein\w*|ohne|nicht)\s+(?:(?:interesse|an|per|via|über|auf|bitte|zahlung|bezahlung|kontakt|anfragen|nachrichten)\s+){0,3}$/;

/** Фраза есть в тексте хотя бы раз без отрицания перед ней. */
function claimed(text, phrase) {
  for (let at = text.indexOf(phrase); at !== -1; at = text.indexOf(phrase, at + 1)) {
    if (!SCAM_NEGATION.test(text.slice(Math.max(0, at - 40), at))) return true;
  }
  return false;
}

/**
 * @returns {{ warnings: string[], dealPercent: number|null }}
 *   dealPercent — на сколько % дешевле медианы (отрицательное — дороже).
 */
export function scamAndDeal(item, market) {
  const warnings = [];
  const text = `${item.title} ${item.description}`.toLowerCase();
  for (const [phrase, label] of SCAM_PHRASES) {
    if (!warnings.includes(label) && claimed(text, phrase)) warnings.push(label);
  }
  let dealPercent = null;
  if (market && item.price != null) {
    dealPercent = Math.round((1 - item.price / market.median) * 100);
    const sealed = /(neu|ovp|versiegelt|verschweißt|verschweisst|sealed)/i.test(item.title);
    if (item.price < market.median * 0.5) warnings.unshift(`цена в 2+ раза ниже обычной (${market.median} €)`);
    else if (sealed && item.price < market.median * 0.7) warnings.unshift('«новый/в плёнке», но намного дешевле рынка');
  }
  return { warnings, dealPercent };
}
