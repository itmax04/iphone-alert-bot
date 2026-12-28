import assert from 'node:assert/strict';
import { alertTerms } from '../src/alerts.js';
import { issuePart, repairReason } from '../src/repair.js';

const report = {
  item: { title: 'iPhone 15 Pro', price: 250 },
  state: { faults: [], blocked: false },
  decision: { goal: 100, offer: 220 },
  forecast: { markets: { UA: { net: 500, limit: 400 } } },
  markets: {},
};
const byText = (description) => ({ ...report, item: { ...report.item, description } });
const byPhoto = (part, note, certain = true) => ({
  ...report,
  vision: {
    photos: [
      { n: 1, issues: [] },
      { n: 2, issues: [{ part, note, certain }] },
    ],
  },
});
const reject = (r) => {
  assert.ok(repairReason(r), JSON.stringify(r));
  assert.equal(alertTerms(r), null);
};
const allow = (r) => {
  assert.equal(repairReason(r), null, JSON.stringify(r));
  assert.equal(alertTerms(r).profit, 250);
};
for (const text of [
  'Display defekt mit Panzerglas',
  'Display und Rückglas gebrochen',
  'Mainboard und Akku defekt',
  'Display muss ausgetauscht werden',
  'Der Bildschirm müsste getauscht werden.',
  'Displaytausch nötig',
  'Display kaputt',
  'Frontglas gerissen, Touch funktioniert',
  'Displaybruch',
  'Riss im Display',
  'OLED defekt',
  'Touchscreen reagiert nicht',
  'Display bleibt schwarz',
  'Grüne Streifen im Display',
  'Pixelfehler auf dem Bildschirm',
  'Panzerglas intakt, aber das Display ist defekt',
  'Mainboard defekt',
  'Logic Board Schaden',
  'Wasserschaden',
  'Flüssigkeitsschaden',
  'Face ID funktioniert nicht',
  'FaceID defekt',
  'Kamera kaputt',
  'Display wurde getauscht und funktioniert einwandfrei',
  'Display und Akku wurden erneuert',
  'Bildschirm ersetzt',
  'Displaywechsel wurde durchgeführt',
  'Neues Display verbaut',
  'Display wurde gegen ein nicht originales Display ausgetauscht',
  'Original Display wurde ersetzt',
  'Display wurde getauscht, Original Akku',
  'Display wurde getauscht, mit original verschlossener Verpackung.',
  'Display getauscht, mit Original-Rechnung.',
  'Display getauscht, Original Rechnung vorhanden.',
  'Display wurde ausgetauscht, Originalverpackung dabei',
  'Display gegen ein Original getauscht. Face ID defekt',
  'Display durch ein Original ersetzt. Display hat grüne Streifen.',
  'Display wurde getauscht (kein Original)',
  'nicht originales Display',
  'Frontkamera funktioniert nicht',
  'Hauptkamera fokussiert nicht',
  'Face ID ohne Funktion',
  'Kein Face ID',
  'Face ID geht nicht mehr',
  'Kamera defekt, Display einwandfrei',
  'Akku schwach. Display hat einen Riss.',
  'Screen needs replacement',
  'Cracked screen',
])
  reject(byText(text));
for (const text of [
  'Display funktioniert einwandfrei Rückglas gebrochen',
  'Leichte Kratzer auf dem Display',
  'Display ohne Kratzer oder Risse',
  'Display nicht defekt',
  'Display muss nicht getauscht werden',
  'Kein Wasserschaden',
  'Ohne Flüssigkeitsschaden',
  'Keine Schäden am Mainboard',
  'Gehäuse nicht verbogen',
  'Display wurde nicht ersetzt',
  'Display noch nie gewechselt',
  'Kein Displaywechsel',
  'Display wurde nie repariert',
  'Nur das Schutzglas wurde getauscht',
  'Kein Defekt an der Kamera',
  'Display original und Akku getauscht',
  'Kamera funktioniert, Rückglas kaputt',
  'Kamera und Face ID funktionieren einwandfrei',
  'Display hat einen kleinen oberflächlichen Kratzer',
  'Kleiner Kratzer im Display, keine Risse.',
  'Kleine Macke am Displayrand',
  'Kamera Schutzglas defekt',
  'Kamera wurde getauscht, funktioniert wieder',
  'Kleiner Kratzer oben links im Display',
  'Feiner Kratzer am Displayrand',
  'Akku 74%',
  'Kleine Delle am Rahmen',
  'Rückglas gebrochen, Display funktioniert.',
  'Nur das Panzerglas auf dem Display ist gesprungen.',
  'Displayschutzglas gerissen.',
  'Displayfolie beschädigt',
  'Panzerglas hat einen Riss, Display ist heil',
  'Display wurde gegen ein originales Apple Display ausgetauscht',
  'Display durch ein Original ersetzt',
  'Display wurde getauscht (Original Apple)',
  'Displaywechsel mit Originalteil',
  'Original Apple Display verbaut',
  'Neues Original Display mit eigener Seriennummer wurde erneuert',
  'Display wurde durch ein original Samsung Display ersetzt',
  'Display wurde getauscht. Das neue Display ist original.',
  'Display nie getauscht',
  'Display ist original, nur Akku wurde getauscht',
  'Display hat Kratzer und die Rückseite ist gesprungen',
  'Kein Displaytausch nötig',
  'Schutzhülle verbogen',
  'Display ohne Pixelfehler',
  'Face ID funktioniert einwandfrei',
])
  allow(byText(text));
reject({ ...report, ad: { title: 'iPhone mit Displayschaden' } });
reject({ ...byText('Display muss ersetzt werden'), vision: { error: 'лимит', photos: [] } });
reject(byPhoto('display', 'Вертикальная розовая полоса на экране'));
reject(byPhoto('display', 'Трещина на краю дисплея'));
reject(byPhoto('display', 'Разбит экран'));
reject(byPhoto('display', 'Разбит экран, защитное стекло целое'));
reject(byPhoto('display', 'На дисплее вертикальная полоса, трещин нет'));
allow(byPhoto('display', 'Защитное стекло треснуло, на экране царапина'));
reject(byPhoto('water', 'Следы попадания влаги'));
reject(byPhoto('water', 'Индикатор контакта с водой сработал'));
allow(byPhoto('display', 'Возможно, трещина на дисплее'));
allow(byPhoto('display', 'Защитное стекло повреждено, трещина в углу'));
reject(byPhoto('display', 'Защитное стекло повреждено, трещина на дисплее'));
reject(byPhoto('display', 'В настройках указано, что дисплей заменён'));
reject(byPhoto('camera', 'Разбита линза основной камеры'));
reject(byPhoto('face', 'На экране ошибка Face ID, функция недоступна'));
allow(byPhoto('camera', 'Царапина на ободке камеры'));
allow(byPhoto('display', 'Небольшой скол по краю экрана'));
allow(byPhoto('display', 'Потёртости, без трещин'));
allow(byPhoto('display', 'Трещина в левом углу', false));
allow(byPhoto('display', 'На дисплее царапина'));
// Тонкая локальная линия сверху слева, как на примере владельца.
const corner = byPhoto('display', 'Тонкая дугообразная царапина у левого верхнего угла');
allow(corner);
assert.equal(issuePart(corner.vision.photos[1].issues[0]), 'scratches');
reject(byPhoto('display', 'Подтверждённая трещина стекла в углу'));
reject(byPhoto('display', 'Небольшая трещина сверху, вертикальные полосы на экране'));
reject(byText('Kleiner Riss im Display, Bildschirm bleibt schwarz'));
allow(byPhoto('display', 'Трещина на защитном стекле'));
allow(byPhoto('display', 'На экране блик, трещин нет'));
allow(byPhoto('frame', 'Вмятина на верхнем левом углу'));
allow(byPhoto('back', 'Трещина на заднем стекле'));
allow({ ...report, vision: { summary: 'Display defekt', photos: [] } });
const negotiated = {
  ...report,
  forecast: { allowHaggle: true, offer: 220, markets: { DE: { net: 320, limit: 220 } } },
};
assert.equal(alertTerms(negotiated).profit, 100);
reject({ ...negotiated, ad: { description: 'Display gesprungen' } });
const original = byText('Display wurde gegen ein originales Apple Display ausgetauscht.');
allow({ ...original, vision: byPhoto('display', 'Дисплей заменён').vision });
reject({ ...original, vision: byPhoto('display', 'Установлен неоригинальный дисплей').vision });
reject({ ...original, vision: byPhoto('display', 'Вертикальные полосы').vision });
reject({ ...original, vision: byPhoto('display', 'Дисплей заменён на копию').vision });
reject({ ...original, vision: byPhoto('display', 'Установлен аналог').vision });
console.log('PASS major repair filter, negation, cosmetic wear, photos, price and haggle');
