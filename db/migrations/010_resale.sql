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
