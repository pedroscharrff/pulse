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

/** Espera antes de cada nova tentativa, em minutos: cobre um n8n fora do ar durante a noite. */
const ESPERAS_MIN = [1, 5, 30, 120, 720];

/**
 * Dispara um unico webhook, registra o log em webhook_logs e retorna o resultado.
 * Com `insistir`, a entrega que falhar volta para a fila (reenviarWebhooks).
 */
export async function deliverWebhook(db, webhook, event, payload, { timeoutMs = 5000, insistir = false } = {}) {
  const now = new Date();
  const log = { id: makeId("wlog"), event, attempts: 0 };
  // O id do evento é o mesmo em todas as tentativas: é por ele que quem recebe descarta repetido.
  log.request_body = JSON.stringify({
    id: makeId("evt"),
    event,
    clinic_id: webhook.clinic_id,
    created_at: now.toISOString(),
    data: payload,
  });
  db.prepare(`
    INSERT INTO webhook_logs (id, webhook_id, clinic_id, event, request_body, attempts, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?)
  `).run(log.id, webhook.id, webhook.clinic_id, event, log.request_body, now.toISOString());
  return tentarEntrega(db, webhook, log, { timeoutMs, insistir, now });
}

async function tentarEntrega(db, webhook, log, { timeoutMs = 5000, insistir, now }) {
  const startedAt = Date.now();
  const attempts = log.attempts + 1;
  const espera = insistir ? ESPERAS_MIN[attempts - 1] : undefined;
  const nextAttemptAt = espera ? new Date(now.getTime() + espera * 60_000).toISOString() : null;
  // Marca a próxima antes de enviar: se o servidor cair no meio, o evento não se perde.
  db.prepare("UPDATE webhook_logs SET attempts = ?, next_attempt_at = ?, request_body = ? WHERE id = ?").run(attempts, nextAttemptAt, log.request_body, log.id);

  // Assinatura com a hora desta tentativa: quem recebe recusa assinatura velha.
  const timestamp = new Date().toISOString();
  const signature = signWebhookPayload(webhook.secret, log.request_body, timestamp);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "Pulso-Webhooks/1.0",
    "X-Pulso-Event": log.event,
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
    const init = { method: "POST", headers, body: log.request_body, signal: controller.signal };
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
  const pendente = !ok && nextAttemptAt !== null;
  try {
    // O corpo inteiro só fica enquanto ainda pode ser reenviado.
    db.prepare(`
      UPDATE webhook_logs
      SET status_code = ?, ok = ?, duration_ms = ?, response_body = ?, error_message = ?,
          next_attempt_at = ?, request_body = CASE WHEN ? THEN request_body ELSE substr(request_body, 1, 4000) END
      WHERE id = ?
    `).run(statusCode, ok, durationMs, responseBody, errorMessage.slice(0, 500), pendente ? nextAttemptAt : null, pendente ? 1 : 0, log.id);
  } catch {
    // Nunca quebra fluxo principal por erro de log de webhook
  }

  return {
    logId: log.id,
    webhookId: webhook.id,
    event: log.event,
    statusCode,
    ok: Boolean(ok),
    durationMs,
    errorMessage,
  };
}

/**
 * Corpo do reenvio: mesmo evento e mesmo id, com a consulta como está agora. Com os dados da hora
 * da falha, um "consulta marcada" atrasado recriaria o lembrete de uma consulta já cancelada.
 */
function corpoDoReenvio(db, { clinic_id, request_body }) {
  const envelope = safeJsonParse(request_body, null);
  const appointment = envelope?.data?.appointment && appointmentWebhookBlock(db, clinic_id, envelope.data.appointment);
  if (!appointment) return request_body;
  return JSON.stringify({ ...envelope, data: { ...envelope.data, appointment } });
}

/** Reenvia as entregas que falharam e já esperaram o bastante. Usa o endereço e o segredo atuais. */
export async function reenviarWebhooks(db, now = new Date()) {
  // Webhook desligado: o que estava na fila morre com ele, em vez de sair tudo de uma vez ao religar.
  db.prepare("UPDATE webhook_logs SET next_attempt_at = NULL WHERE next_attempt_at IS NOT NULL AND webhook_id IN (SELECT id FROM webhooks WHERE active = 0)").run();
  const vencidas = db
    .prepare(`
      SELECT l.id, l.event, l.request_body, l.attempts, w.id AS webhook_id, w.clinic_id, w.url, w.secret
      FROM webhook_logs l JOIN webhooks w ON w.id = l.webhook_id
      WHERE l.next_attempt_at <= ? ORDER BY l.next_attempt_at LIMIT 50
    `)
    .all(now.toISOString());
  return Promise.all(
    vencidas.map((l) =>
      tentarEntrega(db, { id: l.webhook_id, clinic_id: l.clinic_id, url: l.url, secret: l.secret }, { ...l, request_body: corpoDoReenvio(db, l) }, { insistir: true, now }),
    ),
  );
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
    // "*" é tudo; "appointment.*" é tudo de consulta, inclusive os eventos que vierem a existir.
    return Array.isArray(events) && events.some((e) => e === event || (String(e).endsWith("*") && event.startsWith(e.slice(0, -1))));
  });

  if (matching.length === 0) return Promise.resolve([]);

  return Promise.all(
    matching.map((hook) =>
      deliverWebhook(db, hook, event, payload, { insistir: true }).catch(() => null),
    ),
  );
}