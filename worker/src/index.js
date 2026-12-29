// Atesta · API mínima: recibe los formularios de la web y los guarda en Notion.
// El token de Notion vive como secreto del Worker (NOTION_TOKEN); nunca llega a la web.

const NOTION_VERSION = '2025-09-03';

// Opciones que acepta el presupuesto. Las claves son las que manda la web;
// los valores son los nombres exactos de las opciones en Notion.
const ACTIVIDAD = {
  inmo: 'Inmobiliaria o promotora',
  ases: 'Asesoría gestoría o auditoría',
  abog: 'Despacho de abogados',
  joya: 'Joyería arte o antigüedades',
  fin: 'Entidad financiera o de pagos',
  otro: 'Otra actividad obligada',
};
const PERSONAS = { micro: 'Menos de 10', pyme: 'De 10 a 49', gran: '50 o más' };
const FACTURACION = { bajo: 'Hasta 2 M€', alto: 'Más de 2 M€' };
const ULTIMO = { nunca: 'Nunca', uno: 'Hace 1 año', dos: 'Hace 2 años', tres: 'Hace 3 años o más' };
const TIPO_DESPACHO = {
  asesoria: 'Asesoría o gestoría',
  consultora: 'Consultora PBC',
  abogados: 'Abogados',
  asociacion: 'Asociación o colegio',
  otro: 'Otro',
};

// Precios orientativos del prototipo (sin IVA). Se recalculan aquí: no se fía del navegador.
export const PRECIOS = { completo: 1200, seguimiento: 600 };

export function presupuesto({ act, tam, fac, ult }) {
  const exento = tam === 'micro' && fac === 'bajo' && act !== 'fin';
  if (exento) return { resultado: 'Exento', precio: null };
  if (tam === 'gran' || act === 'fin') return { resultado: 'A medida', precio: null };
  const seguimiento = ult === 'uno' || ult === 'dos';
  return seguimiento
    ? { resultado: 'Seguimiento', precio: PRECIOS.seguimiento }
    : { resultado: 'Examen completo', precio: PRECIOS.completo };
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;
const clean = (v, max = 200) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const text = (s) => [{ type: 'text', text: { content: s } }];

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin);
  return {
    ok,
    headers: {
      'Access-Control-Allow-Origin': ok ? origin : 'null',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    },
  };
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

async function notion(env, path, body, fetchImpl) {
  const res = await fetchImpl('https://api.notion.com/v1/' + path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text();
    console.error('Notion', path, res.status, detail.slice(0, 500));
    throw new Error('notion_' + res.status);
  }
  return res.json();
}

const notionCreate = (env, dataSourceId, properties, fetchImpl) =>
  notion(env, 'pages', { parent: { type: 'data_source_id', data_source_id: dataSourceId }, properties }, fetchImpl);

// Aviso a Jox: un comentario que le menciona en la fila nueva (notificación de Notion).
// Si la integración no tiene permiso de comentarios, no pasa nada: la fila ya está guardada.
async function notify(env, pageId, line, fetchImpl) {
  if (!env.NOTIFY_USER_ID || !pageId) return;
  try {
    await notion(env, 'comments', {
      parent: { page_id: pageId },
      rich_text: [
        { type: 'mention', mention: { type: 'user', user: { id: env.NOTIFY_USER_ID } } },
        { type: 'text', text: { content: ' ' + line } },
      ],
    }, fetchImpl);
  } catch (e) {
    console.warn('Aviso no enviado', String(e.message || e));
  }
}

const DS = { lead: 'LEADS_DS', despacho: 'DESPACHOS_DS' };

// Guarda en Notion; si Notion falla y hay cola (KV), deja la solicitud pendiente para reintentarla.
async function save(env, ctx, kind, props, line, fetchImpl) {
  try {
    const page = await notionCreate(env, env[DS[kind]], props, fetchImpl);
    const job = notify(env, page.id, line, fetchImpl);
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job); else await job;
    return 'saved';
  } catch (e) {
    if (!env.PENDING) throw e;
    const key = `${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    await env.PENDING.put(key, JSON.stringify({ kind, props, line }), { expirationTtl: 60 * 60 * 24 * 30 });
    console.warn('En cola', key);
    return 'queued';
  }
}

// Reintenta las solicitudes pendientes (lo llama el cron cada 15 minutos).
export async function retryPending(env, fetchImpl = fetch) {
  if (!env.PENDING) return { done: 0, left: 0 };
  const list = await env.PENDING.list({ limit: 25 });
  let done = 0;
  for (const { name } of list.keys) {
    const raw = await env.PENDING.get(name);
    if (!raw) continue;
    const job = JSON.parse(raw);
    try {
      const page = await notionCreate(env, env[DS[job.kind]], job.props, fetchImpl);
      await notify(env, page.id, job.line + ' (llegó con retraso)', fetchImpl);
      await env.PENDING.delete(name);
      done++;
    } catch (e) {
      console.warn('Sigue pendiente', name);
      break; // si Notion sigue fallando, no insistir con el resto en esta pasada
    }
  }
  return { done, left: list.keys.length - done };
}

// Antispam sencillo: campo trampa vacío y al menos 3 segundos rellenando.
function looksLikeBot(b) {
  if (clean(b.web)) return true;
  const started = Number(b.started);
  return !Number.isFinite(started) || Date.now() - started < 3000;
}

export function leadProperties(b) {
  const email = clean(b.email, 120).toLowerCase();
  const empresa = clean(b.company, 120);
  if (!EMAIL_RE.test(email)) return { error: 'email' };
  if (b.ok !== true) return { error: 'consentimiento' };
  if (!ACTIVIDAD[b.act] || !PERSONAS[b.tam] || !FACTURACION[b.fac] || !ULTIMO[b.ult]) return { error: 'respuestas' };
  const p = presupuesto(b);
  const props = {
    Empresa: { title: text(empresa || email) },
    Email: { email },
    Actividad: { select: { name: ACTIVIDAD[b.act] } },
    Personas: { select: { name: PERSONAS[b.tam] } },
    'Facturación': { select: { name: FACTURACION[b.fac] } },
    'Último examen': { select: { name: ULTIMO[b.ult] } },
    Resultado: { select: { name: p.resultado } },
    Consentimiento: { checkbox: true },
    Origen: { select: { name: 'Web' } },
  };
  if (p.precio) props['Precio orientativo'] = { number: p.precio };
  return { props, presupuesto: p };
}

export function despachoProperties(b) {
  const email = clean(b.email, 120).toLowerCase();
  const despacho = clean(b.firm, 120);
  if (!despacho) return { error: 'despacho' };
  if (!EMAIL_RE.test(email)) return { error: 'email' };
  if (b.ok !== true) return { error: 'consentimiento' };
  const props = {
    Despacho: { title: text(despacho) },
    Email: { email },
    Consentimiento: { checkbox: true },
  };
  const contacto = clean(b.name, 120);
  if (contacto) props.Contacto = { rich_text: text(contacto) };
  const tel = clean(b.phone, 40);
  if (tel) props['Teléfono'] = { phone_number: tel };
  if (TIPO_DESPACHO[b.kind]) props.Tipo = { select: { name: TIPO_DESPACHO[b.kind] } };
  const n = Number(b.clients);
  if (Number.isFinite(n) && n >= 0 && n < 100000) props['Clientes obligados aprox'] = { number: Math.round(n) };
  const msg = clean(b.message, 1500);
  if (msg) props.Mensaje = { rich_text: text(msg) };
  return { props };
}

export default {
  async fetch(request, env, ctx, fetchImpl = fetch) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const c = cors(origin, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: c.ok ? 204 : 403, headers: c.headers });
    if (url.pathname === '/api/health') return json({ ok: true }, 200, c.headers);
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, c.headers);
    if (!c.ok) return json({ ok: false, error: 'origin' }, 403, c.headers);

    let b;
    try {
      const raw = await request.text();
      if (raw.length > 8000) return json({ ok: false, error: 'size' }, 413, c.headers);
      b = JSON.parse(raw);
    } catch {
      return json({ ok: false, error: 'json' }, 400, c.headers);
    }
    // A los bots les decimos que todo fue bien y no guardamos nada.
    if (looksLikeBot(b)) return json({ ok: true }, 200, c.headers);

    try {
      if (url.pathname === '/api/lead') {
        const r = leadProperties(b);
        if (r.error) return json({ ok: false, error: r.error }, 422, c.headers);
        const p = r.presupuesto;
        const line = 'Nuevo lead web: ' + p.resultado + (p.precio ? ' · ' + p.precio + ' €' : '');
        const st = await save(env, ctx, 'lead', r.props, line, fetchImpl);
        return json({ ok: true, resultado: p.resultado, precio: p.precio, cola: st === 'queued' || undefined }, 200, c.headers);
      }
      if (url.pathname === '/api/despacho') {
        const r = despachoProperties(b);
        if (r.error) return json({ ok: false, error: r.error }, 422, c.headers);
        const st = await save(env, ctx, 'despacho', r.props, 'Nuevo despacho colaborador desde la web', fetchImpl);
        return json({ ok: true, cola: st === 'queued' || undefined }, 200, c.headers);
      }
    } catch (e) {
      return json({ ok: false, error: 'guardar' }, 502, c.headers);
    }
    return json({ ok: false, error: 'ruta' }, 404, c.headers);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(retryPending(env).then((r) => console.log('Reintentos', JSON.stringify(r))));
  },
};
