// Тест черновика parseAdPage. Разметка — сокращённая копия живой страницы (26.11.2026), данные выдуманы.
//   node scripts/test_adpage.js                 — тест
//   node scripts/test_adpage.js a.html b.html   — разбор сохранённых страниц и замер времени (приближение в Node)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseAdPage, photoUrl } from '../src/adpage.js';

const files = process.argv.slice(2);
if (files.length) {
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    const decoder = new TextDecoder();
    const N = 200;
    let html;
    let t = process.cpuUsage();
    for (let i = 0; i < N; i++) html = decoder.decode(bytes);
    const decodeMs = process.cpuUsage(t).user / 1000 / N;
    let ad;
    t = process.cpuUsage();
    for (let i = 0; i < N; i++) ad = parseAdPage(decoder.decode(bytes));
    const totalMs = process.cpuUsage(t).user / 1000 / N;
    console.log(`${file}: ${(bytes.length / 1024).toFixed(0)} КБ · decode ${decodeMs.toFixed(2)} мс · decode+parse ${totalMs.toFixed(2)} мс`);
    console.log(ad && { ...ad, description: `${ad.description.length} симв.: ${ad.description.slice(0, 60)}`, photos: ad.photos.length });
  }
  process.exit(0);
}

const img = (id) => `<img src="https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/${id}?rule=$_59.AUTO"
 data-imgsrc="https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/${id}?rule=$_59.AUTO" id="viewad-image">`;
const page = ({ title = 'iPhone 13 128GB', desc = 'Hallo,<br /><br />Akku 85 % &amp; OVP.', seller = 'Aktiv seit 05.11.2026', photos = ['a1', 'a2'] } = {}) => `
<div id="viewad-main">${photos.map(img).join('')}
<h1 id="viewad-title" class="boxedarticle--title" data-soldlabel="Verkauft">
  ${title}</h1>
<h2 class="boxedarticle--price" id="viewad-price">
  320 € VB</h2>
<p id="viewad-description-text"
   class="text-force-linebreak " itemprop="description">
   ${desc}
</p></div>
<div id="viewad-contact" itemprop="seller"><span class="userprofile-vip-details-text">${seller}</span><a>8 Anzeigen online</a></div>
<img data-imgsrc="https://img.kleinanzeigen.de/api/v1/prod-ads/images/bb/other?rule=$_2.AUTO">
<script>showPausedVeil: false, showDeletedVeil: false,</script>`;

const ad = parseAdPage(page());
assert.equal(ad.title, 'iPhone 13 128GB');
assert.equal(ad.price, 320);
assert.equal(ad.negotiable, true);
assert.equal(ad.description, 'Hallo,\n\nAkku 85 % & OVP.');
assert.deepEqual(ad.photos.map((u) => u.split('/').pop()), ['a1', 'a2']);
assert.equal(photoUrl(ad.photos[0]).endsWith('/a1?rule=$_59.JPG'), true);
assert.equal(ad.sellerSince, '2026-11-05');
assert.equal(ad.sellerAds, 8);
assert.deepEqual([ad.reserved, ad.paused, ad.deleted], [false, false, false]);

// Дата из описания не подменяет дату профиля.
assert.equal(parseAdPage(page({ desc: 'Aktiv seit 01.01.2001' })).sellerSince, '2026-11-05');
assert.equal(parseAdPage(page({ desc: 'Aktiv seit 01.01.2001', seller: 'Privater Nutzer' })).sellerSince, null);
assert.equal(parseAdPage(page({ title: 'Reserviert • iPhone 13' })).reserved, true);
assert.deepEqual(parseAdPage(page({ photos: [] })).photos, []);
assert.equal(parseAdPage('<html>категория</html>'), null);
console.log('test_adpage: ALL PASS');
