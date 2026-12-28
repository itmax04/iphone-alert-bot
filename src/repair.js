// Исключения владельца для рассылки. Проценты уценки и расчёт прибыли не меняются.
import { damaged } from './defects.js';

const screen = /display|bildschirm|touchscreen|frontglas|screen(?!shot)|\b(?:lcd|oled)\b/;
const camera = /kamera|camera/;
const face = /face[ -]?id/;
const board = /main[ -]?board|motherboard|logic[ -]?board|hauptplatine|platine|mother board/;
const liquid =
  /wasser[ -]?schaden|flüssigkeits[ -]?schaden|wassereintritt|wasserkontakt|water damage|ins wasser gefallen/g;
const failure =
  /totalausfall|ausgefallen|defekt|kaputt|(?<!wasser)schaden|ohne funktion|(?:geht|funktioniert|reagiert|fokussiert|arbeitet|entsperrt) (?:leider |gar |manchmal )?(?:nicht|nich)\b(?! nur)|nicht (?:mehr )?(?:funktionsfähig|verfügbar|erkannt)|does(?: not|n't) work|not working|broken/g;
const broken =
  /riss(?:e|en)?\b|gesprungen|zersprungen|gerissen|gebrochen|bruch\b|gesplittert|splitter|sprung\b|sprünge|crack(?:ed)?/g;
const panel =
  /stark beschädigt|streifen|pixelfehler|tote pixel|burn[ -]?in|eingebrannt|flacker|(?:bleibt|ist komplett) schwarz|(?:grüne|rosa|weiße|vertikale|horizontale) linie|schwarz\w* (?:fleck|punkt)|kein bild/g;
const replaced =
  /(?:aus)?getauscht|gewechselt|ersetzt|erneuert|(?:display|bildschirm) (?:wechsel|tausch)|(?:aus)?tausch (?:des )?(?:display|bildschirm)|replaced|needs replacement|neu\w* (?:display|bildschirm|screen) (?:verbaut|eingebaut|eingesetzt)|(?:display|bildschirm) (?:wurde )?neu (?:verbaut|eingebaut)/g;
const protector =
  /panzer(?:glas|folie)|schutz(?:glas|folie|hülle)|(?:display|bildschirm)[ -]?(?:schutz|folie)|screen[ -]?protector/;
const repaired = /(?:wurde|wurden|bereits) .{0,34}(?:getauscht|ersetzt|repariert|erneuert)|funktioniert wieder/;
const speculative = /\b(?:falls|eventuell|evtl|vielleicht|vermutlich|möglicherweise|verdacht auf)\b/;
const split =
  /[.!?;,\n•|()]+|\s+(?:aber|jedoch|allerdings|sonst|dafür|nur der|nur die|nur das|trotz|außer)\s+|\s+und\s+(?=(?:die |der |das )?(?:rück|akku|batterie|gehäuse|rahmen|kamera|face[ -]?id|display|bildschirm))/;

// Слово original должно описывать установленный экран, не снятую деталь,
// коробку или аккумулятор. Используем только слова продавца, не перевод ИИ.
const originalPart =
  /\boriginal(?:e[rmns]?)?[ -]?(?:(?:apple|samsung|google|oled|lcd)[ -]?){0,2}(?:display|bildschirm|screen|ersatzteil|teil)\b/;
const explicitCopy = /\b(?:kein\w*|nicht|non|not)[ -]+original|nachbau|aftermarket|kopie|nicht von apple|fake/;
const installed =
  /(?:aus)?getauscht|gewechselt|ersetzt|erneuert|verbaut|eingebaut|eingesetzt|replaced|installed|(?:display|bildschirm)[ -]?(?:wechsel|tausch)/;
const originalObject = /(?:durch|gegen|mit|auf|with) (?:ein\w* )?(?:neu\w* )?original(?=$|[),]| (?:getauscht|ausgetauscht|ersetzt|gewechselt|verbaut|von apple)\b)/;
const unrelated =
  /original(?:e[rmns]?)?[ -]?(?:apple )?(?:akku|batterie|karton|ladegerät|verpackung|zubehör|kabel|hülle|box|ovp|rückglas|kamera|netzteil)/g;
function sellerText({ item, ad }) {
  return [item.title, ad?.title, ad?.description || item.description].join('\n').toLowerCase();
}
export function originalReplacement(report) {
  const text = sellerText(report);
  if (!installed.test(text)) return false;
  const lines = text.replace(unrelated, ' ').split(/[.!?;\n]/);
  let claimed = false;
  for (const line of lines) {
    const s = line.replace(/\s+/g, ' ').trim();
    if (!screen.test(s)) continue;
    if (explicitCopy.test(s)) return false;
    if (speculative.test(s) || /\b(?:nie|niemals|nicht|muss|müsste|sollte)\b/.test(s) || protector.test(s)) continue;
    if (/(?:neue[rs]?|eingebaute[rs]?|ausgetauschte[rs]?) (?:display|bildschirm) ist (?:ein )?original\b/.test(s))
      claimed = true;
    const action = s.match(installed);
    if (!action) continue;
    const after = s.slice(action.index + action[0].length);
    // «Originaldisplay wurde ersetzt» описывает старую деталь.
    if (
      originalObject.test(s) ||
      (originalPart.test(s) && /(?:durch|gegen|mit|auf|with) (?:ein\w* )?(?:neu\w* )?original/.test(s)) ||
      originalPart.test(after) ||
      /^\s*[(,:–-]?\s*original(?: (?:apple|samsung|google))?(?=$|[),])/.test(after) ||
      /(?:display|bildschirm) (?:wurde )?original (?:getauscht|gewechselt|erneuert|ersetzt)/.test(s) ||
      (originalPart.test(s) && /\bneu\w* original|verbaut|eingebaut|eingesetzt|installed/.test(s))
    )
      claimed = true;
  }
  return claimed;
}

function textReason(text, original) {
  const normalized = text
    .toLowerCase()
    .replace(/(display|bildschirm|mainboard|kamera|faceid)[ -]?(wechsel|tausch|schaden|defekt|bruch|riss)\b/g, '$1 $2')
    // Сохраняем общий предикат до разделения независимых частей по und.
    .replace(
      /(display|bildschirm|mainboard|kamera|face[ -]?id|akku|batterie|rückglas) und (?:die |der |das )?(display|bildschirm|rückglas|rückseite|akku|batterie|kamera|face[ -]?id|mainboard) ((?:(?:wurden|sind) )?(?:defekt|kaputt|gebrochen|gesprungen|gerissen|erneuert|ersetzt|(?:aus)?getauscht|gewechselt))/g,
      '$1 $3, $2 $3',
    )
    .replace(
      /(einwandfrei|funktioniert|intakt|top|heil|ok|in ordnung) (?=(?:rück|back|akku|kamera|display|bildschirm))/g,
      '$1, ',
    )
    .replace(
      /(?:mit |inklusive |inkl )?(?:panzerglas|schutzfolie|schutzglas|displayfolie) (?:ist )?(?:drauf|angebracht|montiert)/g,
      ' ',
    )
    .replace(
      / (?:mit|inklusive|inkl|und|unter) (?:einem |dem |einer )?(?=panzerglas|schutzfolie|schutzglas|displayfolie)/g,
      ', ',
    );
  for (const part of normalized.split(split)) {
    const s = part.replace(/\s+/g, ' ').trim();
    if (!s || speculative.test(s)) continue;
    if (damaged(s, liquid)) return 'залитие';
    if (protector.test(s)) continue;
    if (screen.test(s)) {
      if (
        (!original && damaged(s, replaced) && !/\b(?:akku|batterie|rückglas|rückseite)\b/.test(s)) ||
        /nicht original\w* (?:display|bildschirm)|(?:display|bildschirm) (?:ist )?nicht original/.test(s)
      )
        return 'замена дисплея';
      if (damaged(s, panel) || damaged(s, failure) || damaged(s, broken)) return 'повреждение дисплея';
    }
    if (repaired.test(s)) continue;
    if (board.test(s) && (damaged(s, failure) || damaged(s, broken))) return 'неисправность платы';
    if (face.test(s) && (damaged(s, failure) || /(?:kein|ohne) face[ -]?id(?:$| funktion)/.test(s)))
      return 'не работает Face ID';
    if (camera.test(s) && (damaged(s, failure) || damaged(s, broken))) return 'повреждение камеры';
  }
  return null;
}

// Используем только подтверждённые замечания. Категория display сама по себе
// включает и мелкие царапины, поэтому проверяем, что именно описано на фото.
const minor =
  /защитн|пл[её]нк|возможно|вероятно|предполож|похож|без трещин|трещин нет|нет трещин|без полос|полос нет|нет полос|не подтвержд|не замен[её]н|без замены|блик/;
const majorScreen =
  /разбит|раскол|паутин|полос|выгор|пиксел|не работа|не реагир|мерца|теч[её]т матриц|(?:ч[её]рн|т[её]мн)\p{L}* пятн|сильн\p{L}* поврежд/u;
const newScreen = /замен[её]н|замена дисплея|неоригинальн|не оригинальн|неизвестн\p{L}* (?:деталь|диспле)/u;
function photoReason({ certain, part, note }, original = false) {
  if (!certain) return null;
  const text = note
    .toLowerCase()
    .replace(/(возможно|вероятно|предположительно|похоже),\s*/g, '$1 ')
    // «Защитное стекло повреждено, трещина в углу» — один предмет.
    .replace(/(защитн[^,;.!\n]*|пл[её]нк[^,;.!\n]*),\s*(?=трещин(?![^,;.!\n]*(?:экран|диспле)))/g, '$1 ');
  for (const s of text.split(/[,;.!\n]| но | при этом /)) {
    if (!s.trim() || minor.test(s)) continue;
    const reason = photoPart(part, s, original);
    if (reason) return reason;
  }
  return null;
}

function photoPart(part, s, original) {
  if (
    part === 'water' &&
    /влаг|залити|вод(?:ой|[аыеу])|окисл|коррози|жидкост/.test(s) &&
    !/нет следов|без следов|не видно|нет признаков/.test(s)
  )
    return 'следы залития';
  if (part === 'display' || (part === 'other' && /экран|диспле|матриц/.test(s))) {
    if (/неоригинальн|не оригинальн|неизвестн\p{L}* (?:деталь|диспле)|копи[яюи]|аналог(?:овый)?(?!\p{L})/u.test(s))
      return 'неоригинальный дисплей';
    if (!original && newScreen.test(s)) return 'замена дисплея';
    if ((majorScreen.test(s) || /трещин/.test(s)) && !/задн|крышк|камер/.test(s)) return 'повреждение дисплея';
  }
  if ((part === 'camera' || /камер/.test(s)) && /разбит|трещин|не работа|не фокус|раскол|отсутствует объектив/.test(s))
    return 'повреждение камеры';
  if ((part === 'face' || /face[ -]?id/.test(s)) && /ошибк|не работа|недоступ|неисправ/.test(s))
    return 'не работает Face ID';
  if (/плат[аеыу]/.test(s) && /поврежд|неисправ|сгорел/.test(s)) return 'неисправность платы';
  return null;
}

// Оставляем исходное замечание на фото, меняем только категорию для оценки.
export function issuePart(issue) {
  if (issue.part !== 'display' || photoReason(issue)) return issue.part;
  return /царап|пот[её]рт|мелк.{0,8}скол|небольш.{0,8}скол/i.test(issue.note) ? 'scratches' : issue.part;
}

export function repairReason(report, original = originalReplacement(report)) {
  const { vision } = report;
  const reason = textReason(sellerText(report), original);
  if (reason) return 'По описанию — ' + reason;
  for (const p of vision?.photos || []) {
    for (const issue of p.issues) {
      const cause = photoReason(issue, original);
      if (cause) return 'Фото №' + p.n + ' — ' + cause;
    }
  }
  return null;
}
