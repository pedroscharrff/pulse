import crypto from "node:crypto";
import { makeId } from "./db.mjs";

/**
 * Camada de seguranca do Pulso.
 *
 * Variaveis de ambiente:
 *  - NODE_ENV=production      liga o modo producao (demo desligado, CORS fechado, codigo de instalacao).
 *  - PULSO_DEMO=1|0           forca o modo demonstracao ligado/desligado (padrao: ligado fora de producao).
 *  - PULSO_TRUST_PROXY=...    valor do "trust proxy" do Express (ex.: 1, "loopback", "10.0.0.0/8").
 *                             So configure se o Pulso estiver atras de um proxy reverso (Traefik, Nginx).
 *  - PULSO_SETUP_TOKEN=...    codigo de instalacao fixo (senao um aleatorio e impresso no log).
 *  - PULSO_CORS_ORIGIN=a,b    origens extras autorizadas a chamar a API com cookie.
 *  - PULSO_SESSION_IDLE_HOURS / PULSO_SESSION_MAX_DAYS   expiracao da sessao.
 */

export function isProduction() {
  return process.env.NODE_ENV === "production";
}

export function isDemoEnabled() {
  if (process.env.PULSO_DISABLE_DEMO_LOGIN === "1") return false;
  if (process.env.PULSO_DEMO === "1") return true;
  if (process.env.PULSO_DEMO === "0") return false;
  return !isProduction();
}

export const DEMO_EMAIL = "admin@pulso.clinic";
export const DEMO_PASSWORD = "pulso2026";

export function getTrustProxySetting() {
  const raw = String(process.env.PULSO_TRUST_PROXY || "").trim();
  if (!raw) return "loopback";
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export function getSessionPolicy() {
  const idleHours = Number(process.env.PULSO_SESSION_IDLE_HOURS || 8);
  const maxDays = Number(process.env.PULSO_SESSION_MAX_DAYS || 7);
  return {
    idleMs: Math.max(0.25, idleHours) * 60 * 60 * 1000,
    maxSeconds: Math.max(1, maxDays) * 24 * 60 * 60,
  };
}

// ---------------------------------------------------------------------------
// Codigo de instalacao: em producao, a tela "criar administrador" so aceita quem
// tem acesso ao log do servidor. Impede que um estranho chegue primeiro numa
// instalacao recem-publicada e vire dono dela.
// ---------------------------------------------------------------------------
let setupToken = null;

export function isSetupTokenRequired() {
  return Boolean(process.env.PULSO_SETUP_TOKEN) || isProduction();
}

export function getSetupToken() {
  if (process.env.PULSO_SETUP_TOKEN) return String(process.env.PULSO_SETUP_TOKEN);
  if (!setupToken) setupToken = crypto.randomBytes(9).toString("base64url");
  return setupToken;
}

export function checkSetupToken(candidate) {
  if (!isSetupTokenRequired()) return true;
  const expected = Buffer.from(getSetupToken());
  const given = Buffer.from(String(candidate || "").trim());
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------------------
// IP do cliente: usa req.ip, que respeita o "trust proxy". Antes o X-Forwarded-For
// era lido direto e qualquer um podia forjar o IP para escapar do limite de tentativas.
// ---------------------------------------------------------------------------
export function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || "0.0.0.0").slice(0, 80);
}

// ---------------------------------------------------------------------------
// Auditoria (LGPD art. 37 / 46): quem fez o que, quando e de onde.
// ---------------------------------------------------------------------------
export function audit(db, req, action, { userId, clinicId, status, meta } = {}) {
  try {
    db.prepare(`
      INSERT INTO audit_log (id, user_id, clinic_id, action, method, path, status, ip, user_agent, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      makeId("aud"),
      userId ?? req?.user?.id ?? null,
      clinicId ?? req?.clinic?.id ?? null,
      String(action).slice(0, 80),
      String(req?.method || "").slice(0, 10),
      String(req?.originalUrl || "").split("?")[0].slice(0, 300),
      status ?? null,
      req ? getClientIp(req) : "",
      String(req?.headers?.["user-agent"] || "").slice(0, 200),
      JSON.stringify(meta || {}).slice(0, 2000),
      new Date().toISOString(),
    );
  } catch {
    // auditoria nunca derruba a requisicao
  }
}

// A lista geral de exames fica de fora: a fila recarrega a cada 20 s e não é a leitura de um paciente.
const SENSITIVE_READ = /\/(patients|records|notes|prontuario|anexos|exames\/[^/]+\/arquivo)(\/|$)/i;

/** Registra toda alteracao no painel e toda leitura de dado de paciente. */
export function createAuditMiddleware(db) {
  return function auditTrail(req, res, next) {
    const mutating = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const sensitiveRead = req.method === "GET" && (SENSITIVE_READ.test(req.path) || Boolean(req.query.patientId));
    if (mutating || sensitiveRead) {
      res.on("finish", () => {
        if (!req.user) return;
        // No arquivo de exame ou anexo o endereço não diz de quem é: a rota informa.
        const patientId = res.locals.patientId || (sensitiveRead && req.query.patientId);
        audit(db, req, mutating ? "admin.write" : "admin.read_patient", {
          status: res.statusCode,
          meta: patientId ? { patientId: String(patientId).slice(0, 80) } : {},
        });
      });
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// Headers de seguranca + Content-Security-Policy
// ---------------------------------------------------------------------------
const CSP = [
  "default-src 'self'",
  // 'wasm-unsafe-eval' libera só a compilação de WebAssembly (decodificador do corpo 3D), não eval de JavaScript.
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' data: blob:",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", CSP);
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
}

// ---------------------------------------------------------------------------
// CORS e CSRF
// ---------------------------------------------------------------------------
export function buildAllowedOrigins() {
  return new Set(
    String(process.env.PULSO_CORS_ORIGIN || "")
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
}

/**
 * Origem de outro site pode chamar a API com cookie? So as listadas em PULSO_CORS_ORIGIN.
 * Nem outra porta do proprio computador: o navegador manda o cookie para qualquer porta do
 * mesmo host, entao uma pagina em localhost:8080 leria os pacientes. O Vite usa proxy (mesma origem).
 */
export function isCorsOriginAllowed(origin, extraOrigins) {
  if (!origin) return true;
  return extraOrigins.has(origin);
}

function sameHost(origin, req) {
  try {
    return new URL(origin).host === String(req.headers.host || "");
  } catch {
    return false;
  }
}

/**
 * Bloqueia requisicoes que alteram dados (POST/PUT/PATCH/DELETE) vindas de outro site
 * usando o cookie de sessao da vitima (CSRF). Navegadores sempre mandam Origin ou
 * Sec-Fetch-Site; clientes sem navegador (curl, testes, integracoes) nao carregam cookie
 * de vitima, entao passam.
 */
export function createCsrfGuard(extraOrigins) {
  return function csrfGuard(req, res, next) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const origin = req.headers.origin;
    const fetchSite = String(req.headers["sec-fetch-site"] || "");
    let ok;
    if (origin && origin !== "null") {
      ok = sameHost(origin, req) || isCorsOriginAllowed(origin, extraOrigins);
    } else if (origin === "null") {
      ok = false;
    } else if (fetchSite) {
      ok = fetchSite === "same-origin" || fetchSite === "none";
    } else {
      ok = true;
    }
    if (ok) return next();
    return res.status(403).json({
      error: "Requisicao bloqueada: origem nao autorizada.",
      code: "CSRF_BLOCKED",
    });
  };
}

// ---------------------------------------------------------------------------
// Endereço público dos links (confirmação, triagem, proposta, Pix, .ics).
// Nunca vem do pedido de quem não está logado: um Host/X-Forwarded-Host forjado no agendamento
// faria o link do paciente apontar para outro site. Ordem: PULSO_PUBLIC_URL; o endereço por onde
// a equipe entrou no painel (gravado no login); 127.0.0.1 na porta do servidor.
let origemTabelaPronta = false;
function origemTabela(db) {
  if (origemTabelaPronta) return;
  db.exec("CREATE TABLE IF NOT EXISTS pulso_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  origemTabelaPronta = true;
}

function normalizarOrigem(valor) {
  try {
    const u = new URL(String(valor || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Em produção, PULSO_PUBLIC_URL é obrigatória e precisa ser https: sem ela os links públicos
 * (confirmação, triagem, Pix, .ics) seguiriam o Host de quem fez login por último.
 */
export function assertPublicUrlConfig() {
  if (!isProduction()) return;
  const origem = normalizarOrigem(process.env.PULSO_PUBLIC_URL);
  if (!origem || !origem.startsWith("https://")) {
    throw new Error(
      "PULSO_PUBLIC_URL é obrigatória em produção e deve começar com https:// (ex.: https://pulso.suaclinica.com.br).",
    );
  }
}

/** Origem do pedido de quem está logado (req.protocol respeita o "trust proxy"; X-Forwarded-Host cru não). */
export function origemDoPainel(req) {
  const env = normalizarOrigem(process.env.PULSO_PUBLIC_URL);
  if (env) return env;
  const host = String(req.get?.("host") || "").trim();
  return /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? `${req.protocol}://${host}` : `http://127.0.0.1:${process.env.PORT || 4320}`;
}

/** Chamado quando alguém da equipe entra: guarda o endereço por onde a clínica usa o Pulso. */
export function lembrarOrigem(db, req) {
  if (normalizarOrigem(process.env.PULSO_PUBLIC_URL)) return;
  const origem = normalizarOrigem(origemDoPainel(req));
  if (!origem) return;
  try {
    origemTabela(db);
    db.prepare("INSERT INTO pulso_config (key, value, updated_at) VALUES ('origem_publica', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(origem, new Date().toISOString());
  } catch {
    // sem a origem gravada, cai no padrão
  }
}

/** Endereço para links que saem de rotas públicas (sem login). */
export function origemPublica(db) {
  const env = normalizarOrigem(process.env.PULSO_PUBLIC_URL);
  if (env) return env;
  try {
    origemTabela(db);
    const row = db.prepare("SELECT value FROM pulso_config WHERE key = 'origem_publica'").get();
    const salva = normalizarOrigem(row?.value);
    if (salva) return salva;
  } catch {
    // ignora
  }
  return `http://127.0.0.1:${process.env.PORT || 4320}`;
}
