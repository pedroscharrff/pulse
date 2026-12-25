/**
 * Testes de regressão independentes da suíte principal: banco próprio e sem a base DATASUS.
 * Rodar só este arquivo: node --test scripts/regressoes.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import express from "express";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-regressao-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmp, ".secret.key");
process.env.PULSO_SUS_DB_PATH = path.join(tmp, "sus.sqlite");

const { createApp } = await import("../server/index.mjs");
const { closeSusDatabase, extractBdsiaPackage } = await import("../server/datasus.mjs");
const { hashPassword, openDatabase } = await import("../server/db.mjs");
const { reenviarWebhooks, signWebhookPayload } = await import("../server/webhooks.mjs");
const { responderErro } = await import("../server/erros.mjs");
const { detectPixKeyType, normalizePixKey } = await import("../server/pix.mjs");
const { expirarReservas, prazoDoSinal } = await import("../server/routes-public.mjs");

const SLUG = "dra-helena-vilar"; // clínica de exemplo (cli_helena)
let db, server, base;
const logado = []; // o que o servidor mandou para o log de erros
const cookies = {};

async function call(method, url, { body, as } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json", ...(as ? { Cookie: cookies[as], "X-Clinic-Id": "cli_helena" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
}

function novoPaciente(id, name, extra = {}) {
  const agora = new Date().toISOString();
  db.prepare("INSERT INTO patients (id, clinic_id, name, phone, cpf, notes, created_at, updated_at) VALUES (?, 'cli_helena', ?, ?, ?, ?, ?, ?)")
    .run(id, name, extra.phone || "5511900000000", extra.cpf || "", extra.notes || "", agora, agora);
  return id;
}

const HORA = 3600_000;
const consulta = (reserva) => ({ ...db.prepare("SELECT * FROM appointments WHERE id = ?").get(reserva.appointment.id) });
const cobranca = (id) => ({ ...db.prepare("SELECT * FROM transactions WHERE appointment_id = ? AND category = 'sinal_pix'").get(id) });

/** Liga o servidor de verdade (node server/index.mjs) num processo separado. */
async function ligarServidor(arquivo, pasta, porta = 0) {
  const processo = spawn(process.execPath, ["server/index.mjs"], {
    env: { ...process.env, PORT: String(porta), HOST: "127.0.0.1", PULSO_DB_PATH: arquivo, PULSO_WHATSAPP_DIR: path.join(pasta, "wa"), PULSO_EXAMES_DIR: path.join(pasta, "exames"), PULSO_MIDIA_DIR: path.join(pasta, "midia") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const saiu = new Promise((r) => processo.once("exit", (codigo, sinal) => r({ codigo, sinal })));
  let saida = "";
  await new Promise((ok, falha) => {
    const ouvir = (b) => { saida += b; if (saida.includes("Pulso rodando")) ok(); };
    processo.stdout.on("data", ouvir);
    processo.stderr.on("data", ouvir);
    saiu.then(() => falha(new Error(`o servidor não ligou: ${saida}`)));
  });
  return { processo, saiu };
}

const comSinal = async () => (await call("GET", `/api/public/clinic/${SLUG}`)).json.services.find((s) => s.depositCents > 0);
/** Último horário livre dos próximos 10 dias. */
const livre = async (prof = "") =>
  (await call("GET", `/api/public/clinic/${SLUG}/slots?days=10&serviceId=${(await comSinal()).id}&professionalId=${prof}`)).json.slots.at(-1).startsAt;

/** Reserva pelo site um serviço com sinal. */
async function reservar(name, phone, extra = {}) {
  const svc = await comSinal();
  const startsAt = extra.startsAt || (await livre());
  const r = await call("POST", `/api/public/clinic/${SLUG}/book`, { body: { name, phone, serviceId: svc.id, ...extra, startsAt } });
  return { status: r.status, reserva: r.json, startsAt };
}

before(async () => {
  const semLimite = (_req, _res, next) => next();
  const criado = createApp({
    dbPath: path.join(tmp, "db.sqlite"),
    susDbPath: path.join(tmp, "sus.sqlite"),
    whatsappDir: path.join(tmp, "wa"),
    examesDir: path.join(tmp, "exames"),
    midiaDir: path.join(tmp, "midia"),
    publicRateLimit: semLimite,
    log: { error: (...partes) => logado.push(partes.join(" ")) },
  });
  db = criado.db;
  server = criado.app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const as of ["gestao", "recepcao", "enfermagem", "medico"]) {
    const r = await call("POST", "/api/auth/demo-login", { body: { as } });
    assert.equal(r.status, 200, `login ${as}`);
    cookies[as] = r.cookie;
  }
});

after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
  closeSusDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Lista de pacientes: cada subconsulta da rota acha as linhas pelo paciente, sem varrer a clínica", async () => {
  // Pega o SQL que a rota usa de verdade: com 2 mil pacientes, uma varredura por linha parava o servidor por 25 s.
  const original = db.prepare;
  const usados = [];
  db.prepare = function (sql) {
    usados.push(sql);
    return original.call(this, sql);
  };
  try {
    assert.equal((await call("GET", "/api/admin/patients", { as: "gestao" })).status, 200);
  } finally {
    delete db.prepare;
  }
  const lista = usados.find((sql) => sql.includes("wa_last_message_at"));
  const passos = db.prepare(`EXPLAIN QUERY PLAN ${lista}`).all("2026-01-01", "cli_helena").map((l) => l.detail);
  const internos = passos.filter((d) => /^(SEARCH|SCAN) (?!p\b)/.test(d));
  assert.ok(internos.length >= 8, passos.join("\n"));
  for (const d of internos) assert.match(d, /patient_id=\?/, d);
});

test("Busca de paciente: q filtra por nome sem acento, limit corta, dado clínico não entra na busca rápida", async () => {
  novoPaciente("pac_joao", "João Açaí Busca", { phone: "5511955554444", cpf: "111.222.333-44" });
  novoPaciente("pac_nota", "Outro Nome", { notes: "conversar com joao acai semana que vem" });
  const nomes = async (qs, as = "gestao") => (await call("GET", `/api/admin/patients?${qs}`, { as })).json;

  assert.deepEqual((await nomes("q=joao%20acai")).patients.map((p) => p.id), ["pac_joao"], "só pelo nome, não pela anotação");
  assert.deepEqual((await nomes("q=55554444")).patients.map((p) => p.id), ["pac_joao"], "pelo telefone");
  assert.equal((await nomes("q=111.222")).patients.length, 1, "gestão acha pelo CPF");
  assert.equal((await nomes("q=111.222", "recepcao")).patients.length, 0, "recepção não descobre CPF pela busca");
  assert.equal((await nomes("q=ninguem-com-este-nome")).patients.length, 0);

  const todos = await nomes("");
  assert.ok(todos.patients.length > 3, "sem limit devolve todos (telas que filtram na hora)");
  const dois = await nomes("limit=2");
  assert.equal(dois.patients.length, 2);
  assert.equal(dois.total, todos.total, "total continua sendo o total");
});

test("Evolução clínica: ninguém edita nem apaga, e o paciente com prontuário só é arquivado", async () => {
  const pid = novoPaciente("pac_evolucao", "Paciente Evolução");
  const criada = await call("POST", `/api/admin/patients/${pid}/notes`, { as: "medico", body: { subjective: "Texto original" } });
  assert.equal(criada.status, 201, criada.text);
  const url = `/api/admin/patients/${pid}/notes/${criada.json.note.id}`;
  const antes = db.prepare("SELECT * FROM clinical_notes WHERE id = ?").get(criada.json.note.id);

  for (const as of ["enfermagem", "medico", "gestao"]) {
    for (const metodo of ["PATCH", "PUT", "DELETE"]) {
      const r = await call(metodo, url, { as, body: { subjective: "TROCADO" } });
      assert.equal(r.status, 405, `${as} ${metodo}`);
      assert.equal(r.json.code, "NOTE_IMMUTABLE");
    }
  }
  assert.equal((await call("DELETE", url, { as: "recepcao" })).status, 403);
  assert.deepEqual(db.prepare("SELECT * FROM clinical_notes WHERE id = ?").get(criada.json.note.id), antes, "registro intacto");

  const remover = await call("DELETE", `/api/admin/patients/${pid}`, { as: "gestao" });
  assert.equal(remover.json.archived, true);
  assert.ok(db.prepare("SELECT 1 FROM clinical_notes WHERE id = ?").get(criada.json.note.id), "prontuário guardado");
});

test("Evolução clínica: assina quem está logado; só a gestão registra em nome de outro profissional", async () => {
  const pid = novoPaciente("pac_autoria", "Paciente Autoria");
  const forjado = { subjective: "x", professionalId: "prof_rafael", authorName: "Dr. Rafael Nogueira" };
  const criar = async (as, body) => (await call("POST", `/api/admin/patients/${pid}/notes`, { as, body })).json.note;

  const enf = await criar("enfermagem", forjado);
  assert.equal(enf.professionalId, null);
  assert.equal(enf.professionalName, "Enf. Lia Martins");
  assert.equal(enf.authorName, "Enf. Lia Martins");

  const outro = db.prepare("SELECT id FROM professionals WHERE clinic_id = 'cli_helena' AND id != 'prof_rafael' LIMIT 1").get().id;
  const med = await criar("medico", { subjective: "x", professionalId: outro });
  assert.equal(med.professionalId, "prof_rafael", "médico assina sempre por ele mesmo");

  const ges = await criar("gestao", forjado);
  assert.equal(ges.professionalId, "prof_rafael");
  assert.notEqual(ges.authorName, "Dr. Rafael Nogueira", "fica gravado quem digitou");
});

test("Adendo: aponta para a evolução original, que não muda; não aceita evolução de outro paciente", async () => {
  const pid = novoPaciente("pac_adendo", "Paciente Adendo");
  const outroPid = novoPaciente("pac_adendo2", "Outro Adendo");
  const original = (await call("POST", `/api/admin/patients/${pid}/notes`, { as: "medico", body: { subjective: "Dor no ombro direito" } })).json.note;
  const adendo = await call("POST", `/api/admin/patients/${pid}/notes`, { as: "medico", body: { subjective: "Correção: ombro esquerdo", amendsNoteId: original.id } });
  assert.equal(adendo.status, 201, adendo.text);
  assert.equal(adendo.json.note.amendsNoteId, original.id);
  assert.equal(adendo.json.note.title, "Adendo");

  const ficha = (await call("GET", `/api/admin/patients/${pid}`, { as: "medico" })).json.clinicalNotes;
  assert.equal(ficha.find((n) => n.id === original.id).subjective, "Dor no ombro direito");
  assert.equal(ficha.find((n) => n.id === adendo.json.note.id).amendsNoteId, original.id);

  const cruzado = await call("POST", `/api/admin/patients/${outroPid}/notes`, { as: "medico", body: { subjective: "x", amendsNoteId: original.id } });
  assert.equal(cruzado.status, 404);
});

test("Link do paciente: só confirma, reagenda ou cancela consulta em aberto", async () => {
  const svc = (await call("GET", `/api/public/clinic/${SLUG}`)).json.services[0];
  const livres = async (prof) =>
    (await call("GET", `/api/public/clinic/${SLUG}/slots?days=14&serviceId=${svc.id}${prof ? `&professionalId=${prof}` : ""}`)).json.slots;
  const reserva = (await call("POST", `/api/public/clinic/${SLUG}/book`, {
    body: { name: "Ana Link", phone: "11966660000", serviceId: svc.id, startsAt: (await livres())[0].startsAt },
  })).json;
  const { id, confirmToken } = reserva.appointment;
  const prof = reserva.professional.id;
  const agir = async (action) =>
    call("POST", `/api/public/confirm/${confirmToken}`, {
      body: { action, ...(action === "reschedule" ? { startsAt: (await livres(prof)).at(-1).startsAt, professionalId: prof } : {}) },
    });
  const linha = () => db.prepare("SELECT status, starts_at, confirmed_at FROM appointments WHERE id = ?").get(id);
  const por = (status) => db.prepare("UPDATE appointments SET status = ? WHERE id = ?").run(status, id);

  for (const [status, acoes, codigo] of [
    ["completed", ["confirm", "reschedule", "cancel"], "APPOINTMENT_CLOSED"],
    ["no_show", ["confirm", "reschedule", "cancel"], "APPOINTMENT_CLOSED"],
    ["cancelled", ["confirm", "reschedule", "cancel"], "ALREADY_CANCELLED"],
    ["waiting", ["reschedule", "cancel"], "APPOINTMENT_CLOSED"],
    ["in_progress", ["reschedule", "cancel"], "APPOINTMENT_CLOSED"],
  ]) {
    por(status);
    const antes = linha();
    for (const acao of acoes) {
      const r = await agir(acao);
      assert.equal(r.status, 409, `${acao} com ${status}`);
      assert.equal(r.json.code, codigo, `${acao} com ${status}`);
    }
    assert.deepEqual(linha(), antes, `${status}: nada mudou`);
  }

  for (const status of ["waiting", "called", "in_progress"]) {
    por(status);
    assert.equal((await agir("confirm")).status, 200);
    assert.equal(linha().status, status, "confirmar na sala de espera não tira o paciente da fila");
  }

  por("scheduled");
  assert.equal((await agir("confirm")).json.status, "confirmed");
  const antigo = linha().starts_at;
  assert.equal((await agir("reschedule")).status, 200);
  assert.notEqual(linha().starts_at, antigo);
  assert.equal((await agir("cancel")).status, 200);
  assert.equal(linha().status, "cancelled");
});

test("Pré-triagem: sem o aceite explícito da LGPD nada é gravado", async () => {
  const { reserva } = await reservar("Aceite Lgpd", "11955550001");
  const url = `/api/public/triage/${reserva.appointment.triageToken}`;
  const ficha = () => db.prepare("SELECT triage_json, allergies, chief_complaint FROM patients WHERE id = ?").get(reserva.patient.id);
  const antes = ficha();
  const dados = { chiefComplaint: "Dor de cabeça", allergies: "Dipirona" };

  for (const aceite of [{}, { consentLgpd: false }, { consentLgpd: null }, { consentLgpd: "true" }, { consentLgpd: 1 }]) {
    const r = await call("POST", url, { body: { ...dados, ...aceite } });
    assert.equal(r.status, 400, JSON.stringify(aceite));
    assert.equal(r.json.code, "CONSENT_REQUIRED");
  }
  assert.deepEqual(ficha(), antes, "a ficha não mudou");
  assert.equal(consulta(reserva).triage_completed_at, null);

  assert.equal((await call("POST", url, { body: { ...dados, consentLgpd: true } })).status, 200);
  assert.equal(JSON.parse(ficha().triage_json).consentLgpd, true);
});

test("Prazo do sinal: 24 h, no máximo até 2 h antes da consulta; em cima da hora não expira", () => {
  const agora = new Date("2026-01-05T12:00:00.000Z");
  const daqui = (h) => new Date(agora.getTime() + h * HORA).toISOString();
  assert.equal(prazoDoSinal(daqui(72), agora), daqui(24));
  assert.equal(prazoDoSinal(daqui(26), agora), daqui(24));
  assert.equal(prazoDoSinal(daqui(12), agora), daqui(10));
  assert.equal(prazoDoSinal(daqui(3), agora), daqui(1));
  assert.equal(prazoDoSinal(daqui(2.9), agora), null);
  assert.equal(prazoDoSinal(daqui(0.5), agora), null);
});

test("Reserva sem sinal: vence no prazo, libera o horário e cancela a cobrança", async () => {
  db.prepare("UPDATE appointments SET hold_expires_at = NULL").run(); // reservas dos outros testes
  const { reserva, startsAt } = await reservar("Reserva Vencida", "11955550002");
  const { id, confirmToken, depositDueAt } = reserva.appointment;
  const prazo = new Date(depositDueAt).getTime();
  assert.ok(reserva.pix?.payload && prazo > Date.now(), "a tela mostra o Pix e até quando pagar");
  assert.equal((await call("GET", `/api/public/confirm/${confirmToken}`)).json.appointment.depositDueAt, depositDueAt);
  assert.equal((await reservar("Outro", "11955550003", { startsAt, professionalId: reserva.professional.id })).status, 409);

  expirarReservas(db, new Date(prazo - 60_000));
  assert.equal(consulta(reserva).status, "scheduled", "antes do prazo não mexe");

  const depois = new Date(prazo + 60_000);
  assert.equal(expirarReservas(db, depois), 1);
  assert.equal(expirarReservas(db, depois), 0, "só uma vez");
  const linha = consulta(reserva);
  assert.equal(linha.status, "cancelled");
  assert.equal(linha.deposit_status, "expired");
  assert.match(linha.notes, /Reserva expirada: sinal não pago até/);
  assert.equal(linha.updated_at, depois.toISOString(), "aparece na conciliação da API");
  assert.equal(cobranca(id).status, "cancelled");

  const link = (await call("GET", `/api/public/confirm/${confirmToken}`)).json.appointment;
  assert.equal(link.depositStatus, "expired");
  assert.equal(link.depositDueAt, null);
  assert.equal((await reservar("Pegou a Vaga", "11955550004", { startsAt, professionalId: reserva.professional.id })).status, 201);
});

test("Reserva sem sinal: não expira quem pagou, avisou, confirmou, foi mexido pela equipe, não tinha Pix ou é antigo", async () => {
  const doPaciente = (r, body) => call("POST", `/api/public/confirm/${r.appointment.confirmToken}`, { body });
  const daEquipe = (metodo, caminho, body) => call(metodo, `/api/admin/appointments/${caminho}`, { as: "gestao", body });
  const chaveApi = (await call("POST", "/api/admin/api-keys", { as: "gestao", body: { name: "Integração", scopes: ["read", "write"] } })).json.apiKey;
  const pelaApi = (caminho, body) =>
    fetch(`${base}/api/v1/appointments/${caminho}`, { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": chaveApi }, body: JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, text: await r.text() }));
  const casos = {
    "avisou que pagou": (r) => doPaciente(r, { action: "declare_pix" }),
    "confirmou presença": (r) => doPaciente(r, { action: "confirm" }),
    "recepção deu baixa": (r) => daEquipe("POST", `${r.appointment.id}/confirm-deposit`, {}),
    "recepção anotou": (r) => daEquipe("PATCH", r.appointment.id, { notes: "Paga amanhã" }),
    "recepção mudou o status": (r) => daEquipe("POST", `${r.appointment.id}/status`, { status: "scheduled" }),
    "convênio paga": (r) => daEquipe("PUT", `${r.appointment.id}/payer`, { contractId: null }),
    "remarcada pela API": async (r) => pelaApi(`${r.appointment.id}/reschedule`, { startsAt: await livre(r.professional.id) }),
    "baixa pela API": (r) => pelaApi(`${r.appointment.id}/confirm`, { depositPaid: true }),
    "reserva de antes da atualização": (r) => db.prepare("UPDATE appointments SET hold_expires_at = NULL WHERE id = ?").run(r.appointment.id),
  };
  const guardadas = [];
  let fone = 11955551000;
  for (const [caso, agir] of Object.entries(casos)) {
    const { reserva } = await reservar(caso, String((fone += 1)));
    assert.ok(consulta(reserva).hold_expires_at, caso);
    const r = await agir(reserva);
    if (r?.text) assert.equal(r.status, 200, `${caso}: ${r.text}`);
    guardadas.push([caso, reserva]);
  }
  const naClinica = await reservar("paga na clínica", "11955552001", { pagarNaClinica: true });
  assert.equal(naClinica.reserva.appointment.depositDueAt, null);
  guardadas.push(["paga na clínica", naClinica.reserva]);

  const chave = db.prepare("SELECT pix_key FROM clinics WHERE id = 'cli_helena'").get().pix_key;
  db.prepare("UPDATE clinics SET pix_key = '' WHERE id = 'cli_helena'").run();
  const semChave = await reservar("clínica sem chave Pix", "11955552002");
  db.prepare("UPDATE clinics SET pix_key = ? WHERE id = 'cli_helena'").run(chave);
  assert.equal(semChave.reserva.appointment.depositStatus, "pending");
  assert.equal(semChave.reserva.appointment.depositDueAt, null, "sem Pix na tela não há como pagar");
  guardadas.push(["clínica sem chave Pix", semChave.reserva]);

  // Servidor desligado no prazo e religado depois da consulta: o que já passou não é cancelado.
  const passou = await reservar("consulta que já passou", "11955552003");
  const fim = new Date(new Date(passou.startsAt).getTime() + 60_000);
  for (const quando of [fim, new Date(Date.now() + 30 * 24 * HORA)]) expirarReservas(db, quando);
  guardadas.push(["consulta que já passou", passou.reserva]);

  for (const [caso, reserva] of guardadas) assert.notEqual(consulta(reserva).status, "cancelled", caso);
});

test("Pix que aparece depois do prazo: devolve a reserva se o horário estiver livre; se não, avisa e não muda nada", async () => {
  const vencer = async (nome, fone) => {
    const r = await reservar(nome, fone);
    db.prepare("UPDATE appointments SET hold_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(r.reserva.appointment.id);
    expirarReservas(db);
    assert.equal(consulta(r.reserva).status, "cancelled");
    return r;
  };
  const avisar = (r) => call("POST", `/api/public/confirm/${r.reserva.appointment.confirmToken}`, { body: { action: "declare_pix" } });
  const baixar = (r) => call("POST", `/api/admin/appointments/${r.reserva.appointment.id}/confirm-deposit`, { as: "recepcao", body: {} });

  const avisou = await vencer("Avisou Depois", "11955553001");
  const aviso = await avisar(avisou);
  assert.equal(aviso.status, 200, aviso.text);
  assert.equal(aviso.json.status, "scheduled");
  assert.equal(aviso.json.depositStatus, "reported");
  assert.equal(cobranca(avisou.reserva.appointment.id).status, "pending");
  expirarReservas(db, new Date(Date.now() + 48 * HORA));
  assert.equal(consulta(avisou.reserva).status, "scheduled", "não expira de novo");

  const pagou = await vencer("Pagou Depois", "11955553002");
  const baixa = await baixar(pagou);
  assert.equal(baixa.status, 200, baixa.text);
  assert.equal(baixa.json.appointment.status, "confirmed");
  assert.equal(baixa.json.appointment.depositStatus, "paid");
  assert.equal(cobranca(pagou.reserva.appointment.id).status, "paid");

  const perdeu = await vencer("Perdeu a Vaga", "11955553003");
  assert.equal((await reservar("Chegou Antes", "11955553004", { startsAt: perdeu.startsAt, professionalId: perdeu.reserva.professional.id })).status, 201);
  const antes = [consulta(perdeu.reserva), cobranca(perdeu.reserva.appointment.id)];
  for (const agir of [avisar, baixar]) {
    const r = await agir(perdeu);
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "RESERVATION_EXPIRED");
  }
  assert.deepEqual([consulta(perdeu.reserva), cobranca(perdeu.reserva.appointment.id)], antes);

  // Mesma regra para a baixa pela API v1.
  const chaveApi = (await call("POST", "/api/admin/api-keys", { as: "gestao", body: { name: "Baixa", scopes: ["read", "write"] } })).json.apiKey;
  const baixarApi = (r) =>
    fetch(`${base}/api/v1/appointments/${r.reserva.appointment.id}/confirm`, { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": chaveApi }, body: '{"depositPaid":true}' });
  assert.equal((await baixarApi(perdeu)).status, 409);
  const pelaApi = await vencer("Pagou Pela Api", "11955553006");
  assert.equal((await baixarApi(pelaApi)).status, 200);
  assert.equal(consulta(pelaApi.reserva).status, "confirmed");
  assert.equal(cobranca(pelaApi.reserva.appointment.id).status, "paid");

  // Quem expirou e mesmo assim chegou na clínica: a baixa não tira o paciente da fila.
  const chegou = await vencer("Chegou Mesmo Assim", "11955553005");
  assert.equal((await call("POST", `/api/admin/appointments/${chegou.reserva.appointment.id}/checkin`, { as: "recepcao" })).status, 200);
  assert.equal((await baixar(chegou)).json.appointment.status, "waiting");
});

test("Pix avisado pelo paciente continua na lista de conferência da recepção", async () => {
  const { reserva } = await reservar("Avisou Pix", "11955554001");
  const dia = reserva.appointment.startsAt.slice(0, 10);
  const pendentes = async () => (await call("GET", `/api/admin/appointments?from=${dia}&to=${dia}`, { as: "recepcao" })).json.counts.pendingDeposit;
  const antes = await pendentes();
  await call("POST", `/api/public/confirm/${reserva.appointment.confirmToken}`, { body: { action: "declare_pix" } });
  assert.equal(await pendentes(), antes);

  // O painel mostra as próximas 48 h, pelas de maior valor.
  db.prepare("UPDATE appointments SET starts_at = ?, ends_at = ?, price_cents = 9900000 WHERE id = ?")
    .run(new Date(Date.now() + 20 * HORA).toISOString(), new Date(Date.now() + 21 * HORA).toISOString(), reserva.appointment.id);
  const painel = JSON.stringify((await call("GET", "/api/admin/overview", { as: "gestao" })).json);
  assert.match(painel, /Conferir Pix avisado · Avisou Pix/);
});

test("Servidor de verdade: ao ligar já libera as reservas vencidas", async () => {
  const pasta = path.join(tmp, "servidor");
  fs.mkdirSync(pasta);
  const arquivo = path.join(pasta, "db.sqlite");
  const { reserva } = await reservar("Servidor Ligou", "11955555001");
  db.prepare("UPDATE appointments SET hold_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(reserva.appointment.id);
  db.exec(`VACUUM INTO '${arquivo.replaceAll("'", "''")}'`);
  db.prepare("UPDATE appointments SET hold_expires_at = NULL WHERE id = ?").run(reserva.appointment.id);

  const { processo, saiu } = await ligarServidor(arquivo, pasta);
  processo.kill();
  await saiu;
  const copia = new DatabaseSync(arquivo);
  assert.equal(copia.prepare("SELECT status FROM appointments WHERE id = ?").get(reserva.appointment.id).status, "cancelled");
  copia.close();
});

test("Site: a clínica de exemplo sai da raiz e da lista quando existe uma de verdade", async () => {
  assert.equal((await call("GET", "/api/public/clinic")).json.clinic.slug, SLUG, "instalação nova ainda mostra o exemplo");

  // Demonstração criada pela agência antes da clínica real também não pode tomar a raiz.
  const demo = await call("POST", "/api/admin/agency/clinics", { as: "gestao", body: { name: "Prospect Demo", isDemo: true } });
  const real = await call("POST", "/api/admin/agency/clinics", { as: "gestao", body: { name: "Clínica Real" } });
  assert.equal(demo.status, 201);
  assert.equal(real.status, 201);

  assert.equal((await call("GET", "/api/public/clinic")).json.clinic.name, "Clínica Real");
  const lista = (await call("GET", "/api/public/clinics")).json.clinics.map((c) => c.name);
  assert.deepEqual(lista, ["Clínica Real", "Prospect Demo"]);
  assert.equal((await call("GET", `/api/public/clinic/${SLUG}`)).status, 200, "o endereço direto do exemplo continua abrindo");

  const raiz = await call("GET", "/");
  if (raiz.text.includes('id="root"')) assert.match(raiz.text, /<title>Clínica Real/); // só com a interface compilada
});

test("Agenda: consulta nunca é apagada, nem com hard=1; bloqueio de horário é", async () => {
  const modelo = db.prepare("SELECT professional_id FROM appointments WHERE clinic_id = 'cli_helena' LIMIT 1").get();
  const criar = (id, kind, status, paciente) =>
    db.prepare(`
      INSERT INTO appointments (id, clinic_id, patient_id, professional_id, kind, title, starts_at, ends_at, status, escuta_json, desfecho_json, created_at, updated_at)
      VALUES (?, 'cli_helena', ?, ?, ?, 'Teste', '2020-01-06T10:00:00-03:00', '2020-01-06T10:30:00-03:00', ?, ?, ?, '2020-01-01', '2020-01-01')
    `).run(id, paciente, modelo.professional_id, kind, status, paciente ? '{"pa":"158/96"}' : "{}", paciente ? '{"tipo":"retorno"}' : "{}");
  novoPaciente("pat_hard", "Paciente Atendido");
  criar("apt_hard_consulta", "consultation", "completed", "pat_hard");
  criar("apt_hard_bloqueio", "block", "blocked", null);

  for (const hard of ["1", "true"]) {
    const r = await call("DELETE", `/api/admin/appointments/apt_hard_consulta?hard=${hard}`, { as: "gestao" });
    assert.equal(r.status, 200);
    assert.equal(r.json.cancelled, true);
    assert.deepEqual({ ...db.prepare("SELECT escuta_json, desfecho_json FROM appointments WHERE id = 'apt_hard_consulta'").get() },
      { escuta_json: '{"pa":"158/96"}', desfecho_json: '{"tipo":"retorno"}' }, "escuta e desfecho continuam guardados");
  }
  const bloqueio = await call("DELETE", "/api/admin/appointments/apt_hard_bloqueio", { as: "gestao" });
  assert.equal(bloqueio.json.deleted, true);
  assert.equal(db.prepare("SELECT 1 FROM appointments WHERE id = 'apt_hard_bloqueio'").get(), undefined);
});

test("Excluir clínica: com prontuário de paciente não apaga; contato, demonstração e exemplo sem uso real, sim", async () => {
  const criar = async (body) => (await call("POST", "/api/admin/agency/clinics", { as: "gestao", body })).json.clinic.id;
  const excluir = (id) => call("DELETE", `/api/admin/agency/clinics/${id}`, { as: "gestao" });
  const existe = (id) => Boolean(db.prepare("SELECT 1 FROM clinics WHERE id = ?").get(id));
  const paciente = (id, clinica) => {
    novoPaciente(id, "Paciente da Clínica");
    db.prepare("UPDATE patients SET clinic_id = ? WHERE id = ?").run(clinica, id);
  };
  const evolucao = (id, clinica, pac) =>
    db.prepare("INSERT INTO clinical_notes (id, clinic_id, patient_id, subjective, created_at) VALUES (?, ?, ?, 'Dor', ?)").run(id, clinica, pac, new Date().toISOString());

  const real = await criar({ name: "Clínica com Prontuário" });
  paciente("pat_exclusao_real", real);
  evolucao("note_exclusao_real", real, "pat_exclusao_real");
  const negada = await excluir(real);
  assert.equal(negada.status, 409);
  assert.equal(negada.json.code, "CLINIC_HAS_RECORDS");
  assert.ok(db.prepare("SELECT 1 FROM clinical_notes WHERE id = 'note_exclusao_real'").get(), "a evolução continua guardada");

  const soContato = await criar({ name: "Clínica só com Contato" });
  paciente("pat_exclusao_contato", soContato);
  assert.equal((await excluir(soContato)).status, 200);
  assert.equal(existe(soContato), false);

  // A demonstração já nasce com paciente fictício na fila de espera.
  const clone = await call("POST", "/api/admin/agency/clinics/clone", { as: "gestao", body: { name: "Prospect Descartável" } });
  assert.equal(clone.status, 201);
  assert.equal((await excluir(clone.json.clinic.id)).status, 200);

  // Exemplo usado com paciente de verdade é protegido; só com os fictícios, sai.
  paciente("pat_exclusao_exemplo", "cli_odontoprime");
  evolucao("note_exclusao_exemplo", "cli_odontoprime", "pat_exclusao_exemplo");
  assert.equal((await excluir("cli_odontoprime")).status, 409);
  db.prepare("DELETE FROM patients WHERE id = 'pat_exclusao_exemplo'").run();
  assert.ok(db.prepare("SELECT 1 FROM appointments WHERE clinic_id = 'cli_odontoprime' AND status = 'completed'").get(), "o exemplo tem atendimento fictício");
  assert.equal((await excluir("cli_odontoprime")).status, 200);
});

test("Login: quem fez a instalação cai na clínica de verdade, não na de exemplo", async () => {
  const agora = new Date().toISOString();
  db.prepare("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES ('usr_dono', 'Dono Novo', 'dono@nova.test', ?, 'owner', 'cli_helena', 1, ?)")
    .run(hashPassword("senha-do-dono-123"), agora);
  db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES ('usr_dono', 'cli_helena', 'owner', ?)").run(agora);
  // Outro aparelho: login novo, sem clínica escolhida no navegador.
  const entrar = async () => {
    const r = await call("POST", "/api/auth/login", { body: { email: "dono@nova.test", password: "senha-do-dono-123" } });
    assert.equal(r.status, 200, r.text);
    const semEscolha = await fetch(`${base}/api/admin/context`, { headers: { Cookie: r.cookie } });
    assert.equal((await semEscolha.json()).clinic.id, r.json.activeClinicId, "login e painel abrem a mesma clínica");
    return { ativa: r.json.activeClinicId, cookie: r.cookie };
  };
  const criar = async (cookie, body) => {
    const r = await fetch(`${base}/api/admin/agency/clinics`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    return (await r.json()).clinic.id;
  };

  const primeira = await entrar();
  assert.equal(primeira.ativa, "cli_helena", "sem clínica própria, abre a de exemplo");
  await criar(primeira.cookie, { name: "Demo do Dono", isDemo: true });
  assert.equal((await entrar()).ativa, "cli_helena", "demonstração não toma o lugar");
  const real = await criar(primeira.cookie, { name: "Clínica do Dono" });
  assert.equal((await entrar()).ativa, real);

  const segunda = await criar(primeira.cookie, { name: "Segunda do Dono" });
  db.prepare("UPDATE users SET default_clinic_id = ? WHERE id = 'usr_dono'").run(segunda);
  assert.equal((await entrar()).ativa, segunda, "a padrão da pessoa vale quando é de verdade");
});

test("Site: endereço malformado não derruba a página com erro 500", async () => {
  for (const url of ["/c/%E0%A4%A", "/confirmar/%E0%A4%A", "/api/public/clinic/%E0%A4%A"]) {
    assert.ok((await call("GET", url)).status < 500, url);
  }
});

test("DATASUS: extrai o 7z de dentro do .exe com o programa certo deste sistema", () => {
  // Um .exe de mentira: lixo + 7z com a.dbf ("dado\n").
  const z7 =
    "N3q8ryccAANlBo/mDwAAAAAAAABiAAAAAAAAAPzgD/gAMhhIvyjqI2D///1VAAABBAYAAQkPAAcLAQABIwMBAQVdAACAAAwFAAgKAXxLZGQAAAUBEQ0AYQAuAGQAYgBmAAAAFAoBAFtb37Txk90BEgoBAFtb37Txk90BEwoBAFtb37Txk90BFQYBACCAtoEAAA==";
  const exe = path.join(tmp, "BDSIA202611a.exe");
  fs.writeFileSync(exe, Buffer.concat([Buffer.from("MZ programa que nunca roda"), Buffer.from(z7, "base64")]));
  const pacote = extractBdsiaPackage(exe);
  try {
    assert.deepEqual(pacote.files, ["a.dbf"]);
    assert.equal(fs.readFileSync(path.join(pacote.extractDir, "a.dbf"), "utf8").trim(), "dado");
  } finally {
    pacote.cleanup();
  }
});

/** Roda fn com todo SQL que contém o trecho falhando, no banco da clínica e no do SUS. */
async function comBancoFalhando(trecho, fn) {
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.includes(trecho)) throw new Error("disk I/O error");
    return original.call(this, sql);
  };
  try {
    return await fn();
  } finally {
    DatabaseSync.prototype.prepare = original;
  }
}

test("Erro 500: o log diz a rota e a causa, a tela mostra só o código, e nenhum dado do paciente é gravado", async () => {
  const antes = { ...db.prepare("SELECT pix_key, pix_key_type FROM clinics WHERE id = 'cli_helena'").get() };
  const startsAt = await livre();
  logado.length = 0;
  db.prepare("UPDATE clinics SET pix_key = '123', pix_key_type = 'cpf' WHERE id = 'cli_helena'").run();
  try {
    const r = await reservar("Paciente Sigiloso", "5511977776666", { startsAt });
    assert.equal(r.status, 500);
    assert.match(r.reserva.errorId, /^[0-9a-f]{8}$/);
    assert.equal(r.reserva.error, `Erro interno no servidor. Código do erro: ${r.reserva.errorId}.`);
    assert.equal(logado.length, 1, logado.join("\n"));
    assert.ok(logado[0].startsWith(`[erro 500] ${r.reserva.errorId} `));
    assert.match(logado[0], / POST \/api\/public\/clinic\/:slug\/book /);
    assert.match(logado[0], /Chave Pix CPF inválida[\s\S]*pix\.mjs:\d+/, "a causa e a linha do código");
    assert.doesNotMatch(logado[0], /Sigiloso|977776666/);
  } finally {
    db.prepare("UPDATE clinics SET pix_key = ?, pix_key_type = ? WHERE id = 'cli_helena'").run(antes.pix_key, antes.pix_key_type);
  }
});

test("Erro 500: as rotas que tratavam o erro sozinhas também registram, sem token nem busca", async () => {
  const chaveApi = (await call("POST", "/api/admin/api-keys", { as: "gestao", body: { name: "Teste de erro", scopes: ["read", "write"] } })).json.apiKey;
  const casos = [
    // [método, endereço, rota esperada no log, SQL que falha, quem chama, corpo]
    ["GET", "/api/public/confirm/token-secreto-123?q=Maria", "/api/public/confirm/:token", "confirm_token"],
    ["GET", "/api/public/confirm/token-secreto-123/", "/api/public/confirm/:token", "confirm_token"],
    ["GET", "/api/admin/patients?q=Maria", "/api/admin/patients", "wa_last_message_at", "gestao"],
    ["GET", "/api/admin/sus/status", "/api/admin/sus/status", "sus_", "gestao"],
    ["GET", "/api/admin/sus/clinica", "/api/admin/sus/clinica", "FROM services", "gestao"],
    ["POST", "/api/admin/whatsapp/departments", "/api/admin/whatsapp/departments", "INTO wa_departments", "gestao", { name: "Maria" }],
    ["POST", "/api/admin/recovery/actions", "/api/admin/recovery/actions", "INTO recovery_actions", "gestao", { patientId: "pac_erro", queueType: "overdue_return", outcome: "recovered", notes: "Maria" }],
    ["POST", "/api/admin/finance/transactions", "/api/admin/finance/transactions", "INTO transactions", "gestao", { type: "income", description: "Maria", amountCents: 1000, method: "dinheiro", status: "paid" }],
    ["POST", "/api/admin/finance/pix-charge", "/api/admin/finance/pix-charge", "INTO transactions", "gestao", { description: "Maria", amountCents: 1000 }],
    ["POST", "/api/v1/pix/charge", "/api/v1/pix/charge", "INTO transactions", "api", { description: "Maria", amountCents: 1000 }],
    ["POST", "/api/v1/appointments", "/api/v1/appointments", "INTO appointments", "api", { patientName: "Maria", patientPhone: "5511977775555", startsAt: "2031-03-05T10:00:00-03:00" }],
  ];
  novoPaciente("pac_erro", "Maria");
  for (const [metodo, url, rota, sql, as, body] of casos) {
    logado.length = 0;
    const r = await comBancoFalhando(sql, async () => {
      if (as !== "api") return call(metodo, url, { as, body });
      const res = await fetch(base + url, { method: metodo, headers: { "Content-Type": "application/json", "X-API-Key": chaveApi }, body: JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) };
    });
    assert.equal(r.status, 500, `${url}: ${r.text}`);
    assert.ok(r.json.error.endsWith(`Código do erro: ${r.json.errorId}.`), r.text);
    assert.doesNotMatch(r.text, /disk I\/O/, "a causa técnica fica no servidor");
    assert.equal(logado.length, 1, `${url}: ${logado.join("\n")}`);
    assert.ok(logado[0].includes(`${r.json.errorId} `) && logado[0].includes(` ${metodo} ${rota} clinica=`), logado[0].split("\n")[0]);
    assert.match(logado[0], /disk I\/O error\n\s+at /);
    assert.doesNotMatch(logado[0], /token-secreto|Maria/);
  }
});

test("Erro 500: pedido errado do cliente não vai para o log", async () => {
  logado.length = 0;
  assert.equal((await call("GET", "/api/nao-existe")).status, 404);
  assert.equal((await call("GET", "/api/admin/patients")).status, 401);
  assert.equal((await call("POST", "/api/admin/finance/pix-charge", { as: "gestao", body: { amountCents: 1 } })).status, 400);
  const quebrado = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{senha" });
  assert.equal(quebrado.status, 400);
  assert.deepEqual(logado, []);
});

test("Erro 500: página do site, causa original e resposta que já tinha começado", async () => {
  const mini = express();
  const linhas = [];
  mini.locals.log = { error: (linha) => linhas.push(linha) };
  mini.get("/confirmar/:token", () => { throw new Error("falhou", { cause: new Error("ECONNREFUSED 10.0.0.1") }); });
  mini.get("/api/pela-metade", (_req, res) => { res.write("{"); throw new Error("no meio"); });
  mini.get("/api/recusado", () => { throw Object.assign(new Error("Só o dono."), { status: 403, code: "OWNER_ONLY" }); });
  mini.use("/api/antes", () => { throw new Error("no middleware"); });
  mini.use((err, _req, res, _next) => responderErro(res, err));
  const s = mini.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const url = `http://127.0.0.1:${s.address().port}`;
  try {
    const pagina = await fetch(`${url}/confirmar/token-secreto-123`);
    assert.equal(pagina.status, 500);
    assert.match(pagina.headers.get("content-type"), /text\/plain/);
    assert.match(await pagina.text(), /^Erro interno no servidor\. Código do erro: [0-9a-f]{8}\.$/);
    assert.match(linhas[0], /GET \/confirmar\/:token clinica=-[\s\S]*causa: Error: ECONNREFUSED/);

    await assert.rejects(fetch(`${url}/api/pela-metade`).then((r) => r.text()), "a conexão cai: ninguém recebe meia resposta como se fosse boa");
    assert.match(linhas[1], /no meio/);

    const recusado = await fetch(`${url}/api/recusado`);
    assert.equal(recusado.status, 403);
    assert.deepEqual(await recusado.json(), { error: "Só o dono.", code: "OWNER_ONLY" });

    assert.equal((await fetch(`${url}/api/antes/token-secreto-123`)).status, 500);
    assert.match(linhas[2], /GET \/api\/antes\/… clinica=-/);
    assert.equal(linhas.length, 3);
    assert.doesNotMatch(linhas.join("\n"), /token-secreto/);
  } finally {
    s.closeAllConnections();
    s.close();
  }
});

test("Erro 500: nenhuma rota responde 500 por conta própria (use responderErro)", () => {
  const pasta = new URL("../server/", import.meta.url);
  for (const arquivo of fs.readdirSync(pasta).filter((f) => f.endsWith(".mjs") && f !== "erros.mjs")) {
    assert.doesNotMatch(fs.readFileSync(new URL(arquivo, pasta), "utf8"), /status\(500\)|\|\| 500\)/, arquivo);
  }
});

test("Chave Pix: o painel recusa a que não funciona, e a antiga continua valendo", async () => {
  const lida = () => ({ ...db.prepare("SELECT pix_key, pix_key_type FROM clinics WHERE id = 'cli_helena'").get() });
  const salvar = (body) => call("PUT", "/api/admin/studio/clinic", { as: "gestao", body });
  const original = lida();
  const clinicas = () => db.prepare("SELECT COUNT(*) AS n FROM clinics").get().n;
  const total = clinicas();
  logado.length = 0;
  try {
    for (const [pixKey, pixKeyType] of [
      ["123", "cpf"],
      ["1234567890123", "cnpj"],
      ["99999", "telefone"],
      ["financeiro", "email"],
      ["12345678909", "aleatoria"], // esqueceu de trocar o tipo
      ["123e4567-e89b-12d3-a456", "aleatoria"], // colou pela metade
      [`${"a".repeat(60)}@clinica.com.br.exemplo.com`, "email"], // passa do limite do Banco Central: sairia cortada
      ["123", undefined],
      ["123", "tipo-que-nao-existe"],
    ]) {
      const rotulo = `${pixKey} ${pixKeyType}`;
      const r = await salvar({ pixKey, pixKeyType, name: "Não pode salvar pela metade" });
      assert.equal(r.status, 400, rotulo);
      assert.equal(r.json.code, "INVALID_PIX_KEY", rotulo);
      assert.match(r.json.error, /^Chave Pix .*inválida/, rotulo);
      assert.deepEqual(lida(), original, rotulo);
      const nova = { name: "Clínica Chave Ruim", pixKey, pixKeyType };
      assert.equal((await call("POST", "/api/admin/agency/clinics", { as: "gestao", body: nova })).status, 400, rotulo);
    }
    assert.equal((await call("POST", "/api/admin/agency/clinics/clone", { as: "gestao", body: { name: "Cópia Chave Ruim", pixKey: "123" } })).status, 400);
    assert.equal((await salvar({ pixKeyType: "cpf" })).status, 400, "só o tipo, que não combina com a chave salva");
    assert.equal(clinicas(), total, "nenhuma clínica criada com chave ruim");
    assert.notEqual(db.prepare("SELECT name FROM clinics WHERE id = 'cli_helena'").get().name, "Não pode salvar pela metade");
    assert.deepEqual(logado, [], "engano de quem digita não é erro do servidor");

    for (const [pixKey, pixKeyType, tipo] of [
      ["123.456.789-09", "cpf", "cpf"],
      ["38.492.014/0001-85", "cnpj", "cnpj"],
      ["11988887777", "telefone", "telefone"],
      ["financeiro@clinica.com.br", "email", "email"],
      ["123e4567-e89b-12d3-a456-426614174000", "aleatoria", "aleatoria"],
      ["12345678909", undefined, "cpf"],
      ["11988887777", undefined, "telefone"],
      ["", undefined, "aleatoria"], // tirar a chave continua possível
    ]) {
      const rotulo = `${pixKey} ${pixKeyType}`;
      assert.equal((await salvar({ pixKey, pixKeyType })).status, 200, rotulo);
      assert.deepEqual(lida(), { pix_key: pixKey, pix_key_type: tipo }, rotulo);
    }
  } finally {
    db.prepare("UPDATE clinics SET pix_key = ?, pix_key_type = ? WHERE id = 'cli_helena'").run(original.pix_key, original.pix_key_type);
  }
});

test("Chave Pix: salvar o texto do site não troca o tipo da chave nem trava por causa dela", async () => {
  const lida = () => ({ ...db.prepare("SELECT pix_key, pix_key_type FROM clinics WHERE id = 'cli_helena'").get() });
  const original = lida();
  try {
    // DDD 11 + celular que por acaso fecha como CPF: só o tipo escolhido pela pessoa diz o que é.
    for (const chave of [{ pix_key: "11988887777", pix_key_type: "telefone" }, { pix_key: "11900000083", pix_key_type: "telefone" }, { pix_key: "123", pix_key_type: "cpf" }]) {
      db.prepare("UPDATE clinics SET pix_key = ?, pix_key_type = ? WHERE id = 'cli_helena'").run(chave.pix_key, chave.pix_key_type);
      const r = await call("PUT", "/api/admin/studio/clinic", { as: "gestao", body: { tagline: "Texto novo", pixKey: chave.pix_key } });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(lida(), chave);
    }
  } finally {
    db.prepare("UPDATE clinics SET pix_key = ?, pix_key_type = ? WHERE id = 'cli_helena'").run(original.pix_key, original.pix_key_type);
  }
});

test("Chave Pix: celular sem parênteses não é confundido com CPF", () => {
  for (const [chave, tipo, noPix] of [
    ["11988887777", "telefone", "+5511988887777"],
    ["(11) 98888-7777", "telefone", "+5511988887777"],
    ["55999998888", "telefone", "+5555999998888"],
    ["12345678909", "cpf", "12345678909"],
    ["529.982.247-25", "cpf", "52998224725"],
  ]) {
    assert.equal(detectPixKeyType(chave), tipo, chave);
    assert.equal(normalizePixKey(chave).key, noPix, chave);
  }
});

test("Sinal: consulta cancelada por qualquer caminho sai do a receber, e volta se a consulta voltar", async () => {
  const chaveApi = (await call("POST", "/api/admin/api-keys", { as: "gestao", body: { name: "Cancelamento", scopes: ["read", "write"] } })).json.apiKey;
  const painel = (metodo, id, caminho = "", body) => call(metodo, `/api/admin/appointments/${id}${caminho}`, { as: "gestao", body });
  const link = (r, body) => call("POST", `/api/public/confirm/${r.appointment.confirmToken}`, { body });
  const caminhos = {
    "editar na agenda": (r) => painel("PATCH", r.appointment.id, "", { status: "cancelled" }),
    "mudar o status": (r) => painel("POST", r.appointment.id, "/status", { status: "cancelled" }),
    "apagar da agenda": (r) => painel("DELETE", r.appointment.id),
    "link do paciente": (r) => link(r, { action: "cancel" }),
    "API v1": (r) => fetch(`${base}/api/v1/appointments/${r.appointment.id}/cancel`, { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": chaveApi }, body: "{}" }),
  };
  let n = 0;
  for (const [nome, cancelar] of Object.entries(caminhos)) {
    const { reserva } = await reservar(`Cancela ${n}`, `1194444000${n++}`);
    const id = reserva.appointment.id;
    assert.equal(cobranca(id).status, "pending", nome);
    assert.equal((await cancelar(reserva)).status, 200, nome);
    assert.equal(consulta(reserva).status, "cancelled", nome);
    assert.equal(cobranca(id).status, "cancelled", nome);
    assert.equal((await painel("POST", id, "/status", { status: "scheduled" })).status, 200, nome);
    assert.equal(cobranca(id).status, "pending", `${nome}: a consulta voltou`);
    await painel("DELETE", id);
  }

  // Avisou que pagou e cancelou: fica em aberto para a recepção conferir e devolver.
  const avisou = (await reservar("Avisou e Cancelou", "11944440010")).reserva;
  await link(avisou, { action: "declare_pix" });
  await link(avisou, { action: "cancel" });
  assert.equal(consulta(avisou).status, "cancelled");
  assert.equal(cobranca(avisou.appointment.id).status, "pending");

  // Cancelou e só depois avisou que tinha pago: volta para a conferência.
  const depois = (await reservar("Cancelou e Avisou", "11944440011")).reserva;
  await link(depois, { action: "cancel" });
  assert.equal(cobranca(depois.appointment.id).status, "cancelled");
  await link(depois, { action: "declare_pix" });
  assert.equal(cobranca(depois.appointment.id).status, "pending");

  // Sinal pago não muda com o cancelamento nem com a volta, nem revive cobrança antiga.
  const pago = (await reservar("Pagou o Sinal", "11944440012")).reserva;
  const pid = pago.appointment.id;
  assert.equal((await painel("POST", pid, "/confirm-deposit", {})).status, 200);
  db.prepare("INSERT INTO transactions (id, clinic_id, appointment_id, type, category, description, amount_cents, method, status, due_date, created_at) SELECT 'tx_velha', clinic_id, appointment_id, type, category, 'QR antigo', amount_cents, method, 'cancelled', due_date, '2020-01-01' FROM transactions WHERE appointment_id = ?").run(pid);
  for (const status of ["cancelled", "scheduled", "cancelled"]) {
    await painel("POST", pid, "/status", { status });
    assert.deepEqual(db.prepare("SELECT status FROM transactions WHERE appointment_id = ? ORDER BY created_at").all(pid).map((t) => t.status), ["cancelled", "paid"], status);
  }
});

test("Sinal: atualizar acerta uma vez as consultas que já estavam canceladas", async () => {
  const { reserva } = await reservar("Cancelada Antiga", "11944440020");
  const { reserva: avisou } = await reservar("Antiga que Avisou", "11944440021");
  const { reserva: aberta } = await reservar("Antiga em Aberto", "11944440022");
  const arquivo = path.join(tmp, "antigo.sqlite");
  db.exec(`VACUUM INTO '${arquivo.replaceAll("'", "''")}'`);
  const antigo = new DatabaseSync(arquivo);
  antigo.exec("DROP TRIGGER sinal_cancela_com_consulta; DROP TRIGGER sinal_volta_com_consulta;");
  antigo.prepare("UPDATE appointments SET status = 'cancelled' WHERE id IN (?, ?)").run(reserva.appointment.id, avisou.appointment.id);
  antigo.prepare("UPDATE appointments SET deposit_status = 'reported' WHERE id = ?").run(avisou.appointment.id);
  antigo.close();

  const status = (banco, r) => banco.prepare("SELECT status FROM transactions WHERE appointment_id = ?").get(r.appointment.id).status;
  const novo = openDatabase(arquivo);
  assert.equal(status(novo, reserva), "cancelled");
  assert.equal(status(novo, avisou), "pending", "quem avisou que pagou continua para conferir");
  assert.equal(status(novo, aberta), "pending", "consulta em aberto não muda");
  novo.prepare("UPDATE transactions SET status = 'pending' WHERE appointment_id = ?").run(reserva.appointment.id);
  novo.close();
  const deNovo = openDatabase(arquivo);
  assert.equal(status(deNovo, reserva), "pending", "não mexe de novo no que a clínica mudou depois");
  deNovo.close();
});

test("Auditoria: abrir exame ou anexo registra quem viu e de qual paciente", async () => {
  const pid = novoPaciente("pac_auditoria", "Paciente Auditado");
  const png = { name: "foto.png", mime: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
  const anexo = (await call("POST", "/api/admin/anexos", { as: "medico", body: { patientId: pid, title: "Lesão", file: png } })).json.anexo.id;
  const exame = (await call("POST", "/api/admin/exames", { as: "medico", body: { patientId: pid, names: ["Hemograma"] } })).json.exams[0].id;
  assert.equal((await call("POST", `/api/admin/exames/${exame}/chegou`, { as: "recepcao", body: { file: png } })).status, 200);

  const lidos = () =>
    db.prepare("SELECT user_id, path, status, meta_json FROM audit_log WHERE action = 'admin.read_patient' AND (path LIKE '%/exames%' OR path LIKE '%/anexos%') ORDER BY rowid").all();
  const antes = lidos().length;
  const casos = [
    [`/api/admin/anexos/${anexo}/arquivo`, "medico", 200, pid],
    [`/api/admin/exames/${exame}/arquivo`, "medico", 200, pid],
    [`/api/admin/anexos?patientId=${pid}`, "enfermagem", 200, pid],
    [`/api/admin/exames?patientId=${pid}`, "medico", 200, pid],
    [`/api/admin/exames/${exame}/arquivo`, "recepcao", 403, undefined], // tentativa barrada também conta
  ];
  for (const [url, as, status, patientId] of casos) {
    assert.equal((await call("GET", url, { as })).status, status, url);
    const ultimo = lidos().at(-1);
    assert.equal(ultimo.path, url.split("?")[0]);
    assert.equal(ultimo.user_id, db.prepare("SELECT id FROM users WHERE id = ?").get(`usr_demo_${as}`).id);
    assert.equal(ultimo.status, status);
    assert.equal(JSON.parse(ultimo.meta_json).patientId, patientId, url);
  }
  await call("GET", "/api/admin/exames?open=1", { as: "medico" }); // a fila recarrega isto a cada 20 s
  assert.equal(lidos().length, antes + casos.length);
});

test("Webhook: entrega que falha é refeita com o mesmo evento, até dar certo ou acabar a paciência", async () => {
  const recebidos = [];
  let responder = 500;
  const destino = http.createServer((req, res) => {
    let corpo = "";
    req.on("data", (b) => (corpo += b));
    req.on("end", () => {
      recebidos.push({ corpo, hora: req.headers["x-pulso-timestamp"], assinatura: req.headers["x-pulso-signature"] });
      res.writeHead(responder).end("ok");
    });
  });
  destino.listen(0, "127.0.0.1");
  await new Promise((r) => destino.once("listening", r));
  const url = `http://127.0.0.1:${destino.address().port}/`;
  const criado = await call("POST", "/api/admin/webhooks", { as: "gestao", body: { name: "Integração", url, secret: "segredo-do-teste", events: ["patient.created"] } });
  assert.equal(criado.status, 201, criado.text);
  const id = criado.json.webhook.id;
  const segredo = db.prepare("SELECT secret FROM webhooks WHERE id = ?").get(id).secret;
  const log = () => db.prepare("SELECT * FROM webhook_logs WHERE webhook_id = ? ORDER BY rowid DESC LIMIT 1").get(id);
  const novoEvento = async (n) => {
    const antes = recebidos.length;
    const r = await call("POST", "/api/admin/patients", { as: "gestao", body: { name: `Evento ${n}`, phone: `1193333000${n}` } });
    assert.equal(r.status, 201, r.text);
    for (let i = 0; i < 300 && !(recebidos.length > antes && log().status_code !== null); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(recebidos.length, antes + 1);
  };
  const daquiA = (min) => new Date(Date.now() + min * 60_000);
  try {
    await novoEvento(1);
    assert.deepEqual([log().ok, log().attempts], [0, 1]);
    assert.equal((await reenviarWebhooks(db)).length, 0, "ainda não esperou 1 minuto");
    assert.equal((await reenviarWebhooks(db, daquiA(2)))[0].ok, false);
    responder = 200;
    assert.equal((await reenviarWebhooks(db, daquiA(4))).length, 0, "a segunda espera é de 5 minutos");
    assert.equal((await reenviarWebhooks(db, daquiA(8)))[0].ok, true);
    assert.deepEqual([log().ok, log().attempts, log().next_attempt_at, log().error_message], [1, 3, null, ""]);
    assert.equal(recebidos.length, 3);
    assert.equal(new Set(recebidos.map((r) => r.corpo)).size, 1, "mesmo id de evento: quem recebe descarta o repetido");
    for (const r of recebidos) assert.equal(r.assinatura, `sha256=${signWebhookPayload(segredo, r.corpo, r.hora)}`);
    assert.equal(new Set(recebidos.map((r) => r.hora)).size, 3, "cada tentativa é assinada na hora dela");
    assert.equal((await reenviarWebhooks(db, daquiA(9999))).length, 0, "entregue não repete");

    // Nunca responde bem: 6 tentativas em cerca de 15 h e para. 404 conta: é o que o n8n responde com o fluxo desligado.
    responder = 404;
    await novoEvento(2);
    let agora = Date.parse(log().created_at);
    const esperas = [];
    while (log().next_attempt_at && esperas.length < 20) {
      const proxima = Date.parse(log().next_attempt_at);
      esperas.push(Math.round((proxima - agora) / 60_000));
      agora = proxima;
      await reenviarWebhooks(db, new Date(agora));
    }
    assert.deepEqual(esperas, [1, 5, 30, 120, 720]);
    const visto = (await call("GET", `/api/admin/webhooks/${id}/logs`, { as: "gestao" })).json.logs[0];
    assert.deepEqual([visto.attempts, visto.nextAttemptAt, visto.ok], [6, null, false]);

    // Webhook desligado não acumula para disparar tudo quando religar.
    await novoEvento(3);
    await call("PATCH", `/api/admin/webhooks/${id}`, { as: "gestao", body: { active: false } });
    assert.equal((await reenviarWebhooks(db, daquiA(2))).length, 0);
    await call("PATCH", `/api/admin/webhooks/${id}`, { as: "gestao", body: { active: true } });
    assert.equal((await reenviarWebhooks(db, daquiA(9999))).length, 0);

    // O botão Testar mostra o resultado na hora; não volta sozinho depois.
    await call("POST", `/api/admin/webhooks/${id}/test`, { as: "gestao", body: {} });
    assert.deepEqual([log().event, log().ok, log().next_attempt_at], ["webhook.test", 0, null]);
  } finally {
    await call("DELETE", `/api/admin/webhooks/${id}`, { as: "gestao" });
    destino.closeAllConnections();
    destino.close();
  }
});

test("Webhook: quem lembra o paciente da consulta recebe toda mudança, e o reenvio leva a consulta como está agora", async () => {
  const recebidos = [];
  let responder = 200;
  const destino = http.createServer((req, res) => {
    let corpo = "";
    req.on("data", (b) => (corpo += b));
    req.on("end", () => {
      recebidos.push({ ...JSON.parse(corpo), corpo, hora: req.headers["x-pulso-timestamp"], assinatura: req.headers["x-pulso-signature"] });
      res.writeHead(responder).end("ok");
    });
  });
  destino.listen(0, "127.0.0.1");
  await new Promise((r) => destino.once("listening", r));
  const secret = "segredo-gerado-por-quem-recebe";
  const criado = await call("POST", "/api/admin/webhooks", { as: "gestao", body: { name: "Lembrete", url: `http://127.0.0.1:${destino.address().port}/`, secret, events: ["appointment.*"] } });
  const id = criado.json.webhook.id;
  const daquiA = (min) => new Date(Date.now() + min * 60_000);
  const emAndamento = () => db.prepare("SELECT 1 FROM webhook_logs WHERE webhook_id = ? AND status_code IS NULL").get(id);
  /** Faz a mudança e devolve o que chegou do outro lado. */
  const recebe = async (mudar) => {
    const antes = recebidos.length;
    const r = await mudar();
    for (let i = 0; i < 300 && (recebidos.length === antes || emAndamento()); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(recebidos.length, antes + 1);
    return { ...recebidos.at(-1), r };
  };
  const link = (reserva, body) => call("POST", `/api/public/confirm/${reserva.appointment.confirmToken}`, { body });
  const status = (reserva, s) => call("POST", `/api/admin/appointments/${reserva.appointment.id}/status`, { as: "gestao", body: { status: s } });
  const visto = (e) => [e.event, e.data.appointment.status, e.data.appointment.starts_at];
  try {
    const marcada = await recebe(() => reservar("Lembrete Um", "11922220001"));
    const { reserva, startsAt } = marcada.r;
    assert.deepEqual(visto(marcada), ["appointment.created", "scheduled", startsAt]);
    assert.equal(marcada.data.appointment.patient.phone.slice(-11), "11922220001");
    assert.equal(marcada.assinatura, `sha256=${signWebhookPayload(secret, marcada.corpo, marcada.hora)}`);
    assert.deepEqual(visto(await recebe(() => link(reserva, { action: "confirm" }))), ["appointment.confirmed", "confirmed", startsAt]);
    const novoHorario = await livre(consulta(reserva).professional_id);
    assert.notEqual(novoHorario, startsAt);
    assert.deepEqual(visto(await recebe(() => link(reserva, { action: "reschedule", startsAt: novoHorario }))), ["appointment.rescheduled", "confirmed", novoHorario]);
    assert.deepEqual(visto(await recebe(() => link(reserva, { action: "cancel" }))), ["appointment.cancelled", "cancelled", novoHorario]);
    assert.deepEqual(visto(await recebe(() => status(reserva, "scheduled"))), ["appointment.scheduled", "scheduled", novoHorario]);
    await recebe(() => status(reserva, "cancelled"));

    // Telefone corrigido na ficha: avisa as consultas que ainda vão acontecer, e só elas.
    const { r: futura } = await recebe(() => reservar("Troca Telefone", "11922220004"));
    const pid = consulta(futura.reserva).patient_id;
    const ficha = (body) => call("PATCH", `/api/admin/patients/${pid}`, { as: "gestao", body });
    const copiar = (novo, campos) => {
      const linha = { ...consulta(futura.reserva), id: novo, confirm_token: null, triage_token: null, ...campos };
      db.prepare(`INSERT INTO appointments (${Object.keys(linha)}) VALUES (${Object.keys(linha).map(() => "?")})`).run(...Object.values(linha));
    };
    copiar("apt_tel_passada", { starts_at: "2020-01-02T09:00:00-03:00", ends_at: "2020-01-02T09:30:00-03:00" });
    copiar("apt_tel_cancelada", { status: "cancelled" });
    const trocou = await recebe(() => ficha({ phone: "(11) 92222-0005" }));
    assert.equal(trocou.r.status, 200, trocou.r.text);
    assert.deepEqual(visto(trocou), ["appointment.updated", "scheduled", futura.startsAt]);
    assert.equal(trocou.data.appointment.id, futura.reserva.appointment.id);
    assert.equal(trocou.data.appointment.patient.phone.slice(-11), "11922220005");
    const parado = recebidos.length;
    await ficha({ phone: "11922220005", notes: "mesmo telefone" });
    await ficha({ notes: "sem mexer no telefone" });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webhook_logs WHERE webhook_id = ?").get(id).n, parado, "telefone igual não avisa");

    // "appointment.*" é só consulta: paciente novo não sai para quem não pediu.
    const antes = recebidos.length;
    await call("POST", "/api/admin/patients", { as: "gestao", body: { name: "Não Interessa", phone: "11922220009" } });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM webhook_logs WHERE webhook_id = ? AND event = 'patient.created'").get(id).n, 0);
    assert.equal(recebidos.length, antes);

    // O aviso de consulta marcada falhou; quando sai de novo, ela já foi cancelada ou remarcada.
    for (const [mudanca, body, esperado] of [
      ["cancelada", { action: "cancel" }, "cancelled"],
      ["remarcada", { action: "reschedule" }, "confirmed"],
    ]) {
      responder = 500;
      const falhou = await recebe(() => reservar(`Reenvio ${mudanca}`, mudanca === "cancelada" ? "11922220002" : "11922220003"));
      responder = 200;
      if (body.action === "reschedule") body.startsAt = await livre(consulta(falhou.r.reserva).professional_id);
      await recebe(() => link(falhou.r.reserva, body));
      const reenviado = await recebe(() => reenviarWebhooks(db, daquiA(2)));
      const agora = consulta(falhou.r.reserva);
      assert.equal(reenviado.id, falhou.id, "mesmo evento");
      assert.deepEqual(visto(reenviado), ["appointment.created", esperado, agora.starts_at], mudanca);
      assert.equal(reenviado.data.starts_at, falhou.data.starts_at, "o resto do evento conta o que aconteceu na hora");
      assert.equal(reenviado.assinatura, `sha256=${signWebhookPayload(secret, reenviado.corpo, reenviado.hora)}`);
      assert.equal(db.prepare("SELECT request_body FROM webhook_logs WHERE webhook_id = ? AND request_body LIKE ?").get(id, `%${falhou.id}%`).request_body, reenviado.corpo, "o log mostra o que saiu");
    }
  } finally {
    await call("DELETE", `/api/admin/webhooks/${id}`, { as: "gestao" });
    destino.closeAllConnections();
    destino.close();
  }
});

test("Webhook: se o servidor cair no meio do envio, o evento já está marcado para sair de novo", async () => {
  let destino;
  const chegou = new Promise((ok) => { destino = http.createServer((_req, res) => ok(res)); });
  destino.listen(0, "127.0.0.1");
  await new Promise((r) => destino.once("listening", r));
  const id = (await call("POST", "/api/admin/webhooks", { as: "gestao", body: { name: "Lento", url: `http://127.0.0.1:${destino.address().port}/`, events: ["patient.created"] } })).json.webhook.id;
  try {
    await call("POST", "/api/admin/patients", { as: "gestao", body: { name: "No Meio do Envio", phone: "11933330099" } });
    const res = await chegou; // saiu daqui e ainda não teve resposta
    const linha = db.prepare("SELECT * FROM webhook_logs WHERE webhook_id = ?").get(id);
    assert.deepEqual([linha.ok, linha.attempts], [0, 1]);
    assert.ok(linha.next_attempt_at);
    assert.match(linha.request_body, /No Meio do Envio/);
    res.end("ok");
  } finally {
    await call("DELETE", `/api/admin/webhooks/${id}`, { as: "gestao" });
    destino.closeAllConnections();
    destino.close();
  }
});

// No Windows não existe SIGTERM (kill encerra na hora). O robô do GitHub roda em Linux e cobre.
test("Desligar: termina o pedido que está no meio, fecha o banco e sai limpo", { skip: process.platform === "win32" }, async () => {
  const pasta = fs.mkdtempSync(path.join(tmp, "desligar-"));
  const arquivo = path.join(pasta, "db.sqlite");
  const livre = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => livre.once("listening", r));
  const porta = livre.address().port;
  await new Promise((r) => livre.close(r));

  const { processo, saiu } = await ligarServidor(arquivo, pasta, porta);
  const corpo = JSON.stringify({ email: "ninguem@teste.com", password: "errada" });
  const req = http.request({ host: "127.0.0.1", port: porta, path: "/api/auth/login", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": corpo.length } });
  const resposta = new Promise((ok, falha) => req.once("response", ok).once("error", falha));
  req.write(corpo.slice(0, 5)); // metade do pedido
  await new Promise((r) => setTimeout(r, 300));
  processo.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(fetch(`http://127.0.0.1:${porta}/api/health`), "não aceita pedido novo");
  req.end(corpo.slice(5));
  assert.equal((await resposta).statusCode, 401, "o que estava no meio foi respondido");
  assert.deepEqual(await saiu, { codigo: 0, sinal: null });
  assert.equal(fs.existsSync(`${arquivo}-wal`), false, "banco fechado: nada pendente fora do arquivo principal");
});
