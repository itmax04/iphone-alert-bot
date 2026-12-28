// Типы дефектов по немецкому тексту объявления (переводу в дефектах верить нельзя). Чистые функции, тест — scripts/test_defects.js.
// Тип найден, если в одной фразе есть слово о детали и слово о поломке без отрицания («keine Risse» — не дефект).
// Дефект без названной детали («defekt») остаётся общей пометкой 🔧 из filters.js — скидки за него нет.
// RegExp — один раз на уровне модуля (10 мс CPU на запуск).

// Ключ → название и слова для /defect.
export const DEFECT_TYPES = {
  back: { name: 'задняя крышка', words: ['back', 'rück', 'крышка', 'задняя крышка', 'задняя'] },
  display: { name: 'дисплей', words: ['display', 'screen', 'дисплей', 'экран'] },
  battery: { name: 'аккумулятор', words: ['battery', 'akku', 'аккумулятор', 'акб', 'батарея'] },
  face: { name: 'Face ID / камера / кнопки', words: ['face', 'faceid', 'camera', 'kamera', 'buttons', 'камера', 'кнопки'] },
};

const LOW_BATTERY = 80; // %, ниже — Apple советует замену

const PARTS = {
  back: /rückglas|rückseite|rueckseite|rückwand|hinterseite|back ?(?:glas|cover)|backglas|\bhinten\b/,
  display: /display(?!schutz|folie)|bildschirm|screen(?!shot|protector)|frontglas|vorderseite|\blcd\b|\bvorne?\b/,
  battery: /akku|batterie/,
  face: /face[ -]?id|touch[ -]?id|kamera|camera|(?<![a-zäöü])(?:[a-zäöü]*-?)?(?:taste|button|knopf)/,
};

const DAMAGE =
  /gesprungen|zersprungen|gesplittert|gesplittet|splitter|spider[ -]?app|gebrochen|zerbrochen|gerissen|riss(?:e|en)?(?![a-zäöü])|sprung(?![a-zäöü])|sprünge|bruch(?![a-zäöü])|(?<!wasser)schaden(?![a-zäöü])|defekt|kaputt|beschädigt|nicht (?:mehr )?funktionsfähig|funktioniert\s+(?:(?!nicht)\S+\s+){0,4}nich(?:t)?(?![a-zäöü])(?!\s+nur)|(?:geht|reagiert)\s+(?:leider\s+)?(?:nicht|nich)(?![a-zäöü])(?!\s+nur)|ohne funktion/g;
// Только для аккумулятора: «muss getauscht werden», «Wartung». «Wurde getauscht» — не дефект.
const BATTERY_DAMAGE =
  /(?:muss|müsste|sollte)\s+(?:\S+\s+){0,2}(?:getauscht|gewechselt|ersetzt)|schwach|aufgebläht|wartung(?:\s+empfohlen)?|service\s+empfohlen/g;
// Только для дисплея.
const DISPLAY_DAMAGE = /streifen|pixelfehler/g;

// Отрицание прямо перед словом о поломке: «keine Risse», «nicht defekt», «ohne Kratzer oder sonstige Risse»,
// «weder … noch …».
const NEGATION =
  /(?<![a-zäöü])(?:(?:kein\w*|ohne|frei von|null)\s+(?:\S+\s+){0,3}|(?:nicht|noch nie|nie)\s+(?:\S+\s+){0,2}|(?:kein\w*|ohne)\s+(?:\S+\s+){1,3}(?:oder|noch)\s+(?:\S+\s+){0,2}|weder\s+(?:\S+\s+){0,5})$/;
// Отрицание после: «Risse im Display: keine», «iCloud Sperre: nein».
const NEGATION_AFTER = /^[a-zäöü /-]{0,25}:\s*(?:keine?|nein)(?![a-zäöü])/;
// Фразы: знаки препинания, противопоставления и новое предложение после «und» разделяют детали.
const SPLIT = /[.!?;,\n•|()]+|\s(?:aber|jedoch|sonst|allerdings|dafür)\s|\sund\s+(?=(?:die|der|das)\s+\S+\s+(?:ist|hat)\s)/;
// Уже отремонтировано или только предположение — не дефект.
const NOT_NOW = /(?<![a-zäöü])(?:wurde|worden)\s+(?:\S+\s+){0,4}(?:ersetzt|getauscht|gewechselt|repariert|erneuert)|(?<![a-zäöü])falls(?![a-zäöü])/;
// «Display einwandfrei Rückseite gesprungen» без запятой: деталь, названная целой, не дефектна.
const FINE_AFTER = /^[a-zäöü-]*\s+(?:ist\s+)?(?:top|einwandfrei|in ordnung|ok(?:ay)?|wie neu|perfekt|makellos|heile?|ganz)(?![a-zäöü])/;
// Процент из текста может быть зарядом, а не состоянием аккумулятора.
const CHARGE_RE = /geladen|akkulaufzeit|\d\s?%\s*(?:länger|besser|akku\s+in)|in\s+\d+\s*min/;
// Для письма продавцу строже: при любом слове о заряде или лимите зарядки процент как ёмкость не называем.
const NOT_HEALTH = /geladen|lade(?:n|limit|stand|grenze)|limit|aktuell|akkulaufzeit/i;
export const isHealthFigure = (text) => !NOT_HEALTH.test(text);
const MIN_HEALTH = 40; // % — состояние ниже практически не встречается

// Фраза о самом аксессуаре («Panzerglas auf dem Display ist gesprungen», «Die Hülle hat hinten einen Riss») — не о телефоне.
const ACCESSORY_SUBJECT =
  /^\s*(?:(?:das|die|der|nur)\s+)?(?:panzerglas|panzerfolie|schutzglas|schutzfolie|displayschutz\w*|hülle)\s+(?:(?:auf|für|vom|von)\s+(?:(?:dem|der|das|die)\s+)?\S+\s+)?(?:ist|hat)(?![a-zäöü])/;

// …но если дальше в той же фразе названа деталь телефона, фразу разбираем. «hinten/vorne» не в счёт: бывают и у чехла.
const NAMED_PART = new RegExp(Object.values(PARTS).map((re) => re.source.replace(/\|\\b(?:hinten|vorne\?)\\b/g, '')).join('|'));

/** Есть ли в фразе слово о поломке без отрицания перед ним или после. */
export function damaged(phrase, re) {
  for (const m of phrase.matchAll(re)) {
    if (!NEGATION.test(phrase.slice(0, m.index)) && !NEGATION_AFTER.test(phrase.slice(m.index + m[0].length))) return true;
  }
  return false;
}

/** Ключи найденных типов дефектов (в порядке DEFECT_TYPES). battery — процент аккумулятора из текста или null. */
export function defectsOf(text, battery = null) {
  const found = new Set();
  const lower = String(text || '').toLowerCase();
  for (const phrase of lower.split(SPLIT)) {
    const accessory = phrase.match(ACCESSORY_SUBJECT);
    if (NOT_NOW.test(phrase) || (accessory && !NAMED_PART.test(phrase.slice(accessory[0].length)))) continue;
    const common = damaged(phrase, DAMAGE);
    for (const [type, re] of Object.entries(PARTS)) {
      const m = phrase.match(re);
      if (!m || FINE_AFTER.test(phrase.slice(m.index + m[0].length))) continue;
      const own = type === 'battery' ? BATTERY_DAMAGE : type === 'display' ? DISPLAY_DAMAGE : null;
      if (common || (own && damaged(phrase, own))) found.add(type);
    }
  }
  if (battery != null && battery >= MIN_HEALTH && battery < LOW_BATTERY && !CHARGE_RE.test(lower)) found.add('battery');
  return Object.keys(DEFECT_TYPES).filter((k) => found.has(k));
}

const LOCK = /icloud[ -]?(?:sperre|gesperrt|lock\w*)|aktivierungssperre|(?<![a-z])mdm(?![a-z])|fernverwaltung|(?:mit|an)\s+(?:der\s+)?icloud\s+(?:gesperrt|verbunden)/g;
const LOCK_OFF = /(?:icloud[ -]?sperre|aktivierungssperre|mdm|fernverwaltung)\s+(?:ist\s+|wurde\s+)?(?:raus|entfernt|deaktiviert|aus)(?![a-zäöü])/g;

/** Пометка о блокировке iCloud / MDM или null. */
export function lockWarning(text) {
  const lower = String(text || '').toLowerCase().replace(LOCK_OFF, ' ');
  return damaged(lower, LOCK) ? 'возможна блокировка iCloud / MDM — проверьте до сделки' : null;
}
