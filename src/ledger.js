// Покупки: запись, уточнения, правка, отмена, комментарии и ожидаемые ответы (docs/ledger-step1.md).
// Общий для поискового бота и бухгалтера. Только D1, без Telegram: вопросы задаёт вызывающий и запоминает через saveDialog.
import { alertTerms } from './alerts.js';
import { colorOf } from './color.js';
import { issuePart } from './repair.js';
import { DAY, profile, variantOf } from './resale.js';

// Уточнения задаются по одному в этом порядке. Что не отвечено, лежит в devices.missing.
export const QUESTIONS = ['variant', 'battery', 'defects'];
// Бухгалтер получает карточку после последнего ответа, а при брошенном диалоге — через это время.
export const SYNC_DELAY = 10 * 60000;
const MAX_PHOTOS = 20;
const COLUMNS = { cost: 'cost', variant: 'variant', battery: 'battery', defects: 'defects_owner', color: 'color' };

const PHONE = [64, 128, 256, 512, 1024, 2048];
const CAPACITY = { iphone: PHONE, samsung: PHONE, pixel: PHONE, ipad: [32, ...PHONE], macbook: [...PHONE.slice(1), 4096, 8192] };

/** «300», «300 €», «300,50» → центы; иначе null. «1.200» не угадываем. */
export function parsePrice(text) {
  const m = String(text ?? '').trim().match(/^(\d{1,5})(?:[.,](\d{1,2}))?\s*(?:€|eur|евро)?$/i);
  const cents = m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : 0;
  return cents > 0 ? cents : null;
}

function parseVariant(category, text) {
  const t = text.toLowerCase();
  if (category === 'watch') {
    const m = t.match(/^(gps|lte|cellular)(?:\s+(edelstahl|сталь|titan|титан))?$/);
    if (!m || (m[1] === 'gps' && m[2])) return undefined;
    if (m[1] === 'gps') return 'GPS';
    return 'LTE' + (m[2] ? (/edelstahl|сталь/.test(m[2]) ? ' Edelstahl' : ' Titan') : '');
  }
  if (!CAPACITY[category]) return text.length <= 30 ? text : undefined;
  const m = t.match(/^(\d{1,4})\s*(gb|гб|tb|тб)?(?:\s*(lte|cellular|лте)|\s*wi-?fi)?$/);
  if (!m || (m[3] && category !== 'ipad')) return undefined;
  const n = Number(m[1]);
  // Без единицы терабайты — только 1, 2 и 4: «8» у MacBook похоже на оперативную память.
  const gb = /tb|тб/.test(m[2] || '') || (!m[2] && [1, 2, 4].includes(n)) ? n * 1024 : n;
  if (!CAPACITY[category].includes(gb)) return undefined;
  return (gb >= 1024 ? gb / 1024 + ' TB' : gb + ' GB') + (m[3] ? ' LTE' : '');
}

// «Не знаю», набранное текстом: не значение поля.
const UNKNOWN = /^(?:не ?знаю|не помню|хз|wei(?:ß|ss) (?:ich )?nicht|keine ahnung)[.!]?$/i;

/** Ответ владельца → значение поля; undefined — не понят. */
export function parseValue(field, text, category) {
  const t = String(text ?? '').trim();
  if (!t || UNKNOWN.test(t)) return undefined;
  if (field === 'cost') return parsePrice(t) ?? undefined;
  if (field === 'variant') return parseVariant(category, t);
  if (field === 'battery') {
    const n = Number(t.match(/^(\d{1,3})\s*%?$/)?.[1]);
    return n >= 1 && n <= 100 ? n : undefined;
  }
  // '' — «дефектов нет», в отличие от NULL («не отвечал»).
  if (field === 'defects') return /^(?:нет|нету|нет дефектов|дефектов нет|без дефектов|-|—|keine)\.?$/i.test(t) ? '' : t.slice(0, 500);
  if (field === 'color') return /^(?:нет|-|—)$/i.test(t) ? null : t.slice(0, 30);
  return undefined;
}

// Продавец прямо написал, что дефектов нет. «Ohne Kratzer» сюда не входит: это только про царапины.
// «Nicht (ganz) ohne Mängel» и «Keine Mängel am Akku» — не про всё устройство: спросить.
const NO_DEFECTS =
  /(?<!nicht (?:ganz |völlig |komplett )?)(?<![a-zäöü])(?:mängelfrei|(?:keine(?:rlei)?|ohne|frei von)\s+(?:(?:sichtbaren?|technischen?|optischen?)\s+)?(?:mängel|defekte|schäden|beschädigungen))(?!n?\s+(?:am|an|im|bei|beim)(?![a-zäöü]))/i;
const EXCEPT = /(?<![a-zäöü])(?:außer|ausser|bis auf)(?![a-zäöü])/i;

/** Что спросить после цены: только то, чего нет в карточке или что в ней расходится. */
export function questionsFor({ item, ad, state, textFaults = [], vision, reasons = [] }) {
  const ask = [];
  if (!variantOf(item.model, item.storage)) ask.push('variant');
  if (state.health == null || reasons.includes('ёмкость аккумулятора расходится')) ask.push('battery');
  const text = [item.title, ad?.title, ad?.description || item.description].join('\n');
  const silent = !textFaults.length && (!NO_DEFECTS.test(text) || EXCEPT.test(text));
  const conflict = (vision?.photos || []).some((p) => p.issues.some((i) => i.certain && !textFaults.includes(issuePart(i))));
  if (silent || conflict) ask.push('defects');
  return ask;
}

const day = (now) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** Живая (не отменённая) покупка по объявлению или null. */
export const liveDevice = (db, ref) =>
  db.prepare('SELECT * FROM devices WHERE source_key=? AND cancelled_at IS NULL').bind(ref).first();

const device = (db, id) => db.prepare('SELECT * FROM devices WHERE id=?').bind(id).first();

async function readReport(db, ref) {
  const row = await db.prepare('SELECT report FROM inspections WHERE id=?').bind(ref).first();
  const report = row?.report ? JSON.parse(row.report) : null;
  // Карточка обычного режима (src/feeds.js) состояния не несёт: разбираем текст только теперь, при покупке.
  if (report && !report.state) {
    const { item, ad } = report;
    report.state = profile([item.title, ad?.title, ad?.description || item.description].join('\n'));
    report.textFaults = [...report.state.faults];
  }
  return report;
}

/** «✅ Купил»: exists — уже куплено, nodata — карточка стёрта, ask — спрашивать цену. */
export async function startBuy(db, ref) {
  const live = await liveDevice(db, ref);
  if (live) return { status: 'exists', id: live.id };
  return (await readReport(db, ref)) ? { status: 'ask', kind: 'price', ref } : { status: 'nodata' };
}

// Вопрос и «Исправить» про одно поле — одно ожидание: старое иначе примет число без «Ответить».
// bot = null — в обоих ботах.
const dropField = (db, bot, ref, kind, tail = '') => {
  const field = kind.replace(/^edit:/, '');
  return db
    .prepare('DELETE FROM dialogs WHERE ' + (bot ? 'bot=? AND ' : '') + 'ref=? AND kind IN (?,?)' + tail)
    .bind(...(bot ? [bot] : []), String(ref), field, 'edit:' + field);
};

export const saveDialog = (db, bot, prompt, kind, ref, now = Date.now()) =>
  db.batch([
    dropField(db, bot, ref, kind),
    // Без «Ответить» принимается только последний вопрос: после ответа на него число не должно уйти
    // в прежний, о другом устройстве. Прежние остаются доступны ответом.
    db.prepare('UPDATE dialogs SET at=min(at,?) WHERE bot=?').bind(now - DAY - 1, bot),
    db
      .prepare('INSERT OR REPLACE INTO dialogs(bot,prompt,kind,ref,at) VALUES(?,?,?,?,?)')
      .bind(bot, prompt, kind, String(ref), now),
  ]);

/** Ответом — тот самый вопрос; без «Ответить» — последний заданный, если он открыт и не старше суток. */
export function findDialog(db, bot, replyTo, now = Date.now()) {
  return replyTo
    ? db.prepare('SELECT * FROM dialogs WHERE bot=? AND prompt=?').bind(bot, replyTo).first()
    : db.prepare('SELECT * FROM dialogs WHERE bot=? AND at>=? ORDER BY at DESC, prompt DESC LIMIT 1').bind(bot, now - DAY).first();
}

function photoUrls({ item, ad }) {
  const urls = (ad?.photos?.length ? ad.photos : [item.image])
    .map((u) => String(u || '').split('?')[0])
    .filter((u) => u.startsWith('https://img.kleinanzeigen.de/'));
  return [...new Set(urls)].slice(0, MAX_PHOTOS);
}

/** Записывает покупку одной транзакцией. Повтор и второй клик дают ту же запись. */
export async function buy(db, bot, ref, cost, now = Date.now()) {
  const report = await readReport(db, ref);
  if (!report) {
    const live = await liveDevice(db, ref);
    return live ? { status: 'exists', id: live.id } : { status: 'nodata' };
  }
  const { item, ad, state, vision } = report;
  const missing = questionsFor(report);
  const terms = report.alert || alertTerms(report);
  const aiDefects = (vision?.photos || []).flatMap((p) =>
    p.issues.map((i) => ({ n: p.n, part: issuePart(i), certain: i.certain, note: i.note })),
  );
  const description = ad?.description || item.description || '';
  const row = {
    source: 'ad',
    source_key: ref,
    category: item.category ?? null,
    model: item.model,
    variant: item.storage ?? null,
    battery: state.health ?? null,
    color: colorOf(ad?.title || item.title, description),
    city: item.location ?? null,
    url: item.url ?? null,
    title: ad?.title || item.title || null,
    text_de: description,
    text_ru: vision?.summary || null,
    defects_seller: JSON.stringify(report.textFaults || []),
    defects_ai: JSON.stringify(aiDefects),
    missing: JSON.stringify(missing),
    remind_at: missing.length ? now + DAY : null,
    forecast: terms ? JSON.stringify({ country: terms.country, price: terms.price, profit: terms.profit }) : null,
    bought_on: day(now),
    ad_price: item.price > 0 ? Math.round(item.price * 100) : null,
    cost,
    created: now,
    sync_at: missing.length ? now + SYNC_DELAY : now,
  };
  const keys = Object.keys(row);
  // changes() — сколько строк изменил предыдущий запрос той же транзакции: журнал и фото пишет только тот, кто создал запись.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO devices(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})
         ON CONFLICT(source_key) WHERE source_key IS NOT NULL AND cancelled_at IS NULL DO NOTHING RETURNING id`,
      )
      .bind(...Object.values(row)),
    db
      .prepare(
        `INSERT INTO device_log(device_id,at,bot,action,changes)
         SELECT id,?,?,'buy',? FROM devices WHERE source_key=? AND cancelled_at IS NULL AND changes()>0`,
      )
      .bind(now, bot, JSON.stringify({ cost: [null, cost] }), ref),
    db
      .prepare(
        `INSERT INTO device_photos(device_id,n,url)
         SELECT d.id,p.key+1,p.value FROM devices d, json_each(?) p
         WHERE d.source_key=? AND d.cancelled_at IS NULL AND changes()>0`,
      )
      .bind(JSON.stringify(photoUrls(report)), ref),
    db.prepare('DELETE FROM favorites WHERE id=?').bind(ref),
    db.prepare("DELETE FROM dialogs WHERE ref=? AND kind='price'").bind(ref),
  ]);
  const id = inserted.results[0]?.id;
  if (!id) {
    const live = await liveDevice(db, ref);
    // Второй бот успел отменить прежнюю запись: эта сумма не записана, спросить заново.
    return live ? { status: 'exists', id: live.id } : { status: 'retry', kind: 'price', ref };
  }
  return { status: 'bought', id, next: missing[0] ?? null };
}

// Пока идёт отправка (card_state='sending'), sync_at не трогаем: второй вызов принял бы её за оборванную.
// final — показать сразу; иначе не откладываем и не ускоряем уже назначенную передачу.
const SYNC = `version=version+1,
  sync_at=CASE WHEN card_state='sending' THEN sync_at WHEN ? THEN ? ELSE COALESCE(sync_at,?) END,
  sync_tries=CASE WHEN card_state='sending' THEN sync_tries ELSE 0 END`;
const OPEN = "status='bought' AND cancelled_at IS NULL";
const HAS_DIALOG = 'EXISTS(SELECT 1 FROM dialogs WHERE bot=? AND prompt=?)';
const dropDialog = (db, dialog) => db.prepare('DELETE FROM dialogs WHERE bot=? AND prompt=?').bind(dialog.bot, dialog.prompt);

const after = (missing, kind) => missing.find((k) => QUESTIONS.indexOf(k) > QUESTIONS.indexOf(kind)) ?? null;

// Одно поле открытой покупки. С dialog ответ применяется один раз.
async function change(db, bot, id, field, text, now, { dialog = null, question = false } = {}) {
  // Повтор — только если запись успели изменить между чтением и записью.
  for (let attempt = 0; attempt < 3; attempt++) {
    const d = await device(db, id);
    if (!d || d.status !== 'bought' || d.cancelled_at) {
      if (dialog) await dropDialog(db, dialog).run();
      return { status: 'closed', id };
    }
    const value = parseValue(field, text, d.category);
    if (value === undefined) return { status: 'retry', kind: dialog?.kind ?? field, ref: String(id), id };
    const before = JSON.parse(d.missing);
    const missing = before.filter((k) => k !== field);
    const next = question ? after(before, field) : null;
    const column = COLUMNS[field];
    const update = db
      .prepare(
        `UPDATE devices SET ${column}=?, missing=?, remind_at=CASE WHEN ? THEN remind_at END, ${SYNC}
         WHERE id=? AND version=? AND ${OPEN}${dialog ? ' AND ' + HAS_DIALOG : ''} RETURNING id`,
      )
      .bind(
        value,
        JSON.stringify(missing),
        missing.length ? 1 : 0,
        next ? 0 : 1,
        now,
        now,
        id,
        d.version,
        ...(dialog ? [dialog.bot, dialog.prompt] : []),
      );
    const writes = [
      update,
      db
        .prepare("INSERT INTO device_log(device_id,at,bot,action,changes) SELECT ?,?,?,'edit',? WHERE changes()>0")
        .bind(id, now, bot, JSON.stringify({ [field]: [d[column], value] })),
    ];
    writes.push(dropField(db, null, id, field, ' AND changes()>0'));
    const [updated] = await db.batch(writes);
    if (updated.results.length) return { status: 'saved', id, next };
    if (dialog && !(await findDialog(db, dialog.bot, dialog.prompt))) return { status: 'done', id };
  }
  throw new Error('ledger: запись меняется одновременно');
}

/** «✏️ Исправить»: field — cost, variant, battery, defects или color; text — как написал владелец. */
export const editDevice = (db, bot, id, field, text, now = Date.now()) => change(db, bot, id, field, text, now);

/** Комментарий можно добавить в любой момент, в том числе после продажи. */
export async function addNote(db, bot, id, text, now = Date.now(), dialog = null) {
  const note = String(text ?? '').trim().slice(0, 1000);
  if (!note) return { status: 'retry', kind: 'note', ref: String(id), id };
  const writes = [
    db
      .prepare(
        `INSERT INTO device_notes(device_id,at,text) SELECT id,?,? FROM devices
         WHERE id=?${dialog ? ' AND ' + HAS_DIALOG : ''} RETURNING id`,
      )
      .bind(now, note, id, ...(dialog ? [dialog.bot, dialog.prompt] : [])),
    db.prepare(`UPDATE devices SET ${SYNC} WHERE id=? AND changes()>0`).bind(1, now, now, id),
  ];
  if (dialog) writes.push(dropDialog(db, dialog));
  const [added] = await db.batch(writes);
  return { status: added.results.length ? 'saved' : 'done', id };
}

/** «❌ Отменить»: запись остаётся в истории, объявление можно купить снова. */
export async function cancelDevice(db, bot, id, now = Date.now()) {
  const [cancelled] = await db.batch([
    db
      .prepare(`UPDATE devices SET cancelled_at=?, remind_at=NULL, ${SYNC} WHERE id=? AND ${OPEN} RETURNING id`)
      .bind(now, 1, now, now, id),
    db
      .prepare("INSERT INTO device_log(device_id,at,bot,action) SELECT ?,?,?,'cancel' WHERE changes()>0")
      .bind(id, now, bot),
    db
      .prepare(
        `DELETE FROM dialogs WHERE (ref=? OR (kind='price' AND ref=(SELECT source_key FROM devices WHERE id=?)))
         AND changes()>0`,
      )
      .bind(String(id), id),
  ]);
  return { status: cancelled.results.length ? 'cancelled' : 'closed', id };
}

/** «Прислать ещё раз»: только когда Telegram не подтвердил карточку и отправка сейчас не идёт. */
export const resendCard = async (db, id, now = Date.now()) =>
  Boolean(
    await db
      .prepare(
        `UPDATE devices SET card_state='new', sync_at=?, sync_tries=0
         WHERE id=? AND card_state='unknown' AND card_msg IS NULL AND cancelled_at IS NULL RETURNING id`,
      )
      .bind(now, id)
      .first(),
  );

/** Нажата кнопка под неподтверждённой карточкой: значит, она дошла, и её можно обновлять. */
export const adoptCard = async (db, id, message, now = Date.now()) =>
  Boolean(
    await db
      .prepare(
        `UPDATE devices SET card_msg=?, card_state='shown', sync_at=?, sync_tries=0
         WHERE id=? AND card_state='unknown' AND card_msg IS NULL RETURNING id`,
      )
      .bind(message, now, id)
      .first(),
  );

/**
 * Текстовый ответ на вопрос из dialogs. Статусы: bought, exists, nodata, saved, retry (переспросить),
 * closed (покупка отменена или продана), done (на вопрос уже ответили). next — какой вопрос задать дальше.
 */
export async function answer(db, dialog, text, now = Date.now()) {
  const { bot, kind, ref } = dialog;
  if (kind === 'price') {
    const cost = parsePrice(text);
    return cost ? buy(db, bot, ref, cost, now) : { status: 'retry', kind, ref };
  }
  const id = Number(ref);
  if (kind === 'note') return addNote(db, bot, id, text, now, dialog);
  if (kind.startsWith('edit:')) return change(db, bot, id, kind.slice(5), text, now, { dialog });
  if (UNKNOWN.test(String(text ?? '').trim())) return skip(db, dialog, now);
  return change(db, bot, id, kind, text, now, { dialog, question: true });
}

/** «Не знаю»: вопрос остаётся в missing, переходим к следующему. */
export async function skip(db, dialog, now = Date.now()) {
  const id = Number(dialog.ref);
  if (!QUESTIONS.includes(dialog.kind)) return { status: 'done', id };
  const d = await device(db, id);
  const next = d ? after(JSON.parse(d.missing), dialog.kind) : null;
  const writes = [];
  if (!next)
    writes.push(
      db
        .prepare(
          `UPDATE devices SET sync_at=? WHERE id=? AND sync_at IS NOT NULL AND card_state<>'sending' AND ${HAS_DIALOG}`,
        )
        .bind(now, id, dialog.bot, dialog.prompt),
    );
  writes.push(db.prepare('DELETE FROM dialogs WHERE bot=? AND prompt=? RETURNING prompt').bind(dialog.bot, dialog.prompt));
  const results = await db.batch(writes);
  if (!results.at(-1).results.length) return { status: 'done', id };
  return { status: d && !d.cancelled_at && d.status === 'bought' ? 'saved' : 'closed', id, next };
}
