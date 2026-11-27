-- Ночной обход OLX (src/olxsweep.js): рынок OLX.ua по паре модель+вариант, ₴, без выбросов.
-- Применять ДО деплоя: runFeed читает эту таблицу вместе с market.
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
