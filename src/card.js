// Карточка ✅/🤝: страница объявления, аккаунт продавца, перевод описания, сообщение с коллажем фото.
// Страница открывается только для тех, кого собираемся прислать, и не больше MAX_PAGES_PER_RUN за запуск
// (10 мс CPU и 50 подзапросов: на карточку — до 2 запросов страницы, MAX_CHUNKS переводов и 3 вызова Telegram).
// Тест — scripts/test_card.js.

import { parseAdPage, photoUrl } from './adpage.js';
import { call, escapeHtml } from './telegram.js';

export const MAX_PAGES_PER_RUN = 2;
const NEW_ACCOUNT_DAYS = 30;
const MAX_PHOTOS = 5;
const DESC_LIMIT = 1100; // знаков описания в карточке: всё сообщение должно уложиться в 4096
const TRANSLATION_LIMIT = 1300;
// Модель обрывает ответ на 200 токенах без ошибки (замер 26.11) — переводим короткими кусками.
const CHUNK = 350;
const MAX_CHUNKS = 6;
const AI_TIMEOUT_MS = 15000;
const RICH_TIMEOUT_MS = 30000; // Telegram сам скачивает фото коллажа
const MODEL = '@cf/meta/m2m100-1.2b';
const DAY = 24 * 3600 * 1000;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const REDIRECTS = [301, 302, 303, 307, 308];
const PERMANENT = [301, 308];
const CATEGORY_RE = /\/(?:k0)?c\d+/; // «/s-handy-telekom/c173» — сюда ведёт снятое объявление
const PAGE_TIMEOUT_MS = 10000;

// --- Страница объявления ---

/**
 * { status: 'ok', ad } | { status: 'gone' } | { status: 'error' }; http — код последнего ответа (нет — не ответил).
 * 301 бывает и у живого объявления (на канонический адрес с тем же номером) — по нему переходим один раз, и только
 * на https://www.kleinanzeigen.de/s-anzeige/… (адрес объявления может прийти и от MCP).
 */
export async function fetchAdPage(item) {
  const num = String(item.id).replace(/^ka:/, '');
  const request = (url) =>
    fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'de-DE,de;q=0.9' },
      redirect: 'manual',
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
  try {
    let r = await request(item.url);
    if (REDIRECTS.includes(r.status)) {
      const location = r.headers.get('Location') || '';
      // Прочие перенаправления (проверка на бота, согласие, работы) — сбой, а не «снято»: объявление не теряем.
      if (!location) return { status: 'error', http: r.status }; // пустой Location вёл бы на тот же адрес
      const target = new URL(location, item.url);
      const sameAd =
        target.origin === 'https://www.kleinanzeigen.de' && target.pathname.startsWith('/s-anzeige/') && target.pathname.includes(`/${num}-`);
      if (!sameAd) return { status: PERMANENT.includes(r.status) && CATEGORY_RE.test(location) ? 'gone' : 'error', http: r.status };
      r = await request(target.href);
    }
    const http = r.status;
    if (http === 404 || http === 410) return { status: 'gone', http };
    if (http !== 200) return { status: 'error', http };
    const ad = parseAdPage(await r.text());
    if (!ad) return { status: 'error', http };
    return ad.paused || ad.deleted ? { status: 'gone', http } : { status: 'ok', ad, http };
  } catch (e) {
    console.error('ad page failed', item.id, e);
    return { status: 'error' };
  }
}

/** Объявление с полным описанием и ценой со страницы (в карточке ленты описание обрезано). */
export function withPage(item, ad) {
  return {
    ...item,
    description: ad.description || item.description,
    price: ad.price ?? item.price,
    negotiable: ad.price != null ? ad.negotiable : item.negotiable,
  };
}

// --- Аккаунт продавца ---

const deDate = (iso) => iso.split('-').reverse().join('.');

// Вес сортирует только устройства одного класса состояния. Отметки не отменяют риск.
export function sellerCheck(ad, price, market, now = Date.now()) {
  const since = ad.sellerSince;
  const registered = Date.parse(since + 'T00:00:00Z');
  const valid = Number.isFinite(registered) && new Date(registered).toISOString().slice(0, 10) === since && registered <= now + DAY;
  const age = valid ? Math.max(0, Math.floor((now - registered) / DAY)) : null;
  const fresh = age != null && age < NEW_ACCOUNT_DAYS;
  const rating = ad.sellerRating;
  const poor = rating === 'NA JA';
  const history = age >= 365 ? 2 : age >= 90 ? 1 : 0;
  const feedback = rating === 'TOP' ? 6 : rating === 'OK' ? 3 : 0;
  const degree = ['', '', 'очень ', 'особенно '];
  const marks = [ad.friendly && degree[ad.friendly] + 'дружелюбный', ad.reliable && degree[ad.reliable] + 'надёжный'].filter(Boolean);
  const weight = fresh || poor ? -1 : history + feedback + ((ad.friendly || 0) + (ad.reliable || 0)) / 3;
  const profile = valid
    ? '👤 продавец на Kleinanzeigen с ' + deDate(since) + ' (' + (age >= 365 ? Math.floor(age / 365) + ' г.' : age + ' дн.') + ')'
    : '👤 дата регистрации продавца не найдена — проверьте профиль';
  const stats = ad.sellerAds != null ? ' · объявлений: ' + ad.sellerAds : '';
  const reviews = rating ? 'оценка пользователей ' + rating : 'оценка не видна';
  const warnings = [];
  if (fresh) warnings.push('новый аккаунт продавца — создан ' + deDate(since));
  if (poor) warnings.push('низкая оценка продавца (NA JA)');
  return {
    line: profile + stats + '\n' + [reviews, ...marks].join(' · '),
    warning: warnings.join(' · ') || null,
    weight,
    likelyScam: Boolean(fresh && market && price != null && price < market.median * 0.5),
  };
}

// --- Перевод ---

export function truncate(text, limit) {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  // Не разрываем суррогатную пару (эмодзи).
  return `${(space > limit * 0.8 ? cut.slice(0, space) : cut).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/** Куски не длиннее limit: по строкам и предложениям, слишком длинное предложение — по словам. */
export function splitChunks(text, limit = CHUNK) {
  const pieces = [];
  for (const sentence of text.split(/\n+|(?<=[.!?])\s+/)) {
    let rest = sentence.trim();
    while (rest.length > limit) {
      const space = rest.lastIndexOf(' ', limit);
      const at = space > 0 ? space : limit;
      pieces.push(rest.slice(0, at));
      rest = rest.slice(at).trim();
    }
    if (rest) pieces.push(rest);
  }
  const chunks = [];
  for (const piece of pieces) {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + piece.length + 1 <= limit) chunks[last] += ` ${piece}`;
    else chunks.push(piece);
  }
  return chunks;
}

/** Перевод DE → RU через Workers AI; null — нет привязки, ошибка или таймаут. Только для понимания: дефекты ищем по немецкому. */
export async function translate(env, text) {
  if (!env.AI || !text) return null;
  const all = splitChunks(text);
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('таймаут перевода')), AI_TIMEOUT_MS);
    });
    const parts = await Promise.race([
      Promise.all(all.slice(0, MAX_CHUNKS).map((chunk) => env.AI.run(MODEL, { text: chunk, source_lang: 'de', target_lang: 'ru' }))),
      timeout,
    ]);
    const out = parts.map((p) => p?.translated_text?.trim());
    if (out.some((t) => !t)) return null;
    return `${out.join('\n')}${all.length > MAX_CHUNKS ? ' …' : ''}`;
  } catch (e) {
    console.error('translate failed', e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Описание для карточки: { de, ru }. */
export async function describeAd(env, description) {
  const de = truncate(description.replace(/\n{3,}/g, '\n\n').trim(), DESC_LIMIT);
  return { de, ru: await translate(env, de) };
}

export function descriptionBlocks({ de, ru }) {
  if (!de) return [];
  const quote = (flag, text) => `<blockquote expandable>${flag} ${escapeHtml(text)}</blockquote>`;
  return [quote('🇩🇪', de), ru ? quote('🇷🇺', truncate(ru, TRANSLATION_LIMIT)) : '<i>перевод не получен</i>'];
}

// --- Отправка ---

/** Части карточки строками для обычного сообщения (parse_mode HTML): 🚨, модель и цена, заголовок объявления, остальное. */
export function cardLines({ alert, icon, title, subtitle, body }) {
  return [...(alert ? [alert] : []), `${icon} <b>${title}</b>`, subtitle, ...body];
}

/**
 * Rich HTML для sendRichMessage: плашка 🚨 с причинами, коллаж фото, заголовок «модель · память · цена»,
 * заголовок объявления курсивом, затем body (маржа, цифры, продавец) и цитаты.
 * Перевод строки в rich HTML — пробел, поэтому строки склеиваются <br> в абзацы; цитата — отдельный блок.
 */
export function richHtml({ alert, title, subtitle, body }, urls) {
  const blocks = [];
  if (alert) blocks.push(`<blockquote>${alert.replace(/\n/g, '<br>')}</blockquote>`);
  const add = (lines) => {
    let run = [];
    const flush = () => {
      if (run.length) blocks.push(`<p>${run.join('<br>')}</p>`);
      run = [];
    };
    for (const line of lines) {
      const html = line.replace(/\n/g, '<br>');
      if (html.startsWith('<blockquote')) {
        flush();
        blocks.push(html);
      } else run.push(html);
    }
    flush();
  };
  const images = urls.map((url) => `<img src="${escapeHtml(url).replace(/"/g, '&quot;')}"/>`).join('');
  if (images) blocks.push(urls.length > 1 ? `<tg-collage>${images}</tg-collage>` : images);
  blocks.push(`<h3>${title}</h3>`);
  if (subtitle) blocks.push(`<p><i>${subtitle}</i></p>`);
  add(body);
  return blocks.join('');
}

/**
 * Одно сообщение sendRichMessage с коллажем до 5 фото и кнопками. fallback — фото из ленты, если галерея не разобралась.
 * Возвращает ответ Telegram с message_id того сообщения, под которым кнопки; бросает — объявление повторится в следующий запуск.
 * Чтобы не было дублей:
 * — Telegram отказал (4xx) — карточка точно не ушла: прежние два сообщения (sendSplit);
 * — 429 — не ушла, и повторять сейчас нельзя: бросаем;
 * — таймаут, обрыв, 5xx, не-JSON — неизвестно, дошла ли: карточку не повторяем, шлём сообщение с кнопками без фото и описания.
 *   Не ушло и оно — Telegram недоступен, бросаем.
 */
export async function sendCard(env, { parts, photos, fallback = null, caption, markup, silent, automatic = false }) {
  const urls = photos.length ? photos.slice(0, MAX_PHOTOS).map((base) => photoUrl(base)) : [fallback].filter(Boolean);
  const html = richHtml(parts, urls); // вне try: ошибка в коде — не «неясный ответ» Telegram
  try {
    return await call(
      env,
      'sendRichMessage',
      { chat_id: env.TELEGRAM_CHAT_ID, rich_message: { html }, reply_markup: markup, disable_notification: Boolean(silent) },
      { withChat: false, timeoutMs: RICH_TIMEOUT_MS }, // без parse_mode: у метода его нет
    );
  } catch (e) {
    if (e.errorCode === 429) throw e;
    if (e.errorCode >= 400 && e.errorCode < 500) {
      console.error('rich card refused', e);
      return sendSplit(env, { text: cardLines(parts).join('\n'), urls, caption, markup, silent });
    }
    // Для автоматической диагностики даже короткое сообщение могло бы
    // продублировать уже принятую карточку. Не отправляем ничего повторно.
    if (automatic) {
      console.error('automatic card unconfirmed');
      return null;
    }
    console.error('rich card unconfirmed', e);
    // Все цифры и предупреждения (дефекты, обман, пометки), без описания и перевода.
    const facts = cardLines(parts).filter((line) => !line.startsWith('<blockquote'));
    return call(
      env,
      'sendMessage',
      {
        text: [...facts, '⚠️ Telegram не подтвердил карточку с фото. Если выше её нет — откройте объявление кнопкой «🔗».'].join('\n'),
        reply_markup: markup,
        link_preview_options: { is_disabled: true },
        disable_notification: Boolean(silent),
      },
      { timeoutMs: RICH_TIMEOUT_MS },
    );
  }
}

/**
 * Запасной путь: сообщение с цифрами и кнопками, затем ответом на него альбом без звука (в альбоме кнопки невозможны).
 * Именно в этом порядке: не ушло сообщение — не ушло ничего (повтор без дублей); не загрузились фото — сообщение уже у владельца.
 */
async function sendSplit(env, { text, urls, caption, markup, silent }) {
  const res = await call(env, 'sendMessage', {
    text,
    reply_markup: markup,
    link_preview_options: { is_disabled: true },
    disable_notification: Boolean(silent),
  });
  const id = res?.result?.message_id;
  const extra = { disable_notification: true, ...(id ? { reply_parameters: { message_id: id } } : {}) };
  try {
    if (urls.length > 1) {
      await call(env, 'sendMediaGroup', { media: urls.map((media, i) => ({ type: 'photo', media, ...(i === 0 ? { caption } : {}) })), ...extra });
    } else if (urls.length === 1) {
      await call(env, 'sendPhoto', { photo: urls[0], caption: escapeHtml(caption), ...extra });
    }
  } catch (e) {
    console.error('album failed', e);
  }
  return res;
}
