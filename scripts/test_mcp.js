// Локальная проверка MCP (src/mcp.js и маршрут в src/index.js): секрет в адресе, протокол, отказ чужих адресов,
// read_ad, ad_photo, проба OLX и её кэш; нет обращений к D1, Telegram и AI. Сеть и caches подменены.
import worker from '../src/index.js';
import { adAddress } from '../src/mcp.js';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `: получено ${JSON.stringify(got)}, ожидалось ${JSON.stringify(want)}`}`);
};
console.error = () => {}; // ожидаемые ошибки

const SECRET = 'a1'.repeat(32);
const touched = [];
const forbidden = (name) => new Proxy({}, { get: () => { touched.push(name); throw new Error(`обращение к ${name}`); } });
const env = { MCP_SECRET: SECRET, TELEGRAM_TOKEN: 't', TELEGRAM_CHAT_ID: '1', RUN_KEY: 'k', DB: forbidden('DB'), AI: forbidden('AI') };

let calls = [];
const everyUrl = [];
let serve = () => new Response('', { status: 500 });
globalThis.fetch = async (url, options = {}) => {
  calls.push({ url: String(url), options });
  everyUrl.push(String(url));
  return serve(String(url));
};
const store = new Map();
globalThis.caches = {
  default: {
    match: async (key) => store.get(key)?.clone(),
    put: async (key, res) => { store.set(key, res); },
  },
};

const http = async (path, { method = 'POST', body, e = env, headers = {} } = {}) => {
  const request = new Request(`https://bot.example.workers.dev${path}`, { method, body, headers });
  Object.defineProperty(request, 'cf', { value: { colo: 'IAD' } });
  return worker.fetch(request, e);
};
const rpc = async (method, params, id = 1) => (await http(`/mcp/${SECRET}`, { body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json();
const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const textOf = (result) => result.content.find((c) => c.type === 'text').text;

// --- Адрес и секрет ---
const initBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
const bad = [`/mcp/${SECRET}x`, `/mcp/${SECRET.slice(0, -1)}`, `/mcp/${SECRET.slice(0, -1)}2`, `/mcp/${SECRET}/`, '/mcp/', '/mcp', `/MCP/${SECRET}`];
const codes = [];
for (const path of bad.slice(0, 6)) codes.push((await http(path, { body: initBody })).status);
check('неверный секрет → 404', codes, [404, 404, 404, 404, 404, 404]);
check('/MCP/… — не маршрут MCP, JSON-RPC не отвечает', await (await http(bad[6], { body: initBody })).text(), 'Alert Bot');
check('секрет не задан → 404', (await http(`/mcp/${SECRET}`, { body: initBody, e: { ...env, MCP_SECRET: undefined } })).status, 404);
check('секрет «undefined» не подходит', (await http('/mcp/undefined', { body: initBody, e: { ...env, MCP_SECRET: undefined } })).status, 404);
check('короткий секрет считается незаданным', (await http('/mcp/abc', { body: initBody, e: { ...env, MCP_SECRET: 'abc' } })).status, 404);
check('неверный секрет и GET → 404, а не 405', (await http('/mcp/nope', { method: 'GET' })).status, 404);
check('GET и DELETE → 405', [(await http(`/mcp/${SECRET}`, { method: 'GET' })).status, (await http(`/mcp/${SECRET}`, { method: 'DELETE' })).status], [405, 405]);
const wellKnown = [];
for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource/mcp/${SECRET}`]) {
  wellKnown.push((await http(path, { method: 'GET' })).status);
}
check('/.well-known/* → 404', wellKnown, [404, 404, 404]);
check('остальные адреса отвечают как раньше', await (await http('/', { method: 'GET' })).text(), 'Alert Bot');

// --- Протокол ---
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
check('initialize', [init.id, init.result.protocolVersion, init.result.capabilities, init.result.serverInfo.name], [1, '2025-06-18', { tools: {} }, 'iphone-alert-bot']);
check('версия с пакетами не объявляется', (await rpc('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-11-25');
check('незнакомая версия — наша', (await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25');
const note = await http(`/mcp/${SECRET}`, { body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
check('уведомление → 202 без тела', [note.status, await note.text()], [202, '']);
check('ping', (await rpc('ping', undefined, 'p')), { jsonrpc: '2.0', id: 'p', result: {} });
const list = await rpc('tools/list');
check('tools/list', list.result.tools.map((t) => t.name), ['read_ad', 'ad_photo', 'olx_probe']);
check('неизвестный метод', (await rpc('resources/list')).error.code, -32601);
check('неизвестный инструмент', (await rpc('tools/call', { name: 'toString' })).error.code, -32602);
const broken = await http(`/mcp/${SECRET}`, { body: '{' });
check('не JSON', [broken.status, (await broken.json()).error.code], [400, -32700]);
check('пакет и null не принимаются', [(await http(`/mcp/${SECRET}`, { body: '[]' })).status, (await http(`/mcp/${SECRET}`, { body: 'null' })).status], [400, 400]);
check('слишком большой запрос', (await http(`/mcp/${SECRET}`, { body: 'x'.repeat(30000) })).status, 413);
const declared = await http(`/mcp/${SECRET}`, { body: initBody, headers: { 'Content-Length': '1000000000' } }).catch((e) => ({ status: e.message }));
check('объявленный большой размер → 413 до чтения тела', declared.status, 413);
const origins = [];
for (const origin of ['https://evil.example', 'http://claude.ai', 'https://claude.ai.evil.example', 'https://evilclaude.ai', 'https://claude.ai:444', 'null', 'https://claude.ai', 'https://www.claude.com', 'https://x.anthropic.com']) {
  origins.push((await http(`/mcp/${SECRET}`, { body: initBody, headers: { Origin: origin } })).status);
}
check('Origin: чужой → 403, Claude/Anthropic → 200', origins, [403, 403, 403, 403, 403, 403, 200, 200, 200]);
check('Origin при неверном секрете — всё равно 404', (await http('/mcp/nope', { body: initBody, headers: { Origin: 'https://evil.example' } })).status, 404);
check('до сих пор ни одного внешнего запроса', calls.length, 0);

// --- Чужие адреса ---
const AD = 'https://www.kleinanzeigen.de/s-anzeige/iphone-13/2900000000-173-3331';
check('query и якорь отбрасываются', adAddress(`${AD}?utm=1#x`), { id: 'ka:2900000000', url: AD });
const foreignAds = [
  'http://www.kleinanzeigen.de/s-anzeige/x/1-173-1',
  'https://evil.example/s-anzeige/x/1-173-1',
  'https://www.kleinanzeigen.de.evil.example/s-anzeige/x/1-173-1',
  'https://www.kleinanzeigen.de@evil.example/s-anzeige/x/1-173-1',
  'https://user@www.kleinanzeigen.de/s-anzeige/x/1-173-1',
  'https://www.kleinanzeigen.de:8443/s-anzeige/x/1-173-1',
  'https://www.kleinanzeigen.de/s-handy-telekom/c173',
  'https://www.kleinanzeigen.de/s-anzeige/x/abc',
  'https://www.kleinanzeigen.de/s-anzeige/../m-meine-anzeigen/1-173-1',
  'https://www.kleinanzeigen.de/s-anzeige/a/b/1-173-1',
  'не ссылка',
  42,
  undefined,
];
const adResults = [];
for (const value of foreignAds) adResults.push((await tool('read_ad', { url: value })).isError);
check('read_ad: чужие адреса — ошибка', adResults, foreignAds.map(() => true));
const foreignPhotos = ['http://img.kleinanzeigen.de/a', 'https://evil.example/a', 'https://img.kleinanzeigen.de.evil.example/a', 'https://img.kleinanzeigen.de@evil.example/a', 'https://img.kleinanzeigen.de:81/a', 'file:///etc/passwd', null];
const photoResults = [];
for (const value of foreignPhotos) photoResults.push((await tool('ad_photo', { url: value })).isError);
check('ad_photo: чужие адреса — ошибка', photoResults, foreignPhotos.map(() => true));
check('на чужие адреса запросов нет', calls.length, 0);
check('вызов без arguments — ошибка инструмента', (await rpc('tools/call', { name: 'read_ad' })).result.isError, true);

// --- read_ad ---
const img = (i) => `<img data-imgsrc="https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/p${i}?rule=$_59.AUTO">`;
const page = `<div id="viewad-main">${[0, 1, 2, 3, 4, 5].map(img).join('')}
<h1 id="viewad-title">iPhone 13 128GB</h1><h2 id="viewad-price">320 € VB</h2>
<p id="viewad-description-text">Hallo,<br />alles top.</p></div>
<div id="viewad-contact" ><span>Aktiv seit 01.01.2020</span></div>`;
calls = [];
serve = () => new Response(page);
const ad = JSON.parse(textOf(await tool('read_ad', { url: `${AD}?foo=bar` })));
check('read_ad: поля', [ad.status, ad.http, ad.colo, ad.title, ad.price_eur, ad.vb, ad.festpreis, ad.model, ad.storage, ad.description], ['ok', 'HTTP 200', 'IAD', 'iPhone 13 128GB', 320, true, false, 'iPhone 13', '128 GB', 'Hallo,\nalles top.']);
check('read_ad: до 5 фото', [ad.photos.length, ad.photos[0]], [5, 'https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/p0?rule=$_59.JPG']);
check('read_ad: один запрос, без query', calls.map((c) => c.url), [AD]);
serve = () => new Response('', { status: 410 });
const gone = JSON.parse(textOf(await tool('read_ad', { url: AD })));
check('read_ad: снято', [gone.status, gone.http], ['gone', 'HTTP 410']);
calls = [];
serve = () => new Response('', { status: 403 });
const refusedAd = await tool('read_ad', { url: AD });
check('read_ad: 403 с кодом, без повторов', [refusedAd.isError, textOf(refusedAd).includes('HTTP 403'), calls.length], [true, true, 1]);
for (const location of ['https://evil.example/s-anzeige/x/2900000000-1-1', 'http://www.kleinanzeigen.de/s-anzeige/x/2900000000-1-1', '//evil.example/s-anzeige/x/2900000000-1-1', '/m-einloggen.html?next=/s-anzeige/x/2900000000-1-1', '']) {
  calls = [];
  serve = () => new Response(null, { status: 301, headers: { Location: location } });
  check(`read_ad: по редиректу ${location || '(пустой Location)'} не идём`, [(await tool('read_ad', { url: AD })).isError, calls.length], [true, 1]);
}
serve = () => { throw new Error('сеть'); };
check('read_ad: сеть упала', textOf(await tool('read_ad', { url: AD })).includes('нет ответа'), true);

// --- ad_photo ---
const PHOTO = 'https://img.kleinanzeigen.de/api/v1/prod-ads/images/aa/p0';
const bytes = new Uint8Array(100000).map((_, i) => i % 251);
const image = (type = 'image/jpeg', body = bytes, status = 200) => new Response(body, { status, headers: { 'Content-Type': type } });
calls = [];
serve = () => image();
const photo = await tool('ad_photo', { url: `${PHOTO}?rule=$_57.JPG&x=1` });
check('ad_photo: image-блок', [photo.content[0].type, photo.content[0].mimeType, photo.content[0].data === Buffer.from(bytes).toString('base64')], ['image', 'image/jpeg', true]);
check('ad_photo: размер всегда $_59, перенаправления не выполняются', [calls.map((c) => c.url), calls[0].options.redirect], [[`${PHOTO}?rule=$_59.JPG`], 'manual']);
const native = Uint8Array.prototype.toBase64;
Uint8Array.prototype.toBase64 = undefined; // путь без встроенного метода
const fallback = await tool('ad_photo', { url: PHOTO });
Uint8Array.prototype.toBase64 = native;
check('ad_photo: запасное кодирование даёт то же', fallback.content[0].data === photo.content[0].data, true);
serve = () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/a' } });
calls = [];
check('ad_photo: перенаправление — ошибка, дальше не идём', [(await tool('ad_photo', { url: PHOTO })).isError, calls.length], [true, 1]);
serve = () => image('text/html', '<html>');
check('ad_photo: не картинка', (await tool('ad_photo', { url: PHOTO })).isError, true);
serve = () => image('image/jpeg', new Uint8Array(1_000_001));
check('ad_photo: слишком большое', (await tool('ad_photo', { url: PHOTO })).isError, true);
serve = () => image('image/jpeg', bytes, 403);
check('ad_photo: 403 с кодом', textOf(await tool('ad_photo', { url: PHOTO })).includes('HTTP 403'), true);

// --- olx_probe ---
const offer = (i) => ({ id: i, title: 'iPhone 13 128GB', url: `https://www.olx.ua/d/uk/obyavlenie/t-${i}.html`, business: false, location: { city: { name: 'Київ' } }, params: [{ key: 'price', value: { value: 15000 + i * 100, currency: 'UAH' } }, { key: 'state', value: { key: 'used' } }] });
const probe = async () => JSON.parse(textOf(await tool('olx_probe', {})));
calls = [];
serve = (url) => Response.json({ data: url.includes('offset=0') ? [1, 2, 3, 4, 5, 6].map(offer) : [] });
const ok = await probe();
check('проба: коды и цифры', [ok.answered, ok.codes, ok.refused, ok.partial, ok.n > 0, ok.colo, ok.cached], [true, ['HTTP 200', 'HTTP 200'], null, false, true, 'IAD', false]);
check('проба: 2 запроса и только к OLX', [calls.length, calls.every((c) => c.url.startsWith('https://www.olx.ua/api/v1/offers/?query=iphone%2013%20128&'))], [2, true]);
check('проба: повтор — из кэша, без запросов', [(await probe()).cached, calls.length], [true, 2]);
await tool('olx_probe', { model: 'другое', url: 'https://evil.example' });
check('проба: аргументы не влияют на запрос', calls.length, 2);
store.clear();
calls = [];
const both = await Promise.all([tool('olx_probe', {}), tool('olx_probe', {})]);
const busy = both.filter((r) => r.isError && textOf(r).includes('уже идёт')).length;
check('проба: второй одновременный вызов — «уже идёт», чужой запрос не ждёт', [calls.length, busy, both.filter((r) => !r.isError).length], [2, 1, 1]);
check('проба: после окончания метка снята — дальше из кэша', [(await probe()).cached, calls.length], [true, 2]);
store.clear();
calls = [];
serve = () => new Response('', { status: 403 });
const refused = await probe();
check('проба: отказ с кодами', [refused.answered, refused.codes, calls.length], [false, ['HTTP 403', 'HTTP 403'], 2]);
check('проба: отказ тоже кэшируется — OLX не переспрашиваем', [(await probe()).cached, calls.length], [true, 2]);
store.clear();
serve = (url) => (url.includes('offset=0') ? Response.json({ data: [] }) : new Response('', { status: 429 }));
const half = await probe();
check('проба: отказ одной страницы виден', [half.answered, half.codes, half.refused, half.partial], [true, ['HTTP 200', 'HTTP 429'], 'HTTP 429', true]);

check('D1 и AI не тронуты', touched, []);
const hosts = [...new Set(everyUrl.map((u) => new URL(u).host))].sort();
check('за весь прогон — только Kleinanzeigen, фото и OLX (без Telegram)', hosts, ['img.kleinanzeigen.de', 'www.kleinanzeigen.de', 'www.olx.ua']);

console.log(failed ? `\nFAIL: ${failed}` : '\nALL PASS');
process.exit(failed ? 1 : 0);
