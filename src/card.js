// Карточка ✅/🤝 (этап 3): страница объявления, аккаунт продавца, перевод описания, альбом фото.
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
 * { status: 'ok', ad } | { status: 'gone' } | { status: 'error' }.
 * 301 бывает и у живого объявления (на канонический адрес с тем же номером) — по нему переходим один раз.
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
      if (!location.includes(`/${num}-`)) return { status: PERMANENT.includes(r.status) && CATEGORY_RE.test(location) ? 'gone' : 'error' };
      r = await request(new URL(location, item.url).href);
    }
    if (r.status === 404 || r.status === 410) return { status: 'gone' };
    if (r.status !== 200) return { status: 'error' };
    const ad = parseAdPage(await r.text());
    if (!ad) return { status: 'error' };
    return ad.paused || ad.deleted ? { status: 'gone' } : { status: 'ok', ad };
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

/** { line, warning: string|null, likelyScam } по «Aktiv seit» и «N Anzeigen online». */
export function sellerCheck(ad, price, market, now = Date.now()) {
  const since = ad.sellerSince;
  if (!since) return { line: '👤 дата регистрации продавца не найдена — проверьте профиль', warning: null, likelyScam: false };
  const line = `👤 продавец на Kleinanzeigen с ${deDate(since)}${ad.sellerAds != null ? ` · объявлений: ${ad.sellerAds}` : ''}`;
  const fresh = now - Date.parse(`${since}T00:00:00Z`) < NEW_ACCOUNT_DAYS * DAY;
  return {
    line,
    warning: fresh ? `аккаунту продавца меньше месяца (с ${deDate(since)})` : null,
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

/**
 * Сообщение с цифрами и кнопками, затем ответом на него альбом до 5 фото без звука (в альбоме кнопки невозможны).
 * Именно в этом порядке: не ушло сообщение — не ушло ничего (повтор без дублей); не загрузились фото — сообщение уже у владельца.
 * fallback — фото из ленты, если на странице галерея не разобралась. Возвращает ответ sendMessage.
 */
export async function sendCard(env, { text, photos, fallback = null, caption, markup, silent }) {
  const res = await call(env, 'sendMessage', {
    text,
    reply_markup: markup,
    link_preview_options: { is_disabled: true },
    disable_notification: Boolean(silent),
  });
  const urls = photos.length ? photos.slice(0, MAX_PHOTOS).map((base) => photoUrl(base)) : [fallback].filter(Boolean);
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
