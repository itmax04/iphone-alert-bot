// Ключ основного аккаунта совместим с уже накопленными данными. Все ключи
// начинаются с даты UTC, поэтому их удаляет прежняя ночная чистка.
export const utcDay = (time = Date.now()) => new Date(time).toISOString().slice(0, 10);
const usageKey = (day, slot) => slot ? day + ':ai' + slot : day;
export const slots = (env) => [0, 1, 2].filter((slot) => !slot || (slot === 1 && env.HA_ROLE === 'standby') || env['VISION_BACKUP_' + slot]);

export async function reserve(env, count, now = Date.now(), slot = 0) {
  if (env.VISION_PLAN !== 'workers-free' || !env.AI || !Number.isInteger(count) || count < 1 || count > 8) return false;
  const key = usageKey(utcDay(now), slot);
  return Boolean(await env.DB.prepare(
    `INSERT INTO free_usage(day,calls) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM free_usage WHERE day=?)
     ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls WHERE calls+excluded.calls<=216 RETURNING calls`,
  ).bind(key, count, key + ':3036').first());
}

export async function markLimited(db, day, slot) {
  await db.prepare('INSERT OR IGNORE INTO free_usage(day,calls) VALUES (?,0)')
    .bind(usageKey(day, slot) + ':3036').run();
}

export async function usage(env) {
  const day = utcDay();
  const keys = slots(env).map((slot) => usageKey(day, slot));
  const rows = await env.DB.prepare('SELECT day,calls FROM free_usage WHERE day IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(keys.flatMap((key) => [key, key + ':3036']))).all();
  const counts = new Map(rows.results.map((r) => [r.day, r.calls]));
  return keys.map((key, i) => {
    const label = ['Основной', 'Резерв 1', 'Резерв 2'][slots(env)[i]];
    return label + ' ' + (counts.get(key) || 0) + '/216' + (counts.has(key + ':3036') ? ' · квота ИИ исчерпана' : '');
  }).join('\n');
}
