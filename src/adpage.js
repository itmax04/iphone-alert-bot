// Разбор страницы объявления (для карточки ✅/🤝, src/card.js). Тест — scripts/test_adpage.js.
// Только indexOf и короткие срезы — на бесплатном тарифе 10 мс CPU.
import { parseListing } from './stale.js';

const DIV_RE = /<\/?div\b[^>]*>/gi;
const SINCE_RE = /<span(?: class="userprofile-vip-details-text")?>\s*Aktiv seit (\d{2})\.(\d{2})\.(\d{4})\s*<\/span>/;
const BADGE_RE = /<span\s+class="userbadge userbadges-profile-(rating|friendliness|reliability)"[^>]*>([\s\S]*?)<\/span>/g;
const FRIENDLY = ['freundlich', 'sehr freundlich', 'besonders freundlich'];
const RELIABLE = ['zuverlässig', 'sehr zuverlässig', 'besonders zuverlässig'];
const RATING_RE = /^(TOP|OK|NA JA) Zufriedenheit$/i;
const PHOTO_RE = /data-imgsrc="(https:\/\/img\.kleinanzeigen\.de\/[^"?]+)/g;
const ADS_RE = /(\d+)\s+Anzeigen? online/;
// Пометка в начале заголовка. Не подтверждено, что это системный статус, а не текст продавца.
const RESERVED_RE = /^\s*Reserviert\b/i;
const ENTITY_RE = /&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const decode = (s) =>
  s.replace(ENTITY_RE, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()];
    const code = Number(e[1].toLowerCase() === 'x' ? `0${e.slice(1)}` : e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all; // чужая разметка не должна ронять запуск
  });

/** Текст между «>» после метки и закрывающим тегом; '' — метки нет. */
function inner(html, marker, close) {
  const at = html.indexOf(marker);
  if (at === -1) return '';
  const from = html.indexOf('>', at) + 1;
  const to = html.indexOf(close, from);
  return to === -1 ? '' : html.slice(from, to);
}

// Не захватываем соседние профили. Внутри viewad-contact есть вложенные div.
function sellerBlock(html) {
  const at = html.indexOf('id="viewad-contact" ');
  if (at < 0) return '';
  const part = html.slice(at, at + 8000);
  let depth = 1;
  for (const tag of part.matchAll(DIV_RE)) {
    depth += tag[0][1] === '/' ? -1 : 1;
    if (!depth) return part.slice(0, tag.index);
  }
  return '';
}

/** Фото большого размера: $_59 — до 960 px по длинной стороне, $_57 — до 1600 px. */
export const photoUrl = (base, rule = '$_59.JPG') => `${base}?rule=${rule}`;

/** null — это не страница объявления. */
export function parseAdPage(html) {
  const listing = parseListing(html);
  if (!listing) return null;

  const title = decode(inner(html, 'id="viewad-title"', '</h1>')).trim();
  const description = decode(
    inner(html, 'id="viewad-description-text"', '</p>')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/<br\s*\/?>/g, '\n'),
  ).trim();

  // Фото — только из галереи (до заголовка): ниже на странице есть картинки других объявлений.
  const galleryFrom = html.indexOf('viewad-main');
  const galleryTo = html.indexOf('id="viewad-title"', galleryFrom);
  const gallery = galleryTo === -1 ? '' : html.slice(galleryFrom, galleryTo);
  const photos = [...new Set(Array.from(gallery.matchAll(PHOTO_RE), (m) => m[1]))];

  // Блок продавца ищем по точному id: так «Aktiv seit» из текста описания не подменит дату профиля.
  const seller = sellerBlock(html);
  // Только системные отметки из блока профиля, никогда не текст продавца или его имя.
  const start = seller.indexOf('class="profile-userbadges"');
  const end = start < 0 ? -1 : seller.indexOf('</div>', start);
  const badges = end < 0 ? '' : seller.slice(start, end);
  let sellerRating = null, friendly = 0, reliable = 0;
  for (const [, kind, markup] of badges.matchAll(BADGE_RE)) {
    const label = decode(markup.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (kind === 'rating') sellerRating = label.match(RATING_RE)?.[1].toUpperCase() ?? null;
    if (kind === 'friendliness') friendly = FRIENDLY.indexOf(label.toLowerCase()) + 1;
    if (kind === 'reliability') reliable = RELIABLE.indexOf(label.toLowerCase()) + 1;
  }
  const since = seller.match(SINCE_RE);
  const ads = seller.match(ADS_RE);

  return {
    ...listing,
    title,
    description,
    photos,
    sellerRating, friendly, reliable,
    sellerId: seller.match(/\/s-bestandsliste\.html\?userId=(\d+)/)?.[1] ?? null,
    sellerSince: since ? `${since[3]}-${since[2]}-${since[1]}` : null,
    sellerAds: ads ? Number(ads[1]) : null,
    reserved: RESERVED_RE.test(title),
    paused: html.includes('showPausedVeil: true'),
    deleted: html.includes('showDeletedVeil: true'),
  };
}
