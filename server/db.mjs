import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DB_PATH = path.resolve(__dirname, "..", "data", "pulso.sqlite");

let singletonDb = null;
let singletonPath = null;

export function makeId(prefix = "id") {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

/**
 * Condição SQL: o paciente `p` tem prontuário (evolução, exame, anexo, problema ou atendimento feito).
 * Lei 13.787/2018: guarda de 20 anos. Paciente nesse caso só é arquivado, e a clínica dele não é excluída.
 */
export const TEM_PRONTUARIO = `(
  EXISTS (SELECT 1 FROM clinical_notes WHERE patient_id = p.id)
  OR EXISTS (SELECT 1 FROM exames WHERE clinic_id = p.clinic_id AND patient_id = p.id)
  OR EXISTS (SELECT 1 FROM anexos WHERE clinic_id = p.clinic_id AND patient_id = p.id)
  OR EXISTS (SELECT 1 FROM patient_problems WHERE clinic_id = p.clinic_id AND patient_id = p.id)
  OR EXISTS (SELECT 1 FROM appointments WHERE patient_id = p.id
    AND (status IN ('completed', 'in_progress', 'waiting') OR checked_in_at IS NOT NULL))
)`;

export function makeToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function hashSecret(value) {
  return crypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

// Hash de senha: scrypt com parametros OWASP (N=2^17, r=8, p=1 ~ 128 MiB por calculo).
// Formato versionado: scrypt2$N$r$p$salt$hash. O formato antigo "scrypt$salt$hash"
// continua sendo aceito e e re-hasheado automaticamente no proximo login.
const SCRYPT_N = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

function scryptOptions(N, r, p) {
  return { N, r, p, maxmem: SCRYPT_MAXMEM };
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto
    .scryptSync(String(password), salt, SCRYPT_KEYLEN, scryptOptions(SCRYPT_N, SCRYPT_R, SCRYPT_P))
    .toString("hex");
  return `scrypt2$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived}`;
}

function parsePasswordHash(storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length === 3 && parts[0] === "scrypt") {
    return { N: 16384, r: 8, p: 1, salt: parts[1], expectedHex: parts[2], legacy: true };
  }
  if (parts.length === 6 && parts[0] === "scrypt2") {
    const [, N, r, p, salt, expectedHex] = parts;
    const n = Number(N);
    const rr = Number(r);
    const pp = Number(p);
    if (!Number.isInteger(n) || !Number.isInteger(rr) || !Number.isInteger(pp)) return null;
    if (n > 2 ** 20 || rr > 32 || pp > 16) return null; // evita hash forjado que trava o servidor
    return { N: n, r: rr, p: pp, salt, expectedHex, legacy: false };
  }
  return null;
}

export function verifyPassword(password, storedHash) {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.expectedHex, "hex");
  if (!expected.length) return false;
  const derived = crypto.scryptSync(
    String(password),
    parsed.salt,
    expected.length,
    scryptOptions(parsed.N, parsed.r, parsed.p),
  );
  return crypto.timingSafeEqual(derived, expected);
}

/** Versao assincrona (thread pool do libuv): nao trava o servidor durante o login. */
export function verifyPasswordAsync(password, storedHash) {
  return new Promise((resolve) => {
    const parsed = parsePasswordHash(storedHash);
    if (!parsed) return resolve(false);
    const expected = Buffer.from(parsed.expectedHex, "hex");
    if (!expected.length) return resolve(false);
    crypto.scrypt(
      String(password),
      parsed.salt,
      expected.length,
      scryptOptions(parsed.N, parsed.r, parsed.p),
      (err, derived) => {
        if (err) return resolve(false);
        resolve(crypto.timingSafeEqual(derived, expected));
      },
    );
  });
}

export function passwordNeedsRehash(storedHash) {
  const parsed = parsePasswordHash(storedHash);
  if (!parsed) return true;
  return parsed.legacy || parsed.N < SCRYPT_N || parsed.r < SCRYPT_R;
}

// Hash usado quando o e-mail nao existe: o login gasta o mesmo tempo e nao revela
// quais e-mails estao cadastrados (anti-enumeracao por tempo de resposta).
let dummyHash = null;
export function getDummyPasswordHash() {
  if (!dummyHash) dummyHash = hashPassword(crypto.randomBytes(16).toString("hex"));
  return dummyHash;
}

export function safeJsonParse(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizePhoneDigits(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("55") && digits.length >= 12) return digits;
  if (digits.length === 10 || digits.length === 11) return "55" + digits;
  return digits;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS clinics (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  specialty TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  hero_headline TEXT NOT NULL DEFAULT '',
  hero_subheadline TEXT NOT NULL DEFAULT '',
  palette TEXT NOT NULL DEFAULT 'azul',
  primary_color TEXT NOT NULL DEFAULT '#1a5cff',
  phone TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'SP',
  maps_url TEXT NOT NULL DEFAULT '',
  google_rating REAL NOT NULL DEFAULT 4.9,
  google_reviews_count INTEGER NOT NULL DEFAULT 120,
  pix_key TEXT NOT NULL DEFAULT '',
  pix_key_type TEXT NOT NULL DEFAULT 'aleatoria',
  pix_merchant_name TEXT NOT NULL DEFAULT '',
  pix_merchant_city TEXT NOT NULL DEFAULT '',
  deposit_policy TEXT NOT NULL DEFAULT 'Sinal abatido integralmente na consulta. Reagendamento gratuito com ate 12h de antecedencia.',
  deposit_required INTEGER NOT NULL DEFAULT 1,
  avg_ticket_cents INTEGER NOT NULL DEFAULT 38000,
  opening_hours_json TEXT NOT NULL DEFAULT '{}',
  opening_hours_label TEXT NOT NULL DEFAULT 'Segunda a sexta, 8h as 19h',
  hero_image TEXT NOT NULL DEFAULT '/clinica/medico-1.webp',
  gallery_json TEXT NOT NULL DEFAULT '[]',
  testimonials_json TEXT NOT NULL DEFAULT '[]',
  faqs_json TEXT NOT NULL DEFAULT '[]',
  tv_notice TEXT NOT NULL DEFAULT 'Bem-vindo! Acompanhe sua chamada no painel ou preencha sua pre-triagem pelo celular.',
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS professionals (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  registry TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '/clinica/medico-1.webp',
  room_name TEXT NOT NULL DEFAULT 'Consultorio 01',
  commission_pct REAL NOT NULL DEFAULT 45,
  slot_interval_min INTEGER NOT NULL DEFAULT 30,
  schedule_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Consulta',
  description TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 45,
  price_cents INTEGER NOT NULL DEFAULT 35000,
  deposit_cents INTEGER NOT NULL DEFAULT 7000,
  return_cycle_days INTEGER NOT NULL DEFAULT 180,
  featured INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS patients (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  cpf TEXT NOT NULL DEFAULT '',
  birth_date TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'lead_site',
  estimated_value_cents INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'site',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  allergies TEXT NOT NULL DEFAULT '',
  medications TEXT NOT NULL DEFAULT '',
  blood_type TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  triage_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  stage_history_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  last_visit_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  professional_id TEXT NOT NULL REFERENCES professionals(id) ON DELETE CASCADE,
  service_id TEXT DEFAULT NULL REFERENCES services(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'consultation',
  title TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 45,
  status TEXT NOT NULL DEFAULT 'scheduled',
  price_cents INTEGER NOT NULL DEFAULT 0,
  deposit_cents INTEGER NOT NULL DEFAULT 0,
  deposit_status TEXT NOT NULL DEFAULT 'pending',
  deposit_paid_at TEXT DEFAULT NULL,
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  confirm_token TEXT UNIQUE,
  triage_token TEXT UNIQUE,
  triage_completed_at TEXT DEFAULT NULL,
  confirmed_at TEXT DEFAULT NULL,
  checked_in_at TEXT DEFAULT NULL,
  called_at TEXT DEFAULT NULL,
  called_room TEXT NOT NULL DEFAULT '',
  chief_complaint TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'site',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clinical_notes (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  note_type TEXT NOT NULL DEFAULT 'evolution',
  title TEXT NOT NULL DEFAULT '',
  subjective TEXT NOT NULL DEFAULT '',
  objective TEXT NOT NULL DEFAULT '',
  assessment TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  cid_code TEXT NOT NULL DEFAULT '',
  cid_label TEXT NOT NULL DEFAULT '',
  sigtap_code TEXT NOT NULL DEFAULT '',
  sigtap_label TEXT NOT NULL DEFAULT '',
  prescription_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  token TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  total_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  final_cents INTEGER NOT NULL DEFAULT 0,
  deposit_cents INTEGER NOT NULL DEFAULT 0,
  installments_label TEXT NOT NULL DEFAULT 'Ate 6x sem juros ou 10% a vista no Pix',
  guarantee_text TEXT NOT NULL DEFAULT 'Acompanhamento de retorno incluso por 90 dias.',
  status TEXT NOT NULL DEFAULT 'sent',
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  valid_until TEXT DEFAULT NULL,
  sent_at TEXT DEFAULT NULL,
  viewed_at TEXT DEFAULT NULL,
  accepted_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
  professional_id TEXT DEFAULT NULL REFERENCES professionals(id) ON DELETE SET NULL,
  type TEXT NOT NULL DEFAULT 'income',
  category TEXT NOT NULL DEFAULT 'consulta',
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'pix',
  status TEXT NOT NULL DEFAULT 'pending',
  pix_txid TEXT NOT NULL DEFAULT '',
  pix_payload TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL,
  paid_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_actions (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id TEXT NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id TEXT DEFAULT NULL REFERENCES appointments(id) ON DELETE SET NULL,
  proposal_id TEXT DEFAULT NULL REFERENCES proposals(id) ON DELETE SET NULL,
  queue_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'contacted',
  potential_cents INTEGER NOT NULL DEFAULT 0,
  recovered_cents INTEGER NOT NULL DEFAULT 0,
  script_used TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'whatsapp',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  resolved_at TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT '',
  events_json TEXT NOT NULL DEFAULT '["*"]',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status_code INTEGER DEFAULT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  request_body TEXT NOT NULL DEFAULT '',
  response_body TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  default_clinic_id TEXT DEFAULT NULL REFERENCES clinics(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT UNIQUE NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["read","write"]',
  last_used_at TEXT DEFAULT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clinic_members (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, clinic_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT DEFAULT NULL,
  clinic_id TEXT DEFAULT NULL,
  action TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  status INTEGER DEFAULT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- WhatsApp: uma conexao por clinica (credenciais criptografadas em config_enc).
CREATE TABLE IF NOT EXISTS wa_connections (
  clinic_id TEXT PRIMARY KEY REFERENCES clinics(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'baileys',
  config_enc TEXT NOT NULL DEFAULT '',
  webhook_token TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_contacts (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  jid TEXT DEFAULT NULL,
  patient_id TEXT DEFAULT NULL REFERENCES patients(id) ON DELETE SET NULL,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT DEFAULT NULL,
  last_preview TEXT NOT NULL DEFAULT '',
  ai_paused_until TEXT DEFAULT NULL,
  needs_human INTEGER NOT NULL DEFAULT 0,
  ai_error TEXT DEFAULT NULL,
  assigned_user_id TEXT DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
  department_id TEXT DEFAULT NULL,
  conv_status TEXT NOT NULL DEFAULT 'open',
  resolved_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (clinic_id, phone)
);

CREATE TABLE IF NOT EXISTS wa_messages (
  id TEXT PRIMARY KEY,
  clinic_id TEXT NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES wa_contacts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  wa_id TEXT DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wa_contacts_clinic_last ON wa_contacts(clinic_id, last_message_at);
CREATE INDEX IF NOT EXISTS idx_wa_contacts_patient ON wa_contacts(patient_id, clinic_id, last_message_at);
CREATE INDEX IF NOT EXISTS idx_wa_messages_contact ON wa_messages(contact_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_messages_waid ON wa_messages(clinic_id, wa_id) WHERE wa_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_clinic_members_clinic ON clinic_members(clinic_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_clinic ON audit_log(clinic_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_professionals_clinic ON professionals(clinic_id);
CREATE INDEX IF NOT EXISTS idx_services_clinic ON services(clinic_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_patients_clinic_stage ON patients(clinic_id, stage);
CREATE INDEX IF NOT EXISTS idx_patients_clinic_phone ON patients(clinic_id, phone);
CREATE INDEX IF NOT EXISTS idx_appointments_clinic_starts ON appointments(clinic_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_prof_starts ON appointments(professional_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_patient ON appointments(patient_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_confirm ON appointments(confirm_token);
CREATE INDEX IF NOT EXISTS idx_appointments_triage ON appointments(triage_token);
CREATE INDEX IF NOT EXISTS idx_clinical_notes_patient ON clinical_notes(patient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_proposals_clinic_status ON proposals(clinic_id, status);
CREATE INDEX IF NOT EXISTS idx_proposals_patient ON proposals(patient_id);
CREATE INDEX IF NOT EXISTS idx_proposals_token ON proposals(token);
CREATE INDEX IF NOT EXISTS idx_transactions_patient ON transactions(patient_id);
CREATE INDEX IF NOT EXISTS idx_transactions_clinic_status ON transactions(clinic_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_recovery_clinic_queue ON recovery_actions(clinic_id, queue_type, status);
CREATE INDEX IF NOT EXISTS idx_webhooks_clinic ON webhooks(clinic_id);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_webhook ON webhook_logs(webhook_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
`;

/**
 * Abre e inicializa o banco SQLite nativo (node:sqlite) com todas as tabelas e indices.
 */
export function openDatabase(dbPath = process.env.PULSO_DB_PATH || DEFAULT_DB_PATH) {
  const isMemory = dbPath === ":memory:";
  if (!isMemory) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  // Paciente pode escolher pagar tudo na clínica (dinheiro, cartão ou Pix) em vez do sinal.
  ensureColumn(db, "clinics", "pay_at_clinic", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "clinical_notes", "cid_code", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "clinical_notes", "cid_label", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "clinical_notes", "sigtap_code", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "clinical_notes", "sigtap_label", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "clinical_notes", "prescription_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "clinical_notes", "body_marks_json", "TEXT NOT NULL DEFAULT '[]'");
  // Adendo: evolução que corrige ou completa outra (a original nunca muda).
  ensureColumn(db, "clinical_notes", "amends_note_id", "TEXT DEFAULT NULL");
  ensureColumn(db, "clinic_members", "accesses", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "clinic_members", "professional_id", "TEXT DEFAULT NULL");
  ensureColumn(db, "appointments", "risk", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "appointments", "escuta_json", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "appointments", "started_at", "TEXT DEFAULT NULL");
  ensureColumn(db, "appointments", "finished_at", "TEXT DEFAULT NULL");
  ensureColumn(db, "appointments", "desfecho_json", "TEXT NOT NULL DEFAULT '{}'");
  // Prazo do sinal na reserva feita pelo site. NULL = não expira (inclui tudo o que já existia).
  ensureColumn(db, "appointments", "hold_expires_at", "TEXT DEFAULT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_appointments_hold ON appointments(hold_expires_at) WHERE hold_expires_at IS NOT NULL");
  ensureColumn(db, "clinics", "escuta_inicial", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "sessions", "last_seen_at", "TEXT DEFAULT NULL");
  ensureColumn(db, "wa_contacts", "ai_paused_until", "TEXT DEFAULT NULL");
  ensureColumn(db, "wa_contacts", "needs_human", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "wa_contacts", "ai_error", "TEXT DEFAULT NULL");
  ensureColumn(db, "wa_contacts", "assigned_user_id", "TEXT DEFAULT NULL");
  ensureColumn(db, "wa_contacts", "department_id", "TEXT DEFAULT NULL");
  ensureColumn(db, "wa_contacts", "conv_status", "TEXT NOT NULL DEFAULT 'open'");
  ensureColumn(db, "wa_contacts", "resolved_at", "TEXT DEFAULT NULL");
  // Serviço ligado ao procedimento da tabela SUS (SIGTAP): código de 10 dígitos e o nome oficial.
  ensureColumn(db, "services", "sigtap_code", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "services", "sigtap_name", "TEXT NOT NULL DEFAULT ''");
  // Webhook que falhou: quantas vezes já foi e quando tentar de novo (NULL = não tenta mais).
  ensureColumn(db, "webhook_logs", "attempts", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "webhook_logs", "next_attempt_at", "TEXT DEFAULT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_webhook_logs_next ON webhook_logs(next_attempt_at) WHERE next_attempt_at IS NOT NULL");
  ensureSinalAcompanhaConsulta(db);
  return db;
}

/**
 * Consulta cancelada não deixa o sinal "a receber"; se ela volta, a cobrança volta. No banco porque são
 * vários caminhos (agenda, link do paciente, API, prazo vencido). Fica de fora o sinal que o paciente
 * avisou que pagou ('reported'): alguém precisa conferir e devolver.
 */
function ensureSinalAcompanhaConsulta(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'sinal_cancela_com_consulta'").get()) return;
  const semCobranca = (linha) => `(${linha}.status = 'cancelled' AND ${linha}.deposit_status <> 'reported')`;
  db.exec(`
    BEGIN;
    CREATE TRIGGER sinal_cancela_com_consulta AFTER UPDATE OF status, deposit_status ON appointments
    WHEN ${semCobranca("NEW")} AND NOT ${semCobranca("OLD")}
    BEGIN
      UPDATE transactions SET status = 'cancelled'
      WHERE appointment_id = NEW.id AND category = 'sinal_pix' AND status = 'pending';
    END;
    CREATE TRIGGER sinal_volta_com_consulta AFTER UPDATE OF status, deposit_status ON appointments
    WHEN ${semCobranca("OLD")} AND NOT ${semCobranca("NEW")} AND NEW.deposit_status <> 'paid'
    BEGIN
      UPDATE transactions SET status = 'pending'
      WHERE appointment_id = NEW.id AND category = 'sinal_pix' AND status = 'cancelled';
    END;
    -- Uma vez só, ao criar os gatilhos: as que já estavam canceladas com o sinal em aberto.
    UPDATE transactions SET status = 'cancelled'
    WHERE category = 'sinal_pix' AND status = 'pending'
      AND appointment_id IN (SELECT a.id FROM appointments a WHERE ${semCobranca("a")});
    COMMIT;
  `);
}

function ensureColumn(db, tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}

/**
 * Migracao de isolamento multi-clinica: usuarios criados antes da tabela clinic_members
 * (sem nenhum vinculo) passam a ser membros das clinicas que ja existiam, mantendo o
 * comportamento antigo para quem ja usa. Usuarios novos so enxergam clinicas vinculadas.
 */
export function backfillClinicMembers(db) {
  // So no banco antigo, quando a tabela de vinculos ainda esta vazia. Depois disso, quem
  // fica sem vinculo foi tirado da clinica de proposito e nao pode voltar sozinho.
  if (db.prepare("SELECT 1 FROM clinic_members LIMIT 1").get()) return 0;
  const orphans = db
    .prepare(`
      SELECT u.id, u.role FROM users u
      WHERE u.active = 1 AND NOT EXISTS (SELECT 1 FROM clinic_members m WHERE m.user_id = u.id)
    `)
    .all();
  if (!orphans.length) return 0;
  const clinics = db.prepare("SELECT id FROM clinics").all();
  const nowIso = new Date().toISOString();
  const insert = db.prepare(
    "INSERT OR IGNORE INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, ?, ?)",
  );
  for (const user of orphans) {
    for (const clinic of clinics) insert.run(user.id, clinic.id, user.role || "owner", nowIso);
  }
  return orphans.length;
}

export function getDb(dbPath = process.env.PULSO_DB_PATH || DEFAULT_DB_PATH) {
  if (!singletonDb || singletonPath !== dbPath) {
    if (singletonDb) {
      try {
        singletonDb.close();
      } catch {
        // ignora erro de fechamento previo
      }
    }
    singletonDb = openDatabase(dbPath);
    singletonPath = dbPath;
  }
  return singletonDb;
}

export function closeDb() {
  if (singletonDb) {
    try {
      singletonDb.close();
    } finally {
      singletonDb = null;
      singletonPath = null;
    }
  }
}

export const TABLE_NAMES = [
  "clinics",
  "professionals",
  "services",
  "patients",
  "appointments",
  "clinical_notes",
  "proposals",
  "transactions",
  "recovery_actions",
  "webhooks",
  "webhook_logs",
  "users",
  "sessions",
  "api_keys",
  "clinic_members",
  "audit_log",
  "wa_connections",
  "wa_contacts",
  "wa_messages",
];