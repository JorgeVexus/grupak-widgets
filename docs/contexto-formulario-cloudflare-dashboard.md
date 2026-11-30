# Contexto y Progreso: Migración de Formulario Grupak a Cloudflare Workers + D1 + Dashboard

**Última actualización:** 2026-11-30  
**Repositorio:** `https://github.com/JorgeVexus/grupak-widgets.git` (rama `main`)  
**Últimos commits relevantes:** `0641cbe`, `c60ee12`

---

## 1. Objetivo del proyecto
Independizar el formulario de contacto de Grupak del proveedor anterior (InfinityMind / `infinity-mind.app.n8n.cloud/webhook/grupak-landing-consent`) y construir una solución 100% propia en Cloudflare que:
1. Guarde **todas** las solicitudes (y adjuntos) en base de datos antes de enviar correos, para no volver a perder leads.
2. Enrute los correos a distintos destinatarios según el tipo de formulario y las respuestas del usuario.
3. Muestre "enviado" en el sitio **únicamente** si el registro se guardó y el correo se envió con éxito (avisando si falla sin borrar el formulario).
4. Ofrezca un **Dashboard privado** para que el cliente consulte respuestas, vea estadísticas, descargue en CSV y **edite/agregue/quite correos de destino** por regla en tiempo real.

---

## 2. Infraestructura desplegada en Cloudflare

> **IMPORTANTE:** Usar siempre la cuenta de **Jorge** (`Jorge@vexusagency.com's Account`), **NO** la de Muchomedia.

- **Cuenta Cloudflare:** `Jorge@vexusagency.com's Account`
- **Account ID:** `1d85d5d3af9367e2c8efbdd93bf2fcfd`
- **Workers.dev subdomain:** `jorge-1d8`
- **Proyecto Cloudflare Pages (widgets + dashboard):** `grupak-widgets` → `https://grupak-widgets.pages.dev`
- **Base de datos Cloudflare D1:**
  - Nombre: `grupak-forms-db`
  - Database ID: `ccd1aad0-ae48-48de-9bca-25da6a34a314`
  - Tablas creadas: `routing_rules`, `submissions` (con índices por fecha, `form_type` y `email_status`)
- **Cloudflare Worker (API Backend):**
  - Nombre: `grupak-forms-api`
  - URL activa: `https://grupak-forms-api.jorge-1d8.workers.dev`
  - Health check: `GET https://grupak-forms-api.jorge-1d8.workers.dev/api/health`
  - Binding D1: `DB` → `grupak-forms-db`
  - Variables/Secrets configurados en el Worker:
    - `FROM_EMAIL` (plain text): `Grupak Web <notificaciones@grupak.com.mx>`
    - `ADMIN_PASSWORD` (secret): configurado para login del dashboard (rotar al entregar al cliente)
    - `SESSION_SECRET` (secret): clave HMAC-SHA256 para tokens JWT (vigencia 7 días)
    - **`RESEND_API_KEY` (PENDIENTE):** aún no configurada; hasta agregarla los correos marcarán `email_status = 'failed'` y el Worker devolverá HTTP `502` (guardando igualmente el registro en D1).
- **R2 (opcional para adjuntos grandes):** aún no habilitado en el panel de Cloudflare. Actualmente los adjuntos (`grabado_archivo`) se guardan en D1 en base64 (límite 1.5 MB) y se adjuntan en Resend / descargan desde el dashboard.

---

## 3. Archivos creados y modificados en el repositorio

- `workers/forms-api/worker.js` — API completa del Worker:
  - `POST /api/submissions` (público, soporta JSON y `multipart/form-data`, honeypot `_gotcha`, guarda en D1, evalúa reglas en D1, envía por Resend, devuelve `200` solo si el correo salió o `502` si falló)
  - `POST /api/auth/login` (devuelve JWT firmado)
  - `GET /api/admin/submissions`, `GET /api/admin/submissions/:id`, `PATCH /api/admin/submissions/:id` (estatus y notas)
  - `POST /api/admin/submissions/:id/resend` (reintentar correo de envíos fallidos)
  - `GET /api/admin/submissions/:id/attachment` (descargar archivo adjunto)
  - `GET /api/admin/export.csv` (exportación CSV UTF-8 con BOM respetando filtros)
  - `GET /api/admin/stats` (KPIs y desgloses)
  - `GET/POST /api/admin/rules`, `PUT/DELETE /api/admin/rules/:id` (CRUD de reglas y destinatarios)
- `workers/forms-api/wrangler.jsonc` — Configuración de Wrangler (`compatibility_date: 2026-11-30`, `observability` y `traces` activados, binding `DB`).
- `dashboard/index.html` — Panel de administración para el cliente (URL: `https://grupak-widgets.pages.dev/dashboard/`):
  - Pestaña **Respuestas** (filtros, buscador, modal de detalle, descarga de adjuntos, seguimiento, banner de alertas de correos fallidos + botón Reenviar, descarga CSV).
  - Pestaña **Estadísticas** (KPIs y barras por tipo, producto, ubicación, estatus y últimos 30 días).
  - Pestaña **Reglas y Destinos** (agregar/quitar correos como chips, activar/desactivar reglas, crear nuevas reglas).
- `widgets/formulario/formulario.html` y `widgets/formulario/formulario-en.html`:
  - Actualizado el campo obligatorio `ubicacion_interes` en **Bolsa de trabajo** con las **8 opciones exactas** de RH (incluyendo *Todas las ubicaciones*).
- `widgets/formulario/formulario.js`:
  - `WEBHOOK_URL` apunta a `https://grupak-forms-api.jorge-1d8.workers.dev/api/submissions`.
  - `buildPayload()` ahora envía **todos** los campos del formulario (antes omitía país, estado, puesto y especificaciones técnicas).
  - Validación estricta de respuesta: solo muestra éxito y resetea el formulario si `res.ok && data.ok === true && data.email_sent !== false`.
- `.gitignore`: agregadas reglas `!/dashboard/` y `!/workers/`.

---

## 4. Matriz de 13 reglas precargadas en D1 (`routing_rules`)

| ID | Formulario | Condición | Destinatarios iniciales |
|---|---|---|---|
| `cot-cajas-lamina` | `contacto` | `producto_interes` ∈ `cajas`, `lamina` | `molivar@grupak.com.mx` |
| `cot-papel` | `contacto` | `producto_interes` ∈ `papel` | `azavala@grupak.com.mx` |
| `cot-grabado` | `contacto` | `producto_interes` ∈ `grabado` | `eflores@grupak.com.mx` |
| `prov-fibra` | `proveedor` | `especialidad` ∈ `Fibra / papel reciclado`, `Recycled Fiber / Paper` (prioridad 10) | `jbasurto@grupak.com.mx`, `rgama@grupak.com.mx` |
| `prov-general` | `proveedor` | `*` (prioridad 50) | `abarrios@`, `aosorio@`, `jhernandez@`, `bita@`, `acarreon@`, `alozano@`, `cmunoz@`, `dsalinas@`, `mmunoz@`, `ngonzalez@`, `rguerra@`, `rcabre@`, `sporcayoc@`, `auxiliar.compras@`, `dgutierrez@`, `ftorres@` (todos `@grupak.com.mx`) |
| `rh-papel-cuernavaca` | `trabajo` | `ubicacion_interes` = `Papel Cuernavaca` | `asolis@grupak.com.mx` |
| `rh-papel-hidalgo` | `trabajo` | `ubicacion_interes` = `Papel Hidalgo` | `atrinidad@grupak.com.mx` |
| `rh-corrugado-hidalgo` | `trabajo` | `ubicacion_interes` = `Corrugado Hidalgo` | `ggonzalez@grupak.com.mx` |
| `rh-corrugado-cuernavaca` | `trabajo` | `ubicacion_interes` = `Corrugado Cuernavaca` | `ljimenez@grupak.com.mx` |
| `rh-toluca` | `trabajo` | `ubicacion_interes` = `Toluca` | `olopez@grupak.com.mx` |
| `rh-corporativo` | `trabajo` | `ubicacion_interes` = `Corporativo` | `uvelazquez@grupak.com.mx` |
| `rh-abastecedoras` | `trabajo` | `ubicacion_interes` = `Abastecedoras` | `zcastellanos@grupak.com.mx` |
| `rh-todas` | `trabajo` | `ubicacion_interes` ∈ `Todas las ubicaciones`, `All locations` | Los 7 correos de RH anteriores |

---

## 5. Pendientes para la siguiente sesión

1. **Configurar Resend (`RESEND_API_KEY`)**:
   - Obtener/crear API key en Resend.
   - Agregarla como secret `RESEND_API_KEY` en el Worker `grupak-forms-api` (cuenta `1d85d5d3af9367e2c8efbdd93bf2fcfd`).
   - Verificar el dominio `grupak.com.mx` en Resend (registros DNS SPF/DKIM) para enviar desde `notificaciones@grupak.com.mx` (o usar `onboarding@resend.dev` temporalmente para pruebas).
2. **Pruebas end-to-end reales**:
   - Enviar 1 prueba de cada tipo (`contacto`, `proveedor` fibra vs general, `trabajo` ubicación específica vs todas) y verificar recepción en correo + visualización en `https://grupak-widgets.pages.dev/dashboard/` + descarga CSV.
   - Limpiar los registros de prueba en D1 antes de liberar al cliente.
3. **Ajustes finales opcionales**:
   - Cambiar `ADMIN_PASSWORD` a la contraseña definitiva que elija el cliente (o migrar el acceso del dashboard a Cloudflare Access).
   - Opcional: agregar Cloudflare Turnstile al formulario si requieren protección anti-bot adicional al honeypot.
   - Opcional: habilitar R2 en el panel de Cloudflare si necesitan soportar archivos adjuntos mayores a 1.5 MB en Grabado y flexografía.
4. **Confirmar despliegue de Webflow**:
   - El embed en `/contacto` y `/en/contact` ya apunta a `https://grupak-widgets.pages.dev/widgets/formulario/formulario.js`, así que toma los cambios automáticamente tras el deploy de Cloudflare Pages.
