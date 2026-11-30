/**
 * Grupak Forms & Routing API — Cloudflare Worker + D1 + Resend
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const MAX_ATTACHMENT_BYTES = 1.5 * 1024 * 1024; // 1.5 MB safe limit for D1 + Resend

const FIELD_LABELS = {
  form_type: "Tipo de formulario",
  lang: "Idioma",
  nombre: "Nombre",
  apellido: "Apellido",
  nombre_completo: "Nombre completo",
  empresa: "Empresa",
  nombre_empresa: "Empresa",
  puesto: "Puesto",
  telefono_principal: "Teléfono principal",
  ext: "Extensión",
  ext_principal: "Extensión",
  telefono_alternativo: "Teléfono alternativo",
  ext_alternativo: "Ext. alternativa",
  telefono_movil: "Teléfono móvil",
  numero_movil: "Teléfono móvil",
  correo_principal: "Correo electrónico",
  correo_alternativo: "Correo alternativo",
  pais: "País",
  estado: "Estado / Provincia",
  producto_interes: "Producto (código)",
  producto_interes_nombre: "Producto de interés",
  categoria: "Categoría",
  especialidad: "Especialidad",
  pagina_web: "Página web",
  descripcion_negocio: "Descripción del negocio",
  ubicacion_interes: "Ubicación de interés",
  area_interes: "Área de interés",
  como_te_enteraste: "¿Cómo se enteró?",
  comentarios: "Comentarios",
  acepta_aviso_privacidad: "Aviso de privacidad",
  consent_whatsapp: "Consentimiento WhatsApp",
  acepta_pago_150_dias: "Acepta pago a 150 días",
  acepta_factoraje: "Acepta factoraje",
  landing_url: "URL origen",
  utm_source: "UTM Source",
  utm_medium: "UTM Medium",
  utm_campaign: "UTM Campaign",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// --- Lightweight HMAC-SHA256 Token Auth ---
async function signToken(payloadObj, secret) {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
  const body = btoa(JSON.stringify(payloadObj)).replace(/=+$/, "");
  const data = `${header}.${body}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  const sig = arrayBufferToBase64(sigBuf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${data}.${sig}`;
}

async function verifyToken(token, secret) {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const padSig = sig.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (sig.length % 4)) % 4);
  const sigBytes = base64ToUint8Array(padSig);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(`${header}.${body}`));
  if (!valid) return null;
  const padBody = body.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (body.length % 4)) % 4);
  const payload = JSON.parse(atob(padBody));
  if (payload.exp && Date.now() > payload.exp) return null;
  return payload;
}

async function requireAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD || "";
  if (!secret) return null;
  return await verifyToken(token, secret);
}

// --- Routing Rule Evaluation ---
function normalizeStr(val) {
  return String(val || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

async function resolveRoutingRule(db, formType, payload) {
  const { results } = await db
    .prepare("SELECT * FROM routing_rules WHERE form_type = ? AND active = 1 ORDER BY priority ASC, id ASC")
    .bind(formType)
    .all();

  for (const rule of results || []) {
    const matchValues = JSON.parse(rule.match_values || "[]");
    const recipients = JSON.parse(rule.recipients || "[]").filter(Boolean);
    const cc = JSON.parse(rule.cc || "[]").filter(Boolean);

    if (rule.match_field === "*" || matchValues.includes("*")) {
      return { rule, recipients, cc };
    }

    const fieldVal = normalizeStr(payload[rule.match_field]);
    if (!fieldVal) continue;

    const matched = matchValues.some((v) => normalizeStr(v) === fieldVal);
    if (matched) {
      return { rule, recipients, cc };
    }
  }

  return { rule: null, recipients: [], cc: [] };
}

// --- Email Rendering & Resend Dispatch ---
function buildEmailHtml(submissionId, formType, ruleLabel, payload, attachmentName) {
  const formTitles = {
    contacto: "Solicitud de Cotización",
    proveedor: "Registro de Proveedor",
    trabajo: "Solicitud de Bolsa de Trabajo",
  };
  const title = formTitles[formType] || "Nuevo contacto web";

  const skipKeys = new Set(["_gotcha", "consent_text", "source", "campaign_id", "campaign_name"]);
  const rows = Object.entries(payload)
    .filter(([k, v]) => !skipKeys.has(k) && v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => {
      const label = FIELD_LABELS[k] || k.replace(/_/g, " ");
      const val = typeof v === "boolean" ? (v ? "Sí" : "No") : String(v);
      return `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#374151;width:36%;vertical-align:top;">${escapeHtml(label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#111827;white-space:pre-wrap;">${escapeHtml(val)}</td>
      </tr>`;
    })
    .join("");

  const attachRow = attachmentName
    ? `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#374151;">Archivo adjunto</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#026056;font-weight:600;">${escapeHtml(attachmentName)}</td>
      </tr>`
    : "";

  return `<!DOCTYPE html>
<html lang="es">
<body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#026056;padding:20px 24px;color:#ffffff;">
      <div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:0.85;">Grupak · Formulario Web</div>
      <h1 style="margin:6px 0 0;font-size:20px;font-weight:600;">${escapeHtml(title)}</h1>
      ${ruleLabel ? `<div style="margin-top:4px;font-size:13px;opacity:0.9;">Regla: ${escapeHtml(ruleLabel)}</div>` : ""}
    </div>
    <div style="padding:20px 24px;">
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        ${rows}
        ${attachRow}
      </table>
      <div style="margin-top:20px;padding-top:12px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">
        ID de registro: <strong>${escapeHtml(submissionId)}</strong> · Puedes responder directamente a este correo para contactar al solicitante.
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function sendViaResend(env, { to, cc, replyTo, subject, html, attachment }) {
  if (!env.RESEND_API_KEY) {
    return { ok: false, error: "RESEND_API_KEY no está configurada en el Worker." };
  }
  if (!to || !to.length) {
    return { ok: false, error: "No hay correos de destino configurados para esta regla." };
  }

  const from = env.FROM_EMAIL || "Grupak Web <notificaciones@grupak.com.mx>";
  const body = { from, to, subject, html };
  if (cc && cc.length) body.cc = cc;
  if (replyTo) body.reply_to = replyTo;
  if (attachment && attachment.b64 && attachment.name) {
    body.attachments = [{ filename: attachment.name, content: attachment.b64 }];
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.message || `Resend HTTP ${res.status}` };
    }
    return { ok: true, id: data.id || "" };
  } catch (err) {
    return { ok: false, error: err.message || "Error de red al conectar con Resend" };
  }
}

// --- CSV Helper ---
function csvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildFilterQuery(url) {
  const params = [];
  const where = [];
  const formType = url.searchParams.get("form_type");
  const producto = url.searchParams.get("producto");
  const ubicacion = url.searchParams.get("ubicacion");
  const emailStatus = url.searchParams.get("email_status");
  const leadStatus = url.searchParams.get("lead_status");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const q = url.searchParams.get("q");

  if (formType) { where.push("form_type = ?"); params.push(formType); }
  if (producto) { where.push("producto = ?"); params.push(producto); }
  if (ubicacion) { where.push("ubicacion = ?"); params.push(ubicacion); }
  if (emailStatus) { where.push("email_status = ?"); params.push(emailStatus); }
  if (leadStatus) { where.push("lead_status = ?"); params.push(leadStatus); }
  if (from) { where.push("created_at >= ?"); params.push(from + " 00:00:00"); }
  if (to) { where.push("created_at <= ?"); params.push(to + " 23:59:59"); }
  if (q) {
    where.push("(nombre LIKE ? OR empresa LIKE ? OR correo LIKE ? OR telefono LIKE ? OR payload_json LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  return {
    clause: where.length ? "WHERE " + where.join(" AND ") : "",
    params,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      // --- Public Health ---
      if (path === "/api/health" && request.method === "GET") {
        return json({
          ok: true,
          service: "grupak-forms-api",
          resend_configured: Boolean(env.RESEND_API_KEY),
          from_email: env.FROM_EMAIL || "",
        });
      }

      // --- Public Submission ---
      if (path === "/api/submissions" && request.method === "POST") {
        let payload = {};
        let attachment = { name: "", type: "", size: 0, b64: "" };

        const contentType = request.headers.get("Content-Type") || "";
        if (contentType.includes("multipart/form-data")) {
          const formData = await request.formData();
          for (const [k, v] of formData.entries()) {
            if (v instanceof File) {
              if (v.size > 0) {
                if (v.size > MAX_ATTACHMENT_BYTES) {
                  return json({ ok: false, error: "El archivo adjunto excede el tamaño máximo permitido (1.5 MB)." }, 400);
                }
                const buf = await v.arrayBuffer();
                attachment = {
                  name: v.name,
                  type: v.type || "application/octet-stream",
                  size: v.size,
                  b64: arrayBufferToBase64(buf),
                };
              }
            } else {
              payload[k] = v;
            }
          }
        } else {
          payload = await request.json().catch(() => ({}));
        }

        // Honeypot check
        if (payload._gotcha && String(payload._gotcha).trim() !== "") {
          return json({ ok: true, id: "ignored", email_sent: true });
        }

        const formType = String(payload.form_type || "").trim().toLowerCase();
        if (!["contacto", "proveedor", "trabajo"].includes(formType)) {
          return json({ ok: false, error: "Tipo de formulario inválido." }, 400);
        }

        const nombre = String(
          payload.nombre_completo ||
          `${payload.nombre || ""} ${payload.apellido || ""}`.trim()
        ).trim();
        const empresa = String(payload.nombre_empresa || payload.empresa || "").trim();
        const correo = String(payload.correo_principal || payload.correo || "").trim();
        const telefono = String(payload.telefono_principal || payload.telefono || "").trim();
        const pais = String(payload.pais || "").trim();
        const estado = String(payload.estado || "").trim();
        const producto = String(payload.producto_interes || payload.producto || "").trim();
        const categoria = String(payload.categoria || "").trim();
        const especialidad = String(payload.especialidad || "").trim();
        const ubicacion = String(payload.ubicacion_interes || "").trim();
        const area = String(payload.area_interes || "").trim();
        const lang = String(payload.lang || "es").trim().toLowerCase() === "en" ? "en" : "es";

        if (!nombre || !correo) {
          return json({ ok: false, error: "Nombre y correo electrónico son obligatorios." }, 400);
        }
        if (formType === "contacto" && !producto) {
          return json({ ok: false, error: "Selecciona un producto de interés." }, 400);
        }
        if (formType === "trabajo" && !ubicacion) {
          return json({ ok: false, error: "Selecciona una ubicación de interés." }, 400);
        }

        const { rule, recipients, cc } = await resolveRoutingRule(env.DB, formType, payload);
        const id = "gpk_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);

        // 1. Always persist to D1 FIRST so no lead is ever lost
        await env.DB.prepare(
          `INSERT INTO submissions (
            id, form_type, lang, nombre, empresa, correo, telefono, pais, estado,
            producto, categoria, especialidad, ubicacion, area,
            matched_rule_id, matched_rule_label, routed_to, email_status,
            payload_json, attachment_name, attachment_type, attachment_size, attachment_b64,
            landing_url, utm_source, utm_medium, utm_campaign
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            id, formType, lang, nombre, empresa, correo, telefono, pais, estado,
            producto, categoria, especialidad, ubicacion, area,
            rule ? rule.id : "", rule ? rule.label : "Sin regla", JSON.stringify(recipients),
            JSON.stringify(payload), attachment.name, attachment.type, attachment.size, attachment.b64,
            String(payload.landing_url || ""), String(payload.utm_source || ""),
            String(payload.utm_medium || ""), String(payload.utm_campaign || "")
          )
          .run();

        // 2. Send email via Resend
        const subjectPrefix = rule ? rule.label : `Formulario ${formType}`;
        const subject = `[Grupak Web] ${subjectPrefix} — ${empresa || nombre}`;
        const html = buildEmailHtml(id, formType, rule ? rule.label : "", payload, attachment.name);

        const emailRes = await sendViaResend(env, {
          to: recipients,
          cc,
          replyTo: correo,
          subject,
          html,
          attachment,
        });

        if (!emailRes.ok) {
          await env.DB.prepare(
            "UPDATE submissions SET email_status = 'failed', email_error = ? WHERE id = ?"
          )
            .bind(emailRes.error, id)
            .run();

          console.error(JSON.stringify({ event: "email_failed", id, formType, error: emailRes.error }));

          return json(
            {
              ok: false,
              saved: true,
              id,
              email_sent: false,
              error: "Tu solicitud se registró, pero hubo un problema al notificar por correo. Por favor intenta de nuevo o contáctanos directamente.",
              detail: emailRes.error,
            },
            502
          );
        }

        await env.DB.prepare(
          "UPDATE submissions SET email_status = 'sent', email_provider_id = ? WHERE id = ?"
        )
          .bind(emailRes.id, id)
          .run();

        console.log(JSON.stringify({ event: "submission_sent", id, formType, rule: rule?.id, count: recipients.length }));

        return json({
          ok: true,
          saved: true,
          id,
          email_sent: true,
          matched_rule: rule ? rule.label : null,
        });
      }

      // --- Admin Auth Login ---
      if (path === "/api/auth/login" && request.method === "POST") {
        const { password } = await request.json().catch(() => ({}));
        if (!env.ADMIN_PASSWORD) {
          return json({ ok: false, error: "ADMIN_PASSWORD no configurado en el Worker." }, 500);
        }
        if (!password || password !== env.ADMIN_PASSWORD) {
          return json({ ok: false, error: "Contraseña incorrecta." }, 401);
        }
        const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD;
        const token = await signToken(
          { role: "admin", exp: Date.now() + 7 * 24 * 60 * 60 * 1000 },
          secret
        );
        return json({ ok: true, token });
      }

      // --- Protected Admin Routes ---
      if (path.startsWith("/api/admin/")) {
        const user = await requireAdmin(request, env);
        if (!user) {
          return json({ ok: false, error: "No autorizado." }, 401);
        }

        // GET /api/admin/submissions
        if (path === "/api/admin/submissions" && request.method === "GET") {
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
          const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
          const { clause, params } = buildFilterQuery(url);

          const countRes = await env.DB.prepare(`SELECT COUNT(*) as total FROM submissions ${clause}`)
            .bind(...params)
            .first();
          const failedRes = await env.DB.prepare(`SELECT COUNT(*) as failed FROM submissions WHERE email_status = 'failed'`).first();

          const rows = await env.DB.prepare(
            `SELECT id, created_at, form_type, lang, nombre, empresa, correo, telefono, pais, estado,
                    producto, categoria, especialidad, ubicacion, area, matched_rule_id, matched_rule_label,
                    routed_to, email_status, email_error, lead_status, notes, attachment_name, attachment_size,
                    landing_url, utm_source, utm_medium, utm_campaign
             FROM submissions ${clause}
             ORDER BY created_at DESC LIMIT ? OFFSET ?`
          )
            .bind(...params, limit, offset)
            .all();

          return json({
            ok: true,
            total: countRes?.total || 0,
            failed_emails: failedRes?.failed || 0,
            items: (rows.results || []).map((r) => ({
              ...r,
              routed_to: JSON.parse(r.routed_to || "[]"),
            })),
          });
        }

        // GET /api/admin/export.csv
        if (path === "/api/admin/export.csv" && request.method === "GET") {
          const { clause, params } = buildFilterQuery(url);
          const rows = await env.DB.prepare(
            `SELECT id, created_at, form_type, lang, nombre, empresa, correo, telefono, pais, estado,
                    producto, categoria, especialidad, ubicacion, area, matched_rule_label, routed_to,
                    email_status, lead_status, notes, attachment_name, utm_source, utm_medium, utm_campaign, payload_json
             FROM submissions ${clause} ORDER BY created_at DESC LIMIT 5000`
          )
            .bind(...params)
            .all();

          const headers = [
            "ID", "Fecha (UTC)", "Formulario", "Idioma", "Nombre", "Empresa", "Correo", "Teléfono",
            "País", "Estado", "Producto", "Categoría", "Especialidad", "Ubicación", "Área",
            "Regla aplicada", "Correos destino", "Estatus correo", "Estatus lead", "Notas",
            "Adjunto", "UTM Source", "UTM Medium", "UTM Campaign", "Detalle completo (JSON)"
          ];

          const lines = [headers.map(csvCell).join(",")];
          for (const r of rows.results || []) {
            const routed = JSON.parse(r.routed_to || "[]").join("; ");
            lines.push(
              [
                r.id, r.created_at, r.form_type, r.lang, r.nombre, r.empresa, r.correo, r.telefono,
                r.pais, r.estado, r.producto, r.categoria, r.especialidad, r.ubicacion, r.area,
                r.matched_rule_label, routed, r.email_status, r.lead_status, r.notes,
                r.attachment_name, r.utm_source, r.utm_medium, r.utm_campaign, r.payload_json
              ].map(csvCell).join(",")
            );
          }

          return new Response("\uFEFF" + lines.join("\r\n"), {
            status: 200,
            headers: {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition": `attachment; filename="grupak-respuestas-${new Date().toISOString().slice(0, 10)}.csv"`,
              ...CORS_HEADERS,
            },
          });
        }

        // GET /api/admin/stats
        if (path === "/api/admin/stats" && request.method === "GET") {
          const [totals, byType, byProduct, byLocation, byDay, byLeadStatus] = await Promise.all([
            env.DB.prepare(`
              SELECT
                COUNT(*) as total,
                SUM(CASE WHEN created_at >= datetime('now', '-7 days') THEN 1 ELSE 0 END) as last_7d,
                SUM(CASE WHEN created_at >= datetime('now', '-30 days') THEN 1 ELSE 0 END) as last_30d,
                SUM(CASE WHEN email_status = 'sent' THEN 1 ELSE 0 END) as emails_sent,
                SUM(CASE WHEN email_status = 'failed' THEN 1 ELSE 0 END) as emails_failed
              FROM submissions
            `).first(),
            env.DB.prepare(`SELECT form_type as label, COUNT(*) as count FROM submissions GROUP BY form_type ORDER BY count DESC`).all(),
            env.DB.prepare(`SELECT producto as label, COUNT(*) as count FROM submissions WHERE producto != '' GROUP BY producto ORDER BY count DESC`).all(),
            env.DB.prepare(`SELECT ubicacion as label, COUNT(*) as count FROM submissions WHERE ubicacion != '' GROUP BY ubicacion ORDER BY count DESC`).all(),
            env.DB.prepare(`SELECT substr(created_at, 1, 10) as day, COUNT(*) as count FROM submissions WHERE created_at >= datetime('now', '-30 days') GROUP BY day ORDER BY day ASC`).all(),
            env.DB.prepare(`SELECT lead_status as label, COUNT(*) as count FROM submissions GROUP BY lead_status ORDER BY count DESC`).all(),
          ]);

          return json({
            ok: true,
            totals,
            by_type: byType.results || [],
            by_product: byProduct.results || [],
            by_location: byLocation.results || [],
            by_day: byDay.results || [],
            by_lead_status: byLeadStatus.results || [],
          });
        }

        // GET /api/admin/submissions/:id
        const subMatch = path.match(/^\/api\/admin\/submissions\/([^/]+)$/);
        if (subMatch && request.method === "GET") {
          const row = await env.DB.prepare(
            `SELECT id, created_at, form_type, lang, nombre, empresa, correo, telefono, pais, estado,
                    producto, categoria, especialidad, ubicacion, area, matched_rule_id, matched_rule_label,
                    routed_to, email_status, email_error, email_provider_id, lead_status, notes,
                    payload_json, attachment_name, attachment_type, attachment_size, landing_url,
                    utm_source, utm_medium, utm_campaign
             FROM submissions WHERE id = ?`
          ).bind(subMatch[1]).first();
          if (!row) return json({ ok: false, error: "Registro no encontrado." }, 404);
          return json({
            ok: true,
            item: {
              ...row,
              routed_to: JSON.parse(row.routed_to || "[]"),
              payload: JSON.parse(row.payload_json || "{}"),
            },
          });
        }

        // PATCH /api/admin/submissions/:id
        if (subMatch && request.method === "PATCH") {
          const body = await request.json().catch(() => ({}));
          const leadStatus = body.lead_status;
          const notes = body.notes;
          const updates = [];
          const vals = [];
          if (leadStatus !== undefined) { updates.push("lead_status = ?"); vals.push(String(leadStatus)); }
          if (notes !== undefined) { updates.push("notes = ?"); vals.push(String(notes)); }
          if (!updates.length) return json({ ok: false, error: "Sin cambios." }, 400);
          vals.push(subMatch[1]);
          await env.DB.prepare(`UPDATE submissions SET ${updates.join(", ")} WHERE id = ?`).bind(...vals).run();
          return json({ ok: true });
        }

        // POST /api/admin/submissions/:id/resend
        const resendMatch = path.match(/^\/api\/admin\/submissions\/([^/]+)\/resend$/);
        if (resendMatch && request.method === "POST") {
          const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(resendMatch[1]).first();
          if (!row) return json({ ok: false, error: "Registro no encontrado." }, 404);
          const payload = JSON.parse(row.payload_json || "{}");
          const { rule, recipients, cc } = await resolveRoutingRule(env.DB, row.form_type, payload);
          const finalTo = recipients.length ? recipients : JSON.parse(row.routed_to || "[]");
          const subjectPrefix = rule ? rule.label : (row.matched_rule_label || `Formulario ${row.form_type}`);
          const html = buildEmailHtml(row.id, row.form_type, subjectPrefix, payload, row.attachment_name);
          const emailRes = await sendViaResend(env, {
            to: finalTo,
            cc,
            replyTo: row.correo,
            subject: `[Grupak Web] ${subjectPrefix} — ${row.empresa || row.nombre}`,
            html,
            attachment: row.attachment_b64 ? { name: row.attachment_name, b64: row.attachment_b64 } : null,
          });
          if (!emailRes.ok) {
            await env.DB.prepare("UPDATE submissions SET email_status = 'failed', email_error = ? WHERE id = ?")
              .bind(emailRes.error, row.id)
              .run();
            return json({ ok: false, error: emailRes.error }, 502);
          }
          await env.DB.prepare(
            "UPDATE submissions SET email_status = 'sent', email_error = '', email_provider_id = ?, routed_to = ? WHERE id = ?"
          )
            .bind(emailRes.id, JSON.stringify(finalTo), row.id)
            .run();
          return json({ ok: true, id: emailRes.id, routed_to: finalTo });
        }

        // GET /api/admin/submissions/:id/attachment
        const attMatch = path.match(/^\/api\/admin\/submissions\/([^/]+)\/attachment$/);
        if (attMatch && request.method === "GET") {
          const row = await env.DB.prepare(
            "SELECT attachment_name, attachment_type, attachment_b64 FROM submissions WHERE id = ?"
          ).bind(attMatch[1]).first();
          if (!row || !row.attachment_b64) return json({ ok: false, error: "Sin adjunto." }, 404);
          const bytes = base64ToUint8Array(row.attachment_b64);
          return new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": row.attachment_type || "application/octet-stream",
              "Content-Disposition": `attachment; filename="${row.attachment_name || "archivo"}"`,
              ...CORS_HEADERS,
            },
          });
        }

        // --- Routing Rules CRUD ---
        if (path === "/api/admin/rules" && request.method === "GET") {
          const { results } = await env.DB.prepare(
            "SELECT * FROM routing_rules ORDER BY form_type ASC, priority ASC, id ASC"
          ).all();
          return json({
            ok: true,
            rules: (results || []).map((r) => ({
              ...r,
              match_values: JSON.parse(r.match_values || "[]"),
              recipients: JSON.parse(r.recipients || "[]"),
              cc: JSON.parse(r.cc || "[]"),
              active: Boolean(r.active),
            })),
          });
        }

        if (path === "/api/admin/rules" && request.method === "POST") {
          const b = await request.json().catch(() => ({}));
          if (!b.label || !b.form_type || !b.match_field) {
            return json({ ok: false, error: "Faltan campos requeridos (label, form_type, match_field)." }, 400);
          }
          const id = b.id || "rule_" + crypto.randomUUID().slice(0, 8);
          await env.DB.prepare(
            `INSERT INTO routing_rules (id, label, form_type, match_field, match_values, recipients, cc, priority, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              id,
              String(b.label).trim(),
              String(b.form_type).trim(),
              String(b.match_field).trim(),
              JSON.stringify(Array.isArray(b.match_values) ? b.match_values : [String(b.match_values || "*")]),
              JSON.stringify(Array.isArray(b.recipients) ? b.recipients.filter(Boolean) : []),
              JSON.stringify(Array.isArray(b.cc) ? b.cc.filter(Boolean) : []),
              Number(b.priority ?? 50),
              b.active === false ? 0 : 1
            )
            .run();
          return json({ ok: true, id }, 201);
        }

        const ruleMatch = path.match(/^\/api\/admin\/rules\/([^/]+)$/);
        if (ruleMatch && request.method === "PUT") {
          const b = await request.json().catch(() => ({}));
          await env.DB.prepare(
            `UPDATE routing_rules
             SET label = COALESCE(?, label),
                 form_type = COALESCE(?, form_type),
                 match_field = COALESCE(?, match_field),
                 match_values = COALESCE(?, match_values),
                 recipients = COALESCE(?, recipients),
                 cc = COALESCE(?, cc),
                 priority = COALESCE(?, priority),
                 active = COALESCE(?, active),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
            .bind(
              b.label !== undefined ? String(b.label).trim() : null,
              b.form_type !== undefined ? String(b.form_type).trim() : null,
              b.match_field !== undefined ? String(b.match_field).trim() : null,
              b.match_values !== undefined ? JSON.stringify(b.match_values) : null,
              b.recipients !== undefined ? JSON.stringify(b.recipients.filter(Boolean)) : null,
              b.cc !== undefined ? JSON.stringify(b.cc.filter(Boolean)) : null,
              b.priority !== undefined ? Number(b.priority) : null,
              b.active !== undefined ? (b.active ? 1 : 0) : null,
              ruleMatch[1]
            )
            .run();
          return json({ ok: true });
        }

        if (ruleMatch && request.method === "DELETE") {
          await env.DB.prepare("DELETE FROM routing_rules WHERE id = ?").bind(ruleMatch[1]).run();
          return json({ ok: true });
        }
      }

      return json({ ok: false, error: "Ruta no encontrada." }, 404);
    } catch (err) {
      console.error(JSON.stringify({ event: "unhandled_error", path, message: err.message }));
      return json({ ok: false, error: "Error interno del servidor.", detail: err.message }, 500);
    }
  },
};
