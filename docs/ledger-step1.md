# Шаг 1: избранное, «Купил», комментарии, передача бухгалтеру

Технический план к [сценарию](ledger-scenario.md). Статус: согласован владельцем 31.12.2026. Этапы A, B и C написаны, ничего не выложено; впереди D.

## Решения

| Вопрос | Решение | Почему |
|---|---|---|
| Где живёт бухгалтер | Отдельный Worker `iphone-alert-ledger` в том же аккаунте Cloudflare, код в этом же репозитории | Поиск уже на грани 10 мс CPU. Каталог моделей и схема общие |
| Где данные | Та же D1 `iphone-alert-bot`, новые таблицы | Покупка записана один раз, расходиться нечему |
| Что значит «передать» | Прислать карточку и фото в чат бухгалтера. Сама покупка к этому моменту уже в D1 | Сбой Telegram не теряет покупку и не удваивает деньги |
| Cron | Новых нет: все 5 заняты. Минутный cron поиска вызывает бухгалтера через service binding | Лимит бесплатного тарифа |
| Фото | Копии в Telegram у бота-бухгалтера (выбор владельца 31.12). В D1 хранится `file_id` | Бесплатно, без подписки R2 |
| Деньги | Целые центы и копейки | Суммы сходятся без ошибок округления |
| Старые незакоммиченные правки | Отдельный коммит до начала работы, после всех тестов (выбор владельца 31.12) | Шаг 1 меняет те же файлы |

`file_id` принадлежит одному боту, другому его передать нельзя. Поэтому альбом загружает сам бухгалтер, и веб потом читает фото его токеном. Telegram сжимает снимки и не обещает хранить их вечно. Если удалить бота, копии пропадут.

## Схема: миграция 011

Файл `db/migrations/011_ledger.sql`, то же дописать в `db/schema.sql`. Новые таблицы; из старых данных меняется только `inspections`: объявления из «Следить» (`track`) переносятся в `favorites`, и очередь не присылает их повторно.

```sql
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
```

### Где лежат показатели Excel

| Показатель | Откуда |
|---|---|
| Сделка целиком | `deals`: `cost`, `shipping` («Доп. затраты»), `total`, `sale_uah`, `sale`, `profit`, `roi` |
| № | `devices.id`; номер внутри месяца считается при выводе |
| Месяц: число продаж, выручка | `deals` по `month` |
| Месяц: доставка перевозчика | `shipments.unsplit` за месяц плюс `shipping` проданных устройств |
| Месяц: затраты, прибыль, ROI | суммы `deals` с учётом `shipments.unsplit` |
| Месяц: курс | `months.fx`, иначе средний `fx` продаж месяца |
| Месяц: лучший ROI | `max(roi)` по `deals` |
| Период: средняя прибыль, активные месяцы | итог по месяцам, `count(DISTINCT month)` |
| Рейтинг и лидер | `deals` с `ORDER BY` по `roi`, `profit`, `sale`, `total` или `cost` |

В Excel доставка декабря записана одной суммой на месяц. Она ложится в `shipments.unsplit`, поэтому прибыль месяца её учитывает, а рейтинг устройств нет, как и в файле.

Проверено 31.12 на временной базе SQLite поверх `db/schema.sql`: повторное применение безопасно, все показатели обоих месяцев и сводки совпали с Excel до 0,03 €, повторный импорт и повторная покупка дублей не дают.

**Отложено до шага 2:** в какой месяц относить устройство, купленное в одном месяце и проданное в другом. В схеме есть обе даты, план предполагает месяц продажи. Капитал тоже добавит шаг 2 отдельной миграцией: свободная сумма и дата, от которой считать.

## Как работает покупка

1. **«✅ Купил»** (`buy:<id>`). Если по объявлению уже есть живая покупка, бот открывает её и новую не создаёт. Иначе спрашивает цену с `force_reply` и пишет строку в `dialogs`.
2. **Цена.** Принимаются `300`, `300 €`, `300,50`. Непонятный ответ — повторный вопрос. Покупка записывается **сразу после цены**, поэтому брошенный диалог её не теряет.
3. **Запись одной транзакцией** (`DB.batch`): `devices`, `device_photos` (все адреса из `report.ad.photos`, до 20), `device_log`, удаление из `favorites` и `dialogs`. Повтор гасит индекс `devices_live` через `ON CONFLICT … DO NOTHING`. `INSERT OR IGNORE` не использовать: он скрывает и нарушения `CHECK`.
4. **Уточнения.** Вопросы идут по одному, с кнопкой «Не знаю»:
   - память, если `item.storage` пуст и у категории есть варианты;
   - АКБ, если `state.health` пуст или есть причина «ёмкость аккумулятора расходится»;
   - дефекты, если `textFaults` пуст и продавец прямо не написал, что их нет, либо уверенная пометка ИИ не совпадает с текстом. Есть кнопка «Дефектов нет».
5. **Итог**: краткая карточка с кнопками «💬 Комментарий», «✏️ Исправить», «❌ Отменить». Неотвеченное попадает в `missing`, `remind_at` = +24 ч.
6. **Передача** назначается на +10 минут, а после последнего ответа сразу. Так бухгалтер получает уже заполненную карточку.

Ответ привязан к вопросу через `dialogs.prompt`, поэтому две покупки подряд не перепутаются. Текст без «Ответить» относится только к последнему заданному вопросу бота, пока он открыт и не старше суток; на прежние отвечают через «Ответить». Команды с `/` и фото в ответ на `#photo…` работают как раньше.

Карточки старше 30 дней уже стёрты из `inspections`. Для них бот честно отвечает, что данных нет. Вручную такую технику можно будет добавить на шаге 2.

## Передача без дублей

Очереди сообщений нет. У устройства есть `version` (что записано) и `shown` (что показано у бухгалтера). Любая правка из любого бота увеличивает `version` и ставит `sync_at`.

`LEDGER.push(id)` поиск вызывает сразу после записи, `LEDGER.tick()` — раз в минуту как страховку; он же отправляет одно напоминание. Показ у обоих одинаковый:

1. **Захват**: `UPDATE devices SET sync_at = now + 5 мин, sync_tries = sync_tries + 1 … RETURNING *`. Второй одновременный вызов строку не получит. Правка на `sending` увеличивает `version`, но `sync_at` не трогает: иначе второй вызов принял бы идущую отправку за оборванную.
2. **Карточка.** Есть `card_msg` — `editMessageText`, повтор безопасен. Нет — сначала `card_state = 'sending'`, потом `sendMessage`.
3. **Фото** с пустым `file_id` — альбомами до 10 штук (`sendMediaGroup`), одно фото через `sendPhoto`, размер `$_57.JPG`, без звука. Отказ на альбом — те же фото по одному. Фото не ждут карточку: они копируются, даже если она не подтверждена. Повтор неудавшегося фото — только после паузы, частые правки попытки не тратят.
4. **Завершение**: `shown` = показанная версия. Если `version` за это время вырос, `sync_at` = сейчас, иначе NULL.

| Что случилось | Что делаем |
|---|---|
| Telegram отказал (4xx, 429) | карточка точно не дошла: `new`, повтор через 5, 15, 60 минут |
| Нет ответа, 5xx, обрыв на `sending` | дошла ли, неизвестно: `unknown`, сама карточка не повторяется. В поисковом боте строка «Бухгалтер не подтвердил» и кнопка «Прислать ещё раз» |
| Фото не подтверждены | до 3 попыток. Возможен повтор снимка в чате: это лучше потерянной копии |
| Фото на сайте уже нет | пометка «сохранено N из M» |
| Telegram не принимает ничего (401, 403, 404, 429, «chat not found») | фото не отправляем и попытки не тратим, повтор всего позже |
| Нажата кнопка под карточкой `unknown` | значит, она дошла: её номер запоминается, дальше она обновляется |
| Карточку удалили в чате | при следующей правке придёт одна новая |
| Покупку отменили раньше, чем показали | бухгалтеру она не отправляется |
| Бухгалтер ещё не создан или упал | покупка в D1, карточка придёт позже |
| Работает резервный Worker | он в другом аккаунте и бухгалтера не вызывает, только пишет в D1. Карточку отправит основной |

В проверке 31.12 из 9 снятых объявлений возрастом около 4,5 суток фото ещё отдавали 8, одно ответило 404. Поэтому копируем в момент покупки.

**Общий `update_id`.** `claimUpdate` хранит номера обновлений Telegram в `settings` под `ha:update:`. У второго бота свои номера, и при совпадении его сообщение молча пропадёт. Бухгалтеру нужен свой префикс `led:update:` и своя строка в ночной чистке.

## Избранное

- Кнопка «⭐ В избранное» (`fav:<id>`), повторное нажатие убирает. Кнопка `track:` в старых карточках делает то же.
- Проверка примерно раз в 6 часов, как у «Следить»: каждую пятую минуту `Review.run` берёт одно просроченное избранное вместо карточки из очереди. Страниц за запуск по-прежнему одна. Хватает на 72 объявления.
- Цена ниже прошлой — сообщение «было → стало» с кнопками, без ИИ и без отбора. Выше — просто запоминается. Объявление снято — одно сообщение, проверки прекращаются, строка остаётся в списке. Ошибка сайта снятием не считается.
- Новая цена записывается до отправки, поэтому обрыв не даёт повторов.
- Не зависит от `/mode` и `/price`: владелец сам выбрал это объявление. С 22:00 до 08:00 без звука.
- Купленное из избранного убирается. Ночная чистка `inspections` пропускает избранное, чтобы «Купил» работал и через месяц.

## Бот-бухгалтер на шаге 1

- Карточка: модель, память, АКБ, цвет, цена и торг, город, дата, дефекты по трём источникам, комментарии, «дозаполнить», ссылка. Описание и перевод — свёрнутой цитатой.
- Кнопки: «💬 Комментарий», «✏️ Исправить» (цена, память, АКБ, дефекты, цвет), «❌ Отменить» с подтверждением. `/stock` — купленное.
- Напоминание о незаполненном присылает бухгалтер, один раз. `remind_at` обнуляется до отправки.
- Доставка, продажа, свободный текст и голос — шаг 2. На них бот отвечает, что это появится позже.
- Отвечает только на `TELEGRAM_CHAT_ID`. Webhook проверяется секретом в заголовке.

## Файлы

| Файл | Что |
|---|---|
| `db/migrations/011_ledger.sql`, `db/schema.sql` | схема |
| `src/ledger.js` (новый) | покупка, правка, отмена, комментарии, диалоги. Общий для двух ботов |
| `src/ledger-sync.js` (новый) | захват, карточка, фото, напоминания |
| `src/ledger-chat.js` (новый) | кнопки `d:…`, ответы на вопросы, `/stock`. Общий для двух ботов |
| `src/ledger-bot.js` (новый) | webhook бухгалтера, `/setup`, команды |
| `src/ledger-worker.js`, `wrangler.ledger.toml` (новые) | точка входа `Sync` (`push`, `tick`) и `fetch` |
| `src/favorites.js` (новый) | избранное и его проверка |
| `src/color.js` (новый) | цвет из немецкого текста |
| `src/trading.js`, `src/commands.js` | убрать `/buy`, `/sold`, `/portfolio`, добавить `/favorites`, `/bought`, ответы на вопросы |
| `src/inspection.js` | кнопка «⭐», убрать ветку `track` из `processOne` |
| `src/worker.js`, `src/standby.js`, `wrangler.toml` | вызов бухгалтера, чистка, префикс `claimUpdate`, `[[services]]` |

Таблица `trades` пуста (проверено 31.12) и больше не используется. Удалит её отдельная миграция после выкладки: старый код обращается к ней до самого deploy.

## Тесты

Новые `scripts/test_ledger.js`, `scripts/test_ledger_sync.js`, `scripts/test_favorites.js` на `node:sqlite` с заглушкой Telegram. Данные вымышленные.

- **Схема:** миграция 011 поверх 010 и `schema.sql` дают одинаковые таблицы. Повторный запуск безопасен. Проданное без суммы и отмена проданного отклоняются.
- **Показатели:** вымышленный набор на два месяца (продажи в ₴ и в €, доставка разнесённая и общая) даёт все показатели из таблицы выше.
- **Покупка:** полное объявление — один вопрос; без АКБ и памяти — три; противоречие фото и текста; «Не знаю»; брошенный диалог; два клика и два одновременных ответа — одна покупка; две покупки сразу не путаются; после отмены можно купить снова.
- **Передача:** два одновременных `push`; 400, 429, таймаут, обрыв после отправки; правка во время показа; фото 1, 10, 11 и 20 штук; одно битое в альбоме; бухгалтера нет; запись через резерв.
- **Одинаковый `update_id`** у двух ботов: обрабатываются оба.
- **Избранное:** снижение, рост, снятие, ошибка сайта, повторный запуск, старая кнопка `track:`, чистка через 30 дней.
- **Напоминание:** одно, после заполнения не приходит.
- **Прежнее поведение:** `scripts/test_resale.js` и `scripts/test_standby.js` обновить под новые кнопки, остальные тесты без изменений.

До выкладки замерить `cpuTime`: минутный cron поиска не должен стать тяжелее, у бухгалтера цель до 10 мс.

## Порядок работ

| Этап | Результат | Уровень |
|---|---|---|
| A | Коммит старых правок. Миграция 011, `ledger.js`, цвет, тесты схемы и покупки | standard |
| B | Бухгалтер: Worker, передача, фото, напоминания, тесты | strong: одновременные вызовы и риск потери данных |
| C | Избранное, кнопки и команды поискового бота, README и AGENTS | standard |
| D | Выкладка и проверка на телефоне | standard |

**Выкладка**, каждый пункт с разрешения владельца:

1. Владелец создаёт бота в @BotFather, нажимает в нём `/start` и сам вводит секреты: `npx wrangler secret put TELEGRAM_TOKEN --config wrangler.ledger.toml`, затем `TELEGRAM_CHAT_ID`, `WEBHOOK_SECRET`, `RUN_KEY`.
2. Миграция 011 на рабочей D1.
3. Deploy бухгалтера, затем поиска, затем резерва. Обратный порядок не пройдёт: `[[services]]` требует существующий Worker.
4. `/setup` бухгалтера, `/menu` поиска.
5. Одна настоящая покупка от кнопки до карточки с фото.

**Откат:** вернуть прежние версии Worker. Новые таблицы старому коду не мешают, данные остаются.
