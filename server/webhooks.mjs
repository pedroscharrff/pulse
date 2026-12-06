import crypto from "node:crypto";
import { makeId, safeJsonParse } from "./db.mjs";
import { assertPublicUrl, safeFetch } from "./net-guard.mjs";
import { isProduction } from "./security.mjs";

/**
 * Webhook é URL que a clínica digita. Em produção (várias clínicas no mesmo servidor) só vai para
 * endereço público: senão daria para ler a rede interna ou as credenciais da nuvem (169.254.169.254)
 * pela resposta gravada no log. No computador da clínica, n8n local continua funcionando.
 */
export function webhookPodeSerLocal() {
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "1") return true;
  if (process.env.PULSO_ALLOW_PRIVATE_GATEWAYS === "0") return false;
  return !isProduction();
}

export async function conferirUrlDeWebhook(url) {
  if (webhookPodeSerLocal()) return;
  await assertPublicUrl(url);
}

/**
 * Assina o payload JSON com HMAC-SHA256 usando o secret do webhook.
 */
export function signWebhookPayload(secret, bodyString, timestamp) {
  if (!secret) return "";
  return crypto
    .createHmac("sha256", String(secret))
    .update(`${timestamp}.${bodyString}`, "utf8")
    .digest("hex");
}

/**
 * Dispara um unico webhook, registra o log em webhook_logs e retorna o resultado.
 */
export async function deliverWebhook(db, webhook, event, payload, { timeoutMs = 5000 } = {}) {
  const startedAt = Date.now();
  const timestamp = new Date().toISOString();
  const envelope = {
    id: makeId("evt"),
    event,
    clinic_id: webhook.clinic_id,
    created_at: timestamp,
    data: payload,
  };
  const bodyString = JSON.stringify(envelope);
  const signature = signWebhookPayload(webhook.secret, bodyString, timestamp);

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "Pulso-Webhooks/1.0",
    "X-Pulso-Event": event,
    "X-Pulso-Timestamp": timestamp,
  };
  if (signature) {
    headers["X-Pulso-Signature"] = `sha256=${signature}`;
  }

  let statusCode = null;
  let ok = 0;
  let responseBody = "";
  let errorMessage = "";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const init = { method: "POST", headers, body: bodyString, signal: controller.signal };
    // Sem seguir redirecionamento: a assinatura vale para o endereço cadastrado.
    const res = webhookPodeSerLocal()
      ? await fetch(webhook.url, { ...init, redirect: "manual" })
      : (await safeFetch(webhook.url, { ...init, maxRedirects: 0, maxBytes: 256 * 1024, timeoutMs })).res;
    statusCode = res.status;
    ok = res.ok ? 1 : 0;
    const text = await res.text();
    responseBody = text.slice(0, 2000);
    if (!res.ok) {
      errorMessage = `HTTP ${res.status}`;
    }
  } catch (err) {
    errorMessage = err?.name === "AbortError" ? "Timeout apos 5s" : String(err?.message || err);
  } finally {
    clearTimeout(timer);
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  const logId = makeId("wlog");

  try {
    db.prepare(`
      INSERT INTO webhook_logs (
        id, webhook_id, clinic_id, event, status_code, ok, duration_ms,
        request_body, response_body, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      logId,
      webhook.id,
      webhook.clinic_id,
      event,
      statusCode,
      ok,
      durationMs,
      bodyString.slice(0, 4000),
      responseBody,
      errorMessage.slice(0, 500),
      timestamp,
    );
  } catch {
    // Nunca quebra fluxo principal por erro de log de webhook
  }

  return {
    logId,
    webhookId: webhook.id,
    event,
    statusCode,
    ok: Boolean(ok),
    durationMs,
    errorMessage,
  };
}

/**
 * Bloco padrão `appointment` dos eventos appointment.*: cada rota montava o payload do seu jeito
 * (snake/camel, às vezes sem telefone). Quem integra lê sempre daqui. Só dado administrativo:
 * nunca queixa, triagem ou prontuário (LGPD).
 */
export function appointmentWebhookBlock(db, clinicId, payload) {
  const id = payload?.appointment_id || payload?.appointmentId || payload?.id;
  if (!id) return null;
  const row = db
    .prepare(`
      SELECT a.id, a.status, a.starts_at, a.ends_at, a.confirmed_at, a.deposit_status,
             a.patient_id, p.name AS patient_name, p.phone AS patient_phone,
             a.professional_id, pr.name AS professional_name,
             a.service_id, s.name AS service_name, c.slug AS clinic_slug
      FROM appointments a
      JOIN clinics c ON c.id = a.clinic_id
      LEFT JOIN patients p ON p.id = a.patient_id
      LEFT JOIN professionals pr ON pr.id = a.professional_id
      LEFT JOIN services s ON s.id = a.service_id
      WHERE a.id = ? AND a.clinic_id = ?
    `)
    .get(String(id), clinicId);
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    confirmed_at: row.confirmed_at || null,
    deposit_status: row.deposit_status,
    clinic_slug: row.clinic_slug,
    patient: row.patient_id ? { id: row.patient_id, name: row.patient_name || "", phone: row.patient_phone || "" } : null,
    professional: { id: row.professional_id, name: row.professional_name || "" },
    service: row.service_id ? { id: row.service_id, name: row.service_name || "" } : null,
  };
}

/**
 * Dispara todos os webhooks ativos da clinica inscritos no evento (assincrono, sem bloquear resposta).
 */
export function dispatchWebhookEvent(db, clinicId, event, payload) {
  if (!db || !clinicId || !event) return Promise.resolve([]);
  if (String(event).startsWith("appointment.") && payload && typeof payload === "object") {
    try {
      const appointment = appointmentWebhookBlock(db, clinicId, payload);
      if (appointment) payload = { ...payload, appointment };
    } catch {
      // payload original segue sem o bloco padrão
    }
  }
  let hooks = [];
  try {
    hooks = db
      .prepare("SELECT * FROM webhooks WHERE clinic_id = ? AND active = 1")
      .all(clinicId);
  } catch {
    return Promise.resolve([]);
  }

  const matching = hooks.filter((hook) => {
    const events = safeJsonParse(hook.events_json, ["*"]);
    return Array.isArray(events) && (events.includes("*") || events.includes(event));
  });

  if (matching.length === 0) return Promise.resolve([]);

  return Promise.all(
    matching.map((hook) =>
      deliverWebhook(db, hook, event, payload).catch(() => null),
    ),
  );
}