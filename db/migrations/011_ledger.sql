-- Шаг 1 бухгалтера (миграция 011): избранное, покупки, фото, комментарии, диалоги. Только новые таблицы.
CREATE TABLE IF NOT EXISTS favorites (
  id TEXT PRIMARY KEY,                 -- ka:<номер>
  added INTEGER NOT NULL,
  price REAL,                          -- последняя увиденная цена
  next_at INTEGER,                     -- следующая проверка; NULL — объявление снято
  gone_at INTEGER
);
CREATE INDEX IF NOT EXISTS favorites_due ON favorites(next_at) WHERE next_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS shipments (  -- наполняется на шаге 2
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sent_on TEXT,                        -- ГГГГ-ММ-ДД, если известно
  month TEXT NOT NULL,                 -- ГГГГ-ММ
  amount INTEGER NOT NULL CHECK (amount >= 0),          -- центы
  unsplit INTEGER NOT NULL DEFAULT 0 CHECK (unsplit BETWEEN 0 AND amount) -- не разнесено по устройствам (история Excel)
);

CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- № устройства
  source TEXT NOT NULL CHECK (source IN ('ad', 'manual', 'excel')),
  source_key TEXT,                     -- ka:<номер> или excel:<месяц>:<строка>
  status TEXT NOT NULL DEFAULT 'bought' CHECK (status IN ('bought', 'sold')),
  cancelled_at INTEGER,
  category TEXT,
  model TEXT NOT NULL,                 -- ключ каталога; у истории Excel — название из файла
  variant TEXT,
  battery INTEGER CHECK (battery BETWEEN 1 AND 100),
  color TEXT,
  city TEXT, url TEXT, title TEXT, text_de TEXT, text_ru TEXT,
  defects_seller TEXT NOT NULL DEFAULT '[]',  -- JSON: по словам продавца
  defects_ai TEXT NOT NULL DEFAULT '[]',      -- JSON: пометки ИИ по фото
  defects_owner TEXT,                  -- со слов владельца; '' — «дефектов нет»; NULL — не отвечал
  missing TEXT NOT NULL DEFAULT '[]',  -- JSON: что дозаполнить
  remind_at INTEGER,
  forecast TEXT,                       -- JSON: страна, цена и прибыль из карточки, для обучения на шаге 2
  bought_on TEXT,                      -- у истории Excel даты нет
  ad_price INTEGER,                    -- центы
  cost INTEGER NOT NULL CHECK (cost > 0),               -- центы
  shipping INTEGER CHECK (shipping >= 0),               -- центы; NULL — доставка ещё неизвестна
  shipment_id INTEGER REFERENCES shipments(id),
  sold_on TEXT,
  month TEXT,                          -- месяц продажи; у истории Excel — месяц листа
  sale_uah INTEGER,                    -- копейки; NULL — продажа введена сразу в евро
  fx REAL,                             -- ₴ за €
  fx_source TEXT CHECK (fx_source IN ('nbu', 'manual', 'excel')),
  sale INTEGER,                        -- центы, фиксируются в момент продажи
  created INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,  -- растёт при каждом изменении
  shown INTEGER NOT NULL DEFAULT 0,    -- версия, показанная в чате бухгалтера
  sync_at INTEGER,                     -- когда показать; NULL — показана последняя версия
  sync_tries INTEGER NOT NULL DEFAULT 0,
  card_msg INTEGER,                    -- сообщение с карточкой у бухгалтера
  card_state TEXT NOT NULL DEFAULT 'new' CHECK (card_state IN ('new', 'sending', 'shown', 'unknown')),
  CHECK (status = 'bought' OR (sale IS NOT NULL AND month IS NOT NULL)),
  CHECK (cancelled_at IS NULL OR status = 'bought')
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_live ON devices(source_key)
  WHERE source_key IS NOT NULL AND cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS devices_sync ON devices(sync_at) WHERE sync_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_remind ON devices(remind_at) WHERE remind_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_month ON devices(month) WHERE month IS NOT NULL;

CREATE TABLE IF NOT EXISTS device_photos (
  device_id INTEGER NOT NULL REFERENCES devices(id),
  n INTEGER NOT NULL,
  url TEXT NOT NULL,                   -- адрес Kleinanzeigen без ?rule=
  file_id TEXT,                        -- NULL — копии ещё нет
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, n)
);
CREATE TABLE IF NOT EXISTS device_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id),
  at INTEGER NOT NULL, text TEXT NOT NULL, deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS notes_device ON device_notes(device_id);
CREATE TABLE IF NOT EXISTS device_log ( -- история: покупка, правка, отмена
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id),
  at INTEGER NOT NULL, bot TEXT NOT NULL, action TEXT NOT NULL,
  changes TEXT NOT NULL DEFAULT '{}'   -- JSON: было и стало
);
CREATE INDEX IF NOT EXISTS log_device ON device_log(device_id);
CREATE TABLE IF NOT EXISTS dialogs (    -- какой ответ бот сейчас ждёт
  bot TEXT NOT NULL CHECK (bot IN ('search', 'ledger')),
  prompt INTEGER NOT NULL,             -- message_id вопроса
  kind TEXT NOT NULL,                  -- price, variant, battery, defects, note, edit
  ref TEXT NOT NULL,                   -- ka:<номер> до записи покупки, потом № устройства
  at INTEGER NOT NULL,
  PRIMARY KEY (bot, prompt)
);
CREATE TABLE IF NOT EXISTS months (     -- курс месяца из Excel или заданный вручную
  month TEXT PRIMARY KEY, fx REAL
);

CREATE VIEW IF NOT EXISTS deals AS      -- строка сделки, как в Excel
SELECT id, source, model, variant, battery, month, bought_on, sold_on, cost, shipping,
  cost + COALESCE(shipping, 0) AS total, sale_uah, fx, sale,
  sale - cost - COALESCE(shipping, 0) AS profit,
  1.0 * (sale - cost - COALESCE(shipping, 0)) / (cost + COALESCE(shipping, 0)) AS roi,
  shipping IS NULL AS no_shipping
FROM devices WHERE status = 'sold';

-- «Следить» стало избранным: переносим то, за чем уже следили, и не даём очереди прислать эти карточки повторно.
INSERT OR IGNORE INTO favorites(id,added,price,next_at)
  SELECT id, updated, last_price, track FROM inspections WHERE track IS NOT NULL;
UPDATE inspections SET track=NULL, due=CASE WHEN sent IS NULL THEN due END WHERE track IS NOT NULL;
