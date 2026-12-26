-- Хранилище бота (Cloudflare D1).
-- Региональные ленты: состояние каждой ленты (порог и последние номера объявлений).
CREATE TABLE IF NOT EXISTS feeds (
  feed TEXT PRIMARY KEY,                -- ph-be, tab-hh, mac-mv, aw-be … (src/feeds.js)
  floor INTEGER NOT NULL DEFAULT 0,     -- номера объявлений не выше порога — старые
  recent TEXT NOT NULL DEFAULT '[]',    -- JSON: последние ~40 номеров выше порога
  page INTEGER NOT NULL DEFAULT 1,      -- > 1 — идёт дочитывание следующих страниц
  pending INTEGER NOT NULL DEFAULT 0,   -- 1 — страница переполнена и обработана не вся: после неё нужна следующая
  initialized INTEGER NOT NULL DEFAULT 0,
  last_ok INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  alerted INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stats (
  day TEXT NOT NULL,            -- YYYY-MM-DD по Берлину
  city TEXT NOT NULL,           -- id ленты (исторически — город)
  checks INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0,      -- ✅ + 🤝 (в наблюдении — «прислал бы»)
  deals INTEGER NOT NULL DEFAULT 0,           -- ✅
  haggles INTEGER NOT NULL DEFAULT 0,         -- 🤝
  suspicious INTEGER NOT NULL DEFAULT 0,      -- оценённые с 🚨
  suspicious_good INTEGER NOT NULL DEFAULT 0, -- из них ✅/🤝
  defective INTEGER NOT NULL DEFAULT 0,       -- оценённые с 🔧
  assessed INTEGER NOT NULL DEFAULT 0,        -- распознано и прошло /price
  PRIMARY KEY (day, city)
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  city TEXT NOT NULL,            -- id ленты
  model TEXT,
  storage TEXT,
  battery INTEGER,
  price REAL,
  negotiable INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  location TEXT,
  url TEXT,
  sent_at INTEGER NOT NULL,
  msg_id INTEGER,                -- NULL — не присылалось (режим наблюдения)
  status TEXT NOT NULL DEFAULT 'new',
  class TEXT,                    -- deal | haggle | low | high | nomed | flag (src/select.js, evaluate)
  next_at INTEGER,               -- этап 5 («давно висят»): когда перепроверить; NULL — не кандидат
  check_n INTEGER NOT NULL DEFAULT 0,
  cur_price REAL,
  checked_at INTEGER,
  gone INTEGER NOT NULL DEFAULT 0,
  top_price REAL,
  s_offer REAL,
  s_pct REAL,
  m_pct REAL,                    -- маржа при отборе, % (топ за день, src/daystats.js)
  m_eur REAL
);
CREATE INDEX IF NOT EXISTS items_city_sent ON items(city, sent_at);

-- Настройки (фильтр цены и т.п.), значение — JSON.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Цены всех распознанных объявлений (для медианы рынка и защиты от мошенников).
CREATE TABLE IF NOT EXISTS prices (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  storage TEXT,
  price REAL NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS prices_model ON prices(model, storage, seen_at);
-- Медианы рынка: пересчёт раз в ночь из prices (storage = '*' — модель с любой памятью; model = '_meta' — отметка пересчёта).
CREATE TABLE IF NOT EXISTS market (
  model TEXT NOT NULL,
  storage TEXT NOT NULL,
  median REAL NOT NULL,
  p25 REAL NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (model, storage)
);

-- Индексы под ежесуточную чистку.
CREATE INDEX IF NOT EXISTS prices_seen_at ON prices(seen_at);
CREATE INDEX IF NOT EXISTS items_sent_at ON items(sent_at);
CREATE INDEX IF NOT EXISTS items_next ON items(next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_checked ON items(checked_at) WHERE checked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS items_good ON items(sent_at) WHERE class IN ('deal','haggle');

-- Рынок OLX по ночному обходу (src/olxsweep.js).
CREATE TABLE IF NOT EXISTS olx (
  model TEXT NOT NULL,
  storage TEXT NOT NULL,        -- как в market; '*' — только модели без вариантов (Apple Watch Ultra)
  n INTEGER NOT NULL,           -- похожих объявлений в последнем успешном ответе
  p25 INTEGER,
  median INTEGER,
  updated_at INTEGER,           -- последний успешный ответ
  tried_at INTEGER NOT NULL,    -- последняя попытка (успех или отказ), по ней идёт очередь
  error TEXT,                   -- NULL | 'partial' (одна страница из двух) | причина отказа
  fails INTEGER NOT NULL DEFAULT 0, -- неудач подряд
  PRIMARY KEY (model, storage)
);

-- Добавляем только новые таблицы. Старые настройки и историю сохраняем.
CREATE TABLE IF NOT EXISTS samples (
  country TEXT NOT NULL, ad TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
  faults TEXT NOT NULL, health INTEGER, price INTEGER NOT NULL, url TEXT NOT NULL,
  first_at INTEGER NOT NULL, seen INTEGER NOT NULL, initial INTEGER NOT NULL,
  PRIMARY KEY(country,ad)
);
CREATE INDEX IF NOT EXISTS sample_match ON samples(country,model,variant,faults,seen);
CREATE INDEX IF NOT EXISTS sample_expiry ON samples(seen);
CREATE TABLE IF NOT EXISTS inspections (
  id TEXT PRIMARY KEY, data TEXT NOT NULL, due INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
  report TEXT, sent INTEGER, track INTEGER, last_price REAL, updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inspect_queue ON inspections(due) WHERE due IS NOT NULL;
CREATE INDEX IF NOT EXISTS inspect_watch ON inspections(track) WHERE track IS NOT NULL;
CREATE INDEX IF NOT EXISTS inspect_expiry ON inspections(updated);
CREATE INDEX IF NOT EXISTS inspect_messages ON inspections(sent);
CREATE TABLE IF NOT EXISTS photo_matches (
  digest TEXT NOT NULL, ad TEXT NOT NULL, seller TEXT, seen INTEGER NOT NULL,
  PRIMARY KEY(digest, ad)
);
CREATE INDEX IF NOT EXISTS photo_expiry ON photo_matches(seen);
CREATE TABLE IF NOT EXISTS free_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY, model TEXT NOT NULL, variant TEXT, city TEXT, bought INTEGER NOT NULL,
  cost REAL NOT NULL, forecast REAL, stage TEXT NOT NULL, sold INTEGER, revenue REAL, country TEXT, extra REAL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, reason TEXT NOT NULL, at INTEGER NOT NULL);
