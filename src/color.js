// Цвет из немецкого или английского текста объявления, если продавец его назвал. Тест — scripts/test_ledger.js.
// Сомнение (два разных цвета, цвет чехла) — null: владелец впишет сам через «Исправить».

const word = (w) => new RegExp('(?<![\\p{L}])(?:' + w + ')(?![\\p{L}])', 'u');
const END = '(?:e[mnrs]?)?';
// Порядок важен: составные названия раньше простых, найденное вырезается из фразы.
const COLORS = [
  ['натуральный титан', 'titan[ -]?natur|natur[ -]?titan|natural titanium'],
  ['чёрный титан', 'titan[ -]?schwarz|schwarz(?:es)?[ -]titan|black titanium'],
  ['белый титан', 'titan[ -]?wei(?:ß|ss)|wei(?:ß|ss)(?:es)?[ -]titan|white titanium'],
  ['синий титан', 'titan[ -]?blau|blau(?:es)?[ -]titan|blue titanium'],
  ['пустынный титан', 'wüstensand|titan[ -]?wüste|desert titanium|desert'],
  ['серый космос', 'space[ -]?gr[ae]y|space[ -]?grau' + END],
  ['чёрный космос', 'space[ -]?(?:black|schwarz)'],
  ['тёмная ночь', 'mitternacht|midnight'],
  ['сияющая звезда', 'polarstern|starlight'],
  ['графитовый', 'graphit|graphite'],
  ['розовое золото', 'ros[eé][ -]?gold'],
  ['чёрный', '(?:tief)?schwarz' + END + '|black'],
  // «ich weiß nicht» — глагол, а не цвет.
  ['белый', '(?<!(?:ich|man|wer) )(?:wei(?:ß|ss)' + END + ')(?! (?:nicht|ob|leider|es|das|ich|man|er|sie|jemand)(?![a-zäöü]))|white'],
  ['серебристый', 'silber(?:n' + END + ')?|silver'],
  ['золотой', 'gold(?:en' + END + ')?'],
  ['серый', 'grau' + END + '|gr[ae]y'],
  ['синий', '(?:dunkel|hell|sierra|pazifik)?blau' + END + '|blue'],
  ['красный', 'rot' + END + '|red'],
  ['зелёный', '(?:dunkel|hell|alpin)?grün' + END + '|green'],
  ['жёлтый', 'gelb' + END + '|yellow'],
  ['фиолетовый', '(?:dunkel)?lila|violett' + END + '|purple'],
  ['розовый', 'rosa|pink'],
  ['оранжевый', 'orange' + END],
].map(([name, w]) => [name, word(w)]);

// Цвет чехла, ремешка или коробки — не цвет устройства.
const ACCESSORY = /hülle|huelle|case|cover|armband|band(?![a-zäöü])|panzerglas|folie|kabel|tasche|karton|stift|pencil|tastatur|keyboard/;

// «Grüne Linie», «Bildschirm bleibt schwarz», «schwarzer Rahmen» — про дефект или деталь.
const PART = /display|bildschirm|linie|streifen|fleck|punkt|rahmen/;

function found(text) {
  const names = new Set();
  for (let phrase of String(text || '').toLowerCase().split(/[.!?;,\n•|()+]+|\s(?:mit|inkl\.?|und|dazu)\s/)) {
    if (ACCESSORY.test(phrase) || PART.test(phrase)) continue;
    for (const [name, re] of COLORS) {
      if (!re.test(phrase)) continue;
      names.add(name);
      phrase = phrase.replace(re, ' ');
    }
  }
  return [...names];
}

/** Русское название цвета или null. Заголовок важнее описания. */
export function colorOf(title, description = '') {
  const head = found(title);
  if (head.length) return head.length === 1 ? head[0] : null;
  const body = found(description);
  return body.length === 1 ? body[0] : null;
}
