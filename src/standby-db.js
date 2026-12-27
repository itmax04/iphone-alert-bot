// D1 binding доступен в своём аккаунте. На резерве тот же интерфейс через
// официальный API, одна транзакция на batch, без повторов после таймаута.
export function remoteDB(env) {
  if (!env.D1_TOKEN || !/^[a-f0-9]{32}$/.test(env.D1_ACCOUNT) || !/^[a-f0-9-]{36}$/.test(env.D1_ID))
    throw Error('standby D1 configuration');
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + env.D1_ACCOUNT + '/d1/database/' + env.D1_ID + '/query';
  async function batch(statements) {
    const batch = statements.map(({ sql, params }) => ({ sql, params }));
    const res = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(35000),
      headers: { Authorization: 'Bearer ' + env.D1_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch }),
    });
    if (!res.ok) throw Error('standby D1 HTTP ' + res.status);
    const data = await res.json();
    if (!data.success || !Array.isArray(data.result) || data.result.length !== batch.length ||
        data.result.some((r) => !r.success || !Array.isArray(r.results))) throw Error('standby D1 response');
    return data.result;
  }
  function prepare(sql, params = []) {
    const statement = { sql, params };
    const execute = async () => (await batch([statement]))[0];
    return {
      ...statement, bind: (...values) => prepare(sql, values), run: execute, all: execute,
      first: async () => (await execute()).results[0] ?? null,
    };
  }
  return { prepare, batch };
}
