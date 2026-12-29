import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { presupuesto, retryPending } from '../src/index.js';

const env = { NOTION_TOKEN: 'secret_test', LEADS_DS: 'ds-leads', DESPACHOS_DS: 'ds-desp', ALLOWED_ORIGINS: 'https://joxemari.github.io' };
const ORIGIN = 'https://joxemari.github.io';

function fakeNotion() {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('{"object":"page","id":"p1"}', { status: 200 }); };
  return { calls, impl };
}
const req = (path, body, origin = ORIGIN) => new Request('https://api.test' + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const base = { act: 'inmo', tam: 'pyme', fac: 'alto', ult: 'nunca', email: 'ana@promotora.es', company: 'Promotora Norte SL', ok: true, web: '', started: Date.now() - 60000 };

test('presupuesto: reglas', () => {
  assert.deepEqual(presupuesto({ act: 'inmo', tam: 'micro', fac: 'bajo', ult: 'nunca' }), { resultado: 'Exento', precio: null });
  assert.deepEqual(presupuesto({ act: 'inmo', tam: 'pyme', fac: 'alto', ult: 'nunca' }), { resultado: 'Examen completo', precio: 1200 });
  assert.deepEqual(presupuesto({ act: 'ases', tam: 'pyme', fac: 'bajo', ult: 'dos' }), { resultado: 'Seguimiento', precio: 600 });
  assert.deepEqual(presupuesto({ act: 'inmo', tam: 'gran', fac: 'alto', ult: 'nunca' }), { resultado: 'A medida', precio: null });
  assert.deepEqual(presupuesto({ act: 'fin', tam: 'micro', fac: 'bajo', ult: 'nunca' }), { resultado: 'A medida', precio: null });
});

test('lead válido se guarda en Notion con la data source correcta', async () => {
  const n = fakeNotion();
  const res = await worker.fetch(req('/api/lead', base), env, {}, n.impl);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, resultado: 'Examen completo', precio: 1200 });
  assert.equal(n.calls.length, 1);
  const { init, body } = n.calls[0];
  assert.equal(init.headers.Authorization, 'Bearer secret_test');
  assert.equal(init.headers['Notion-Version'], '2025-09-03');
  assert.deepEqual(body.parent, { type: 'data_source_id', data_source_id: 'ds-leads' });
  assert.equal(body.properties.Email.email, 'ana@promotora.es');
  assert.equal(body.properties.Resultado.select.name, 'Examen completo');
  assert.equal(body.properties['Precio orientativo'].number, 1200);
  assert.equal(body.properties.Empresa.title[0].text.content, 'Promotora Norte SL');
});

test('el precio no se puede falsear desde el navegador', async () => {
  const n = fakeNotion();
  await worker.fetch(req('/api/lead', { ...base, precio: 1, resultado: 'Exento' }), env, {}, n.impl);
  assert.equal(n.calls[0].body.properties['Precio orientativo'].number, 1200);
});

test('rechaza email mal escrito y falta de consentimiento', async () => {
  const n = fakeNotion();
  assert.equal((await worker.fetch(req('/api/lead', { ...base, email: 'ana@' }), env, {}, n.impl)).status, 422);
  assert.equal((await worker.fetch(req('/api/lead', { ...base, ok: false }), env, {}, n.impl)).status, 422);
  assert.equal((await worker.fetch(req('/api/lead', { ...base, act: 'xxx' }), env, {}, n.impl)).status, 422);
  assert.equal(n.calls.length, 0);
});

test('bots: campo trampa o envío demasiado rápido no llegan a Notion', async () => {
  const n = fakeNotion();
  assert.equal((await worker.fetch(req('/api/lead', { ...base, web: 'http://spam' }), env, {}, n.impl)).status, 200);
  assert.equal((await worker.fetch(req('/api/lead', { ...base, started: Date.now() }), env, {}, n.impl)).status, 200);
  assert.equal(n.calls.length, 0);
});

test('origen no permitido', async () => {
  const n = fakeNotion();
  const res = await worker.fetch(req('/api/lead', base, 'https://evil.example'), env, {}, n.impl);
  assert.equal(res.status, 403);
  assert.equal(n.calls.length, 0);
});

test('preflight CORS', async () => {
  const res = await worker.fetch(new Request('https://api.test/api/lead', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env, {});
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('despacho colaborador', async () => {
  const n = fakeNotion();
  const res = await worker.fetch(req('/api/despacho', { firm: 'Lasheras Asesores', name: 'Ana', email: 'ana@lasheras.es', kind: 'asesoria', clients: '40', message: 'Hola', ok: true, web: '', started: Date.now() - 10000 }), env, {}, n.impl);
  assert.equal(res.status, 200);
  const p = n.calls[0].body;
  assert.equal(p.parent.data_source_id, 'ds-desp');
  assert.equal(p.properties.Despacho.title[0].text.content, 'Lasheras Asesores');
  assert.equal(p.properties.Tipo.select.name, 'Asesoría o gestoría');
  assert.equal(p.properties['Clientes obligados aprox'].number, 40);
});

test('si Notion falla, la web recibe un error claro', async () => {
  const bad = async () => new Response('{"message":"unauthorized"}', { status: 401 });
  const res = await worker.fetch(req('/api/lead', base), env, {}, bad);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { ok: false, error: 'guardar' });
});

function fakeKV() {
  const m = new Map();
  return { m, put: async (k, v) => { m.set(k, v); }, get: async (k) => m.get(k) ?? null, delete: async (k) => { m.delete(k); }, list: async () => ({ keys: [...m.keys()].map((name) => ({ name })) }) };
}

test('aviso: comenta en la fila nueva mencionando a Jox', async () => {
  const n = fakeNotion();
  await worker.fetch(req('/api/lead', base), { ...env, NOTIFY_USER_ID: 'user-jox' }, {}, n.impl);
  assert.equal(n.calls.length, 2);
  const c = n.calls[1].body;
  assert.equal(c.parent.page_id, 'p1');
  assert.equal(c.rich_text[0].mention.user.id, 'user-jox');
  assert.match(c.rich_text[1].text.content, /Examen completo · 1200 €/);
});

test('si el aviso falla, el lead se guarda igual', async () => {
  let i = 0;
  const impl = async () => (i++ === 0 ? new Response('{"id":"p1"}', { status: 200 }) : new Response('{"code":"restricted_resource"}', { status: 403 }));
  const res = await worker.fetch(req('/api/lead', base), { ...env, NOTIFY_USER_ID: 'u' }, {}, impl);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test('si Notion falla, la solicitud queda en cola y el cron la reintenta', async () => {
  const kv = fakeKV();
  const down = async () => new Response('{"code":"object_not_found"}', { status: 404 });
  const res = await worker.fetch(req('/api/lead', base), { ...env, PENDING: kv }, {}, down);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).cola, true);
  assert.equal(kv.m.size, 1);
  const n = fakeNotion();
  const r = await retryPending({ ...env, PENDING: kv }, n.impl);
  assert.deepEqual(r, { done: 1, left: 0 });
  assert.equal(kv.m.size, 0);
  assert.equal(n.calls[0].body.properties.Email.email, 'ana@promotora.es');
});

test('el cron no borra nada si Notion sigue caído', async () => {
  const kv = fakeKV();
  await kv.put('lead:1:a', JSON.stringify({ kind: 'lead', props: { Empresa: { title: [] } }, line: 'x' }));
  const r = await retryPending({ ...env, PENDING: kv }, async () => new Response('{}', { status: 500 }));
  assert.deepEqual(r, { done: 0, left: 1 });
  assert.equal(kv.m.size, 1);
});
