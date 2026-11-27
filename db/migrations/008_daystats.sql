-- Статистика по дням (27.11.2026): счётчики дня в stats (хранятся навсегда), маржа в items для топ-5 за день.
-- Применять ДО деплоя: runFeed пишет в новые колонки.
ALTER TABLE stats ADD COLUMN deals INTEGER NOT NULL DEFAULT 0;           -- ✅
ALTER TABLE stats ADD COLUMN haggles INTEGER NOT NULL DEFAULT 0;         -- 🤝
ALTER TABLE stats ADD COLUMN suspicious INTEGER NOT NULL DEFAULT 0;      -- оценённые с 🚨
ALTER TABLE stats ADD COLUMN suspicious_good INTEGER NOT NULL DEFAULT 0; -- из них ✅/🤝
ALTER TABLE stats ADD COLUMN defective INTEGER NOT NULL DEFAULT 0;       -- оценённые с 🔧
ALTER TABLE stats ADD COLUMN assessed INTEGER NOT NULL DEFAULT 0;        -- распознано и прошло /price
ALTER TABLE items ADD COLUMN m_pct REAL;  -- маржа при отборе, % (у 🤝 — при цене предложения)
ALTER TABLE items ADD COLUMN m_eur REAL;
CREATE INDEX IF NOT EXISTS items_good ON items(sent_at) WHERE class IN ('deal','haggle');
