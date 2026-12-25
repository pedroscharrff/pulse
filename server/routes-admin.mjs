import { audit, origemDoPainel } from "./security.mjs";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createActiveClinicMiddleware, createRequireAuth, hasClinicalAccess, listClinicsForUser } from "./auth.mjs";
import { CLINICAL_PATIENT_BODY_FIELDS } from "./fila.mjs";
import {
  makeId,
  makeToken,
  normalizePhoneDigits,
  safeJsonParse,
  TEM_PRONTUARIO,
} from "./db.mjs";
import { generatePixQr } from "./pix.mjs";
import {
  addDaysToDateStr,
  depositDueAt,
  getSaoPauloTodayDateStr,
  reabrirReserva,
  toSaoPauloIso,
} from "./routes-public.mjs";
import { dispatchWebhookEvent } from "./webhooks.mjs";
import { openSusDatabase, resolveSusDbPath } from "./datasus.mjs";
import { countClinicSusAlerts } from "./sus-clinica.mjs";
import { touchProblemFromNote } from "./problemas.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");
const DEFAULT_SUS_DB_PATH = path.join(DATA_DIR, "sus.sqlite");
const DATASUS_PACKAGES_DIR = path.join(DATA_DIR, "datasus");

export const PATIENT_STAGES = [
  { key: "lead_site", label: "Lead do Site", order: 0 },
  { key: "agendado", label: "Agendado", order: 1 },
  { key: "confirmado", label: "Confirmado (Pix)", order: 2 },
  { key: "avaliado", label: "Avaliado", order: 3 },
  { key: "em_tratamento", label: "Em Tratamento", order: 4 },
  { key: "retorno_vip", label: "Retorno VIP", order: 5 },
];

const STAGE_KEYS = new Set(PATIENT_STAGES.map((s) => s.key));
const STAGE_ORDER = Object.fromEntries(PATIENT_STAGES.map((s) => [s.key, s.order]));

const APPOINTMENT_STATUSES = new Set([
  "scheduled",
  "confirmed",
  "waiting",
  "called",
  "in_progress",
  "completed",
  "no_show",
  "cancelled",
  "blocked",
]);

const APPOINTMENT_KINDS = new Set(["consultation", "return", "fit_in", "block"]);

const NOTE_TYPES = new Set([
  "evolution",
  "anamnesis",
  "prescription",
  "certificate",
  "exam_request",
]);

const PROPOSAL_STATUSES = new Set([
  "draft",
  "sent",
  "viewed",
  "accepted",
  "declined",
  "expired",
]);

function formatMoneyBr(cents) {
  const value = Number(cents || 0) / 100;
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function formatDateBrShort(dateStr) {
  if (!dateStr || typeof dateStr !== "string") return "";
  const parts = dateStr.slice(0, 10).split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}`;
}

function formatTimeFromIso(isoStr) {
  const sp = toSaoPauloIso(isoStr);
  if (!sp) return "";
  return sp.slice(11, 16);
}

function formatDateFromIso(isoStr) {
  const sp = toSaoPauloIso(isoStr);
  if (!sp) return "";
  return sp.slice(0, 10);
}

function buildWhatsAppUrl(phone, message) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return "";
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

const getBaseOrigin = (req) => origemDoPainel(req);

function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || "").trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizePrescriptionItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => ({
      medication: String(item?.medication || item?.name || item?.drug || "").trim().slice(0, 160),
      dosage: String(item?.dosage || "").trim().slice(0, 120),
      frequency: String(item?.frequency || "").trim().slice(0, 120),
      duration: String(item?.duration || "").trim().slice(0, 120),
      instructions: String(item?.instructions || "").trim().slice(0, 300),
    }))
    .filter((item) => item.medication.length > 0)
    .slice(0, 30);
}

const BODY_MARK_KINDS = new Set(["dor", "lesao", "procedimento", "observacao"]);

/** Marcas do mapa corporal: regiao do corpo + tipo + intensidade (0-10, so para dor). */
function sanitizeBodyMarks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((m) => {
      const intensity = Number(m?.intensity);
      return {
        // Região: id do desenho ("ombro_d") ou da peça do corpo 3D ("long_head_of_left_biceps_brachii").
        region: String(m?.region || "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80),
        label: String(m?.label || "").trim().slice(0, 90),
        view: m?.view === "back" ? "back" : "front",
        kind: BODY_MARK_KINDS.has(m?.kind) ? m.kind : "observacao",
        intensity: m?.kind === "dor" && Number.isFinite(intensity) ? Math.max(0, Math.min(10, Math.round(intensity))) : null,
        note: String(m?.note || "").trim().slice(0, 240),
      };
    })
    .filter((m) => m.region.length >= 2 && m.label)
    .slice(0, 30);
}

function formatClinicBrief(clinic) {
  if (!clinic) return null;
  return {
    id: clinic.id,
    slug: clinic.slug,
    name: clinic.name,
    logoUrl: clinic.logo_url || "",
    specialty: clinic.specialty,
    tagline: clinic.tagline,
    palette: clinic.palette,
    primaryColor: clinic.primary_color,
    phone: clinic.phone,
    whatsapp: clinic.whatsapp,
    email: clinic.email,
    address: clinic.address,
    city: clinic.city,
    state: clinic.state,
    avgTicketCents: clinic.avg_ticket_cents,
    depositRequired: Boolean(clinic.deposit_required),
    depositPolicy: clinic.deposit_policy,
    pixConfigured: Boolean(clinic.pix_key && clinic.pix_key.trim()),
    keyType: clinic.pix_key_type,
    isDemo: Boolean(clinic.is_demo),
  };
}

function formatProfessional(prof) {
  if (!prof) return null;
  return {
    id: prof.id,
    clinicId: prof.clinic_id,
    name: prof.name,
    role: prof.role,
    registry: prof.registry,
    bio: prof.bio,
    avatarUrl: prof.avatar_url,
    roomName: prof.room_name,
    commissionPct: prof.commission_pct,
    slotIntervalMin: prof.slot_interval_min,
    schedule: safeJsonParse(prof.schedule_json, {}),
    active: Boolean(prof.active),
  };
}

function formatService(srv) {
  if (!srv) return null;
  return {
    id: srv.id,
    clinicId: srv.clinic_id,
    name: srv.name,
    category: srv.category,
    description: srv.description,
    durationMin: srv.duration_min,
    priceCents: srv.price_cents,
    depositCents: srv.deposit_cents,
    returnCycleDays: srv.return_cycle_days,
    featured: Boolean(srv.featured),
    active: Boolean(srv.active),
    sortOrder: srv.sort_order,
  };
}

const semAcento = (v) => String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function formatClinicalNote(row) {
  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id,
    appointmentId: row.appointment_id || null,
    professionalId: row.professional_id || null,
    professionalName: row.professional_name || row.author_name || "",
    professionalRole: row.professional_role || "",
    professionalRegistry: row.professional_registry || "",
    authorName: row.author_name || "",
    noteType: row.note_type,
    title: row.title,
    subjective: row.subjective,
    objective: row.objective,
    assessment: row.assessment,
    plan: row.plan,
    content: row.content,
    cidCode: row.cid_code || "",
    cidLabel: row.cid_label || "",
    sigtapCode: row.sigtap_code || "",
    sigtapLabel: row.sigtap_label || "",
    prescription: safeJsonParse(row.prescription_json, []),
    bodyMarks: safeJsonParse(row.body_marks_json, []),
    amendsNoteId: row.amends_note_id || null,
    createdAt: row.created_at,
  };
}

function formatProposal(row, baseOrigin = "") {
  const items = safeJsonParse(row.items_json, []).map((it) => ({
    name: it.name || "",
    description: it.description || "",
    qty: Number(it.qty || 1),
    unitCents: Number(it.unit_cents ?? it.unitCents ?? 0),
  }));
  const publicPath = `/p/${row.token}`;
  const publicUrl = baseOrigin ? `${baseOrigin}${publicPath}` : publicPath;
  const patientName = row.patient_name || "";
  const patientPhone = row.patient_phone || "";
  const firstName = patientName.split(/\s+/)[0] || "ola";
  const whatsappShareUrl = patientPhone
    ? buildWhatsAppUrl(
        patientPhone,
        `Ola ${firstName}! Preparei sua proposta de tratamento (${row.title}) no valor de ${formatMoneyBr(row.final_cents)}. Voce pode revisar todos os detalhes e aprovar online por aqui: ${publicUrl}`,
      )
    : "";

  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id,
    patientName,
    patientPhone,
    professionalId: row.professional_id || null,
    professionalName: row.professional_name || "",
    token: row.token,
    publicPath,
    publicUrl,
    whatsappShareUrl,
    title: row.title,
    summary: row.summary,
    items,
    totalCents: row.total_cents,
    discountCents: row.discount_cents,
    finalCents: row.final_cents,
    depositCents: row.deposit_cents,
    installmentsLabel: row.installments_label,
    guaranteeText: row.guarantee_text,
    status: row.status,
    pixTxid: row.pix_txid || "",
    pixPayload: row.pix_payload || "",
    validUntil: row.valid_until || null,
    sentAt: row.sent_at || null,
    viewedAt: row.viewed_at || null,
    acceptedAt: row.accepted_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatAppointmentRow(row, baseOrigin = "", clinicName = "") {
  const confirmPath = row.confirm_token ? `/confirmar/${row.confirm_token}` : null;
  const triagePath = row.triage_token ? `/triagem/${row.triage_token}` : null;
  const icsPath = row.confirm_token ? `/api/public/appointment/${row.confirm_token}/ics` : null;
  const confirmUrl = confirmPath && baseOrigin ? `${baseOrigin}${confirmPath}` : confirmPath;
  const triageUrl = triagePath && baseOrigin ? `${baseOrigin}${triagePath}` : triagePath;

  const firstName = String(row.patient_name || "").split(/\s+/)[0] || "paciente";
  const dateLabel = formatDateBrShort(formatDateFromIso(row.starts_at));
  const timeLabel = formatTimeFromIso(row.starts_at);
  const serviceLabel = row.service_name || row.title || "consulta";

  let whatsappMessage = `Ola ${firstName}! Aqui e da ${clinicName || "clinica"}. Passando para confirmar seu horario de ${serviceLabel} em ${dateLabel} as ${timeLabel}.`;
  if (confirmUrl) {
    whatsappMessage += ` Confirme em 1 clique aqui: ${confirmUrl}`;
  }
  if (row.deposit_cents > 0 && row.deposit_status === "pending") {
    whatsappMessage += ` (sinal de ${formatMoneyBr(row.deposit_cents)} abatido integralmente no atendimento).`;
  }

  return {
    id: row.id,
    clinicId: row.clinic_id,
    patientId: row.patient_id || null,
    professionalId: row.professional_id,
    serviceId: row.service_id || null,
    contractId: row.contract_id || null,
    kind: row.kind,
    title: row.title,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    date: formatDateFromIso(row.starts_at),
    time: formatTimeFromIso(row.starts_at),
    durationMin: row.duration_min,
    status: row.status,
    priceCents: row.price_cents,
    depositCents: row.deposit_cents,
    depositStatus: row.deposit_status,
    depositPaidAt: row.deposit_paid_at || null,
    depositDueAt: depositDueAt(row),
    pixTxid: row.pix_txid || "",
    pixPayload: row.pix_payload || "",
    confirmToken: row.confirm_token || null,
    triageToken: row.triage_token || null,
    confirmPath,
    triagePath,
    confirmUrl,
    triageUrl,
    icsPath,
    triageCompletedAt: row.triage_completed_at || null,
    confirmedAt: row.confirmed_at || null,
    checkedInAt: row.checked_in_at || null,
    calledAt: row.called_at || null,
    calledRoom: row.called_room || "",
    chiefComplaint: row.chief_complaint || "",
    risk: row.risk || "",
    escuta: safeJsonParse(row.escuta_json || "{}", {}),
    desfecho: safeJsonParse(row.desfecho_json || "{}", {}),
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    channel: row.channel || "admin",
    notes: row.notes || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    patient: row.patient_id
      ? {
          id: row.patient_id,
          name: row.patient_name || "",
          phone: row.patient_phone || "",
          email: row.patient_email || "",
          stage: row.patient_stage || "",
          allergies: row.patient_allergies || "",
        }
      : null,
    professional: {
      id: row.professional_id,
      name: row.professional_name || "",
      role: row.professional_role || "",
      roomName: row.professional_room_name || "",
      avatarUrl: row.professional_avatar_url || "",
    },
    service: row.service_id
      ? {
          id: row.service_id,
          name: row.service_name || "",
          category: row.service_category || "",
          durationMin: row.service_duration_min ?? row.duration_min,
          priceCents: row.service_price_cents ?? row.price_cents,
          depositCents: row.service_deposit_cents ?? row.deposit_cents,
        }
      : null,
    whatsappConfirmUrl: row.patient_phone
      ? buildWhatsAppUrl(row.patient_phone, whatsappMessage)
      : "",
  };
}

function appendStageHistory(currentJson, { from, stage, note = "", by = "admin" }) {
  const history = safeJsonParse(currentJson, []);
  const list = Array.isArray(history) ? [...history] : [];
  list.push({
    from: from || null,
    stage,
    at: new Date().toISOString(),
    note: String(note || "").slice(0, 240),
    by,
  });
  return JSON.stringify(list.slice(-50));
}

function promotePatientStage(db, patientId, targetStage, note, by = "sistema") {
  if (!patientId || !STAGE_KEYS.has(targetStage)) return;
  const row = db
    .prepare("SELECT id, stage, stage_history_json FROM patients WHERE id = ? LIMIT 1")
    .get(patientId);
  if (!row) return;
  const currentOrder = STAGE_ORDER[row.stage] ?? -1;
  const targetOrder = STAGE_ORDER[targetStage] ?? -1;
  if (targetOrder <= currentOrder) return;

  const nowIso = new Date().toISOString();
  const nextHistory = appendStageHistory(row.stage_history_json, {
    from: row.stage,
    stage: targetStage,
    note,
    by,
  });
  db.prepare(
    "UPDATE patients SET stage = ?, stage_history_json = ?, updated_at = ? WHERE id = ?",
  ).run(targetStage, nextHistory, nowIso, patientId);
}

function findAppointmentConflict(
  db,
  clinicId,
  professionalId,
  startsIso,
  endsIso,
  excludeId = null,
) {
  const startMs = new Date(startsIso).getTime();
  const endMs = new Date(endsIso).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    return { invalid: true };
  }

  const dayStr = formatDateFromIso(startsIso);
  const rangeStart = `${addDaysToDateStr(dayStr, -1)}T00:00:00`;
  const rangeEnd = `${addDaysToDateStr(dayStr, 1)}T23:59:59`;

  const candidates = db
    .prepare(`
      SELECT a.id, a.kind, a.title, a.starts_at, a.ends_at, a.status, p.name AS patient_name
      FROM appointments a
      LEFT JOIN patients p ON p.id = a.patient_id
      WHERE a.clinic_id = ?
        AND a.professional_id = ?
        AND a.status NOT IN ('cancelled', 'no_show')
        AND a.starts_at >= ?
        AND a.starts_at <= ?
    `)
    .all(clinicId, professionalId, rangeStart, rangeEnd);

  for (const item of candidates) {
    if (excludeId && item.id === excludeId) continue;
    const cStart = new Date(item.starts_at).getTime();
    const cEnd = new Date(item.ends_at).getTime();
    if (Number.isNaN(cStart) || Number.isNaN(cEnd)) continue;
    if (startMs < cEnd && cStart < endMs) {
      return { conflict: item };
    }
  }
  return { conflict: null };
}

function readSusOverviewSummary() {
  let localPackages = [];
  try {
    if (fs.existsSync(DATASUS_PACKAGES_DIR)) {
      localPackages = fs
        .readdirSync(DATASUS_PACKAGES_DIR)
        .filter((f) => /^BDSIA\d{6}[a-z0-9]*\.exe$/i.test(f))
        .sort()
        .reverse();
    }
  } catch {
    localPackages = [];
  }

  const susDbPath = process.env.PULSO_SUS_DB_PATH || DEFAULT_SUS_DB_PATH;
  if (!fs.existsSync(susDbPath)) {
    return {
      indexed: false,
      latestCompetencia: null,
      previousCompetencia: null,
      totalProcedimentos: 0,
      newCount: 0,
      revokedCount: 0,
      priceChangesCount: 0,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt: null,
      highlights: [],
      statusNote:
        localPackages.length > 0
          ? `${localPackages.length} pacote(s) oficial(is) BDSIA prontos em data/datasus/ para indexacao.`
          : "Nenhuma base DATASUS indexada ainda. Sincronize em Radar SUS & Prefeituras.",
    };
  }

  let susDb = null;
  try {
    susDb = new DatabaseSync(susDbPath, { readOnly: true });
    const tables = new Set(
      susDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
    if (!tables.has("sus_procedimentos")) {
      return {
        indexed: false,
        latestCompetencia: null,
        previousCompetencia: null,
        totalProcedimentos: 0,
        newCount: 0,
        revokedCount: 0,
        priceChangesCount: 0,
        localPackagesCount: localPackages.length,
        localPackages,
        syncedAt: null,
        highlights: [],
        statusNote: "Base DATASUS inicializada, aguardando primeira carga.",
      };
    }

    const comps = susDb
      .prepare("SELECT DISTINCT competencia FROM sus_procedimentos ORDER BY competencia DESC LIMIT 2")
      .all()
      .map((r) => r.competencia);

    const latest = comps[0] || null;
    const prev = comps[1] || null;
    const totalProcedimentos = latest
      ? susDb
          .prepare("SELECT COUNT(*) AS total FROM sus_procedimentos WHERE competencia = ?")
          .get(latest)?.total || 0
      : 0;

    let newCount = 0;
    let revokedCount = 0;
    let priceChangesCount = 0;
    let highlights = [];

    if (latest && prev) {
      newCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos n
            LEFT JOIN sus_procedimentos o
              ON o.codigo = n.codigo AND o.competencia = ?
            WHERE n.competencia = ? AND o.codigo IS NULL
          `)
          .get(prev, latest)?.total || 0;

      revokedCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos o
            LEFT JOIN sus_procedimentos n
              ON n.codigo = o.codigo AND n.competencia = ?
            WHERE o.competencia = ? AND n.codigo IS NULL
          `)
          .get(latest, prev)?.total || 0;

      const priceRows = susDb
        .prepare(`
          SELECT
            n.codigo,
            n.descricao,
            o.valor_amb_cents AS old_cents,
            n.valor_amb_cents AS new_cents,
            (n.valor_amb_cents - o.valor_amb_cents) AS diff_cents
          FROM sus_procedimentos n
          JOIN sus_procedimentos o
            ON o.codigo = n.codigo AND o.competencia = ?
          WHERE n.competencia = ?
            AND n.valor_amb_cents != o.valor_amb_cents
          ORDER BY ABS(n.valor_amb_cents - o.valor_amb_cents) DESC
          LIMIT 5
        `)
        .all(prev, latest);

      priceChangesCount =
        susDb
          .prepare(`
            SELECT COUNT(*) AS total
            FROM sus_procedimentos n
            JOIN sus_procedimentos o
              ON o.codigo = n.codigo AND o.competencia = ?
            WHERE n.competencia = ?
              AND n.valor_amb_cents != o.valor_amb_cents
          `)
          .get(prev, latest)?.total || 0;

      highlights = priceRows.map((r) => ({
        codigo: r.codigo,
        descricao: r.descricao,
        oldCents: r.old_cents,
        newCents: r.new_cents,
        diffCents: r.diff_cents,
      }));
    }

    let syncedAt = null;
    if (tables.has("sus_packages")) {
      const pkg = susDb
        .prepare("SELECT imported_at FROM sus_packages ORDER BY imported_at DESC LIMIT 1")
        .get();
      syncedAt = pkg?.imported_at || null;
    }

    let municipiosCount = 0;
    if (tables.has("sus_municipios")) {
      municipiosCount =
        susDb.prepare("SELECT COUNT(*) AS total FROM sus_municipios").get()?.total || 0;
    }

    return {
      indexed: Boolean(latest),
      latestCompetencia: latest,
      previousCompetencia: prev,
      totalProcedimentos,
      newCount,
      revokedCount,
      priceChangesCount,
      municipiosCount,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt,
      highlights,
      statusNote: latest
        ? `Competencia ${latest} ativa (${totalProcedimentos} procedimentos SIGTAP).`
        : "Base DATASUS sem competencias carregadas.",
    };
  } catch {
    return {
      indexed: false,
      latestCompetencia: null,
      previousCompetencia: null,
      totalProcedimentos: 0,
      newCount: 0,
      revokedCount: 0,
      priceChangesCount: 0,
      localPackagesCount: localPackages.length,
      localPackages,
      syncedAt: null,
      highlights: [],
      statusNote: "Nao foi possivel ler a base DATASUS agora.",
    };
  } finally {
    if (susDb) {
      try {
        susDb.close();
      } catch {
        // ignora
      }
    }
  }
}

export function createAdminRouter(db) {
  const router = express.Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth);

  // Clinica ativa: somente clinicas em que o usuario logado e membro.
  router.use(createActiveClinicMiddleware(db));

  /**
   * GET /api/admin/context
   * Retorna contexto completo da clinica ativa, lista de clinicas, equipe e servicos.
   */
  router.get("/context", (req, res) => {
    const clinic = req.clinic;
    const clinics = listClinicsForUser(db, req.user.id);

    const professionals = db
      .prepare("SELECT * FROM professionals WHERE clinic_id = ? ORDER BY active DESC, created_at ASC")
      .all(clinic.id)
      .map(formatProfessional);

    const services = db
      .prepare("SELECT * FROM services WHERE clinic_id = ? ORDER BY active DESC, sort_order ASC, created_at ASC")
      .all(clinic.id)
      .map(formatService);

    return res.json({
      user: req.user,
      clinic: formatClinicBrief(clinic),
      clinics,
      professionals,
      services,
      stages: PATIENT_STAGES,
    });
  });

  /**
   * GET /api/admin/overview
   * Raio-X Hormozi: caixa garantido, dinheiro em risco, no-show evitado,
   * serie real de 14 dias, funil CRM, fila de acao imediata e resumo SUS.
   */
  router.get("/overview", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const daysParam = Math.min(90, Math.max(7, Number(req.query.days || 14)));
    const todayStr = getSaoPauloTodayDateStr();
    const startSeriesDate = addDaysToDateStr(todayStr, -(daysParam - 1));
    const start30dDate = addDaysToDateStr(todayStr, -29);
    const next7dDate = addDaysToDateStr(todayStr, 7);
    const nowMs = Date.now();
    const next48hMs = nowMs + 48 * 60 * 60 * 1000;
    const threeDaysAgoMs = nowMs - 3 * 24 * 60 * 60 * 1000;

    // 1. Receitas pagas ultimos 30 dias
    const received30dCents =
      db
        .prepare(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND status = 'paid'
            AND due_date >= ?
        `)
        .get(clinic.id, start30dDate)?.total || 0;

    const depositsPaid30dCents =
      db
        .prepare(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND category = 'sinal_pix'
            AND status = 'paid'
            AND due_date >= ?
        `)
        .get(clinic.id, start30dDate)?.total || 0;

    const pendingDepositsCents =
      db
        .prepare(`
          SELECT COALESCE(SUM(amount_cents), 0) AS total
          FROM transactions
          WHERE clinic_id = ?
            AND type = 'income'
            AND category = 'sinal_pix'
            AND status = 'pending'
        `)
        .get(clinic.id)?.total || 0;

    // 2. Consultas futuras e recentes com joins
    const allRecentAndFutureAppts = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.clinic_id = ?
          AND a.starts_at >= ?
        ORDER BY a.starts_at ASC
      `)
      .all(clinic.id, `${start30dDate}T00:00:00`);

    let futureConfirmedRemainingCents = 0;
    let futureConfirmedCount = 0;
    let unconfirmedAppointmentsCents = 0;
    let unconfirmedAppointmentsCount = 0;
    let protectedAppointmentsCount = 0;
    let protectedValueCents = 0;
    let actualNoShowCount = 0;
    let actualNoShowLossCents = 0;
    let completed30dCount = 0;

    const todayAppointments = [];
    const immediateActions = [];

    for (const row of allRecentAndFutureAppts) {
      if (row.kind === "block") continue;
      const dateStr = formatDateFromIso(row.starts_at);
      const startMs = new Date(row.starts_at).getTime();
      const priceCents = Number(row.price_cents || 0);
      const depositCents = Number(row.deposit_cents || 0);

      if (dateStr === todayStr) {
        todayAppointments.push(formatAppointmentRow(row, baseOrigin, clinic.name));
      }

      if (row.status === "no_show") {
        actualNoShowCount += 1;
        actualNoShowLossCents += priceCents;
      }
      if (row.status === "completed") {
        completed30dCount += 1;
      }

      if (row.deposit_status === "paid" && row.status !== "cancelled" && row.status !== "no_show") {
        protectedAppointmentsCount += 1;
        protectedValueCents += priceCents;
      }

      // Consultas futuras / de hoje ativas
      if (
        dateStr >= todayStr &&
        !["cancelled", "no_show", "completed"].includes(row.status)
      ) {
        if (
          row.deposit_status === "paid" ||
          ["confirmed", "waiting", "called", "in_progress"].includes(row.status)
        ) {
          futureConfirmedCount += 1;
          const alreadyPaidDeposit = row.deposit_status === "paid" ? depositCents : 0;
          futureConfirmedRemainingCents += Math.max(0, priceCents - alreadyPaidDeposit);
        }

        // Em risco: proximos 7 dias ainda 'scheduled' ou com sinal Pix pendente
        if (
          dateStr <= next7dDate &&
          (row.status === "scheduled" || (depositCents > 0 && row.deposit_status === "pending"))
        ) {
          unconfirmedAppointmentsCount += 1;
          unconfirmedAppointmentsCents += priceCents;

          if (startMs <= next48hMs && row.patient_id) {
            const formatted = formatAppointmentRow(row, baseOrigin, clinic.name);
            const avisouPix = depositCents > 0 && row.deposit_status === "reported";
            const semSinal = depositCents > 0 && row.deposit_status === "pending";
            immediateActions.push({
              id: `act_appt_${row.id}`,
              kind: semSinal || avisouPix ? "pending_deposit" : "unconfirmed_24h",
              priority: "high",
              title: avisouPix
                ? `Conferir Pix avisado · ${row.patient_name || "Paciente"}`
                : semSinal
                  ? `Sinal Pix pendente · ${row.patient_name || "Paciente"}`
                  : `Confirmar horario · ${row.patient_name || "Paciente"}`,
              subtitle: `${row.service_name || row.title || "Consulta"} em ${formatDateBrShort(dateStr)} as ${formatTimeFromIso(row.starts_at)} com ${row.professional_name || "equipe"}`,
              valueCents: priceCents,
              depositCents,
              patientId: row.patient_id,
              patientName: row.patient_name || "",
              patientPhone: row.patient_phone || "",
              appointmentId: row.id,
              proposalId: null,
              actionLabel: semSinal ? "Cobrar sinal no WhatsApp" : "Confirmar no WhatsApp",
              whatsappUrl: formatted.whatsappConfirmUrl,
              linkPath: "/admin/agenda",
            });
          }
        }

        // Sala de espera aguardando chamada na TV
        if (row.status === "waiting" && dateStr === todayStr && row.patient_id) {
          immediateActions.push({
            id: `act_wait_${row.id}`,
            kind: "waiting_room",
            priority: "high",
            title: `Na recepcao aguardando · ${row.patient_name || "Paciente"}`,
            subtitle: `Check-in feito · ${row.service_name || row.title || "Consulta"} (${row.professional_room_name || "Consultorio"})`,
            valueCents: priceCents,
            depositCents,
            patientId: row.patient_id,
            patientName: row.patient_name || "",
            patientPhone: row.patient_phone || "",
            appointmentId: row.id,
            proposalId: null,
            actionLabel: "Chamar na TV",
            whatsappUrl: "",
            linkPath: "/admin/agenda",
          });
        }
      }
    }

    // 3. Propostas abertas / paradas (> 3 dias sem aceite)
    const openProposals = db
      .prepare(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        WHERE pr.clinic_id = ?
          AND pr.status IN ('sent', 'viewed')
        ORDER BY pr.final_cents DESC, pr.created_at ASC
      `)
      .all(clinic.id);

    let stalledProposalsCount = 0;
    let stalledProposalsCents = 0;

    for (const prop of openProposals) {
      const refTime = new Date(prop.sent_at || prop.created_at).getTime();
      const isStalled = !Number.isNaN(refTime) && refTime <= threeDaysAgoMs;
      stalledProposalsCount += 1;
      stalledProposalsCents += Number(prop.final_cents || 0);

      if (isStalled || prop.status === "viewed") {
        const formattedProp = formatProposal(prop, baseOrigin);
        const daysWaiting = Math.max(
          1,
          Math.floor((nowMs - (Number.isNaN(refTime) ? nowMs : refTime)) / (24 * 60 * 60 * 1000)),
        );
        immediateActions.push({
          id: `act_prop_${prop.id}`,
          kind: "stalled_proposal",
          priority: daysWaiting >= 3 ? "high" : "medium",
          title: `Orcamento parado ha ${daysWaiting}d · ${prop.patient_name}`,
          subtitle: `${prop.title} (${prop.status === "viewed" ? "visualizou e nao fechou" : "aguardando resposta"})`,
          valueCents: Number(prop.final_cents || 0),
          depositCents: Number(prop.deposit_cents || 0),
          patientId: prop.patient_id,
          patientName: prop.patient_name,
          patientPhone: prop.patient_phone,
          appointmentId: null,
          proposalId: prop.id,
          actionLabel: "Resgatar no WhatsApp",
          whatsappUrl: buildWhatsAppUrl(
            prop.patient_phone,
            `Ola ${prop.patient_name.split(/\s+/)[0]}! Vi que voce recebeu a proposta de ${prop.title} (${formatMoneyBr(prop.final_cents)}). Ficou alguma duvida sobre o protocolo ou condicao no Pix? Posso reservar seu horario esta semana: ${formattedProp.publicUrl}`,
          ),
          linkPath: `/admin/pacientes?id=${prop.patient_id}`,
        });
      }
    }

    // 4. Retornos vencidos (pacientes com ultima visita > 150 dias sem consulta futura)
    const defaultCycleDays = 150;
    const overdueCutoffIso = `${addDaysToDateStr(todayStr, -defaultCycleDays)}T23:59:59`;
    const overduePatients = db
      .prepare(`
        SELECT p.*
        FROM patients p
        WHERE p.clinic_id = ?
          AND p.last_visit_at IS NOT NULL
          AND p.last_visit_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM appointments a
            WHERE a.patient_id = p.id
              AND a.starts_at >= ?
              AND a.status NOT IN ('cancelled', 'no_show')
          )
        ORDER BY p.last_visit_at ASC
      `)
      .all(clinic.id, overdueCutoffIso, `${todayStr}T00:00:00`);

    let overdueReturnsCount = 0;
    let overdueReturnsCents = 0;

    for (const pat of overduePatients) {
      const estValue = Math.max(Number(pat.estimated_value_cents || 0), Number(clinic.avg_ticket_cents || 35000));
      overdueReturnsCount += 1;
      overdueReturnsCents += estValue;

      const lastMs = new Date(pat.last_visit_at).getTime();
      const daysSince = Number.isNaN(lastMs)
        ? defaultCycleDays
        : Math.max(defaultCycleDays, Math.floor((nowMs - lastMs) / (24 * 60 * 60 * 1000)));

      if (immediateActions.length < 18) {
        immediateActions.push({
          id: `act_ret_${pat.id}`,
          kind: "overdue_return",
          priority: "medium",
          title: `Retorno vencido (${daysSince}d) · ${pat.name}`,
          subtitle: `Ultima visita em ${formatDateBrShort(formatDateFromIso(pat.last_visit_at))} · potencial de reativacao`,
          valueCents: estValue,
          depositCents: 0,
          patientId: pat.id,
          patientName: pat.name,
          patientPhone: pat.phone,
          appointmentId: null,
          proposalId: null,
          actionLabel: "Chamar para retorno",
          whatsappUrl: buildWhatsAppUrl(
            pat.phone,
            `Ola ${pat.name.split(/\s+/)[0]}! Ja faz cerca de ${Math.round(daysSince / 30)} meses desde seu ultimo acompanhamento na ${clinic.name}. Que tal garantir sua revisao desta semana? Link direto da agenda: ${baseOrigin}/c/${clinic.slug}`,
          ),
          linkPath: `/admin/pacientes?id=${pat.id}`,
        });
      }
    }

    // 5. No-show evitado & recuperacoes registradas
    const totalCompletedAndNoShow = completed30dCount + actualNoShowCount;
    const noShowRatePct =
      totalCompletedAndNoShow > 0
        ? Number(((actualNoShowCount / totalCompletedAndNoShow) * 100).toFixed(1))
        : 0;
    const noShowAvoidedCents = Math.round(protectedValueCents * 0.28);
    const totalEligibleConsults = allRecentAndFutureAppts.filter(
      (a) => a.kind !== "block" && a.status !== "cancelled",
    ).length;
    const depositProtectionRatePct =
      totalEligibleConsults > 0
        ? Number(((protectedAppointmentsCount / totalEligibleConsults) * 100).toFixed(1))
        : 0;

    const recoveredTotalCents =
      db
        .prepare("SELECT COALESCE(SUM(recovered_cents), 0) AS total FROM recovery_actions WHERE clinic_id = ?")
        .get(clinic.id)?.total || 0;

    const guaranteedCashCents = received30dCents + futureConfirmedRemainingCents;
    const moneyAtRiskCents =
      unconfirmedAppointmentsCents + stalledProposalsCents + overdueReturnsCents;

    // 6. Serie real dos ultimos N dias (padrao 14 dias)
    const seriesMap = new Map();
    for (let i = 0; i < daysParam; i++) {
      const dateStr = addDaysToDateStr(startSeriesDate, i);
      seriesMap.set(dateStr, {
        date: dateStr,
        label: formatDateBrShort(dateStr),
        total: 0,
        completed: 0,
        confirmed: 0,
        scheduled: 0,
        noShow: 0,
        revenuePaidCents: 0,
        bookedValueCents: 0,
        confirmedCents: 0,
        depositsPaidCents: 0,
        noShowAvoidedCents: 0,
        noShowLostCents: 0,
      });
    }

    for (const row of allRecentAndFutureAppts) {
      if (row.kind === "block" || row.status === "cancelled") continue;
      const d = formatDateFromIso(row.starts_at);
      const bucket = seriesMap.get(d);
      if (!bucket) continue;
      const priceCents = Number(row.price_cents || 0);
      bucket.total += 1;
      bucket.bookedValueCents += priceCents;
      if (row.status === "completed") {
        bucket.completed += 1;
        bucket.confirmedCents += priceCents;
      } else if (row.status === "no_show") {
        bucket.noShow += 1;
        bucket.noShowLostCents += priceCents;
      } else if (row.status === "scheduled") {
        bucket.scheduled += 1;
      } else {
        bucket.confirmed += 1;
        bucket.confirmedCents += priceCents;
      }
      if (row.deposit_status === "paid" && row.status !== "no_show") {
        bucket.noShowAvoidedCents += Math.round(priceCents * 0.28);
      }
    }

    const txSeriesRows = db
      .prepare(`
        SELECT due_date, category, status, amount_cents
        FROM transactions
        WHERE clinic_id = ?
          AND type = 'income'
          AND status = 'paid'
          AND due_date >= ?
          AND due_date <= ?
      `)
      .all(clinic.id, startSeriesDate, todayStr);

    for (const tx of txSeriesRows) {
      const bucket = seriesMap.get(String(tx.due_date || "").slice(0, 10));
      if (!bucket) continue;
      bucket.revenuePaidCents += Number(tx.amount_cents || 0);
      if (tx.category === "sinal_pix") {
        bucket.depositsPaidCents += Number(tx.amount_cents || 0);
      }
    }

    const series14d = Array.from(seriesMap.values()).map((bucket) => ({
      ...bucket,
      confirmedCents: Math.max(bucket.confirmedCents, bucket.revenuePaidCents),
    }));

    // 7. Funil CRM real por etapa
    const funnelRows = db
      .prepare(`
        SELECT stage, COUNT(*) AS count, COALESCE(SUM(estimated_value_cents), 0) AS total_cents
        FROM patients
        WHERE clinic_id = ?
        GROUP BY stage
      `)
      .all(clinic.id);
    const funnelMap = new Map(funnelRows.map((r) => [r.stage, r]));
    const funnel = PATIENT_STAGES.map((st) => ({
      key: st.key,
      label: st.label,
      count: funnelMap.get(st.key)?.count || 0,
      estimatedValueCents: funnelMap.get(st.key)?.total_cents || 0,
    }));

    // 8. Resumo do dia
    const todaySummary = {
      date: todayStr,
      total: todayAppointments.length,
      confirmed: todayAppointments.filter((a) =>
        ["confirmed", "waiting", "called", "in_progress"].includes(a.status),
      ).length,
      waiting: todayAppointments.filter((a) => a.status === "waiting").length,
      called: todayAppointments.filter((a) => a.status === "called").length,
      completed: todayAppointments.filter((a) => a.status === "completed").length,
      scheduled: todayAppointments.filter((a) => a.status === "scheduled").length,
      noShow: todayAppointments.filter((a) => a.status === "no_show").length,
      expectedRevenueCents: todayAppointments
        .filter((a) => !["cancelled", "no_show"].includes(a.status))
        .reduce((acc, a) => acc + Number(a.priceCents || 0), 0),
      guaranteedCents: todayAppointments
        .filter(
          (a) =>
            !["cancelled", "no_show"].includes(a.status) &&
            (a.depositStatus === "paid" || ["confirmed", "waiting", "called", "completed"].includes(a.status)),
        )
        .reduce((acc, a) => acc + Number(a.priceCents || 0), 0),
      appointments: todayAppointments,
    };

    immediateActions.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority === "high" ? -1 : 1;
      return Number(b.valueCents || 0) - Number(a.valueCents || 0);
    });

    return res.json({
      clinic: formatClinicBrief(clinic),
      generatedAt: new Date().toISOString(),
      kpis: {
        guaranteedCashCents,
        received30dCents,
        futureConfirmedCents: futureConfirmedRemainingCents,
        futureConfirmedCount,
        depositsPaid30dCents,
        pendingDepositsCents,
        moneyAtRiskCents,
        moneyAtRiskBreakdown: {
          unconfirmedAppointments: {
            count: unconfirmedAppointmentsCount,
            cents: unconfirmedAppointmentsCents,
          },
          stalledProposals: {
            count: stalledProposalsCount,
            cents: stalledProposalsCents,
          },
          overdueReturns: {
            count: overdueReturnsCount,
            cents: overdueReturnsCents,
          },
        },
        noShowAvoidedCents,
        protectedAppointmentsCount,
        protectedValueCents,
        depositProtectionRatePct,
        actualNoShowCount,
        actualNoShowLossCents,
        noShowRatePct,
        recoveredTotalCents,
      },
      today: todaySummary,
      series14d,
      funnel,
      immediateActions: immediateActions.slice(0, 12),
      susSummary: readSusOverviewSummary(),
      // Selo do Radar SUS: só o que pede ação nos serviços e contratos desta clínica.
      susClinicAlerts: fs.existsSync(resolveSusDbPath()) ? countClinicSusAlerts(db, openSusDatabase(resolveSusDbPath()), clinic.id) : 0,
    });
  });

  // =========================================================================
  // AGENDA BLINDADA (CRUD + CHECK-IN + CHAMAR NA TV + CONFIRMAR SINAL PIX)
  // =========================================================================

  /**
   * GET /api/admin/appointments
   */
  router.get("/appointments", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const todayStr = getSaoPauloTodayDateStr();

    const singleDate = String(req.query.date || "").trim();
    const fromParam = singleDate || String(req.query.from || addDaysToDateStr(todayStr, -1)).trim();
    const toParam = singleDate || String(req.query.to || addDaysToDateStr(todayStr, 14)).trim();
    const professionalId = String(req.query.professionalId || "").trim();
    const statusFilter = String(req.query.status || "").trim();
    const kindFilter = String(req.query.kind || "").trim();
    const search = String(req.query.search || "").trim().toLowerCase();

    const fromIso = fromParam.includes("T") ? fromParam : `${fromParam}T00:00:00`;
    const toIso = toParam.includes("T") ? toParam : `${toParam}T23:59:59`;

    const conditions = ["a.clinic_id = ?", "a.starts_at >= ?", "a.starts_at <= ?"];
    const params = [clinic.id, fromIso, toIso];

    if (professionalId) {
      conditions.push("a.professional_id = ?");
      params.push(professionalId);
    }
    if (statusFilter && statusFilter !== "all") {
      conditions.push("a.status = ?");
      params.push(statusFilter);
    }
    if (kindFilter && kindFilter !== "all") {
      conditions.push("a.kind = ?");
      params.push(kindFilter);
    }

    const rows = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY a.starts_at ASC
      `)
      .all(...params);

    let appointments = rows.map((r) => formatAppointmentRow(r, baseOrigin, clinic.name));
    if (search) {
      appointments = appointments.filter((a) => {
        const hay = [
          a.title,
          a.patient?.name,
          a.patient?.phone,
          a.professional?.name,
          a.service?.name,
          a.notes,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(search);
      });
    }

    const professionals = db
      .prepare("SELECT * FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at ASC")
      .all(clinic.id)
      .map(formatProfessional);

    const services = db
      .prepare("SELECT * FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order ASC, created_at ASC")
      .all(clinic.id)
      .map(formatService);

    const counts = {
      total: appointments.length,
      scheduled: appointments.filter((a) => a.status === "scheduled").length,
      confirmed: appointments.filter((a) => a.status === "confirmed").length,
      waiting: appointments.filter((a) => a.status === "waiting").length,
      called: appointments.filter((a) => a.status === "called").length,
      completed: appointments.filter((a) => a.status === "completed").length,
      noShow: appointments.filter((a) => a.status === "no_show").length,
      blocked: appointments.filter((a) => a.kind === "block" || a.status === "blocked").length,
      pendingDeposit: appointments.filter(
        (a) => a.depositCents > 0 && ["pending", "reported"].includes(a.depositStatus) && a.status !== "cancelled",
      ).length,
    };

    return res.json({
      range: { from: fromParam, to: toParam },
      counts,
      appointments,
      professionals,
      services,
    });
  });

  /**
   * GET /api/admin/appointments/:id
   */
  router.get("/appointments/:id", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const row = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ? AND a.clinic_id = ?
        LIMIT 1
      `)
      .get(req.params.id, clinic.id);

    if (!row) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    return res.json({ appointment: formatAppointmentRow(row, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments
   * Cria consulta, retorno, encaixe ou bloqueio na agenda.
   */
  router.post("/appointments", async (req, res, next) => {
    try {
      const clinic = req.clinic;
      const baseOrigin = getBaseOrigin(req);
      const body = req.body || {};

      const kind = APPOINTMENT_KINDS.has(body.kind) ? body.kind : "consultation";
      const professionalId = String(body.professionalId || "").trim();
      const allowOverlap = Boolean(body.allowOverlap);

      if (!professionalId) {
        return res.status(400).json({
          error: "Selecione o profissional responsavel.",
          code: "MISSING_PROFESSIONAL",
        });
      }

      const professional = db
        .prepare("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1")
        .get(professionalId, clinic.id);
      if (!professional) {
        return res.status(404).json({
          error: "Profissional nao encontrado nesta clinica.",
          code: "PROFESSIONAL_NOT_FOUND",
        });
      }

      let rawStarts = body.startsAt;
      if (!rawStarts && body.date && body.time) {
        rawStarts = `${String(body.date).trim()}T${String(body.time).trim()}:00-03:00`;
      }
      const startsIso = toSaoPauloIso(rawStarts);
      if (!startsIso) {
        return res.status(400).json({
          error: "Informe data e horario validos (startsAt).",
          code: "INVALID_START_TIME",
        });
      }

      let service = null;
      if (body.serviceId && kind !== "block") {
        service = db
          .prepare("SELECT * FROM services WHERE id = ? AND clinic_id = ? LIMIT 1")
          .get(String(body.serviceId).trim(), clinic.id);
        if (!service) {
          return res.status(404).json({
            error: "Servico nao encontrado nesta clinica.",
            code: "SERVICE_NOT_FOUND",
          });
        }
      }

      const durationMin = Math.min(
        480,
        Math.max(10, Number(body.durationMin || service?.duration_min || (kind === "block" ? 60 : 45))),
      );
      const endsIso = body.endsAt
        ? toSaoPauloIso(body.endsAt)
        : toSaoPauloIso(new Date(new Date(startsIso).getTime() + durationMin * 60 * 1000));

      if (!endsIso || new Date(endsIso).getTime() <= new Date(startsIso).getTime()) {
        return res.status(400).json({
          error: "Horario final deve ser posterior ao horario inicial.",
          code: "INVALID_END_TIME",
        });
      }

      if (!allowOverlap) {
        const check = findAppointmentConflict(db, clinic.id, professional.id, startsIso, endsIso);
        if (check.conflict) {
          return res.status(409).json({
            error: `Conflito de horario com "${check.conflict.title || check.conflict.patient_name || "outro agendamento"}" (${formatTimeFromIso(check.conflict.starts_at)} - ${formatTimeFromIso(check.conflict.ends_at)}). Use allowOverlap para forcar encaixe.`,
            code: "SLOT_CONFLICT",
            conflict: check.conflict,
          });
        }
      }

      const nowIso = new Date().toISOString();
      const apptId = makeId("apt");

      if (kind === "block") {
        const title = String(body.title || "Bloqueio de agenda").trim().slice(0, 140);
        const notes = String(body.notes || "").trim().slice(0, 500);
        db.prepare(`
          INSERT INTO appointments (
            id, clinic_id, patient_id, professional_id, service_id,
            kind, title, starts_at, ends_at, duration_min, status,
            price_cents, deposit_cents, deposit_status, channel, notes,
            created_at, updated_at
          ) VALUES (?, ?, NULL, ?, NULL, 'block', ?, ?, ?, ?, 'blocked', 0, 0, 'none', 'admin', ?, ?, ?)
        `).run(apptId, clinic.id, professional.id, title, startsIso, endsIso, durationMin, notes, nowIso, nowIso);

        const created = db
          .prepare(`
            SELECT a.*, pr.name AS professional_name, pr.role AS professional_role,
              pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url
            FROM appointments a
            LEFT JOIN professionals pr ON pr.id = a.professional_id
            WHERE a.id = ?
          `)
          .get(apptId);

        return res.status(201).json({
          appointment: formatAppointmentRow(created, baseOrigin, clinic.name),
        });
      }

      let patient = null;
      if (body.patientId) {
        patient = db
          .prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
          .get(String(body.patientId).trim(), clinic.id);
        if (!patient) {
          return res.status(404).json({
            error: "Paciente nao encontrado nesta clinica.",
            code: "PATIENT_NOT_FOUND",
          });
        }
      } else {
        const pName = String(body.patientName || "").trim();
        const pPhone = normalizePhoneDigits(body.patientPhone || "");
        const pEmail = String(body.patientEmail || "").trim().toLowerCase();
        if (pName.length < 2 || pPhone.length < 10) {
          return res.status(400).json({
            error: "Selecione um paciente existente ou informe patientName e patientPhone.",
            code: "MISSING_PATIENT",
          });
        }

        const existing = db
          .prepare("SELECT * FROM patients WHERE clinic_id = ? AND phone = ? LIMIT 1")
          .get(clinic.id, pPhone);
        if (existing) {
          patient = existing;
        } else {
          const newPatId = makeId("pat");
          const initialHistory = JSON.stringify([
            {
              from: null,
              stage: "agendado",
              at: nowIso,
              note: "Criado via agenda interna",
              by: req.user?.name || "admin",
            },
          ]);
          db.prepare(`
            INSERT INTO patients (
              id, clinic_id, name, phone, email, stage, estimated_value_cents,
              source, stage_history_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'agendado', ?, 'recepcao', ?, ?, ?)
          `).run(
            newPatId,
            clinic.id,
            pName.slice(0, 140),
            pPhone,
            pEmail.slice(0, 140),
            Number(body.priceCents ?? service?.price_cents ?? clinic.avg_ticket_cents ?? 0),
            initialHistory,
            nowIso,
            nowIso,
          );
          patient = db.prepare("SELECT * FROM patients WHERE id = ?").get(newPatId);
        }
      }

      const priceCents = Math.max(0, Number(body.priceCents ?? service?.price_cents ?? clinic.avg_ticket_cents ?? 0));
      const depositCents = Math.max(
        0,
        Number(
          body.depositCents ??
            (clinic.deposit_required ? service?.deposit_cents ?? 0 : 0),
        ),
      );
      const depositPaid = Boolean(body.depositPaid);
      const depositStatus =
        depositCents <= 0 ? "none" : depositPaid ? "paid" : "pending";
      const requestedStatus = APPOINTMENT_STATUSES.has(body.status)
        ? body.status
        : depositPaid
          ? "confirmed"
          : "scheduled";

      const title = String(body.title || service?.name || "Consulta").trim().slice(0, 140);
      const chiefComplaint = String(body.chiefComplaint || "").trim().slice(0, 400);
      const notes = String(body.notes || "").trim().slice(0, 1000);
      const channel = String(body.channel || "admin").trim().slice(0, 40);
      const confirmToken = `cnf_${makeToken(12)}`;
      const triageToken = `trg_${makeToken(12)}`;

      let pixTxid = "";
      let pixPayload = "";
      let pixQrDataUrl = null;
      if (depositCents > 0 && clinic.pix_key && clinic.pix_key.trim()) {
        const pix = await generatePixQr({
          key: clinic.pix_key,
          keyType: clinic.pix_key_type,
          merchantName: clinic.pix_merchant_name || clinic.name,
          merchantCity: clinic.pix_merchant_city || clinic.city || "Sao Paulo",
          amountCents: depositCents,
          description: `Sinal ${title}`.slice(0, 45),
        });
        pixTxid = pix.txid;
        pixPayload = pix.payload;
        pixQrDataUrl = pix.qrDataUrl;
      }

      db.prepare(`
        INSERT INTO appointments (
          id, clinic_id, patient_id, professional_id, service_id,
          kind, title, starts_at, ends_at, duration_min, status,
          price_cents, deposit_cents, deposit_status, deposit_paid_at,
          pix_txid, pix_payload, confirm_token, triage_token,
          confirmed_at, chief_complaint, channel, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        apptId,
        clinic.id,
        patient.id,
        professional.id,
        service?.id || null,
        kind,
        title,
        startsIso,
        endsIso,
        durationMin,
        requestedStatus,
        priceCents,
        depositCents,
        depositStatus,
        depositPaid ? nowIso : null,
        pixTxid,
        pixPayload,
        confirmToken,
        triageToken,
        requestedStatus === "confirmed" ? nowIso : null,
        chiefComplaint,
        channel,
        notes,
        nowIso,
        nowIso,
      );

      if (depositCents > 0) {
        db.prepare(`
          INSERT INTO transactions (
            id, clinic_id, patient_id, appointment_id, professional_id,
            type, category, description, amount_cents, method, status,
            pix_txid, pix_payload, due_date, paid_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'income', 'sinal_pix', ?, ?, 'pix', ?, ?, ?, ?, ?, ?)
        `).run(
          makeId("tx"),
          clinic.id,
          patient.id,
          apptId,
          professional.id,
          `Sinal Pix · ${title} · ${patient.name}`,
          depositCents,
          depositPaid ? "paid" : "pending",
          pixTxid,
          pixPayload,
          formatDateFromIso(startsIso),
          depositPaid ? nowIso : null,
          nowIso,
        );
      }

      promotePatientStage(
        db,
        patient.id,
        requestedStatus === "confirmed" ? "confirmado" : "agendado",
        `Agendamento criado (${title})`,
        req.user?.name || "admin",
      );

      const createdRow = db
        .prepare(`
          SELECT
            a.*,
            p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
            p.stage AS patient_stage, p.allergies AS patient_allergies,
            pr.name AS professional_name, pr.role AS professional_role,
            pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
            s.name AS service_name, s.category AS service_category,
            s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
            s.deposit_cents AS service_deposit_cents
          FROM appointments a
          LEFT JOIN patients p ON p.id = a.patient_id
          LEFT JOIN professionals pr ON pr.id = a.professional_id
          LEFT JOIN services s ON s.id = a.service_id
          WHERE a.id = ?
        `)
        .get(apptId);

      const formatted = formatAppointmentRow(createdRow, baseOrigin, clinic.name);

      dispatchWebhookEvent(db, clinic.id, "appointment.created", {
        appointmentId: formatted.id,
        patientId: patient.id,
        patientName: patient.name,
        professionalId: professional.id,
        startsAt: formatted.startsAt,
        status: formatted.status,
        depositCents,
        depositStatus,
      });

      return res.status(201).json({
        appointment: formatted,
        pix: pixPayload ? { txid: pixTxid, payload: pixPayload, qrDataUrl: pixQrDataUrl } : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * PATCH /api/admin/appointments/:id
   */
  router.patch("/appointments/:id", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const body = req.body || {};

    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }

    const nextProfessionalId = body.professionalId
      ? String(body.professionalId).trim()
      : current.professional_id;
    const prof = db
      .prepare("SELECT * FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(nextProfessionalId, clinic.id);
    if (!prof) {
      return res.status(404).json({ error: "Profissional nao encontrado.", code: "PROFESSIONAL_NOT_FOUND" });
    }

    let nextStartsIso = current.starts_at;
    if (body.startsAt || (body.date && body.time)) {
      const rawStarts = body.startsAt || `${String(body.date).trim()}T${String(body.time).trim()}:00-03:00`;
      const parsed = toSaoPauloIso(rawStarts);
      if (!parsed) {
        return res.status(400).json({ error: "Horario inicial invalido.", code: "INVALID_START_TIME" });
      }
      nextStartsIso = parsed;
    }

    const nextDurationMin =
      body.durationMin !== undefined
        ? Math.min(480, Math.max(10, Number(body.durationMin)))
        : current.duration_min;
    const nextEndsIso =
      body.endsAt !== undefined
        ? toSaoPauloIso(body.endsAt)
        : toSaoPauloIso(new Date(new Date(nextStartsIso).getTime() + nextDurationMin * 60 * 1000));

    if (!nextEndsIso || new Date(nextEndsIso).getTime() <= new Date(nextStartsIso).getTime()) {
      return res.status(400).json({ error: "Horario final invalido.", code: "INVALID_END_TIME" });
    }

    const timeChanged =
      nextStartsIso !== current.starts_at ||
      nextEndsIso !== current.ends_at ||
      nextProfessionalId !== current.professional_id;

    if (timeChanged && !body.allowOverlap) {
      const check = findAppointmentConflict(
        db,
        clinic.id,
        nextProfessionalId,
        nextStartsIso,
        nextEndsIso,
        current.id,
      );
      if (check.conflict) {
        return res.status(409).json({
          error: `Conflito de horario com "${check.conflict.title || check.conflict.patient_name || "outro agendamento"}".`,
          code: "SLOT_CONFLICT",
          conflict: check.conflict,
        });
      }
    }

    let nextStatus = current.status;
    if (body.status !== undefined) {
      if (!APPOINTMENT_STATUSES.has(body.status)) {
        return res.status(400).json({ error: "Status de agendamento invalido.", code: "INVALID_STATUS" });
      }
      nextStatus = body.status;
    }

    const nowIso = new Date().toISOString();
    const nextTitle = body.title !== undefined ? String(body.title).trim().slice(0, 140) : current.title;
    const nextNotes = body.notes !== undefined ? String(body.notes).trim().slice(0, 1000) : current.notes;
    const nextComplaint =
      body.chiefComplaint !== undefined
        ? String(body.chiefComplaint).trim().slice(0, 400)
        : current.chief_complaint;
    const nextPriceCents =
      body.priceCents !== undefined ? Math.max(0, Number(body.priceCents)) : current.price_cents;
    const nextDepositCents =
      body.depositCents !== undefined ? Math.max(0, Number(body.depositCents)) : current.deposit_cents;
    const nextCalledRoom =
      body.calledRoom !== undefined ? String(body.calledRoom).trim().slice(0, 80) : current.called_room;

    const confirmedAt =
      nextStatus === "confirmed" && !current.confirmed_at ? nowIso : current.confirmed_at;
    const checkedInAt =
      nextStatus === "waiting" && !current.checked_in_at ? nowIso : current.checked_in_at;
    const calledAt = nextStatus === "called" && !current.called_at ? nowIso : current.called_at;

    db.prepare(`
      UPDATE appointments
      SET
        professional_id = ?,
        title = ?,
        starts_at = ?,
        ends_at = ?,
        duration_min = ?,
        status = ?,
        price_cents = ?,
        deposit_cents = ?,
        confirmed_at = ?,
        checked_in_at = ?,
        called_at = ?,
        called_room = ?,
        chief_complaint = ?,
        notes = ?,
        hold_expires_at = NULL,
        updated_at = ?
      WHERE id = ? AND clinic_id = ?
    `).run(
      nextProfessionalId,
      nextTitle,
      nextStartsIso,
      nextEndsIso,
      nextDurationMin,
      nextStatus,
      nextPriceCents,
      nextDepositCents,
      confirmedAt,
      checkedInAt,
      calledAt,
      nextCalledRoom,
      nextComplaint,
      nextNotes,
      nowIso,
      current.id,
      clinic.id,
    );

    if (current.patient_id) {
      if (nextStatus === "completed") {
        db.prepare("UPDATE patients SET last_visit_at = ?, updated_at = ? WHERE id = ?").run(
          nextStartsIso,
          nowIso,
          current.patient_id,
        );
        promotePatientStage(
          db,
          current.patient_id,
          "avaliado",
          `Atendimento concluido (${nextTitle})`,
          req.user?.name || "admin",
        );
      } else if (nextStatus === "confirmed") {
        promotePatientStage(
          db,
          current.patient_id,
          "confirmado",
          "Consulta confirmada na agenda",
          req.user?.name || "admin",
        );
      }
    }

    const updatedRow = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `)
      .get(current.id);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    const eventName =
      nextStatus !== current.status && ["completed", "cancelled", "no_show"].includes(nextStatus)
        ? `appointment.${nextStatus}`
        : "appointment.updated";
    dispatchWebhookEvent(db, clinic.id, eventName, {
      appointmentId: formatted.id,
      status: formatted.status,
      startsAt: formatted.startsAt,
    });

    return res.json({ appointment: formatted });
  });

  /**
   * DELETE /api/admin/appointments/:id
   * Bloqueio de horário é apagado. Consulta só é cancelada: guarda a escuta da enfermagem e o desfecho.
   */
  router.delete("/appointments/:id", (req, res) => {
    const clinic = req.clinic;
    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }

    if (current.kind === "block") {
      db.prepare("DELETE FROM appointments WHERE id = ? AND clinic_id = ?").run(current.id, clinic.id);
      return res.json({ ok: true, deleted: true, id: current.id });
    }

    const nowIso = new Date().toISOString();
    db.prepare("UPDATE appointments SET status = 'cancelled', updated_at = ? WHERE id = ?").run(
      nowIso,
      current.id,
    );
    dispatchWebhookEvent(db, clinic.id, "appointment.cancelled", {
      appointmentId: current.id,
      patientId: current.patient_id,
    });
    return res.json({ ok: true, cancelled: true, id: current.id });
  });

  /**
   * POST /api/admin/appointments/:id/status
   */
  router.post("/appointments/:id/status", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const status = String(req.body?.status || "").trim();
    if (!APPOINTMENT_STATUSES.has(status)) {
      return res.status(400).json({ error: "Status invalido.", code: "INVALID_STATUS" });
    }

    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }

    const nowIso = new Date().toISOString();
    const prof = db
      .prepare("SELECT room_name FROM professionals WHERE id = ?")
      .get(current.professional_id);

    const confirmedAt = status === "confirmed" ? current.confirmed_at || nowIso : current.confirmed_at;
    const checkedInAt = status === "waiting" ? current.checked_in_at || nowIso : current.checked_in_at;
    const calledAt = status === "called" ? nowIso : current.called_at;
    const calledRoom =
      status === "called"
        ? String(req.body?.roomName || current.called_room || prof?.room_name || "Consultorio 01").slice(0, 80)
        : current.called_room;

    db.prepare(`
      UPDATE appointments
      SET status = ?, confirmed_at = ?, checked_in_at = ?, called_at = ?, called_room = ?, hold_expires_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(status, confirmedAt, checkedInAt, calledAt, calledRoom, nowIso, current.id);

    if (current.patient_id) {
      if (status === "completed") {
        db.prepare("UPDATE patients SET last_visit_at = ?, updated_at = ? WHERE id = ?").run(
          current.starts_at,
          nowIso,
          current.patient_id,
        );
        promotePatientStage(db, current.patient_id, "avaliado", "Consulta concluida", req.user?.name || "admin");
      } else if (status === "confirmed") {
        promotePatientStage(db, current.patient_id, "confirmado", "Consulta confirmada", req.user?.name || "admin");
      }
    }

    const updatedRow = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `)
      .get(current.id);

    dispatchWebhookEvent(db, clinic.id, `appointment.${status}`, {
      appointmentId: current.id,
      status,
      calledRoom,
    });

    return res.json({ appointment: formatAppointmentRow(updatedRow, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments/:id/checkin
   */
  router.post("/appointments/:id/checkin", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    if (current.kind === "block") {
      return res.status(400).json({ error: "Bloqueios nao possuem check-in.", code: "IS_BLOCK" });
    }

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE appointments
      SET status = 'waiting', checked_in_at = ?, confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?
      WHERE id = ?
    `).run(nowIso, nowIso, nowIso, current.id);

    if (current.patient_id) {
      promotePatientStage(db, current.patient_id, "confirmado", "Check-in na recepcao", req.user?.name || "admin");
    }

    const updatedRow = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `)
      .get(current.id);

    dispatchWebhookEvent(db, clinic.id, "appointment.checked_in", {
      appointmentId: current.id,
      patientId: current.patient_id,
      checkedInAt: nowIso,
    });

    return res.json({ appointment: formatAppointmentRow(updatedRow, baseOrigin, clinic.name) });
  });

  /**
   * POST /api/admin/appointments/:id/call-tv
   */
  router.post("/appointments/:id/call-tv", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    if (current.kind === "block") {
      return res.status(400).json({ error: "Bloqueios nao podem ser chamados na TV.", code: "IS_BLOCK" });
    }

    const prof = db
      .prepare("SELECT name, room_name FROM professionals WHERE id = ?")
      .get(current.professional_id);
    const roomName = String(req.body?.roomName || prof?.room_name || current.called_room || "Consultorio 01")
      .trim()
      .slice(0, 80);
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE appointments
      SET
        status = 'called',
        called_at = ?,
        called_room = ?,
        checked_in_at = COALESCE(checked_in_at, ?),
        updated_at = ?
      WHERE id = ?
    `).run(nowIso, roomName, nowIso, nowIso, current.id);

    const updatedRow = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `)
      .get(current.id);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    dispatchWebhookEvent(db, clinic.id, "tv.patient_called", {
      appointmentId: current.id,
      patientName: formatted.patient?.name || "Paciente",
      roomName,
      professionalName: prof?.name || "",
      calledAt: nowIso,
    });

    return res.json({
      appointment: formatted,
      tvCall: {
        appointmentId: current.id,
        roomName,
        professionalName: prof?.name || "",
        calledAt: nowIso,
      },
    });
  });

  /**
   * POST /api/admin/appointments/:id/confirm-deposit
   */
  router.post("/appointments/:id/confirm-deposit", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const current = db
      .prepare("SELECT * FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Agendamento nao encontrado.", code: "NOT_FOUND" });
    }
    if (current.kind === "block") {
      return res.status(400).json({ error: "Bloqueios nao possuem sinal Pix.", code: "IS_BLOCK" });
    }
    const reserva = reabrirReserva(db, current);
    if (!reserva.ok) {
      return res.status(409).json({
        error: "A reserva expirou e o horário não está mais livre. Marque outro horário com o sinal já recebido.",
        code: "RESERVATION_EXPIRED",
      });
    }
    if (reserva.reaberta) current.status = "scheduled";

    const nowIso = new Date().toISOString();
    const amountCents = Math.max(
      0,
      Number(req.body?.amountCents ?? current.deposit_cents ?? 0),
    );
    const nextStatus = current.status === "scheduled" ? "confirmed" : current.status;

    db.prepare(`
      UPDATE appointments
      SET
        deposit_cents = ?,
        deposit_status = 'paid',
        deposit_paid_at = ?,
        status = ?,
        confirmed_at = COALESCE(confirmed_at, ?),
        updated_at = ?
      WHERE id = ?
    `).run(amountCents, nowIso, nextStatus, nowIso, nowIso, current.id);

    const existingTx = db
      .prepare(`
        SELECT id FROM transactions
        WHERE appointment_id = ? AND category = 'sinal_pix'
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(current.id);

    if (existingTx) {
      db.prepare(`
        UPDATE transactions
        SET amount_cents = ?, status = 'paid', paid_at = ?
        WHERE id = ?
      `).run(amountCents, nowIso, existingTx.id);
    } else if (amountCents > 0) {
      const pat = current.patient_id
        ? db.prepare("SELECT name FROM patients WHERE id = ?").get(current.patient_id)
        : null;
      db.prepare(`
        INSERT INTO transactions (
          id, clinic_id, patient_id, appointment_id, professional_id,
          type, category, description, amount_cents, method, status,
          pix_txid, pix_payload, due_date, paid_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'income', 'sinal_pix', ?, ?, 'pix', 'paid', ?, ?, ?, ?, ?)
      `).run(
        makeId("tx"),
        clinic.id,
        current.patient_id,
        current.id,
        current.professional_id,
        `Sinal Pix · ${current.title || "Consulta"} · ${pat?.name || "Paciente"}`,
        amountCents,
        current.pix_txid || "",
        current.pix_payload || "",
        getSaoPauloTodayDateStr(),
        nowIso,
        nowIso,
      );
    }

    if (current.patient_id) {
      promotePatientStage(
        db,
        current.patient_id,
        "confirmado",
        `Sinal Pix confirmado (${formatMoneyBr(amountCents)})`,
        req.user?.name || "admin",
      );
    }

    const updatedRow = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.id = ?
      `)
      .get(current.id);

    const formatted = formatAppointmentRow(updatedRow, baseOrigin, clinic.name);

    dispatchWebhookEvent(db, clinic.id, "deposit.paid", {
      appointmentId: current.id,
      patientId: current.patient_id,
      amountCents,
      paidAt: nowIso,
    });

    return res.json({ appointment: formatted });
  });

  // =========================================================================
  // CRM PACIENTES + KANBAN + FICHA 360 + PRONTUARIO + PROPOSTAS
  // =========================================================================

  /**
   * GET /api/admin/patients
   */
  router.get("/patients", (req, res) => {
    const clinic = req.clinic;
    const stageFilter = String(req.query.stage || "").trim();
    const sourceFilter = String(req.query.source || "").trim().toLowerCase();
    const tagFilter = String(req.query.tag || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim().toLowerCase();
    // q: busca rápida para escolher um paciente (nome, telefone, e-mail, CPF). search: busca ampla do CRM.
    const q = semAcento(req.query.q).trim();
    const limit = Math.max(0, Math.floor(Number(req.query.limit)) || 0);
    const sort = String(req.query.sort || "updated").trim();

    const rows = db
      .prepare(`
        SELECT
          p.*,
          (SELECT COUNT(*) FROM appointments a WHERE a.patient_id = p.id AND a.status != 'cancelled') AS appointments_count,
          (SELECT MIN(a.starts_at) FROM appointments a WHERE a.patient_id = p.id AND a.starts_at >= ? AND a.status NOT IN ('cancelled', 'no_show')) AS next_appointment_at,
          (SELECT COUNT(*) FROM clinical_notes n WHERE n.patient_id = p.id) AS notes_count,
          (SELECT COUNT(*) FROM proposals pr WHERE pr.patient_id = p.id AND pr.status IN ('sent', 'viewed')) AS open_proposals_count,
          (SELECT COALESCE(SUM(pr.final_cents), 0) FROM proposals pr WHERE pr.patient_id = p.id AND pr.status IN ('sent', 'viewed')) AS open_proposals_cents,
          (SELECT COALESCE(SUM(tx.amount_cents), 0) FROM transactions tx WHERE tx.patient_id = p.id AND tx.type = 'income' AND tx.status = 'paid') AS total_paid_cents,
          (SELECT w.id FROM wa_contacts w WHERE w.patient_id = p.id AND w.clinic_id = p.clinic_id ORDER BY w.last_message_at DESC LIMIT 1) AS wa_contact_id,
          (SELECT MAX(w.last_message_at) FROM wa_contacts w WHERE w.patient_id = p.id AND w.clinic_id = p.clinic_id) AS wa_last_message_at
        FROM patients p
        WHERE p.clinic_id = ? AND p.archived_at IS NULL
        ORDER BY p.updated_at DESC
      `)
      .all(`${getSaoPauloTodayDateStr()}T00:00:00`, clinic.id);

    // Atendente nao ve dado clinico (alergia, remedio, queixa, observacoes).
    const hideClinical = !hasClinicalAccess(req);
    const allFormatted = rows.map((r) => {
      const tags = safeJsonParse(r.tags_json, []);
      if (hideClinical) {
        r.allergies = null;
        r.medications = null;
        r.blood_type = null;
        r.chief_complaint = null;
        r.notes = null;
        r.cpf = null;
      }
      const firstName = String(r.name || "").split(/\s+/)[0] || "ola";
      return {
        id: r.id,
        clinicId: r.clinic_id,
        name: r.name,
        phone: r.phone,
        email: r.email,
        cpf: r.cpf,
        birthDate: r.birth_date,
        stage: r.stage,
        estimatedValueCents: r.estimated_value_cents,
        source: r.source,
        utmSource: r.utm_source,
        utmCampaign: r.utm_campaign,
        allergies: r.allergies,
        medications: r.medications,
        bloodType: r.blood_type,
        chiefComplaint: r.chief_complaint,
        tags,
        notes: r.notes,
        lastVisitAt: r.last_visit_at || null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        appointmentsCount: r.appointments_count || 0,
        nextAppointmentAt: r.next_appointment_at || null,
        notesCount: r.notes_count || 0,
        openProposalsCount: r.open_proposals_count || 0,
        openProposalsCents: r.open_proposals_cents || 0,
        totalPaidCents: r.total_paid_cents || 0,
        waContactId: r.wa_contact_id || null,
        waLastMessageAt: r.wa_last_message_at || null,
        whatsappUrl: buildWhatsAppUrl(
          r.phone,
          `Ola ${firstName}! Aqui e da equipe ${clinic.name}. Tudo bem?`,
        ),
      };
    });

    let filteredForBoard = allFormatted;
    if (q) {
      filteredForBoard = filteredForBoard.filter((p) =>
        semAcento([p.name, p.phone, p.email, p.cpf].filter(Boolean).join(" ")).includes(q),
      );
    }
    if (search) {
      filteredForBoard = filteredForBoard.filter((p) => {
        const hay = [p.name, p.phone, p.email, p.cpf, p.chiefComplaint, p.notes, ...(p.tags || [])]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(search);
      });
    }
    if (sourceFilter && sourceFilter !== "all") {
      filteredForBoard = filteredForBoard.filter((p) => String(p.source || "").toLowerCase() === sourceFilter);
    }
    if (tagFilter) {
      filteredForBoard = filteredForBoard.filter((p) =>
        (p.tags || []).some((t) => String(t).toLowerCase() === tagFilter),
      );
    }

    const stages = PATIENT_STAGES.map((st) => {
      const items = filteredForBoard.filter((p) => p.stage === st.key);
      return {
        key: st.key,
        label: st.label,
        order: st.order,
        count: items.length,
        estimatedValueCents: items.reduce(
          (acc, p) => acc + Math.max(Number(p.estimatedValueCents || 0), Number(p.openProposalsCents || 0)),
          0,
        ),
      };
    });

    let patients = filteredForBoard;
    if (stageFilter && stageFilter !== "all") {
      patients = patients.filter((p) => p.stage === stageFilter);
    }

    if (sort === "value") {
      patients.sort((a, b) => b.estimatedValueCents - a.estimatedValueCents);
    } else if (sort === "name") {
      patients.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    } else if (sort === "last_visit") {
      patients.sort((a, b) => String(b.lastVisitAt || "").localeCompare(String(a.lastVisitAt || "")));
    }

    return res.json({
      total: patients.length,
      stages,
      patients: limit ? patients.slice(0, limit) : patients,
    });
  });

  /**
   * POST /api/admin/patients
   */
  router.post("/patients", (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const phone = normalizePhoneDigits(body.phone || "");

    if (name.length < 2) {
      return res.status(400).json({ error: "Informe o nome do paciente.", code: "INVALID_NAME" });
    }
    if (phone.length < 10) {
      return res.status(400).json({
        error: "Informe um WhatsApp/telefone valido com DDD.",
        code: "INVALID_PHONE",
      });
    }

    const duplicate = db
      .prepare("SELECT id, name, phone, stage FROM patients WHERE clinic_id = ? AND phone = ? LIMIT 1")
      .get(clinic.id, phone);
    if (duplicate) {
      return res.status(409).json({
        error: `Ja existe um paciente cadastrado com este telefone (${duplicate.name}).`,
        code: "DUPLICATE_PATIENT",
        existingPatient: duplicate,
      });
    }

    const stage = STAGE_KEYS.has(body.stage) ? body.stage : "lead_site";
    const nowIso = new Date().toISOString();
    const patientId = makeId("pat");
    const tags = sanitizeTags(body.tags);
    const stageHistory = JSON.stringify([
      {
        from: null,
        stage,
        at: nowIso,
        note: String(body.stageNote || "Cadastro no CRM").slice(0, 200),
        by: req.user?.name || "admin",
      },
    ]);

    db.prepare(`
      INSERT INTO patients (
        id, clinic_id, name, phone, email, cpf, birth_date, stage,
        estimated_value_cents, source, utm_source, utm_campaign,
        allergies, medications, blood_type, chief_complaint,
        tags_json, stage_history_json, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      patientId,
      clinic.id,
      name.slice(0, 140),
      phone,
      String(body.email || "").trim().toLowerCase().slice(0, 140),
      String(body.cpf || "").replace(/\D/g, "").slice(0, 14),
      String(body.birthDate || "").trim().slice(0, 20),
      stage,
      Math.max(0, Number(body.estimatedValueCents ?? clinic.avg_ticket_cents ?? 0)),
      String(body.source || "manual").trim().slice(0, 60),
      String(body.utmSource || "").trim().slice(0, 80),
      String(body.utmCampaign || "").trim().slice(0, 80),
      String(body.allergies || "").trim().slice(0, 400),
      String(body.medications || "").trim().slice(0, 400),
      String(body.bloodType || "").trim().slice(0, 10),
      String(body.chiefComplaint || "").trim().slice(0, 500),
      JSON.stringify(tags),
      stageHistory,
      String(body.notes || "").trim().slice(0, 2000),
      nowIso,
      nowIso,
    );

    const row = db.prepare("SELECT * FROM patients WHERE id = ?").get(patientId);

    dispatchWebhookEvent(db, clinic.id, "patient.created", {
      patientId,
      name: row.name,
      phone: row.phone,
      stage: row.stage,
    });

    return res.status(201).json({
      patient: {
        id: row.id,
        clinicId: row.clinic_id,
        name: row.name,
        phone: row.phone,
        email: row.email,
        cpf: row.cpf,
        birthDate: row.birth_date,
        stage: row.stage,
        estimatedValueCents: row.estimated_value_cents,
        source: row.source,
        allergies: row.allergies,
        medications: row.medications,
        bloodType: row.blood_type,
        chiefComplaint: row.chief_complaint,
        tags: safeJsonParse(row.tags_json, []),
        stageHistory: safeJsonParse(row.stage_history_json, []),
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    });
  });

  /**
   * GET /api/admin/patients/:id
   * Ficha 360 completa.
   */
  router.get("/patients/:id", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const pat = db
      .prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);

    if (!pat) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const appointments = db
      .prepare(`
        SELECT
          a.*,
          p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email,
          p.stage AS patient_stage, p.allergies AS patient_allergies,
          pr.name AS professional_name, pr.role AS professional_role,
          pr.room_name AS professional_room_name, pr.avatar_url AS professional_avatar_url,
          s.name AS service_name, s.category AS service_category,
          s.duration_min AS service_duration_min, s.price_cents AS service_price_cents,
          s.deposit_cents AS service_deposit_cents
        FROM appointments a
        LEFT JOIN patients p ON p.id = a.patient_id
        LEFT JOIN professionals pr ON pr.id = a.professional_id
        LEFT JOIN services s ON s.id = a.service_id
        WHERE a.clinic_id = ? AND a.patient_id = ?
        ORDER BY a.starts_at DESC
      `)
      .all(clinic.id, pat.id)
      .map((r) => formatAppointmentRow(r, baseOrigin, clinic.name));

    const clinicalNotes = db
      .prepare(`
        SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
        FROM clinical_notes n
        LEFT JOIN professionals pr ON pr.id = n.professional_id
        WHERE n.clinic_id = ? AND n.patient_id = ?
        ORDER BY n.created_at DESC
      `)
      .all(clinic.id, pat.id)
      .map(formatClinicalNote);

    const proposals = db
      .prepare(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE pr.clinic_id = ? AND pr.patient_id = ?
        ORDER BY pr.created_at DESC
      `)
      .all(clinic.id, pat.id)
      .map((r) => formatProposal(r, baseOrigin));

    const transactions = db
      .prepare(`
        SELECT * FROM transactions
        WHERE clinic_id = ? AND patient_id = ?
        ORDER BY due_date DESC, created_at DESC
      `)
      .all(clinic.id, pat.id)
      .map((tx) => ({
        id: tx.id,
        type: tx.type,
        category: tx.category,
        description: tx.description,
        amountCents: tx.amount_cents,
        method: tx.method,
        status: tx.status,
        pixTxid: tx.pix_txid,
        pixPayload: tx.pix_payload,
        dueDate: tx.due_date,
        paidAt: tx.paid_at,
        createdAt: tx.created_at,
      }));

    const recoveryActions = db
      .prepare(`
        SELECT * FROM recovery_actions
        WHERE clinic_id = ? AND patient_id = ?
        ORDER BY created_at DESC
      `)
      .all(clinic.id, pat.id)
      .map((ra) => ({
        id: ra.id,
        queueType: ra.queue_type,
        status: ra.status,
        potentialCents: ra.potential_cents,
        recoveredCents: ra.recovered_cents,
        channel: ra.channel,
        notes: ra.notes,
        createdAt: ra.created_at,
        resolvedAt: ra.resolved_at,
      }));

    const totalPaidCents = transactions
      .filter((t) => t.type === "income" && t.status === "paid")
      .reduce((acc, t) => acc + Number(t.amountCents || 0), 0);
    const totalPendingCents = transactions
      .filter((t) => t.type === "income" && t.status === "pending")
      .reduce((acc, t) => acc + Number(t.amountCents || 0), 0);
    const openProposalsCents = proposals
      .filter((p) => ["sent", "viewed"].includes(p.status))
      .reduce((acc, p) => acc + Number(p.finalCents || 0), 0);

    const firstName = String(pat.name || "").split(/\s+/)[0] || "ola";

    return res.json({
      clinic: formatClinicBrief(clinic),
      patient: {
        id: pat.id,
        clinicId: pat.clinic_id,
        name: pat.name,
        phone: pat.phone,
        email: pat.email,
        cpf: pat.cpf,
        birthDate: pat.birth_date,
        stage: pat.stage,
        estimatedValueCents: pat.estimated_value_cents,
        source: pat.source,
        utmSource: pat.utm_source,
        utmCampaign: pat.utm_campaign,
        allergies: pat.allergies,
        medications: pat.medications,
        bloodType: pat.blood_type,
        chiefComplaint: pat.chief_complaint,
        triage: safeJsonParse(pat.triage_json, {}),
        tags: safeJsonParse(pat.tags_json, []),
        stageHistory: safeJsonParse(pat.stage_history_json, []),
        notes: pat.notes,
        lastVisitAt: pat.last_visit_at || null,
        createdAt: pat.created_at,
        updatedAt: pat.updated_at,
        whatsappUrl: buildWhatsAppUrl(
          pat.phone,
          `Ola ${firstName}! Aqui e da ${clinic.name}.`,
        ),
      },
      summary: {
        totalPaidCents,
        totalPendingCents,
        openProposalsCents,
        appointmentsCount: appointments.filter((a) => a.status !== "cancelled").length,
        completedCount: appointments.filter((a) => a.status === "completed").length,
        noShowCount: appointments.filter((a) => a.status === "no_show").length,
        notesCount: clinicalNotes.length,
        proposalsCount: proposals.length,
      },
      appointments,
      clinicalNotes,
      proposals,
      transactions,
      recoveryActions,
    });
  });

  /**
   * PATCH /api/admin/patients/:id
   */
  router.patch("/patients/:id", (req, res) => {
    const clinic = req.clinic;
    const body = { ...(req.body || {}) };
    // Recepcao atualiza cadastro, nunca campo clinico.
    if (!hasClinicalAccess(req)) for (const k of CLINICAL_PATIENT_BODY_FIELDS) delete body[k];
    const current = db
      .prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const nextName =
      body.name !== undefined ? String(body.name).trim().slice(0, 140) : current.name;
    if (nextName.length < 2) {
      return res.status(400).json({ error: "Nome do paciente invalido.", code: "INVALID_NAME" });
    }

    const nextPhone =
      body.phone !== undefined ? normalizePhoneDigits(body.phone) : current.phone;
    if (nextPhone.length < 10) {
      return res.status(400).json({ error: "Telefone do paciente invalido.", code: "INVALID_PHONE" });
    }

    if (nextPhone !== current.phone) {
      const clash = db
        .prepare("SELECT id, name FROM patients WHERE clinic_id = ? AND phone = ? AND id != ? LIMIT 1")
        .get(clinic.id, nextPhone, current.id);
      if (clash) {
        return res.status(409).json({
          error: `Este telefone ja pertence ao paciente ${clash.name}.`,
          code: "DUPLICATE_PHONE",
        });
      }
    }

    let nextStage = current.stage;
    let nextStageHistory = current.stage_history_json;
    if (body.stage !== undefined && body.stage !== current.stage) {
      if (!STAGE_KEYS.has(body.stage)) {
        return res.status(400).json({ error: "Etapa do funil invalida.", code: "INVALID_STAGE" });
      }
      nextStage = body.stage;
      nextStageHistory = appendStageHistory(current.stage_history_json, {
        from: current.stage,
        stage: nextStage,
        note: body.stageNote || "Atualizado na ficha do paciente",
        by: req.user?.name || "admin",
      });
    }

    const nextTagsJson =
      body.tags !== undefined ? JSON.stringify(sanitizeTags(body.tags)) : current.tags_json;
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE patients
      SET
        name = ?,
        phone = ?,
        email = ?,
        cpf = ?,
        birth_date = ?,
        stage = ?,
        estimated_value_cents = ?,
        source = ?,
        allergies = ?,
        medications = ?,
        blood_type = ?,
        chief_complaint = ?,
        tags_json = ?,
        stage_history_json = ?,
        notes = ?,
        updated_at = ?
      WHERE id = ? AND clinic_id = ?
    `).run(
      nextName,
      nextPhone,
      body.email !== undefined ? String(body.email).trim().toLowerCase().slice(0, 140) : current.email,
      body.cpf !== undefined ? String(body.cpf).replace(/\D/g, "").slice(0, 14) : current.cpf,
      body.birthDate !== undefined ? String(body.birthDate).trim().slice(0, 20) : current.birth_date,
      nextStage,
      body.estimatedValueCents !== undefined
        ? Math.max(0, Number(body.estimatedValueCents))
        : current.estimated_value_cents,
      body.source !== undefined ? String(body.source).trim().slice(0, 60) : current.source,
      body.allergies !== undefined ? String(body.allergies).trim().slice(0, 400) : current.allergies,
      body.medications !== undefined ? String(body.medications).trim().slice(0, 400) : current.medications,
      body.bloodType !== undefined ? String(body.bloodType).trim().slice(0, 10) : current.blood_type,
      body.chiefComplaint !== undefined
        ? String(body.chiefComplaint).trim().slice(0, 500)
        : current.chief_complaint,
      nextTagsJson,
      nextStageHistory,
      body.notes !== undefined ? String(body.notes).trim().slice(0, 2000) : current.notes,
      nowIso,
      current.id,
      clinic.id,
    );

    // Quem lembra o paciente guardou o telefone antigo: sem aviso, o lembrete iria para outra pessoa.
    if (nextPhone !== current.phone) {
      const futuras = db
        .prepare("SELECT id FROM appointments WHERE patient_id = ? AND clinic_id = ? AND status IN ('scheduled', 'confirmed') AND datetime(starts_at) > datetime(?)")
        .all(current.id, clinic.id, nowIso);
      for (const { id } of futuras) dispatchWebhookEvent(db, clinic.id, "appointment.updated", { appointmentId: id, patientId: current.id });
    }

    const updated = db.prepare("SELECT * FROM patients WHERE id = ?").get(current.id);
    return res.json({
      patient: {
        id: updated.id,
        clinicId: updated.clinic_id,
        name: updated.name,
        phone: updated.phone,
        email: updated.email,
        cpf: updated.cpf,
        birthDate: updated.birth_date,
        stage: updated.stage,
        estimatedValueCents: updated.estimated_value_cents,
        source: updated.source,
        allergies: updated.allergies,
        medications: updated.medications,
        bloodType: updated.blood_type,
        chiefComplaint: updated.chief_complaint,
        tags: safeJsonParse(updated.tags_json, []),
        stageHistory: safeJsonParse(updated.stage_history_json, []),
        notes: updated.notes,
        lastVisitAt: updated.last_visit_at || null,
        createdAt: updated.created_at,
        updatedAt: updated.updated_at,
      },
    });
  });

  /**
   * DELETE /api/admin/patients/:id
   */
  /**
   * DELETE /api/admin/patients/:id (só gestão)
   * LGPD + Lei 13.787/2018: prontuário se guarda por 20 anos. Se o paciente tem atendimento,
   * prontuário, exame, anexo ou problema registrado, a ficha é ARQUIVADA: some das listas e do
   * CRM, perde os dados de marketing, e o prontuário fica guardado. Se é só um contato (nunca foi
   * atendido), os dados são apagados de verdade. As duas coisas ficam no registro de auditoria.
   */
  router.delete("/patients/:id", (req, res) => {
    const clinic = req.clinic;
    if (!req.clinicAccesses?.has("gestao")) {
      return res.status(403).json({ error: "Só a gestão remove paciente.", code: "FORBIDDEN" });
    }
    const current = db
      .prepare("SELECT id, archived_at FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }
    const temProntuario = db.prepare(`SELECT 1 FROM patients p WHERE p.id = ? AND ${TEM_PRONTUARIO}`).get(current.id);
    const now = new Date().toISOString();
    if (temProntuario) {
      db.prepare(`
        UPDATE patients SET archived_at = COALESCE(archived_at, ?), utm_source = '', utm_campaign = '', tags_json = '[]',
          estimated_value_cents = 0, stage_history_json = '[]', updated_at = ?
        WHERE id = ? AND clinic_id = ?
      `).run(now, now, current.id, clinic.id);
      audit(db, req, "patient.archive", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: current.id } });
      return res.json({ ok: true, id: current.id, archived: true, message: "Paciente arquivado. O prontuário fica guardado por 20 anos, como manda a lei." });
    }
    db.prepare("UPDATE wa_contacts SET patient_id = NULL WHERE patient_id = ? AND clinic_id = ?").run(current.id, clinic.id);
    db.prepare("DELETE FROM patients WHERE id = ? AND clinic_id = ?").run(current.id, clinic.id);
    audit(db, req, "patient.delete", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: current.id } });
    return res.json({ ok: true, id: current.id, archived: false, message: "Dados do paciente apagados." });
  });

  /**
   * GET /api/admin/patients/:id/export (só gestão)
   * Direito de acesso e portabilidade (LGPD art. 18): tudo o que a clínica guarda do paciente, num arquivo.
   */
  router.get("/patients/:id/export", (req, res) => {
    const clinic = req.clinic;
    if (!req.clinicAccesses?.has("gestao")) {
      return res.status(403).json({ error: "Só a gestão exporta os dados do paciente.", code: "FORBIDDEN" });
    }
    const patient = db.prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1").get(req.params.id, clinic.id);
    if (!patient) return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    const limpa = (row) => {
      const o = { ...row };
      for (const k of Object.keys(o)) if (/token|secret|hash/i.test(k)) delete o[k];
      return o;
    };
    const todos = (sql, ...args) => {
      try {
        return db.prepare(sql).all(...args).map(limpa);
      } catch {
        return [];
      }
    };
    const contatos = todos("SELECT * FROM wa_contacts WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id);
    const dados = {
      geradoEm: new Date().toISOString(),
      clinica: { nome: clinic.name, slug: clinic.slug },
      aviso: "Cópia dos dados pessoais que a clínica guarda sobre você (LGPD, art. 18). Arquivos anexados (exames, imagens) são listados; peça a cópia deles à clínica.",
      paciente: limpa(patient),
      consultas: todos("SELECT * FROM appointments WHERE patient_id = ? AND clinic_id = ? ORDER BY starts_at", patient.id, clinic.id),
      prontuario: todos("SELECT * FROM clinical_notes WHERE patient_id = ? ORDER BY created_at", patient.id),
      problemas: todos("SELECT * FROM patient_problems WHERE patient_id = ?", patient.id),
      exames: todos("SELECT * FROM exames WHERE patient_id = ?", patient.id),
      anexos: todos("SELECT * FROM anexos WHERE patient_id = ?", patient.id).map(({ file_path, ...resto }) => resto),
      propostas: todos("SELECT * FROM proposals WHERE patient_id = ?", patient.id),
      pagamentos: todos("SELECT * FROM transactions WHERE patient_id = ? AND clinic_id = ?", patient.id, clinic.id),
      whatsapp: contatos.map((c) => ({
        contato: c,
        mensagens: todos("SELECT direction, author, body, created_at FROM wa_messages WHERE contact_id = ? AND clinic_id = ? ORDER BY created_at", c.id, clinic.id),
      })),
    };
    audit(db, req, "patient.export", { userId: req.user.id, clinicId: clinic.id, status: 200, meta: { patientId: patient.id } });
    const nome = String(patient.name || "paciente").normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "paciente";
    res.setHeader("Content-Disposition", `attachment; filename="dados-${nome}.json"`);
    res.setHeader("Cache-Control", "no-store");
    return res.type("application/json").send(JSON.stringify(dados, null, 2));
  });

  /**
   * POST /api/admin/patients/:id/stage
   */
  router.post("/patients/:id/stage", (req, res) => {
    const clinic = req.clinic;
    const stage = String(req.body?.stage || "").trim();
    const note = String(req.body?.note || "").trim().slice(0, 240);

    if (!STAGE_KEYS.has(stage)) {
      return res.status(400).json({
        error: `Etapa invalida. Use uma de: ${Array.from(STAGE_KEYS).join(", ")}.`,
        code: "INVALID_STAGE",
      });
    }

    const current = db
      .prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const nowIso = new Date().toISOString();
    const nextHistory = appendStageHistory(current.stage_history_json, {
      from: current.stage,
      stage,
      note: note || `Movido de ${current.stage} para ${stage}`,
      by: req.user?.name || "admin",
    });

    db.prepare(`
      UPDATE patients
      SET stage = ?, stage_history_json = ?, updated_at = ?
      WHERE id = ? AND clinic_id = ?
    `).run(stage, nextHistory, nowIso, current.id, clinic.id);

    dispatchWebhookEvent(db, clinic.id, "patient.stage_changed", {
      patientId: current.id,
      patientName: current.name,
      fromStage: current.stage,
      toStage: stage,
      note,
    });

    return res.json({
      ok: true,
      patientId: current.id,
      previousStage: current.stage,
      stage,
      stageHistory: safeJsonParse(nextHistory, []),
      updatedAt: nowIso,
    });
  });

  /**
   * POST /api/admin/patients/:id/notes
   * Evolucao clinica SOAP, anamnese, receita A4 ou atestado com CID-10 e SIGTAP.
   */
  router.post("/patients/:id/notes", (req, res) => {
    const clinic = req.clinic;
    const body = req.body || {};
    const patient = db
      .prepare("SELECT id, name FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!patient) {
      return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
    }

    const noteType = NOTE_TYPES.has(body.noteType) ? body.noteType : "evolution";
    const title = String(body.title || "").trim().slice(0, 180);
    const subjective = String(body.subjective || "").trim().slice(0, 4000);
    const objective = String(body.objective || "").trim().slice(0, 4000);
    const assessment = String(body.assessment || "").trim().slice(0, 4000);
    const plan = String(body.plan || "").trim().slice(0, 4000);
    const content = String(body.content || "").trim().slice(0, 8000);
    const cidCode = String(body.cidCode || "").trim().toUpperCase().slice(0, 16);
    const cidLabel = String(body.cidLabel || "").trim().slice(0, 200);
    const sigtapCode = String(body.sigtapCode || "").replace(/\D/g, "").slice(0, 16);
    const sigtapLabel = String(body.sigtapLabel || "").trim().slice(0, 240);
    const prescription = sanitizePrescriptionItems(body.prescription);
    const bodyMarks = sanitizeBodyMarks(body.bodyMarks);

    if (!title && !subjective && !objective && !assessment && !plan && !content && prescription.length === 0 && bodyMarks.length === 0) {
      return res.status(400).json({
        error: "Preencha ao menos um campo clinico (SOAP, conteudo ou prescricao).",
        code: "EMPTY_NOTE",
      });
    }

    // Quem assina é quem está logado, nunca o que o navegador manda. Só a gestão registra
    // em nome de outro profissional, e author_name continua guardando quem digitou.
    const authorName = String(req.user?.name || "").trim().slice(0, 120);
    let professionalId = req.professionalId || null;
    if (body.professionalId && req.clinicAccesses?.has("gestao")) {
      const prof = db
        .prepare("SELECT id FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1")
        .get(String(body.professionalId).trim(), clinic.id);
      if (prof) professionalId = prof.id;
    }

    let amendsNoteId = null;
    if (body.amendsNoteId) {
      amendsNoteId =
        db
          .prepare("SELECT id FROM clinical_notes WHERE id = ? AND patient_id = ? AND clinic_id = ? LIMIT 1")
          .get(String(body.amendsNoteId).trim(), patient.id, clinic.id)?.id || null;
      if (!amendsNoteId) {
        return res.status(404).json({ error: "Evolução original não encontrada.", code: "NOT_FOUND" });
      }
    }

    let appointmentId = null;
    if (body.appointmentId) {
      const appt = db
        .prepare("SELECT id FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1")
        .get(String(body.appointmentId).trim(), clinic.id);
      if (appt) appointmentId = appt.id;
    }

    const noteId = makeId("note");
    const nowIso = new Date().toISOString();
    const finalTitle =
      title ||
      (amendsNoteId
        ? "Adendo"
        : noteType === "prescription"
          ? "Receituario Medico"
          : noteType === "certificate"
            ? "Atestado Clinico"
            : noteType === "exam_request"
              ? "Solicitacao de Exames"
              : "Evolucao Clinica");

    db.prepare(`
      INSERT INTO clinical_notes (
        id, clinic_id, patient_id, appointment_id, professional_id,
        author_name, note_type, title, subjective, objective,
        assessment, plan, content, cid_code, cid_label,
        sigtap_code, sigtap_label, prescription_json, body_marks_json, amends_note_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      noteId,
      clinic.id,
      patient.id,
      appointmentId,
      professionalId,
      authorName,
      noteType,
      finalTitle,
      subjective,
      objective,
      assessment,
      plan,
      content,
      cidCode,
      cidLabel,
      sigtapCode,
      sigtapLabel,
      JSON.stringify(prescription),
      JSON.stringify(bodyMarks),
      amendsNoteId,
      nowIso,
    );

    db.prepare("UPDATE patients SET updated_at = ? WHERE id = ?").run(nowIso, patient.id);
    try {
      touchProblemFromNote(db, { clinicId: clinic.id, patientId: patient.id, cidCode, cidLabel, by: authorName, at: nowIso });
    } catch {
      /* lista de problemas e um extra: nao derruba a evolucao */
    }

    const created = db
      .prepare(`
        SELECT n.*, pr.name AS professional_name, pr.role AS professional_role, pr.registry AS professional_registry
        FROM clinical_notes n
        LEFT JOIN professionals pr ON pr.id = n.professional_id
        WHERE n.id = ?
      `)
      .get(noteId);

    return res.status(201).json({ note: formatClinicalNote(created) });
  });

  /**
   * Evolução não se edita nem se apaga (Lei 13.787/2018: guarda de 20 anos).
   * Para corrigir ou completar: POST /patients/:id/notes com amendsNoteId (adendo).
   */
  router.all("/patients/:id/notes/:noteId", (_req, res) =>
    res.status(405).set("Allow", "").json({
      error: "A evolução já registrada não pode ser alterada nem apagada. Registre um adendo.",
      code: "NOTE_IMMUTABLE",
    }),
  );

  /**
   * GET /api/admin/proposals
   */
  router.get("/proposals", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const statusFilter = String(req.query.status || "").trim();
    const patientId = String(req.query.patientId || "").trim();

    const conditions = ["pr.clinic_id = ?"];
    const params = [clinic.id];
    if (statusFilter && statusFilter !== "all") {
      conditions.push("pr.status = ?");
      params.push(statusFilter);
    }
    if (patientId) {
      conditions.push("pr.patient_id = ?");
      params.push(patientId);
    }

    const rows = db
      .prepare(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE ${conditions.join(" AND ")}
        ORDER BY pr.created_at DESC
      `)
      .all(...params);

    return res.json({
      proposals: rows.map((r) => formatProposal(r, baseOrigin)),
    });
  });

  /**
   * POST /api/admin/patients/:id/proposals
   */
  router.post("/patients/:id/proposals", async (req, res, next) => {
    try {
      const clinic = req.clinic;
      const baseOrigin = getBaseOrigin(req);
      const body = req.body || {};

      const patient = db
        .prepare("SELECT * FROM patients WHERE id = ? AND clinic_id = ? LIMIT 1")
        .get(req.params.id, clinic.id);
      if (!patient) {
        return res.status(404).json({ error: "Paciente nao encontrado.", code: "NOT_FOUND" });
      }

      const title = String(body.title || "").trim();
      if (title.length < 3) {
        return res.status(400).json({
          error: "Informe o titulo da proposta de tratamento.",
          code: "INVALID_TITLE",
        });
      }

      const rawItems = Array.isArray(body.items) ? body.items : [];
      const items = rawItems
        .map((it) => ({
          name: String(it?.name || "").trim().slice(0, 160),
          description: String(it?.description || "").trim().slice(0, 300),
          qty: Math.max(1, Number(it?.qty || 1)),
          unit_cents: Math.max(0, Number(it?.unitCents ?? it?.unit_cents ?? 0)),
        }))
        .filter((it) => it.name.length > 0);

      const itemsSumCents = items.reduce((acc, it) => acc + it.qty * it.unit_cents, 0);
      const totalCents = Math.max(0, Number(body.totalCents ?? itemsSumCents));
      const discountCents = Math.min(totalCents, Math.max(0, Number(body.discountCents ?? 0)));
      const finalCents = Math.max(0, totalCents - discountCents);

      if (finalCents <= 0) {
        return res.status(400).json({
          error: "A proposta precisa ter valor final maior que R$ 0,00.",
          code: "INVALID_AMOUNT",
        });
      }

      const depositCents =
        body.depositCents !== undefined
          ? Math.min(finalCents, Math.max(0, Number(body.depositCents)))
          : clinic.deposit_required
            ? Math.round(finalCents * 0.2)
            : 0;

      let professionalId = null;
      if (body.professionalId) {
        const prof = db
          .prepare("SELECT id FROM professionals WHERE id = ? AND clinic_id = ? LIMIT 1")
          .get(String(body.professionalId).trim(), clinic.id);
        if (prof) professionalId = prof.id;
      }

      const status = PROPOSAL_STATUSES.has(body.status) ? body.status : "sent";
      const validDays = Math.min(90, Math.max(1, Number(body.validDays || 10)));
      const validUntil = body.validUntil
        ? String(body.validUntil).trim().slice(0, 10)
        : addDaysToDateStr(getSaoPauloTodayDateStr(), validDays);

      const proposalId = makeId("prop");
      const token = `prop_${makeToken(10)}`;
      const nowIso = new Date().toISOString();

      let pixTxid = "";
      let pixPayload = "";
      let pixQrDataUrl = null;
      if (depositCents > 0 && clinic.pix_key && clinic.pix_key.trim()) {
        const pix = await generatePixQr({
          key: clinic.pix_key,
          keyType: clinic.pix_key_type,
          merchantName: clinic.pix_merchant_name || clinic.name,
          merchantCity: clinic.pix_merchant_city || clinic.city || "Sao Paulo",
          amountCents: depositCents,
          description: `Sinal ${title}`.slice(0, 45),
        });
        pixTxid = pix.txid;
        pixPayload = pix.payload;
        pixQrDataUrl = pix.qrDataUrl;
      }

      db.prepare(`
        INSERT INTO proposals (
          id, clinic_id, patient_id, professional_id, token, title, summary,
          items_json, total_cents, discount_cents, final_cents, deposit_cents,
          installments_label, guarantee_text, status, pix_txid, pix_payload,
          valid_until, sent_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        proposalId,
        clinic.id,
        patient.id,
        professionalId,
        token,
        title.slice(0, 180),
        String(body.summary || "").trim().slice(0, 1000),
        JSON.stringify(items),
        totalCents,
        discountCents,
        finalCents,
        depositCents,
        String(body.installmentsLabel || "Ate 6x sem juros ou 10% a vista no Pix").trim().slice(0, 180),
        String(body.guaranteeText || "Acompanhamento de retorno incluso por 90 dias.").trim().slice(0, 400),
        status,
        pixTxid,
        pixPayload,
        validUntil,
        status === "sent" ? nowIso : null,
        nowIso,
        nowIso,
      );

      const nextEstimated = Math.max(Number(patient.estimated_value_cents || 0), finalCents);
      db.prepare("UPDATE patients SET estimated_value_cents = ?, updated_at = ? WHERE id = ?").run(
        nextEstimated,
        nowIso,
        patient.id,
      );
      promotePatientStage(
        db,
        patient.id,
        "avaliado",
        `Proposta criada: ${title} (${formatMoneyBr(finalCents)})`,
        req.user?.name || "admin",
      );

      const createdRow = db
        .prepare(`
          SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
          FROM proposals pr
          JOIN patients p ON p.id = pr.patient_id
          LEFT JOIN professionals prof ON prof.id = pr.professional_id
          WHERE pr.id = ?
        `)
        .get(proposalId);

      const formatted = formatProposal(createdRow, baseOrigin);

      dispatchWebhookEvent(db, clinic.id, "proposal.created", {
        proposalId: formatted.id,
        patientId: patient.id,
        patientName: patient.name,
        title: formatted.title,
        finalCents: formatted.finalCents,
        publicUrl: formatted.publicUrl,
      });

      return res.status(201).json({
        proposal: formatted,
        pix: pixPayload ? { txid: pixTxid, payload: pixPayload, qrDataUrl: pixQrDataUrl } : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * PATCH /api/admin/proposals/:id
   */
  router.patch("/proposals/:id", (req, res) => {
    const clinic = req.clinic;
    const baseOrigin = getBaseOrigin(req);
    const body = req.body || {};

    const current = db
      .prepare("SELECT * FROM proposals WHERE id = ? AND clinic_id = ? LIMIT 1")
      .get(req.params.id, clinic.id);
    if (!current) {
      return res.status(404).json({ error: "Proposta nao encontrada.", code: "NOT_FOUND" });
    }

    let nextStatus = current.status;
    if (body.status !== undefined) {
      if (!PROPOSAL_STATUSES.has(body.status)) {
        return res.status(400).json({ error: "Status de proposta invalido.", code: "INVALID_STATUS" });
      }
      nextStatus = body.status;
    }

    const nowIso = new Date().toISOString();
    const sentAt = nextStatus === "sent" && !current.sent_at ? nowIso : current.sent_at;
    const acceptedAt = nextStatus === "accepted" && !current.accepted_at ? nowIso : current.accepted_at;

    db.prepare(`
      UPDATE proposals
      SET
        title = ?,
        summary = ?,
        status = ?,
        sent_at = ?,
        accepted_at = ?,
        valid_until = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      body.title !== undefined ? String(body.title).trim().slice(0, 180) : current.title,
      body.summary !== undefined ? String(body.summary).trim().slice(0, 1000) : current.summary,
      nextStatus,
      sentAt,
      acceptedAt,
      body.validUntil !== undefined ? String(body.validUntil).trim().slice(0, 10) : current.valid_until,
      nowIso,
      current.id,
    );

    if (nextStatus === "accepted" && current.status !== "accepted") {
      promotePatientStage(
        db,
        current.patient_id,
        "em_tratamento",
        `Proposta aceita: ${current.title}`,
        req.user?.name || "admin",
      );

      const existingTx = db
        .prepare("SELECT id FROM transactions WHERE proposal_id = ? LIMIT 1")
        .get(current.id);
      if (!existingTx) {
        db.prepare(`
          INSERT INTO transactions (
            id, clinic_id, patient_id, proposal_id, professional_id,
            type, category, description, amount_cents, method, status,
            pix_txid, pix_payload, due_date, created_at
          ) VALUES (?, ?, ?, ?, ?, 'income', 'plano', ?, ?, 'pix', 'pending', ?, ?, ?, ?)
        `).run(
          makeId("tx"),
          clinic.id,
          current.patient_id,
          current.id,
          current.professional_id,
          `Plano · ${current.title}`,
          current.deposit_cents > 0 ? current.deposit_cents : current.final_cents,
          current.pix_txid || "",
          current.pix_payload || "",
          getSaoPauloTodayDateStr(),
          nowIso,
        );
      }

      dispatchWebhookEvent(db, clinic.id, "proposal.accepted", {
        proposalId: current.id,
        patientId: current.patient_id,
        finalCents: current.final_cents,
      });
    }

    const updated = db
      .prepare(`
        SELECT pr.*, p.name AS patient_name, p.phone AS patient_phone, prof.name AS professional_name
        FROM proposals pr
        JOIN patients p ON p.id = pr.patient_id
        LEFT JOIN professionals prof ON prof.id = pr.professional_id
        WHERE pr.id = ?
      `)
      .get(current.id);

    return res.json({ proposal: formatProposal(updated, baseOrigin) });
  });

  return router;
}
