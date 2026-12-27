// Отдельный секрет на каждый резерв. Подписываем тело, секрет не передаём.
// Ответ привязан к запросу, даже если поменяется владелец поддомена.
const encoder = new TextEncoder();
async function keyFor(key) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error('key');
  return crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
export async function seal(key, payload) {
  const body = JSON.stringify(payload);
  const signature = await crypto.subtle.sign('HMAC', await keyFor(key), encoder.encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(signature))) + body;
}
export async function open(key, message) {
  const body = message.slice(44);
  const signature = Uint8Array.from(atob(message.slice(0, 44)), (c) => c.charCodeAt(0));
  if (!(await crypto.subtle.verify('HMAC', await keyFor(key), signature, encoder.encode(body)))) throw Error('signature');
  return JSON.parse(body);
}
export async function remoteBatch(config, data, reservedAt = Date.now()) {
  const { key, url } = JSON.parse(config);
  if (!/^https:\/\/iphone-alert-vision\.[a-z0-9-]+\.workers\.dev\/v1$/.test(url)) throw Error('url');
  const nonce = crypto.randomUUID();
  const body = await seal(key, { nonce, at: reservedAt, data });
  const res = await fetch(url, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(43000) });
  if (res.status !== 200) throw Error('backup');
  const reply = await open(key, await res.text());
  if (reply.nonce !== nonce || reply.data) throw Error('reply');
  return reply.result;
}
