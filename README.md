# Atesta · prototipo operativo

Web pública de prueba (sin indexar) y una API mínima que guarda las solicitudes en Notion.

```
site/     Web estática → GitHub Pages (noindex, robots.txt Disallow)
worker/   API → Cloudflare Worker (escribe en Notion con un token secreto)
```

## Cómo fluye

1. La visitante hace el presupuesto en la web (3 preguntas) y deja su email.
2. La web llama a `POST /api/lead` del Worker. El Worker recalcula el resultado y el precio (no se fía del navegador) y crea una fila en **Atesta · Leads y presupuestos** de Notion.
3. «Hazte despacho colaborador» llama a `POST /api/despacho` y crea una fila en **Atesta · Despachos colaboradores**.
4. En Notion se sigue el resto: Encargos, Evidencias y Expertas, ya enlazadas entre sí.

Antispam: campo trampa oculto, mínimo 3 segundos rellenando y solo se aceptan llamadas desde la web (CORS).

Operativa:
- **Aviso:** en cada fila nueva el Worker deja un comentario que menciona a Jox, así que llega una notificación de Notion. Requiere que la integración tenga activado «Insertar comentarios»; si no, la fila se guarda igual sin aviso.
- **Nada se pierde:** si Notion falla, la solicitud queda en la cola `atesta-pendientes` (Workers KV) y un cron la reintenta cada 15 minutos durante 30 días. Al visitante se le confirma igual.
- **Registros:** Cloudflare → Workers → atesta-api → Logs (Observability) muestra cada petición y cualquier error de Notion.

## Puesta en marcha (una vez)

### 1. Notion: crear la integración
1. En https://www.notion.so/profile/integrations → **Nueva integración** interna, workspace «Normo's Space», nombre `Atesta web`. Permisos: leer, insertar y actualizar contenido.
2. Copia el token (empieza por `ntn_`). No lo pegues en ningún archivo.
3. En Notion, abre la página **Atesta · exámenes de experto externo con IA** → menú `···` → **Conexiones** → añade `Atesta web`. Así puede escribir en las bases de datos de dentro.

### 2. Cloudflare
1. Crea una cuenta gratuita en https://dash.cloudflare.com si no la tienes.
2. **Account ID**: aparece en la barra lateral de *Workers & Pages*.
3. **API token**: *My Profile → API Tokens → Create Token →* plantilla **Edit Cloudflare Workers**.

### 3. GitHub (este repositorio → Settings)
- *Secrets and variables → Actions → Secrets*:
  - `CLOUDFLARE_API_TOKEN`
  - `CLOUDFLARE_ACCOUNT_ID`
  - `NOTION_TOKEN`
- *Pages → Build and deployment → Source*: **GitHub Actions**.

Después: *Actions → «API (Cloudflare Worker)» → Run workflow*. El registro muestra la URL del Worker (`https://atesta-api.<tu-subdominio>.workers.dev`).

### 4. Conectar la web con la API
- La URL de la API ya va en `site/config.js` (`https://atesta-api.joxemgallastegi.workers.dev`). Si algún día cambia, se puede sobrescribir con la variable `ATESTA_API_URL` del repositorio.
- *Actions → «Web (GitHub Pages)» → Run workflow*.

La web queda en https://joxemari.github.io/atesta/. Mientras `ATESTA_API_URL` esté vacía, los formularios funcionan en **modo demostración** y no envían nada.

## Desarrollo local

```bash
cd worker
npm install
npm test                       # pruebas con un Notion simulado
echo 'NOTION_TOKEN=ntn_...' > .dev.vars   # no se sube (.gitignore)
npx wrangler dev               # API en http://localhost:8787
```

Para la web, sirve `site/` en `http://localhost:8080` y pon `window.ATESTA_API = 'http://localhost:8787'` en `site/config.js` (sin subir ese cambio).

## Pendiente antes de compartir la web
- Completar el responsable y el email de contacto en `site/privacidad.html`.
- Validar precios y textos con despachos y clientes.
