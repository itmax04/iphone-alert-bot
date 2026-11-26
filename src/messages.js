// Готовые сообщения продавцу на немецком (с переводом): «ещё доступен?» и «с предложением цены».
// Цена предложения — та же, что в карточке: s_offer (🤝 при показе или после ночной перепроверки «давно висят»);
// если её нет — −10 % от цены объявления.

const SIGNATURE = 'Maksym';
const OFFER_DISCOUNT = 0.1; // запасной вариант: −10 %, округлено вниз до 10 €

function phoneName(item) {
  return [item.model || 'iPhone', item.storage].filter(Boolean).join(' ');
}

export function offerPrice(price) {
  if (price == null || price < 50) return null;
  return Math.floor((price * (1 - OFFER_DISCOUNT)) / 10) * 10;
}

// Типы дефектов в данных кнопки «✍️» (callback_data — не длиннее 64 байт): lt:<id>|bd.
const DEFECT_CODES = { back: 'b', display: 'd', battery: 'a', face: 'f' };
export const encodeDefects = (defects) => defects.map((d) => DEFECT_CODES[d] ?? '').join('');
export const decodeDefects = (codes = '') => Object.keys(DEFECT_CODES).filter((d) => codes.includes(DEFECT_CODES[d]));

const DEFECT_PHRASES = {
  back: ['die Rückseite ist beschädigt', 'повреждена задняя крышка'],
  display: ['das Display ist beschädigt', 'повреждён дисплей'],
  battery: ['der Akku ist schwach', 'слабый аккумулятор'],
  face: ['bei Face ID, Kamera oder den Tasten gibt es einen Mangel', 'есть неисправность Face ID, камеры или кнопок'],
};
const LOW_BATTERY_ARG = 85; // %, ниже — называем в письме
const OLD_AD_DAYS = 7;

/**
 * Аргументы к цене — только факты: [нем., рус.]. facts: { defects, battery, median, price, days, repairEur }.
 * Медиану называем, лишь когда она ниже цены объявления, — иначе она работает против нас.
 */
export function priceArguments({ defects = [], battery = null, median = null, price = null, days = null, repairEur = 0 } = {}) {
  const out = [];
  // Процент называем, только если defectsOf нашёл дефект аккумулятора: иначе это может быть заряд или лимит зарядки.
  const weak = battery != null && battery < LOW_BATTERY_ARG && defects.includes('battery');
  const named = defects.filter((d) => DEFECT_PHRASES[d] && !(d === 'battery' && weak));
  if (named.length) {
    out.push([`Laut Anzeige: ${named.map((d) => DEFECT_PHRASES[d][0]).join(', ')}.`, `По объявлению: ${named.map((d) => DEFECT_PHRASES[d][1]).join(', ')}.`]);
  }
  if (weak) out.push([`Laut Anzeige liegt die Akkukapazität bei ${battery} %.`, `По объявлению ёмкость аккумулятора ${battery} %.`]);
  if (repairEur > 0) out.push([`Eine Reparatur kostet ca. ${repairEur} €.`, `Ремонт стоит около ${repairEur} €.`]);
  if (median != null && price != null && median < price) {
    out.push([`Ähnliche Angebote auf Kleinanzeigen liegen bei etwa ${median} €.`, `Похожие объявления на Kleinanzeigen — около ${median} €.`]);
  }
  if (days != null && days >= OLD_AD_DAYS) {
    out.push([`Die Anzeige ist schon seit mindestens ${days} Tagen online.`, `Объявление висит уже не меньше ${days} дней.`]);
  }
  return out;
}

/** @returns {{ de: string, deOffer: string|null, ru: string, ruOffer: string|null, offer: number|null, fromCard: boolean }} */
export function sellerMessages(item, cityName, { remote = false, facts = null } = {}) {
  const phone = phoneName(item);
  const pickup = remote
    ? 'Wäre ein Versand mit „Sicher bezahlen“ über Kleinanzeigen möglich?'
    : `Ich könnte es zeitnah in ${cityName} persönlich abholen und bar bezahlen.`;
  const pickupRu = remote
    ? 'Возможна ли отправка через «Sicher bezahlen» на Kleinanzeigen?'
    : `Могу в ближайшее время забрать лично в ${cityName} и оплатить наличными.`;

  const base = (offerDe) =>
    ['Hallo,', '', `ich interessiere mich für Ihr ${phone}. Ist es noch verfügbar?`, offerDe, '', pickup, '', 'Viele Grüße', '', SIGNATURE]
      .filter((l) => l !== null)
      .join('\n');
  const baseRu = (offerRu) =>
    ['Здравствуйте,', '', `меня интересует ваш ${phone}. Он ещё доступен?`, offerRu, '', pickupRu, '', 'С уважением,', '', SIGNATURE]
      .filter((l) => l !== null)
      .join('\n');

  const current = item.cur_price ?? item.price;
  const fromCard = item.s_offer != null && current != null && item.s_offer < current;
  const offer = fromCard ? item.s_offer : offerPrice(current);
  const args = facts ? priceArguments({ ...facts, price: current }) : [];
  const withArgs = (i, question) => [...(args.length ? [args.map((a) => a[i]).join(' ')] : []), question].join('\n');
  return {
    de: base(null),
    deOffer: offer ? base(withArgs(0, `Wären Sie mit ${offer} € einverstanden?`)) : null,
    ru: baseRu(null),
    ruOffer: offer ? baseRu(withArgs(1, `Вас устроит ${offer} €?`)) : null,
    offer,
    fromCard,
  };
}
