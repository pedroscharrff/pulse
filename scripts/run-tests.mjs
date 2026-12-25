#!/usr/bin/env node
/**
 * Pulso â€” Suite Completa de Testes Automatizados (M19)
 * Testa: Pix EMVCo/CRC16, ICS RFC 5545, DATASUS DBF/Diff/Anti-Glosa/Simulador,
 * Auth, Prevencao de Double-Booking (409), Fluxo E2E completo (Booking -> Confirm ->
 * Triagem -> Proposta -> Pix -> Metricas Hormozi), Isolamento Multi-Clinica e API v1.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  generatePixPayload,
  generatePixQr,
  verifyPixPayload,
  detectPixKeyType,
  makePixTxid,
  crc16ccitt,
} from "../server/pix.mjs";
import { generateAppointmentIcs } from "../server/ics.mjs";
import {
  openSusDatabase,
  closeSusDatabase,
  getSusStatus,
  computeCompetenciaDiff,
  searchSusCatalog,
  validateAntiGlosa,
  simulateMunicipalityContract,
  listMunicipios,
  listLocalPackages,
  parseDbfHeader,
  readDbfRecords,
} from "../server/datasus.mjs";
import { createApp } from "../server/index.mjs";
import { seedDatabase } from "../server/seed.mjs";
import { backfillClinicMembers, hashPassword } from "../server/db.mjs";
import { createIpRateLimit, hardenInstallation } from "../server/auth.mjs";
import express from "express";
import { assertPublicUrlConfig, origemPublica } from "../server/security.mjs";
import crypto from "node:crypto";
import { appointmentWebhookBlock } from "../server/webhooks.mjs";
import { addDaysToDateStr, getSaoPauloTodayDateStr } from "../server/routes-public.mjs";
import { useEncryptedFileAuthState } from "../server/whatsapp-auth.mjs";

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  [OK] ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

console.log("\n=== PULSO â€” SUITE DE TESTES AUTOMATIZADOS ===\n");

// 1. Pix EMVCo / CRC16 + ICS
await test("Pix EMVCo: gera payload valido, CRC16 confere e QR Code PNG DataURL e gerado", async () => {
  assert.equal(detectPixKeyType("12345678909"), "cpf");
  assert.equal(detectPixKeyType("clinica@pulso.med.br"), "email");
  assert.equal(detectPixKeyType("+5511999998888"), "telefone");
  const txid = makePixTxid("PULSO");
  assert.ok(txid.length >= 8 && txid.length <= 25);

  const pixRes = generatePixPayload({
    key: "clinica@pulso.med.br",
    merchantName: "Clinica Aurora",
    merchantCity: "Sao Paulo",
    amountCents: 15000,
    txid,
    description: "Sinal consulta",
  });
  const payload = typeof pixRes === "string" ? pixRes : pixRes.payload;
  assert.ok(payload.startsWith("000201"));
  assert.ok(payload.toLowerCase().includes("br.gov.bcb.pix"));
  assert.ok(payload.includes("5406150.00"));
  assert.equal(verifyPixPayload(payload), true);

  const tampered = payload.slice(0, -1) + (payload.endsWith("A") ? "B" : "A");
  assert.equal(verifyPixPayload(tampered), false);
  assert.equal(crc16ccitt("123456789"), "29B1");

  const qr = await generatePixQr({
    key: "clinica@pulso.med.br",
    merchantName: "Clinica Aurora",
    merchantCity: "Sao Paulo",
    amountCents: 8000,
    txid,
  });
  assert.ok(qr.qrDataUrl.startsWith("data:image/png;base64,"));
  assert.equal(verifyPixPayload(qr.payload), true);
});

await test("ICS RFC 5545: gera evento VCALENDAR valido com resumo e horarios", async () => {
  const ics = generateAppointmentIcs({
    id: "apt_test_1",
    title: "Avaliacao Clinica",
    startsAt: "2026-12-10T14:00:00-03:00",
    endsAt: "2026-12-10T14:45:00-03:00",
    clinicName: "Clinica Aurora",
    clinicAddress: "Av. Paulista, 1000 - Sao Paulo/SP",
    professionalName: "Dra. Helena Vilar",
    patientName: "Carlos Mendes",
    confirmUrl: "http://127.0.0.1:4320/confirmar/abc",
  });
  assert.ok(ics.includes("BEGIN:VCALENDAR"));
  assert.ok(ics.includes("BEGIN:VEVENT"));
  assert.ok(ics.includes("END:VCALENDAR"));
  assert.ok(ics.includes("Avaliacao Clinica"));
});

// 2. DATASUS / SIGTAP / DBF / Diff / Anti-Glosa / Simulador Prefeitura
const susDb = openSusDatabase();
// A tabela do SUS (120 MB) não vem no repositório: sem ela, os testes que a usam são pulados com aviso.
const temSus = getSusStatus(susDb).indexed;
const testSus = temSus
  ? test
  : (name) => {
      skipped++;
      console.log(`  [PULADO] ${name}: sem a tabela do SUS (sincronize no Radar SUS)`);
    };

await testSus("DATASUS: base sus.sqlite indexada com SIGTAP, CID-10, CBOs e 5.722 municipios IBGE", async () => {
  const status = getSusStatus(susDb);
  assert.equal(status.indexed, true, "Base sus.sqlite precisa estar indexada");
  assert.ok(status.counts.procedimentosAtual > 4000, "Esperava > 4000 procedimentos vigentes");
  assert.ok(status.counts.cids > 14000, "Esperava > 14000 CIDs");
  assert.ok(status.counts.cbos > 2000, "Esperava > 2000 CBOs");
  assert.ok(status.counts.municipios >= 5500, "Esperava >= 5500 municipios");
  assert.ok(status.competencias.length >= 2, "Esperava ao menos 2 competencias");

  const localPkgs = listLocalPackages();
  assert.ok(Array.isArray(localPkgs));
});

await testSus("DATASUS Diff: compara 202610 -> 202611 retornando novos, revogados, reajustes e regras", async () => {
  const status = getSusStatus(susDb);
  const comps = status.competencias.map((c) => (typeof c === "string" ? c : c.code));
  const from = comps.includes("202610") ? "202610" : comps[1];
  const to = comps.includes("202611") ? "202611" : comps[0];
  const diff = computeCompetenciaDiff(susDb, { from, to, limit: 25 });
  assert.equal(diff.from, from);
  assert.equal(diff.to, to);
  assert.ok(diff.summary && typeof diff.summary.novosCount === "number");
  assert.ok(Array.isArray(diff.novos));
  assert.ok(Array.isArray(diff.revogados));
  assert.ok(diff.reajustes && Array.isArray(diff.reajustes.altas) && Array.isArray(diff.reajustes.quedas));
  assert.ok(Array.isArray(diff.mudancasRegras));
});

await testSus("DATASUS Validador Anti-Glosa & Simulador de Edital de Prefeitura", async () => {
  const found = searchSusCatalog(susDb, { q: "CONSULTA MEDICA", type: "sigtap", limit: 5 });
  const procList = found.procedures || [];
  assert.ok(procList.length > 0, "Busca SIGTAP deveria retornar consultas");
  const procCode = procList[0].codigo;

  const validRes = validateAntiGlosa(susDb, {
    codigo: procCode,
    idade: 35,
    sexo: "F",
    quantidade: 1,
  });
  assert.ok(["APROVADO", "ATENCAO", "ALERTA", "GLOSA_PROVAVEL"].includes(validRes.verdict), `Verdict inesperado: ${validRes.verdict}`);
  assert.ok(Array.isArray(validRes.checks) && validRes.checks.length > 0);

  const badRes = validateAntiGlosa(susDb, {
    codigo: "9999999999",
    idade: 35,
    sexo: "M",
  });
  assert.equal(badRes.verdict, "GLOSA_PROVAVEL");

  const munis = listMunicipios(susDb, { uf: "SP", limit: 5 });
  const mList = munis.municipios || munis.items || [];
  assert.ok(mList.length > 0, "Deveria listar municipios de SP");
  const sim = simulateMunicipalityContract(susDb, {
    municipioIbge: mList[0].codigoIbge || mList[0].codigo,
    multipliers: [1, 1.5, 2],
    items: [{ codigo: procCode, quantidadeMensal: 200, custoUnitario: 12 }],
  });
  assert.ok(Array.isArray(sim.scenarios) && sim.scenarios.length >= 3);
  assert.ok(sim.municipio && (sim.municipio.codigoIbge === mList[0].codigoIbge || sim.municipio.codigo === mList[0].codigo));
});

await test("Parser DBF nativo: valida leitura de arquivo DBF dBase III sintetico", async () => {
  const headerSize = 65;
  const recordSize = 11;
  const buf = Buffer.alloc(headerSize + recordSize + 1, 0);
  buf[0] = 0x03;
  buf[1] = 26; buf[2] = 11; buf[3] = 1;
  buf.writeUInt32LE(1, 4);
  buf.writeUInt16LE(headerSize, 8);
  buf.writeUInt16LE(recordSize, 10);
  buf.write("CODIGO", 32, "ascii");
  buf[43] = "C".charCodeAt(0);
  buf[48] = 10;
  buf[64] = 0x0d;
  buf[65] = 0x20;
  buf.write("0301010072", 66, "ascii");
  buf[headerSize + recordSize] = 0x1a;

  const tmpDbf = path.join(os.tmpdir(), `pulso-test-${Date.now()}.dbf`);
  fs.writeFileSync(tmpDbf, buf);
  try {
    const hdr = parseDbfHeader(buf);
    assert.equal(hdr.numRecords, 1);
    assert.equal(hdr.fields[0].name, "CODIGO");
    const rows = [];
    readDbfRecords(tmpDbf, (r) => rows.push(r));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].CODIGO, "0301010072");
  } finally {
    try { fs.unlinkSync(tmpDbf); } catch {}
  }
});

// 3. Testes HTTP Integrados em SQLite Temporario
const tmpDb = path.join(os.tmpdir(), `pulso-e2e-${Date.now()}.sqlite`);
const tmpWaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmpWaDir, ".secret.key");
const { app, db } = await createApp({ dbPath: tmpDb, silent: true, whatsappDir: tmpWaDir, examesDir: path.join(tmpWaDir, "exames"), midiaDir: path.join(tmpWaDir, "midia") });
seedDatabase(db);
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}`;

async function httpJson(url, opts = {}) {
  const res = await fetch(BASE + url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

try {
  let adminCookie = "";
  let clinicA = null;
  let clinicB = null;

  await test("Auth: bloqueia /api/admin sem sessao (401) e autentica via demo-login com HttpOnly", async () => {
    const unauth = await httpJson("/api/admin/overview");
    assert.equal(unauth.status, 401);

    const login = await httpJson("/api/auth/demo-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie") || "";
    assert.ok(setCookie.includes("HttpOnly"), "Cookie deve ter HttpOnly");
    adminCookie = setCookie.split(";")[0];

    const me = await httpJson("/api/auth/me", { headers: { Cookie: adminCookie } });
    assert.equal(me.status, 200);
    assert.equal(me.json.authenticated, true);
    assert.ok(me.json.clinics.length >= 1);
    clinicA = me.json.clinics[0];
  });

  await test("Demo por função: recepção, enfermagem e médico entram com o acesso certo; dia demo, problemas e perfil", async () => {
    const entrar = async (as) => {
      const r = await httpJson("/api/auth/demo-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(as ? { as } : {}) });
      return { status: r.status, json: r.json, H: { "Content-Type": "application/json", Cookie: (r.headers.get("set-cookie") || "").split(";")[0] } };
    };
    assert.equal((await entrar("faxina")).status, 400);
    const rec = await entrar("recepcao");
    const enf = await entrar("enfermagem");
    const med = await entrar("medico");
    for (const [x, acc] of [[rec, "recepcao"], [enf, "enfermagem"], [med, "profissional"]]) {
      assert.equal(x.status, 200, JSON.stringify(x.json));
      const me = await httpJson("/api/auth/me", { headers: x.H });
      const c = me.json.clinics.find((k) => k.id === "cli_helena");
      assert.deepEqual(c.accesses, [acc]);
    }
    // Dia demo: tem gente na fila hoje (e não duplica num segundo login).
    const fila = await httpJson("/api/admin/fila", { headers: med.H });
    assert.equal(fila.status, 200);
    const n1 = db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE id LIKE 'apt_demo_%'").get().n;
    await entrar("medico");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE id LIKE 'apt_demo_%'").get().n, n1);

    // Problemas: médico resolve e o histórico guarda; enfermagem só vê; recepção não vê.
    const pid = db.prepare("SELECT id FROM patients WHERE clinic_id = 'cli_helena' ORDER BY id LIMIT 1").get().id;
    const novo = await httpJson(`/api/admin/patients/${pid}/problemas`, { method: "POST", headers: med.H, body: JSON.stringify({ label: "Dor lombar" }) });
    assert.equal(novo.status, 201, JSON.stringify(novo.json));
    const prob = novo.json.problems.find((p) => p.label === "Dor lombar");
    assert.equal(prob.status, "pendente");
    const res = await httpJson(`/api/admin/patients/${pid}/problemas/${prob.id}`, { method: "PATCH", headers: med.H, body: JSON.stringify({ status: "resolvido", note: "Melhorou" }) });
    const done = res.json.problems.find((p) => p.id === prob.id);
    assert.equal(done.status, "resolvido");
    assert.ok(done.resolvedAt);
    assert.deepEqual(done.history.map((h) => h.action), ["aberto", "resolvido"]);
    assert.equal(done.history[1].by, "Dr. Rafael Nogueira");
    assert.equal((await httpJson(`/api/admin/patients/${pid}/problemas`, { headers: enf.H })).status, 200);
    assert.equal((await httpJson(`/api/admin/patients/${pid}/problemas/${prob.id}`, { method: "PATCH", headers: enf.H, body: JSON.stringify({ status: "pendente" }) })).status, 403);
    assert.equal((await httpJson(`/api/admin/patients/${pid}/problemas`, { headers: rec.H })).status, 403);
    // Evolução com CID abre o problema sozinha.
    const ev = await httpJson(`/api/admin/patients/${pid}/notes`, { method: "POST", headers: med.H, body: JSON.stringify({ subjective: "Pressão alta", cidCode: "I10", cidLabel: "Hipertensão essencial" }) });
    assert.equal(ev.status, 201, JSON.stringify(ev.json));
    const lista = await httpJson(`/api/admin/patients/${pid}/problemas`, { headers: med.H });
    assert.ok(lista.json.problems.some((p) => p.cidCode === "I10" && p.status === "pendente"));

    // Meu perfil: o médico muda a própria sala; recepção não mexe em agenda de ninguém.
    const perf = await httpJson("/api/admin/me/perfil", { method: "PUT", headers: med.H, body: JSON.stringify({ name: "Dr. Rafael Nogueira", professional: { roomName: "Consultório 07", slotIntervalMin: 20 } }) });
    assert.equal(perf.status, 200, JSON.stringify(perf.json));
    assert.equal(perf.json.professional.roomName, "Consultório 07");
    assert.equal(db.prepare("SELECT slot_interval_min FROM professionals WHERE id = 'prof_rafael'").get().slot_interval_min, 20);
    assert.equal((await httpJson("/api/admin/me/perfil", { method: "PUT", headers: med.H, body: JSON.stringify({ professional: { slotIntervalMin: 7 } }) })).status, 400);
    const pr = await httpJson("/api/admin/me/perfil", { headers: rec.H });
    assert.equal(pr.status, 200);
    assert.equal(pr.json.professional, null);

    // Consulta SUS no consultório; recepção fora.
    assert.equal((await httpJson("/api/admin/sus/cids/I10", { headers: rec.H })).status, 403);
    if (temSus) {
      assert.equal((await httpJson("/api/admin/sus/cids/I10", { headers: med.H })).status, 200);
      const val = await httpJson("/api/admin/sus/validate", { method: "POST", headers: med.H, body: JSON.stringify({ codigo: "0301010072", idade: 40, sexo: "F" }) });
      assert.equal(val.status, 200);
    }
  });

  await test("Recepção recebe: gera Pix da consulta (QR + copia e cola), confirma, recebe em dinheiro e fecha o caixa do dia", async () => {
    const entrar = async (as) => {
      const r = await httpJson("/api/auth/demo-login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ as }) });
      return { "Content-Type": "application/json", Cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
    };
    const rec = await entrar("recepcao");
    const enf = await entrar("enfermagem");
    db.prepare("UPDATE clinics SET pix_key = COALESCE(NULLIF(pix_key, ''), 'financeiro@helena.test') WHERE id = 'cli_helena'").run();
    const fila = await httpJson("/api/admin/fila", { headers: rec });
    const [a, b] = fila.json.items.filter((i) => i.patient && i.priceCents > 0 && (i.paidCents || 0) < i.priceCents);
    assert.ok(a && b, "precisa de dois atendimentos com valor em aberto");
    assert.equal(typeof a.paidCents, "number");
    const antes = (await httpJson("/api/admin/caixa/hoje", { headers: rec })).json.totalCents;

    // Pix: QR + copia e cola; gerar de novo com o mesmo valor reaproveita a mesma cobrança.
    const pix = await httpJson(`/api/admin/fila/${a.id}/pix`, { method: "POST", headers: rec, body: JSON.stringify({ amountCents: 15000 }) });
    assert.equal(pix.status, 201, JSON.stringify(pix.json));
    assert.ok(pix.json.pix.payload.startsWith("000201"));
    assert.ok(pix.json.pix.qrDataUrl.startsWith("data:image/png"));
    const pix2 = await httpJson(`/api/admin/fila/${a.id}/pix`, { method: "POST", headers: rec, body: JSON.stringify({ amountCents: 15000 }) });
    assert.equal(pix2.json.transactionId, pix.json.transactionId);
    const pend = db.prepare("SELECT status, method, amount_cents FROM transactions WHERE id = ?").get(pix.json.transactionId);
    assert.equal(pend.status, "pending");
    // Caiu: confirma a mesma cobrança, sem lançar outra.
    const ok = await httpJson(`/api/admin/fila/${a.id}/pagamento`, { method: "POST", headers: rec, body: JSON.stringify({ method: "pix", transactionId: pix.json.transactionId }) });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.transactionId, pix.json.transactionId);
    assert.equal(db.prepare("SELECT status FROM transactions WHERE id = ?").get(pix.json.transactionId).status, "paid");

    // Gerou Pix mas o paciente pagou em dinheiro: o Pix pendente é cancelado.
    const pixB = await httpJson(`/api/admin/fila/${b.id}/pix`, { method: "POST", headers: rec, body: JSON.stringify({ amountCents: 9000 }) });
    const din = await httpJson(`/api/admin/fila/${b.id}/pagamento`, { method: "POST", headers: rec, body: JSON.stringify({ method: "dinheiro", amountCents: 9000 }) });
    assert.equal(din.status, 201);
    assert.equal(db.prepare("SELECT status FROM transactions WHERE id = ?").get(pixB.json.transactionId).status, "cancelled");

    // Caixa do dia: entrou 150 no Pix e 90 em dinheiro; a fila mostra o que já foi pago.
    const cx = await httpJson("/api/admin/caixa/hoje", { headers: rec });
    assert.equal(cx.status, 200);
    assert.equal(cx.json.totalCents - antes, 24000);
    assert.ok(cx.json.porForma.dinheiro >= 9000);
    const depois = (await httpJson("/api/admin/fila", { headers: rec })).json.items.find((i) => i.id === b.id);
    assert.equal(depois.paidCents - (b.paidCents || 0), 9000);

    // Enfermagem não mexe no caixa; valor inválido é recusado.
    assert.equal((await httpJson("/api/admin/caixa/hoje", { headers: enf })).status, 403);
    assert.equal((await httpJson(`/api/admin/fila/${a.id}/pix`, { method: "POST", headers: enf, body: JSON.stringify({ amountCents: 1000 }) })).status, 403);
    assert.equal((await httpJson(`/api/admin/fila/${a.id}/pix`, { method: "POST", headers: rec, body: JSON.stringify({ amountCents: 50 }) })).status, 400);
  });
  await test("Fluxo E2E completo: Agendamento Publico -> Double-Booking 409 -> Confirmacao -> Triagem -> ICS -> Proposta -> Pix -> Metricas Hormozi", async () => {
    const pub = await httpJson(`/api/public/clinic/${clinicA.slug}`);
    assert.equal(pub.status, 200);
    assert.ok(pub.json.services.length > 0);
    assert.ok(pub.json.professionals.length > 0);

    const svc = pub.json.services[0];
    const prof = pub.json.professionals[0];
    const slotsRes = await httpJson(
      `/api/public/clinic/${clinicA.slug}/slots?serviceId=${svc.id}&professionalId=${prof.id}&days=14`,
    );
    assert.equal(slotsRes.status, 200);
    const freeSlot = (slotsRes.json.slots || []).find((s) => s.available !== false);
    assert.ok(freeSlot, "Deveria existir ao menos 1 horario livre nos proximos 14 dias");

    const bookRes = await httpJson(`/api/public/clinic/${clinicA.slug}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.id,
        professionalId: prof.id,
        startsAt: freeSlot.startsAt,
        patientName: "Paciente Teste E2E",
        patientPhone: "11988776655",
        patientEmail: "e2e@pulso.test",
        chiefComplaint: "Dor lombar ha 3 dias",
      }),
    });
    assert.equal(bookRes.status, 201, JSON.stringify(bookRes.json));
    assert.equal(bookRes.json.ok, true);
    const aptId = bookRes.json.appointment.id;
    const patientId = bookRes.json.patient.id;
    const confirmToken = bookRes.json.appointment.confirmToken;
    const triageToken = bookRes.json.appointment.triageToken;
    if (svc.depositCents > 0) {
      assert.ok(bookRes.json.pix?.payload, "Deveria gerar payload Pix EMVCo");
      assert.equal(verifyPixPayload(bookRes.json.pix.payload), true);
    }

    const dupRes = await httpJson(`/api/public/clinic/${clinicA.slug}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        serviceId: svc.id,
        professionalId: prof.id,
        startsAt: freeSlot.startsAt,
        patientName: "Outro Paciente Conflito",
        patientPhone: "11977665544",
      }),
    });
    assert.equal(dupRes.status, 409, "Double-booking precisa retornar 409");

    // "Pago tudo na clínica": a clínica deixa, o paciente escolhe, e não sai sinal nem Pix.
    const comSinal = pub.json.services.find((x) => x.depositCents > 0);
    if (comSinal && pub.json.clinic.depositRequired) {
      assert.equal(pub.json.clinic.payAtClinic, true);
      const sl = await httpJson(`/api/public/clinic/${clinicA.slug}/slots?serviceId=${comSinal.id}&professionalId=${prof.id}&days=14`);
      const livre = (sl.json.slots || []).filter((x) => x.available !== false && x.startsAt !== freeSlot.startsAt)[0];
      const naClinica = await httpJson(`/api/public/clinic/${clinicA.slug}/book`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceId: comSinal.id, professionalId: prof.id, startsAt: livre.startsAt, patientName: "Paga Na Clinica", patientPhone: "11966554433", pagarNaClinica: true }),
      });
      assert.equal(naClinica.status, 201, JSON.stringify(naClinica.json));
      assert.equal(db.prepare("SELECT deposit_cents FROM appointments WHERE id = ?").get(naClinica.json.appointment.id).deposit_cents, 0);
      assert.ok(!naClinica.json.pix?.payload, "sem sinal, sem Pix");
    }

    const conf = await httpJson(`/api/public/confirm/${confirmToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "confirm" }),
    });
    assert.equal(conf.status, 200);
    assert.equal(conf.json.ok, true);

    const tri = await httpJson(`/api/public/triage/${triageToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chiefComplaint: "Dor lombar intensa",
        allergies: "Dipirona",
        medications: "Nenhum",
        consentLgpd: true,
      }),
    });
    assert.equal(tri.status, 200);
    assert.equal(tri.json.ok, true);

    const icsRes = await httpJson(`/api/public/appointment/${confirmToken}/ics`);
    assert.equal(icsRes.status, 200);
    assert.ok(icsRes.text.includes("BEGIN:VCALENDAR"));

    const propCreate = await httpJson(`/api/admin/patients/${patientId}/proposals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
      body: JSON.stringify({
        title: "Plano Completo E2E",
        totalCents: 120000,
        depositCents: 20000,
        items: [{ name: svc.name, qty: 2, unitPriceCents: 60000 }],
      }),
    });
    assert.equal(propCreate.status, 201, JSON.stringify(propCreate.json));
    const propToken = propCreate.json.proposal?.token || propCreate.json.proposal?.publicToken;
    assert.ok(propToken, `Proposal sem token: ${JSON.stringify(propCreate.json.proposal)}`);

    const propAccept = await httpJson(`/api/public/proposal/${propToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "accept" }),
    });
    assert.equal(propAccept.status, 200);
    assert.equal(propAccept.json.ok, true);

    const beforeOv = await httpJson("/api/admin/overview", {
      headers: { Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
    });
    assert.equal(beforeOv.status, 200);

    const depConf = await httpJson(`/api/admin/appointments/${aptId}/confirm-deposit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
      body: "{}",
    });
    assert.equal(depConf.status, 200);

    const afterOv = await httpJson("/api/admin/overview", {
      headers: { Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
    });
    assert.equal(afterOv.status, 200);
    assert.ok(
      afterOv.json.kpis.received30dCents >= beforeOv.json.kpis.received30dCents,
      "Receita recebida deve refletir baixa do Pix",
    );

    // TV: sem o código não mostra a fila; com o código que o painel entrega, mostra.
    assert.equal((await httpJson(`/api/public/tv/${clinicA.slug}`)).status, 401);
    const chave = await httpJson(`/api/admin/tv/chave?slug=${clinicA.slug}`, { headers: { Cookie: adminCookie, "X-Clinic-Id": clinicA.id } });
    assert.equal(chave.status, 200, JSON.stringify(chave.json));
    const tvRes = await httpJson(`/api/public/tv/${clinicA.slug}?k=${encodeURIComponent(chave.json.key)}`);
    assert.equal(tvRes.status, 200);
    assert.equal(tvRes.json.clinic.slug, clinicA.slug);
    assert.equal((await httpJson(`/api/public/tv/${clinicA.slug}?k=${"x".repeat(chave.json.key.length)}`)).status, 401);
  });

  await test("Isolamento Multi-Clinica: clonar clinica B nao vaza pacientes da clinica A", async () => {
    const cloneRes = await httpJson("/api/admin/agency/clinics/clone", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
      body: JSON.stringify({
        name: "Clinica Isolamento Sul",
        specialty: "Odontologia",
        city: "Curitiba",
        state: "PR",
      }),
    });
    assert.equal(cloneRes.status, 201, JSON.stringify(cloneRes.json));
    clinicB = cloneRes.json.clinic;
    assert.ok(clinicB && clinicB.id !== clinicA.id);

    const listB = await httpJson("/api/admin/patients", {
      headers: { Cookie: adminCookie, "X-Clinic-Id": clinicB.id },
    });
    assert.equal(listB.status, 200);
    const leaked = (listB.json.patients || []).some((p) => p.name === "Paciente Teste E2E");
    assert.equal(leaked, false, "Paciente da Clinica A jamais pode aparecer na Clinica B");
  });

  await test("API v1: cria chave pls_live_, autentica via Bearer e executa endpoints v1", async () => {
    const keyRes = await httpJson("/api/admin/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
      body: JSON.stringify({ name: "Teste Integracao", scopes: ["read", "write"] }),
    });
    assert.equal(keyRes.status, 201, JSON.stringify(keyRes.json));
    const apiKeySecret = typeof keyRes.json.apiKey === "string" ? keyRes.json.apiKey : keyRes.json.secret;
    assert.ok(apiKeySecret && apiKeySecret.startsWith("pls_live_"), JSON.stringify(keyRes.json));

    const v1Clinic = await httpJson("/api/v1/clinic", {
      headers: { Authorization: `Bearer ${apiKeySecret}` },
    });
    assert.equal(v1Clinic.status, 200);
    assert.equal(v1Clinic.json.clinic.id, clinicA.id);

    const v1Pix = await httpJson("/api/v1/pix/charge", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKeySecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ description: "Cobranca API v1", amountCents: 9900 }),
    });
    assert.equal(v1Pix.status, 201, JSON.stringify(v1Pix.json));
    assert.equal(verifyPixPayload(v1Pix.json.pix.payload), true);

    const v1Rec = await httpJson("/api/v1/recovery", {
      headers: { Authorization: `Bearer ${apiKeySecret}` },
    });
    assert.equal(v1Rec.status, 200);

    const v1Fin = await httpJson("/api/v1/finance/summary", {
      headers: { Authorization: `Bearer ${apiKeySecret}` },
    });
    assert.equal(v1Fin.status, 200);
  });

  await test("API v1 agenda: horários livres, agenda, remarca, cancela, conciliação por updatedSince e escopo/clínica", async () => {
    const criar = async (scopes) => {
      const r = await httpJson("/api/admin/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id },
        body: JSON.stringify({ name: `Agenda ${scopes.join("+")}`, scopes }),
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.apiKey;
    };
    const chave = await criar(["read", "write"]);
    const leitura = await criar(["read"]);
    const api = (caminho, { metodo = "GET", corpo, k = chave } = {}) =>
      httpJson(`/api/v1${caminho}`, {
        method: metodo,
        headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
        body: corpo ? JSON.stringify(corpo) : undefined,
      });

    const livres = await api(`/slots?date=${addDaysToDateStr(getSaoPauloTodayDateStr(), 1)}&days=14`);
    assert.equal(livres.status, 200, JSON.stringify(livres.json));
    const prof = livres.json.slots[0]?.professionalIds[0];
    const doProf = livres.json.slots.filter((x) => x.professionalIds.includes(prof));
    assert.ok(doProf.length >= 3, "há horários livres");
    const [s1, s2, s3] = [doProf[0], doProf[doProf.length - 1], doProf[Math.floor(doProf.length / 2)]];
    assert.equal((await api("/slots?serviceId=srv_inexistente")).status, 404);

    const nova = await api("/appointments", { metodo: "POST", corpo: { startsAt: s1.startsAt, professionalId: prof, patientName: "Paciente API Agenda", patientPhone: "11977776666" } });
    assert.equal(nova.status, 201, JSON.stringify(nova.json));
    const id = nova.json.appointment.id;
    const depois = await api(`/slots?date=${s1.date}&professionalId=${prof}&durationMin=${livres.json.durationMin}`);
    assert.ok(!depois.json.slots.some((x) => x.startsAt === s1.startsAt), "horário ocupado sai da lista");

    const outra = await api("/appointments", { metodo: "POST", corpo: { startsAt: s3.startsAt, professionalId: prof, patientName: "Outro Paciente API", patientPhone: "11977775555" } });
    assert.equal(outra.status, 201, JSON.stringify(outra.json));
    const conflito = await api(`/appointments/${id}/reschedule`, { metodo: "POST", corpo: { startsAt: s3.startsAt } });
    assert.equal(conflito.status, 409);
    assert.equal(conflito.json.code, "SLOT_CONFLICT");

    const remarcada = await api(`/appointments/${id}/reschedule`, { metodo: "POST", corpo: { startsAt: s2.startsAt } });
    assert.equal(remarcada.status, 200, JSON.stringify(remarcada.json));
    assert.equal(remarcada.json.appointment.startsAt, s2.startsAt);

    assert.equal((await api(`/appointments/${id}/cancel`, { metodo: "POST", corpo: {}, k: leitura })).status, 403, "chave só de leitura não cancela");
    const marco = new Date(Date.now() - 1000).toISOString();
    const cancelada = await api(`/appointments/${id}/cancel`, { metodo: "POST", corpo: { reason: "Paciente pediu pelo WhatsApp" } });
    assert.equal(cancelada.status, 200, JSON.stringify(cancelada.json));
    assert.equal(cancelada.json.appointment.status, "cancelled");
    const deNovo = await api(`/appointments/${id}/cancel`, { metodo: "POST", corpo: {} });
    assert.equal(deNovo.status, 409);
    assert.equal(deNovo.json.code, "INVALID_STATUS");
    assert.equal((await api(`/appointments/${id}/reschedule`, { metodo: "POST", corpo: { startsAt: s1.startsAt } })).status, 409);

    const mudou = await api(`/appointments?updatedSince=${encodeURIComponent(marco)}`);
    assert.equal(mudou.status, 200);
    const linha = mudou.json.appointments.find((a) => a.id === id);
    assert.ok(linha && linha.status === "cancelled" && linha.updatedAt, "conciliação traz a cancelada");
    assert.equal((await api("/appointments?updatedSince=ontem")).status, 400);

    const daOutra = db.prepare("SELECT id FROM appointments WHERE clinic_id <> ? AND status IN ('scheduled','confirmed') LIMIT 1").get(clinicA.id);
    if (daOutra) assert.equal((await api(`/appointments/${daOutra.id}/cancel`, { metodo: "POST", corpo: {} })).status, 404, "não mexe em outra clínica");
  });

  // ======================================================================
  // SEGURANCA: cada teste abaixo e um ataque que precisa FALHAR.
  // ======================================================================

  function createUserWithClinic(email, password, { legacyHash = false } = {}) {
    const userId = `usr_${crypto.randomBytes(6).toString("hex")}`;
    const clinicId = `cli_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO clinics (id, slug, name, specialty, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(clinicId, clinicId.replace("_", "-"), `Clinica de ${email}`, "Teste", now, now);
    let hash = hashPassword(password);
    if (legacyHash) {
      const salt = crypto.randomBytes(16).toString("hex");
      hash = `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString("hex")}`;
    }
    db.prepare(
      "INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, ?, ?, ?, 'owner', ?, 1, ?)",
    ).run(userId, email, email, hash, clinicId, now);
    db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(
      userId,
      clinicId,
      now,
    );
    return { userId, clinicId };
  }

  async function loginAs(email, password) {
    const res = await httpJson("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    return { ...res, cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
  }

  let intruder = null;
  let intruderCookie = "";

  await test("Seguranca: usuario de outra clinica NAO acessa, lista, clona nem apaga a clinica A", async () => {
    intruder = createUserWithClinic("intruso@teste.com", "senha-do-intruso-123");
    const login = await loginAs("intruso@teste.com", "senha-do-intruso-123");
    assert.equal(login.status, 200, JSON.stringify(login.json));
    intruderCookie = login.cookie;
    assert.ok(login.json.clinics.every((c) => c.id !== clinicA.id), "Clinica A nao pode aparecer na lista do intruso");

    for (const url of ["/api/admin/patients", "/api/admin/overview", "/api/admin/context", "/api/admin/recovery"]) {
      const viaHeader = await httpJson(url, { headers: { Cookie: intruderCookie, "X-Clinic-Id": clinicA.id } });
      assert.equal(viaHeader.status, 403, `${url} via header deveria dar 403`);
      const viaQuery = await httpJson(`${url}?clinicId=${clinicA.slug}`, { headers: { Cookie: intruderCookie } });
      assert.equal(viaQuery.status, 403, `${url} via query deveria dar 403`);
    }

    const own = await httpJson("/api/admin/patients", { headers: { Cookie: intruderCookie } });
    assert.equal(own.status, 200);
    assert.ok(!(own.json.patients || []).some((p) => p.clinicId === clinicA.id || p.clinic_id === clinicA.id));

    const agency = await httpJson("/api/admin/agency/clinics", { headers: { Cookie: intruderCookie } });
    assert.equal(agency.status, 200);
    assert.ok(agency.json.clinics.every((c) => c.id !== clinicA.id), "Agencia nao pode listar clinica alheia");

    const del = await httpJson(`/api/admin/agency/clinics/${clinicA.id}`, {
      method: "DELETE",
      headers: { Cookie: intruderCookie },
    });
    assert.equal(del.status, 403);
    assert.ok(db.prepare("SELECT id FROM clinics WHERE id = ?").get(clinicA.id), "Clinica A tem que continuar existindo");

    const clone = await httpJson("/api/admin/agency/clinics/clone", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: intruderCookie },
      body: JSON.stringify({ name: "Clone Pirata", sourceClinicId: clinicA.id, cloneSampleData: true }),
    });
    assert.equal(clone.status, 201);
    assert.notEqual(clone.json.clonedFrom, clinicA.id, "Nao pode clonar clinica alheia");

    const denied = db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ? AND action = 'access.denied_clinic'")
      .get(intruder.userId).n;
    assert.ok(denied >= 8, "Tentativas de invasao precisam ficar na auditoria");
  });

  await test("Seguranca: CSRF de outro site e bloqueado, mesma origem passa", async () => {
    const evil = await httpJson("/api/admin/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: intruderCookie, Origin: "https://site-malicioso.com" },
      body: JSON.stringify({ name: "roubada" }),
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.json.code, "CSRF_BLOCKED");

    const crossSite = await httpJson("/api/auth/logout-all", {
      method: "POST",
      headers: { Cookie: intruderCookie, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);

    const same = await httpJson("/api/admin/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: intruderCookie, Origin: BASE },
      body: JSON.stringify({ name: "legitima" }),
    });
    assert.equal(same.status, 201, JSON.stringify(same.json));
  });

  await test("Seguranca: forca bruta trava a conta e X-Forwarded-For forjado nao burla o limite", async () => {
    createUserWithClinic("alvo@teste.com", "senha-correta-do-alvo");
    for (let i = 0; i < 8; i++) {
      const r = await httpJson("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.0.0.${i}` },
        body: JSON.stringify({ email: "alvo@teste.com", password: `chute-${i}` }),
      });
      assert.equal(r.status, 401);
    }
    const locked = await loginAs("alvo@teste.com", "senha-correta-do-alvo");
    assert.equal(locked.status, 429, "Depois de 8 erros a conta trava, mesmo com a senha certa");

    const ghost = await loginAs("nao-existe@teste.com", "qualquer");
    assert.equal(ghost.status, 401);
    assert.equal(ghost.json.error, "E-mail ou senha incorretos.", "Mesma mensagem para e-mail inexistente");
  });

  await test("Seguranca: senha antiga e re-hasheada (scrypt2 N=2^17) e cookie e HttpOnly+SameSite=Strict", async () => {
    const legacy = createUserWithClinic("legado@teste.com", "senha-legada-123", { legacyHash: true });
    const r = await loginAs("legado@teste.com", "senha-legada-123");
    assert.equal(r.status, 200);
    const setCookie = r.headers.get("set-cookie") || "";
    assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict"));
    const stored = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(legacy.userId).password_hash;
    assert.ok(stored.startsWith("scrypt2$131072$"), stored.slice(0, 20));
  });

  await test("Seguranca: headers (CSP, nosniff, frame) e trocar senha derruba as outras sessoes", async () => {
    const res = await fetch(BASE + "/api/health");
    assert.ok((res.headers.get("content-security-policy") || "").includes("script-src 'self'"));
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(res.headers.get("x-powered-by"), null);

    const second = await loginAs("intruso@teste.com", "senha-do-intruso-123");
    const weak = await httpJson("/api/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: second.cookie },
      body: JSON.stringify({ currentPassword: "senha-do-intruso-123", newPassword: "123" }),
    });
    assert.equal(weak.status, 400);
    const change = await httpJson("/api/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: second.cookie },
      body: JSON.stringify({ currentPassword: "senha-do-intruso-123", newPassword: "nova-senha-bem-forte" }),
    });
    assert.equal(change.status, 200);
    const oldSession = await httpJson("/api/auth/me", { headers: { Cookie: intruderCookie } });
    assert.equal(oldSession.json.authenticated, false, "Sessao antiga tem que cair");
    const thisSession = await httpJson("/api/auth/me", { headers: { Cookie: second.cookie } });
    assert.equal(thisSession.json.authenticated, true);
  });

  await test("Seguranca: em producao o login demo some e a conta de senha publica e desativada", async () => {
    const prev = process.env.PULSO_DEMO;
    process.env.PULSO_DEMO = "0";
    try {
      const demo = await httpJson("/api/auth/demo-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(demo.status, 403);
      hardenInstallation(db, { log: {} });
      const row = db.prepare("SELECT active FROM users WHERE email = 'admin@pulso.clinic'").get();
      assert.equal(row.active, 0, "Conta demo com senha publica tem que ser desativada");
      const me = await httpJson("/api/auth/me", { headers: { Cookie: adminCookie } });
      assert.equal(me.json.authenticated, false, "Sessoes da conta demo caem junto");
      const setup = await httpJson("/api/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Invasor", email: "x@x.com", password: "senha-longa-123" }),
      });
      assert.equal(setup.status, 409, "Setup nao pode ser refeito numa instalacao que ja tem usuarios");
    } finally {
      if (prev === undefined) delete process.env.PULSO_DEMO;
      else process.env.PULSO_DEMO = prev;
    }
  });

  // ======================================================================
  // WHATSAPP: Conversas + Conexoes
  // ======================================================================
  const owner = { email: "dona@clinica-a.com", password: "senha-da-dona-123" };
  let ownerCookie = "";
  let waToken = "";

  await test("WhatsApp: credenciais criptografadas no banco e segredo nunca volta para a tela", async () => {
    const ownerId = `usr_${crypto.randomBytes(6).toString("hex")}`;
    db.prepare(
      "INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, 'Dona A', ?, ?, 'owner', ?, 1, ?)",
    ).run(ownerId, owner.email, hashPassword(owner.password), clinicA.id, new Date().toISOString());
    db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(
      ownerId,
      clinicA.id,
      new Date().toISOString(),
    );
    ownerCookie = (await loginAs(owner.email, owner.password)).cookie;
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };

    const bad = await httpJson("/api/admin/whatsapp/config", {
      method: "PUT",
      headers: H,
      body: JSON.stringify({ provider: "meta", fields: { phoneNumberId: "123" } }),
    });
    assert.equal(bad.status, 400, "Token obrigatorio");

    const save = await httpJson("/api/admin/whatsapp/config", {
      method: "PUT",
      headers: H,
      body: JSON.stringify({
        provider: "meta",
        fields: { phoneNumberId: "998877", token: "EAAG-SEGREDO-META", verifyToken: "verifica-123", appSecret: "app-secret-xyz" },
      }),
    });
    assert.equal(save.status, 200, JSON.stringify(save.json));
    const meta = save.json.providers.meta.fields;
    assert.equal(meta.find((f) => f.key === "token").value, "", "Segredo nao pode voltar para a tela");
    assert.equal(meta.find((f) => f.key === "token").configured, true);
    assert.equal(meta.find((f) => f.key === "phoneNumberId").value, "998877");

    const raw = db.prepare("SELECT config_enc FROM wa_connections WHERE clinic_id = ?").get(clinicA.id).config_enc;
    assert.ok(raw.startsWith("enc1:") && !raw.includes("SEGREDO") && !raw.includes("998877"), "Banco so guarda cifrado");

    // Salvar de novo sem o token mantem o token antigo.
    const keep = await httpJson("/api/admin/whatsapp/config", {
      method: "PUT",
      headers: H,
      body: JSON.stringify({ provider: "meta", fields: { phoneNumberId: "998877", token: "" } }),
    });
    assert.equal(keep.status, 200);
    assert.equal(keep.json.providers.meta.fields.find((f) => f.key === "token").configured, true);

    const cfg = await httpJson("/api/admin/whatsapp/config", { headers: { Cookie: ownerCookie } });
    waToken = new URL(cfg.json.webhook.url).searchParams.get("token");
    assert.ok(waToken.startsWith("pwh_"));
  });

  await test("WhatsApp: webhook exige token/assinatura, aceita Meta e gateways, ignora grupo e repeticao", async () => {
    const hook = `/api/public/whatsapp/${clinicA.id}/webhook`;
    const J = { "Content-Type": "application/json" };

    const noAuth = await httpJson(hook, { method: "POST", headers: J, body: JSON.stringify({ phone: "5511900000001", text: { message: "oi" } }) });
    assert.equal(noAuth.status, 401);

    const verify = await httpJson(`${hook}?hub.mode=subscribe&hub.verify_token=verifica-123&hub.challenge=777`);
    assert.equal(verify.status, 200);
    assert.equal(verify.text, "777");
    const verifyBad = await httpJson(`${hook}?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=777`);
    assert.equal(verifyBad.status, 403);

    // Paciente do seed (5511988124401) escreve pela API oficial, com assinatura HMAC da Meta.
    const metaBody = JSON.stringify({
      entry: [{ changes: [{ value: {
        contacts: [{ wa_id: "5511988124401", profile: { name: "Paciente Seed" } }],
        messages: [{ from: "5511988124401", id: "wamid.META1", text: { body: "Bom dia, quero remarcar" } }],
      } }] }],
    });
    const sig = "sha256=" + crypto.createHmac("sha256", "app-secret-xyz").update(metaBody).digest("hex");
    const metaOk = await httpJson(hook, { method: "POST", headers: { ...J, "X-Hub-Signature-256": sig }, body: metaBody });
    assert.equal(metaOk.status, 200, JSON.stringify(metaOk.json));
    assert.equal(metaOk.json.received, 1);
    const metaForged = await httpJson(hook, {
      method: "POST",
      headers: { ...J, "X-Hub-Signature-256": "sha256=" + "0".repeat(64) },
      body: metaBody,
    });
    assert.equal(metaForged.status, 401, "Assinatura falsa e recusada");

    // Mesmo paciente, sem o 9o digito (formato que o WhatsApp as vezes manda), via Evolution.
    const evo = await httpJson(`${hook}?token=${waToken}`, {
      method: "POST",
      headers: J,
      body: JSON.stringify({ data: { key: { remoteJid: "551188124401@s.whatsapp.net", id: "EVO1" }, message: { conversation: "Pode ser quinta?" } } }),
    });
    assert.equal(evo.json.received, 1);
    const dup = await httpJson(`${hook}?token=${waToken}`, {
      method: "POST",
      headers: J,
      body: JSON.stringify({ data: { key: { remoteJid: "551188124401@s.whatsapp.net", id: "EVO1" }, message: { conversation: "Pode ser quinta?" } } }),
    });
    assert.equal(dup.json.received, 0, "Reentrega nao duplica");
    const group = await httpJson(`${hook}?token=${waToken}`, {
      method: "POST",
      headers: J,
      body: JSON.stringify({ data: { key: { remoteJid: "120363@g.us", id: "G1" }, message: { conversation: "grupo" } } }),
    });
    assert.equal(group.json.received, 0, "Grupo nao vira conversa");

    const list = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } });
    const conv = list.json.conversations.filter((c) => c.phone.endsWith("88124401"));
    assert.equal(conv.length, 1, "Com e sem 9o digito e a mesma conversa");
    assert.equal(conv[0].unreadCount, 2);
    assert.ok(conv[0].patientId, "Vinculou sozinho ao paciente pelo telefone");

    const msgs = await httpJson(`/api/admin/whatsapp/conversations/${conv[0].id}/messages`, { headers: { Cookie: ownerCookie } });
    assert.deepEqual(msgs.json.messages.map((m) => m.body), ["Bom dia, quero remarcar", "Pode ser quinta?"]);
    const after = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } });
    assert.equal(after.json.conversations.find((c) => c.id === conv[0].id).unreadCount, 0, "Abrir marca como lida");
  });

  await test("WhatsApp: outra clinica nao le conversas nem injeta mensagem com o proprio token", async () => {
    const intruderNow = (await loginAs("intruso@teste.com", "nova-senha-bem-forte")).cookie;
    const read = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: intruderNow, "X-Clinic-Id": clinicA.id } });
    assert.equal(read.status, 403);
    const mine = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: intruderNow } });
    assert.equal(mine.status, 200);
    assert.equal(mine.json.conversations.length, 0);
    const convA = db.prepare("SELECT id FROM wa_contacts WHERE clinic_id = ? LIMIT 1").get(clinicA.id);
    const peek = await httpJson(`/api/admin/whatsapp/conversations/${convA.id}/messages`, { headers: { Cookie: intruderNow } });
    assert.equal(peek.status, 404, "Id de conversa alheia nao abre");

    const cfgB = await httpJson("/api/admin/whatsapp/config", { headers: { Cookie: intruderNow } });
    const tokenB = new URL(cfgB.json.webhook.url).searchParams.get("token");
    const inject = await httpJson(`/api/public/whatsapp/${clinicA.id}/webhook?token=${tokenB}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "5511900000009", text: { message: "injetada" } }),
    });
    assert.equal(inject.status, 401, "Token de uma clinica nao vale na outra");

    const traversal = await httpJson("/api/admin/whatsapp/media/..%2F..%2Fpulso.sqlite", { headers: { Cookie: ownerCookie } });
    assert.equal(traversal.status, 404);
  });

  await test("WhatsApp: envio via gateway (WAHA), falha fica registrada e Pix sai com copia e cola valido", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const received = [];
    const gw = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        received.push({ url: req.url, key: req.headers["x-api-key"], body: JSON.parse(b || "{}") });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    gw.listen(0, "127.0.0.1");
    await new Promise((r) => gw.once("listening", r));
    try {
      const created = await httpJson("/api/admin/whatsapp/conversations", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ phone: "(11) 97777-6666", name: "Lead Novo" }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const convId = created.json.conversation.id;
      assert.equal(created.json.conversation.phone, "5511977776666");

      // Meta configurada mas sem rede real: a mensagem fica salva como "nao enviada" com motivo.
      await httpJson("/api/admin/whatsapp/config", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "waha", fields: { url: "notaurl" } }),
      }).then((r) => assert.equal(r.status, 400, "URL invalida e recusada"));

      await httpJson("/api/admin/whatsapp/provider", { method: "POST", headers: H, body: JSON.stringify({ provider: "baileys" }) });
      const offline = await httpJson(`/api/admin/whatsapp/conversations/${convId}/messages`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ text: "Oi! Tudo bem?" }),
      });
      assert.equal(offline.status, 201);
      assert.equal(offline.json.message.status, "failed");
      assert.ok(offline.json.message.error.includes("QR"));

      const saveWaha = await httpJson("/api/admin/whatsapp/config", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "waha", fields: { url: `http://127.0.0.1:${gw.address().port}`, apiKey: "waha-key" } }),
      });
      assert.equal(saveWaha.status, 200);
      const status = await httpJson("/api/admin/whatsapp/status", { headers: { Cookie: ownerCookie } });
      assert.equal(status.json.provider, "waha");
      assert.equal(status.json.status, "connected");

      const sent = await httpJson(`/api/admin/whatsapp/conversations/${convId}/messages`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ text: "Sua consulta está confirmada." }),
      });
      assert.equal(sent.json.message.status, "sent", JSON.stringify(sent.json));
      assert.equal(sent.json.message.author, "Dona A");
      assert.equal(received.at(-1).url, "/api/sendText");
      assert.equal(received.at(-1).key, "waha-key");
      assert.equal(received.at(-1).body.chatId, "5511977776666@c.us");

      const pix = await httpJson(`/api/admin/whatsapp/conversations/${convId}/pix`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ amountCents: 15000, description: "Sinal da consulta" }),
      });
      assert.equal(pix.status, 201, JSON.stringify(pix.json));
      assert.equal(verifyPixPayload(pix.json.message.pix.payload), true);
      assert.ok(received.at(-1).body.text.includes(pix.json.message.pix.payload));
    } finally {
      gw.close();
    }
  });

  // ======================================================================
  // IA NAS CONVERSAS
  // ======================================================================
  await test("IA: responde sozinha com dados da clinica, respeita regras de saude, passa para a equipe e pausa quando humano assume", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const calls = [];
    const llm = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const body = JSON.parse(b || "{}");
        calls.push({ auth: req.headers.authorization, body });
        const last = String(body.messages?.at(-1)?.content || "").toLowerCase();
        const content = last.includes("peito")
          ? "Isso pode ser grave. Ligue agora para o 192 (SAMU) ou vá ao pronto-socorro. [ATENDENTE]"
          : last.includes("teste de conex")
            ? "OK"
            : "Claro! A consulta custa R$ 380. Quer o link para escolher o horário?";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    llm.listen(0, "127.0.0.1");
    await new Promise((r) => llm.once("listening", r));
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 30));
      }
      return fn();
    };
    const hook = `/api/public/whatsapp/${clinicA.id}/webhook?token=${waToken}`;
    const inbound = (phone, text, id) =>
      httpJson(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: { key: { remoteJid: `${phone}@s.whatsapp.net`, id } }, pushName: "Mariana", message: {}, text: { message: text } , phone }),
      });
    const iaMsgs = (contactId) =>
      db.prepare("SELECT * FROM wa_messages WHERE contact_id = ? AND author = 'IA' ORDER BY created_at, rowid").all(contactId);

    try {
      await httpJson("/api/admin/whatsapp/provider", { method: "POST", headers: H, body: JSON.stringify({ provider: "baileys" }) });

      const noKey = await httpJson("/api/admin/whatsapp/ai/provider", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "openai" }),
      });
      assert.equal(noKey.status, 400, "Sem chave nao salva");

      const save = await httpJson("/api/admin/whatsapp/ai/provider", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "openai", apiKey: "sk-test-SEGREDO-IA", model: "gpt-4o-mini", baseUrl: `http://127.0.0.1:${llm.address().port}/v1` }),
      });
      assert.equal(save.status, 200, JSON.stringify(save.json));
      assert.equal(save.json.hasApiKey, true);
      assert.ok(!JSON.stringify(save.json).includes("SEGREDO"), "Chave nao volta para a tela");
      const rawAi = db.prepare("SELECT config_enc FROM clinic_ai WHERE clinic_id = ?").get(clinicA.id).config_enc;
      assert.ok(rawAi.startsWith("enc1:") && !rawAi.includes("SEGREDO"), "Chave da IA criptografada no banco");

      const t = await httpJson("/api/admin/whatsapp/ai/test", { method: "POST", headers: H, body: "{}" });
      assert.equal(t.json.ok, true, JSON.stringify(t.json));
      assert.equal(calls.at(-1).auth, "Bearer sk-test-SEGREDO-IA");

      const settings = await httpJson("/api/admin/whatsapp/ai/settings", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({
          autoReply: true,
          debounceSec: 0,
          keywords: [{ words: "endereço, onde fica", reply: "Oi, {nome}! A {clinica} fica no endereço do nosso site." }],
        }),
      });
      assert.equal(settings.json.autoReply, true);

      const conv = db.prepare("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone LIKE '%88124401'").get(clinicA.id);
      db.prepare("UPDATE wa_contacts SET ai_paused_until = NULL, needs_human = 0 WHERE id = ?").run(conv.id);

      // 1) Pergunta de preco: a IA responde sozinha.
      await inbound("5511988124401", "Quanto custa a consulta?", "IA-1");
      const r1 = await waitFor(() => iaMsgs(conv.id).length >= 1 && iaMsgs(conv.id));
      assert.ok(r1, "IA tinha que responder");
      assert.ok(r1[0].body.includes("R$ 380"));
      assert.ok(!r1[0].body.startsWith("Claro"), "Humanizador tira o 'Claro!' de robo");
      const prompt = calls.at(-1).body.messages[0].content;
      assert.ok(prompt.includes("192 (SAMU)") && prompt.includes("Nunca dê diagnóstico"), "Regras de saude no prompt");
      assert.ok(prompt.includes(`/c/${clinicA.slug}`), "Link de agendamento da clinica no prompt");
      assert.ok(prompt.includes("Mariana Albuquerque"), "Sabe quem e o paciente vinculado");
      const pat = db.prepare("SELECT allergies, medications FROM patients WHERE id = ?").get(conv.patient_id);
      for (const sensitive of [pat.allergies, pat.medications].filter((v) => v && v.length > 3)) {
        assert.ok(!prompt.includes(sensitive), "Dado clinico do prontuario nao vai para a IA");
      }

      // 2) Palavra-chave responde por regra, sem gastar IA.
      const before = calls.length;
      await inbound("5511988124401", "Qual o endereço de vocês?", "IA-2");
      const r2 = await waitFor(() => iaMsgs(conv.id).length >= 2 && iaMsgs(conv.id));
      assert.ok(r2[1].body.includes("Mariana") && r2[1].body.includes(clinicA.name), r2[1].body);
      assert.equal(calls.length, before, "Regra nao chama a IA");

      // 3) Emergencia: manda para o SAMU, marca 'precisa de atendente' e pausa a IA.
      await inbound("5511988124401", "Estou com dor no peito forte", "IA-3");
      const r3 = await waitFor(() => iaMsgs(conv.id).length >= 3 && iaMsgs(conv.id));
      assert.ok(r3[2].body.includes("192") && !r3[2].body.includes("[ATENDENTE]"), r3[2].body);
      const flagged = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } });
      const fc = flagged.json.conversations.find((c) => c.id === conv.id);
      assert.equal(fc.needsHuman, true);
      assert.ok(fc.aiPausedUntil, "IA pausada depois de passar para a equipe");

      const callsBefore = calls.length;
      await inbound("5511988124401", "alo?", "IA-4");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(iaMsgs(conv.id).length, 3, "Pausada: IA nao responde por cima da equipe");
      assert.equal(calls.length, callsBefore);

      // 4) Retomar a IA e depois o atendente responder: pausa de novo.
      const resumed = await httpJson(`/api/admin/whatsapp/conversations/${conv.id}/ai`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ paused: false }),
      });
      assert.equal(resumed.json.conversation.aiPausedUntil, null);
      assert.equal(resumed.json.conversation.needsHuman, false);
      await httpJson(`/api/admin/whatsapp/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ text: "Oi Mariana, aqui é a Dra. Helena." }),
      });
      const afterHuman = db.prepare("SELECT ai_paused_until FROM wa_contacts WHERE id = ?").get(conv.id);
      assert.ok(afterHuman.ai_paused_until && Date.parse(afterHuman.ai_paused_until) > Date.now(), "Humano respondeu: IA pausa");

      // 5) Sugestao de resposta: gera texto mas nao envia.
      const countBefore = db.prepare("SELECT COUNT(*) AS n FROM wa_messages WHERE contact_id = ?").get(conv.id).n;
      const draft = await httpJson(`/api/admin/whatsapp/conversations/${conv.id}/ai-draft`, { method: "POST", headers: H, body: "{}" });
      assert.equal(draft.status, 200, JSON.stringify(draft.json));
      assert.ok(draft.json.text.length > 5);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM wa_messages WHERE contact_id = ?").get(conv.id).n, countBefore);

      // 6) Lista de pacientes mostra a conversa do WhatsApp.
      const pts = await httpJson("/api/admin/patients", { headers: { Cookie: ownerCookie } });
      const mariana = pts.json.patients.find((p) => p.id === conv.patient_id);
      assert.equal(mariana.waContactId, conv.id);
      assert.ok(mariana.waLastMessageAt);
    } finally {
      llm.close();
    }
  });

  await test("IA: intruso nao le nem troca a configuracao de IA de outra clinica", async () => {
    const intruderNow = (await loginAs("intruso@teste.com", "nova-senha-bem-forte")).cookie;
    const read = await httpJson("/api/admin/whatsapp/ai", { headers: { Cookie: intruderNow, "X-Clinic-Id": clinicA.id } });
    assert.equal(read.status, 403);
    const own = await httpJson("/api/admin/whatsapp/ai", { headers: { Cookie: intruderNow } });
    assert.equal(own.status, 200);
    assert.equal(own.json.provider.hasApiKey, false, "Chave da clinica A nao aparece para a clinica B");
    assert.equal(own.json.settings.autoReply, false, "IA comeca desligada");
  });

  // ======================================================================
  // IA: licoes da issue #51 do ZapFlow (conferidas na doc da Anthropic)
  // ======================================================================
  await test("IA (Claude 5.x): boas-vindas antes da IA nao vira prefill, max_tokens com folga, data no prompt, falha vai para a equipe", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const gwSent = [];
    const gw = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        gwSent.push(JSON.parse(b || "{}"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    gw.listen(0, "127.0.0.1");
    await new Promise((r) => gw.once("listening", r));
    const realFetch = globalThis.fetch;
    const calls = [];
    let anthropicMode = "ok";
    // Imita as regras da API: comeca e termina com user, sem temperature, conta raciocinio no max_tokens.
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith("https://api.anthropic.com/")) return realFetch(url, init);
      const body = JSON.parse(init.body);
      calls.push(body);
      const msgs = body.messages;
      const bad =
        msgs[0]?.role !== "user" ||
        msgs.at(-1)?.role !== "user" ||
        msgs.some((m, i) => i > 0 && msgs[i - 1].role === m.role) ||
        "temperature" in body;
      if (bad) return new Response(JSON.stringify({ error: { message: "prefill not supported" } }), { status: 400 });
      if (anthropicMode === "fail") return new Response(JSON.stringify({ error: { message: "credit balance too low" } }), { status: 400 });
      return new Response(JSON.stringify({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "A consulta clínica custa R$ 380. Quer o link para escolher o horário?" }] }), { status: 200 });
    };
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 30));
      }
      return fn();
    };
    try {
      await httpJson("/api/admin/whatsapp/config", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "waha", fields: { url: `http://127.0.0.1:${gw.address().port}`, apiKey: "k" } }),
      });
      const sp = await httpJson("/api/admin/whatsapp/ai/provider", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "anthropic", apiKey: "sk-ant-test", model: "claude-haiku-5-5" }),
      });
      assert.equal(sp.status, 200, JSON.stringify(sp.json));
      await httpJson("/api/admin/whatsapp/ai/settings", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ autoReply: true, debounceSec: 0, keywords: [], welcome: { enabled: true }, away: { enabled: false } }),
      });

      const hook = `/api/public/whatsapp/${clinicA.id}/webhook?token=${waToken}`;
      await httpJson(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "5511955554444", senderName: "Joana Prado", text: { message: "Oi! Quanto custa a consulta?" }, messageId: "C5-1" }),
      });
      const contact = await waitFor(() => db.prepare("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone = '5511955554444'").get(clinicA.id));
      assert.ok(contact, "Contato criado");
      const outs = await waitFor(() => {
        const r = db.prepare("SELECT * FROM wa_messages WHERE contact_id = ? AND direction = 'out' ORDER BY created_at, rowid").all(contact.id);
        return r.length >= 2 && r;
      });
      assert.ok(outs, "Boas-vindas + resposta da IA");
      assert.ok(outs[1].body.includes("R$ 380"), outs[1].body);
      const call = calls.at(-1);
      assert.equal(call.messages.at(-1).role, "user", "Termina com o paciente (sem prefill)");
      assert.ok(call.messages.at(-1).content.includes("Quanto custa"));
      assert.ok(call.system.includes("A CLÍNICA JÁ ENVIOU") && call.system.includes("Já vamos te atender"), "Boas-vindas vai no system");
      assert.ok(call.max_tokens >= 4096, "Folga para o raciocinio do Claude 5.x");
      assert.ok(/Agora é .*\d{4}/.test(call.system), "Data e hora no prompt");

      // A IA falha: nada de resposta pronta para o paciente; a conversa vai para a equipe com o motivo.
      anthropicMode = "fail";
      const before = gwSent.length;
      await httpJson(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "5511955554444", senderName: "Joana Prado", text: { message: "E tem horário amanhã?" }, messageId: "C5-2" }),
      });
      const flagged = await waitFor(() => {
        const c = db.prepare("SELECT * FROM wa_contacts WHERE id = ?").get(contact.id);
        return c.ai_error && c;
      });
      assert.ok(flagged, "Falha da IA marcada");
      assert.equal(flagged.needs_human, 1);
      assert.ok(flagged.ai_error.includes("credit"));
      assert.equal(gwSent.length, before, "Nada foi enviado ao paciente");
      const list = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } });
      assert.ok(list.json.conversations.find((c) => c.id === contact.id).aiError);
    } finally {
      globalThis.fetch = realFetch;
      gw.close();
      await httpJson("/api/admin/whatsapp/ai/settings", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ autoReply: false, welcome: { enabled: false } }),
      });
    }
  });

  // ======================================================================
  // MULTIATENDIMENTO
  // ======================================================================
  await test("Multiatendimento: equipe, setores, distribuicao, assumir, transferir, nota interna, finalizar e reabrir", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const gwSent = [];
    const gw = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        gwSent.push(JSON.parse(b || "{}"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    gw.listen(0, "127.0.0.1");
    await new Promise((r) => gw.once("listening", r));
    const hook = `/api/public/whatsapp/${clinicA.id}/webhook?token=${waToken}`;
    const inbound = (phone, text, id) =>
      httpJson(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, senderName: "Paciente Fila", text: { message: text }, messageId: id }),
      });
    const contactByPhone = (phone) => db.prepare("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone = ?").get(clinicA.id, phone);
    const timeline = (id) => db.prepare("SELECT * FROM wa_messages WHERE contact_id = ? ORDER BY created_at, rowid").all(id);
    try {
      await httpJson("/api/admin/whatsapp/config", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "waha", fields: { url: `http://127.0.0.1:${gw.address().port}`, apiKey: "k" } }),
      });

      // 1) Dona cria atendentes (senha fraca recusada).
      const weak = await httpJson("/api/admin/whatsapp/team/members", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ name: "Ana Recepção", email: "ana@clinica-a.com", password: "123" }),
      });
      assert.equal(weak.status, 400);
      for (const [name, email] of [["Ana Recepção", "ana@clinica-a.com"], ["Bruno Financeiro", "bruno@clinica-a.com"]]) {
        const r = await httpJson("/api/admin/whatsapp/team/members", {
          method: "POST",
          headers: H,
          body: JSON.stringify({ name, email, password: "senha-inicial-forte" }),
        });
        assert.equal(r.status, 201, JSON.stringify(r.json));
      }
      const team = (await httpJson("/api/admin/whatsapp/team", { headers: { Cookie: ownerCookie } })).json;
      assert.equal(team.canManage, true);
      const ana = team.members.find((m) => m.email === "ana@clinica-a.com");
      const bruno = team.members.find((m) => m.email === "bruno@clinica-a.com");
      assert.equal(ana.role, "atendente");

      const anaCookie = (await loginAs("ana@clinica-a.com", "senha-inicial-forte")).cookie;
      const brunoCookie = (await loginAs("bruno@clinica-a.com", "senha-inicial-forte")).cookie;
      const HA = { "Content-Type": "application/json", Cookie: anaCookie };
      const HB = { "Content-Type": "application/json", Cookie: brunoCookie };

      // Atendente nao mexe na configuracao da equipe.
      const forbidden = await httpJson("/api/admin/whatsapp/team/settings", { method: "PUT", headers: HA, body: JSON.stringify({ autoAssign: "balanced" }) });
      assert.equal(forbidden.status, 403);
      const forbiddenDep = await httpJson("/api/admin/whatsapp/departments", { method: "POST", headers: HA, body: JSON.stringify({ name: "X" }) });
      assert.equal(forbiddenDep.status, 403);

      // 2) Setores e distribuicao automatica (so Ana e Bruno disponiveis).
      const deps = await httpJson("/api/admin/whatsapp/departments", {
        method: "POST",
        headers: H,
        body: JSON.stringify({ name: "Financeiro", memberIds: [bruno.id] }),
      });
      assert.equal(deps.status, 201, JSON.stringify(deps.json));
      const fin = deps.json.departments.find((d) => d.name === "Financeiro");
      assert.deepEqual(fin.memberIds, [bruno.id]);
      assert.ok(["menta", "azul", "coral", "sol", "mineral"].includes(fin.color), "Setor ganha uma cor");
      const renamed = await httpJson(`/api/admin/whatsapp/departments/${fin.id}`, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ name: "Financeiro", memberIds: [bruno.id], color: "<script>" }),
      });
      assert.equal(renamed.json.departments.find((d) => d.id === fin.id).color, fin.color, "Cor invalida nao troca a cor");
      await httpJson("/api/admin/whatsapp/team/settings", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ autoAssign: "balanced", signature: true, reopenKeepsAttendant: true }),
      });
      for (const m of team.members) {
        if (m.id !== ana.id && m.id !== bruno.id) {
          db.prepare("INSERT OR REPLACE INTO wa_agent_status (clinic_id, user_id, available, updated_at) VALUES (?, ?, 0, ?)").run(
            clinicA.id,
            m.id,
            new Date().toISOString(),
          );
        }
      }
      await httpJson("/api/admin/whatsapp/team/me", { method: "PUT", headers: HB, body: JSON.stringify({ available: false }) });
      await inbound("5511933332222", "Oi, quero marcar consulta", "MA-1");
      let c1 = contactByPhone("5511933332222");
      assert.equal(c1.assigned_user_id, ana.id, "Bruno indisponivel: vai para a Ana");
      assert.ok(timeline(c1.id).some((m) => m.direction === "event" && m.body.includes("Distribuída automaticamente")));
      await httpJson("/api/admin/whatsapp/team/me", { method: "PUT", headers: HB, body: JSON.stringify({ available: true }) });
      await inbound("5511933331111", "Boa tarde", "MA-2");
      assert.equal(contactByPhone("5511933331111").assigned_user_id, bruno.id, "Vai para quem tem menos conversas");

      // 2b) Atendente nao entra em prontuario, financeiro, resumo, configuracoes nem SUS.
      const patientId = db.prepare("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1").get(clinicA.id).id;
      for (const url of [
        "/api/admin/overview",
        `/api/admin/patients/${patientId}/notes`,
        "/api/admin/finance/summary",
        "/api/admin/finance/transactions",
        "/api/admin/agency/clinics",
        "/api/admin/acessos",
      ]) {
        const r = await httpJson(url, { headers: { Cookie: anaCookie } });
        assert.equal(r.status, 403, `atendente em ${url} deveria dar 403 (deu ${r.status})`);
      }
      // Recepcao abre a ficha (cadastro, agenda, planos), mas sem nenhum dado clinico.
      db.prepare("UPDATE patients SET allergies = 'Dipirona', medications = 'Losartana', chief_complaint = 'Dor no peito' WHERE id = ?").run(patientId);
      const fichaAna = await httpJson(`/api/admin/patients/${patientId}`, { headers: { Cookie: anaCookie } });
      assert.equal(fichaAna.status, 200);
      assert.equal(fichaAna.json.redacted, true);
      const fichaTxt = JSON.stringify(fichaAna.json);
      for (const leak of ["Dipirona", "Losartana", "Dor no peito"]) assert.ok(!fichaTxt.includes(leak), `ficha da recepcao vazou "${leak}"`);
      assert.deepEqual(fichaAna.json.clinicalNotes, []);
      const agTxt = JSON.stringify((await httpJson("/api/admin/appointments", { headers: { Cookie: anaCookie } })).json);
      assert.ok(!agTxt.includes("Dipirona"), "agenda da recepcao sem alergia");
      const patchAna = await httpJson(`/api/admin/patients/${patientId}`, { method: "PATCH", headers: HA, body: JSON.stringify({ allergies: "Nenhuma", name: "Paciente Renomeado" }) });
      assert.equal(patchAna.status, 200);
      const after = db.prepare("SELECT name, allergies FROM patients WHERE id = ?").get(patientId);
      assert.equal(after.allergies, "Dipirona", "recepcao nao grava campo clinico");
      assert.equal(after.name, "Paciente Renomeado");
      const delPatient = await httpJson(`/api/admin/patients/${patientId}`, { method: "DELETE", headers: HA });
      assert.equal(delPatient.status, 403);
      const listAsAna = await httpJson("/api/admin/patients", { headers: { Cookie: anaCookie } });
      assert.equal(listAsAna.status, 200, "Lista de pacientes liberada (recepcao)");
      assert.ok(listAsAna.json.patients.every((p) => !p.allergies && !p.medications && !p.chiefComplaint && !p.notes && !p.cpf), "Sem dado clinico");
      const agendaAsAna = await httpJson("/api/admin/appointments", { headers: { Cookie: anaCookie } });
      assert.equal(agendaAsAna.status, 200, "Agenda liberada (recepcao)");
      const ownerList = await httpJson("/api/admin/patients", { headers: { Cookie: ownerCookie } });
      assert.ok(ownerList.json.patients.some((p) => p.allergies), "Dona continua vendo tudo");

      // 3) Ana transfere a 1a conversa para o setor Financeiro (cai com o Bruno), com nota interna.
      const tr = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/assign`, {
        method: "POST",
        headers: HA,
        body: JSON.stringify({ departmentId: fin.id, note: "Quer parcelar o check-up em 3x." }),
      });
      assert.equal(tr.status, 200, JSON.stringify(tr.json));
      assert.equal(tr.json.conversation.departmentName, "Financeiro");
      assert.equal(tr.json.conversation.assignedUserId, bruno.id);
      assert.equal(tr.json.visible, false, "Ana nao e do Financeiro: a conversa sai da lista dela");
      const tl = timeline(c1.id);
      assert.ok(tl.some((m) => m.direction === "event" && m.body.includes("transferiu para setor Financeiro")));
      const note = tl.find((m) => m.direction === "note");
      assert.ok(note && note.body.includes("parcelar"));
      assert.ok(!gwSent.some((g) => JSON.stringify(g).includes("parcelar")), "Nota interna nunca vai para o paciente");

      // 4) Bruno responde: assinatura com o nome dele; a IA pausa nessa conversa.
      const sent = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, {
        method: "POST",
        headers: HB,
        body: JSON.stringify({ text: "Consigo sim, em até 3x no cartão." }),
      });
      assert.equal(sent.status, 201);
      assert.ok(sent.json.message.body.startsWith("*Bruno:*\n"), sent.json.message.body);

      // 4b) De quem e a vez e ha quanto tempo o paciente espera (Central dos setores).
      const convList = async () => (await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } })).json.conversations;
      let row = (await convList()).find((c) => c.id === c1.id);
      assert.equal(row.turn, "patient", "Bruno respondeu: a vez e do paciente");
      assert.equal(row.waitingSince, null);
      assert.equal(row.departmentColor, fin.color);
      await inbound("5511933332222", "Pode ser no débito?", "MA-1b");
      row = (await convList()).find((c) => c.id === c1.id);
      assert.equal(row.turn, "clinic", "Paciente escreveu: a vez e da clinica");
      assert.ok(row.waitingSince && Date.parse(row.waitingSince) <= Date.now());

      // 5) Setor com acesso: Ana nao abre conversa do Financeiro; quem esta la ve, e a dona tambem.
      const anaBlocked = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, { headers: { Cookie: anaCookie } });
      assert.equal(anaBlocked.status, 404, "Conversa de outro setor nao existe para a Ana");
      const anaList = (await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: anaCookie } })).json.conversations;
      assert.ok(!anaList.some((c) => c.id === c1.id), "Nem aparece na lista da Ana");
      const anaSend = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, { method: "POST", headers: HA, body: JSON.stringify({ text: "oi" }) });
      assert.equal(anaSend.status, 404, "Nem manda mensagem");
      const anaTeam = (await httpJson("/api/admin/whatsapp/team", { headers: { Cookie: anaCookie } })).json;
      assert.equal(anaTeam.seesAll, false);
      assert.ok(!anaTeam.visibleDepartmentIds.includes(fin.id));
      // Foto mandada numa conversa do Financeiro: Ana nao baixa; a dona sim.
      const mediaDirA = path.join(tmpWaDir, "media", clinicA.id.replace(/[^\w-]/g, ""));
      fs.mkdirSync(mediaDirA, { recursive: true });
      fs.writeFileSync(path.join(mediaDirA, "wa_setor-teste.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      db.prepare("INSERT INTO wa_messages (id, clinic_id, contact_id, direction, author, body, meta_json, status, created_at) VALUES (?, ?, ?, 'in', '', '📷 Imagem', ?, 'received', ?)").run(
        "wam_setor_foto",
        clinicA.id,
        c1.id,
        JSON.stringify({ media: { kind: "image", file: "wa_setor-teste.jpg", mimetype: "image/jpeg" } }),
        new Date().toISOString(),
      );
      assert.equal((await httpJson("/api/admin/whatsapp/media/wa_setor-teste.jpg", { headers: { Cookie: anaCookie } })).status, 404, "Arquivo de outro setor");
      assert.equal((await httpJson("/api/admin/whatsapp/media/wa_setor-teste.jpg", { headers: { Cookie: ownerCookie } })).status, 200);
      // Setor sem ninguem fixo: toda a recepcao ve. Conversa que esta com a Ana: ela ve em qualquer setor.
      const pos = (await httpJson("/api/admin/whatsapp/departments", { method: "POST", headers: H, body: JSON.stringify({ name: "Pós-consulta", memberIds: [] }) })).json.departments.find((d) => d.name === "Pós-consulta");
      const c2 = contactByPhone("5511933331111");
      await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ departmentId: pos.id, userId: null }) });
      assert.equal((await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/messages`, { headers: { Cookie: anaCookie } })).status, 200, "Setor aberto: Ana ve");
      await httpJson(`/api/admin/whatsapp/departments/${pos.id}`, { method: "PUT", headers: H, body: JSON.stringify({ name: "Pós-consulta", memberIds: [bruno.id] }) });
      assert.equal((await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/messages`, { headers: { Cookie: anaCookie } })).status, 404, "Setor fechado: Ana nao ve");
      await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ userId: ana.id }) });
      assert.equal((await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/messages`, { headers: { Cookie: anaCookie } })).status, 200, "Esta com ela: ve");
      // Medico nao atende WhatsApp: nao recebe conversa nem entra em setor.
      await httpJson("/api/admin/whatsapp/team/members", { method: "POST", headers: H, body: JSON.stringify({ name: "Dr. Caio", email: "caio@clinica-a.com", password: "senha-inicial-forte" }) });
      const caioId = db.prepare("SELECT id FROM users WHERE email = 'caio@clinica-a.com'").get().id;
      db.prepare("UPDATE clinic_members SET accesses = 'profissional' WHERE clinic_id = ? AND user_id = ?").run(clinicA.id, caioId);
      const toDoctor = await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ userId: caioId }) });
      assert.equal(toDoctor.status, 400, "Conversa nao vai para quem nao abre as Conversas");
      const depDoctor = await httpJson(`/api/admin/whatsapp/departments/${pos.id}`, { method: "PUT", headers: H, body: JSON.stringify({ name: "Pós-consulta", memberIds: [caioId, bruno.id] }) });
      assert.deepEqual(depDoctor.json.departments.find((d) => d.id === pos.id).memberIds, [bruno.id], "Medico fica fora do setor");
      await httpJson(`/api/admin/whatsapp/team/members/${caioId}`, { method: "DELETE", headers: H });
      await httpJson(`/api/admin/whatsapp/departments/${pos.id}`, { method: "DELETE", headers: H });
      await httpJson(`/api/admin/whatsapp/conversations/${c2.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ userId: bruno.id }) });

      // Dois com a conversa aberta (Bruno e a dona): cada um ve o outro.
      await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, { headers: { Cookie: brunoCookie } });
      const ownerView = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, { headers: { Cookie: ownerCookie } });
      assert.ok(ownerView.json.viewers.some((v) => v.id === bruno.id));
      assert.ok(ownerView.json.messages.some((m) => m.direction === "note"), "Equipe do setor ve a nota");

      // 6) Finalizar com mensagem de encerramento; paciente volta e reabre com o mesmo atendente.
      const done = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/resolve`, {
        method: "POST",
        headers: HB,
        body: JSON.stringify({ sendClosing: true }),
      });
      assert.equal(done.json.conversation.status, "resolved");
      assert.ok(gwSent.some((g) => JSON.stringify(g).includes("Atendimento finalizado")));
      await inbound("5511933332222", "Esqueci de perguntar uma coisa", "MA-3");
      c1 = contactByPhone("5511933332222");
      assert.equal(c1.conv_status, "open");
      assert.equal(c1.assigned_user_id, bruno.id, "Volta para quem atendia");
      assert.ok(timeline(c1.id).some((m) => m.direction === "event" && m.body.includes("reaberta")));

      // 7) Devolver para a fila e quem responder primeiro assume.
      await httpJson("/api/admin/whatsapp/team/settings", { method: "PUT", headers: H, body: JSON.stringify({ autoAssign: "off" }) });
      const back = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/assign`, {
        method: "POST",
        headers: HB,
        body: JSON.stringify({ userId: null, departmentId: null }),
      });
      assert.equal(back.json.conversation.assignedUserId, null);
      assert.equal(back.json.conversation.departmentId, null, "Sem setor: volta para a triagem de todos");
      await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/messages`, {
        method: "POST",
        headers: HA,
        body: JSON.stringify({ text: "Oi! Eu te ajudo." }),
      });
      assert.equal(contactByPhone("5511933332222").assigned_user_id, ana.id);
      assert.ok(timeline(c1.id).some((m) => m.direction === "event" && m.body.includes("Ana assumiu ao responder")));

      // 8) IA nunca ve nota nem evento.
      const draftCalls = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (!String(url).startsWith("https://api.anthropic.com/")) return realFetch(url, init);
        draftCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ content: [{ type: "text", text: "Certo!" }] }), { status: 200 });
      };
      try {
        await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/ai-draft`, { method: "POST", headers: HA, body: "{}" });
      } finally {
        globalThis.fetch = realFetch;
      }
      const sentToAi = JSON.stringify(draftCalls.at(-1).messages);
      assert.ok(!sentToAi.includes("parcelar") && !sentToAi.includes("transferiu"), "Nota/evento fora da IA");

      // 9) Nao da para atribuir a quem nao e da clinica, nem mexer em conversa de outra clinica.
      const stranger = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/assign`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ userId: intruder.userId }),
      });
      assert.equal(stranger.status, 404);
      const intruderNow = (await loginAs("intruso@teste.com", "nova-senha-bem-forte")).cookie;
      const cross = await httpJson(`/api/admin/whatsapp/conversations/${c1.id}/assign`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: intruderNow },
        body: JSON.stringify({ userId: intruder.userId }),
      });
      assert.equal(cross.status, 404, "Conversa de outra clinica nao existe para o intruso");
      const crossTeam = await httpJson("/api/admin/whatsapp/team", { headers: { Cookie: intruderNow, "X-Clinic-Id": clinicA.id } });
      assert.equal(crossTeam.status, 403);

      // 10) Remover atendente devolve as conversas dela para a fila.
      const rm = await httpJson(`/api/admin/whatsapp/team/members/${ana.id}`, { method: "DELETE", headers: H });
      assert.equal(rm.status, 200);
      assert.equal(contactByPhone("5511933332222").assigned_user_id, null);
      const anaAfter = await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: anaCookie } });
      assert.ok([403, 404].includes(anaAfter.status), "Quem saiu da equipe perde o acesso na hora");
    } finally {
      gw.close();
    }
  });
  await test("Prontuario: evolucao guarda o mapa do corpo e a receita (campo drug do painel)", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie, "X-Clinic-Id": clinicA.id };
    const patientId = db.prepare("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1").get(clinicA.id).id;
    const r = await httpJson(`/api/admin/patients/${patientId}/notes`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        subjective: "Dor no joelho ao subir escada",
        prescription: [{ medication: "Dipirona 500mg", dosage: "1 cp", instructions: "6/6h se dor" }, { drug: "Gelo local" }],
        bodyMarks: [
          { region: "joelho_d", label: "Joelho direito", view: "front", kind: "dor", intensity: 14, note: "piora na escada" },
          { region: "lombar<script>", label: "Coluna lombar", view: "back", kind: "lesao", intensity: 9 },
          { region: "x", label: "curto demais" },
          { region: "pe_e", label: "", view: "front" },
          { region: "sternocostal_part_of_right_pectoralis_major", label: "Peitoral maior direito · parte esternocostal", view: "front", kind: "dor", intensity: 6 },
        ],
      }),
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const note = r.json.note || r.json;
    assert.deepEqual(note.prescription.map((p) => p.medication), ["Dipirona 500mg", "Gelo local"], "Receita nao perde itens");
    assert.equal(note.bodyMarks.length, 3, "So marcas validas");
    assert.equal(note.bodyMarks[2].region, "sternocostal_part_of_right_pectoralis_major", "Peça do corpo 3D volta igual (nome longo, sem cortar)");
    assert.deepEqual(note.bodyMarks[0], { region: "joelho_d", label: "Joelho direito", view: "front", kind: "dor", intensity: 10, note: "piora na escada" });
    assert.equal(note.bodyMarks[1].region, "lombar_script", "Região só com letras, números e _");
    assert.equal(note.bodyMarks[1].intensity, null, "Intensidade so vale para dor");

    // So marcas no corpo, sem texto, tambem e uma evolucao valida.
    const onlyMap = await httpJson(`/api/admin/patients/${patientId}/notes`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ bodyMarks: [{ region: "ombro_e", label: "Ombro esquerdo", kind: "procedimento" }] }),
    });
    assert.equal(onlyMap.status, 201);
    const detail = await httpJson(`/api/admin/patients/${patientId}`, { headers: H });
    assert.ok(detail.json.clinicalNotes.some((n) => (n.bodyMarks || []).some((m) => m.region === "ombro_e")), "Ficha devolve as marcas");
  });
  await test("Equipes (PEC): recepcao -> escuta -> medico -> desfecho -> recepcao, exames com recado, cada um no seu quadrado", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const mk = async (name, email) => {
      const r = await httpJson("/api/admin/whatsapp/team/members", { method: "POST", headers: H, body: JSON.stringify({ name, email, password: "senha-inicial-forte" }) });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return db.prepare("SELECT id FROM users WHERE email = ?").get(email).id;
    };
    const ritaId = await mk("Rita Recepção", "rita@clinica-a.com");
    const caioId = await mk("Dr. Caio", "caio@clinica-a.com");
    const liaId = await mk("Enf. Lia", "lia@clinica-a.com");
    // Cadastro da agenda que ainda nao e de ninguem (o da dona ja esta ligado a ela).
    const prof = db
      .prepare("SELECT id FROM professionals p WHERE clinic_id = ? AND active = 1 AND NOT EXISTS (SELECT 1 FROM clinic_members m WHERE m.professional_id = p.id) ORDER BY created_at LIMIT 1")
      .get(clinicA.id);
    const service = db.prepare("SELECT id, price_cents FROM services WHERE clinic_id = ? AND price_cents > 0 LIMIT 1").get(clinicA.id);

    // Acessos: medico sem cadastro na agenda ganha um na hora, com o nome dele; dono nunca perde a gestao.
    const noProf = await httpJson(`/api/admin/acessos/${caioId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["profissional"] }) });
    assert.equal(noProf.status, 200, JSON.stringify(noProf.json));
    assert.equal(noProf.json.professionalCreated, true);
    const autoProf = db.prepare("SELECT * FROM professionals WHERE id = ?").get(noProf.json.professionalId);
    assert.equal(autoProf.name, "Dr. Caio");
    assert.equal(autoProf.clinic_id, clinicA.id);
    const again = await httpJson(`/api/admin/acessos/${caioId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["profissional", "enfermagem"] }) });
    assert.equal(again.json.professionalId, autoProf.id, "Salvar de novo nao cria outro cadastro");
    assert.equal(again.json.professionalCreated, false);
    const takenByCaio = await httpJson(`/api/admin/acessos/${liaId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["profissional"], professionalId: autoProf.id }) });
    assert.equal(takenByCaio.status, 400, "Um cadastro da agenda e de uma pessoa so");
    db.prepare("DELETE FROM professionals WHERE id = ?").run(autoProf.id);
    assert.equal((await httpJson(`/api/admin/acessos/${caioId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["profissional"], professionalId: prof.id }) })).status, 200);
    assert.equal((await httpJson(`/api/admin/acessos/${liaId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["enfermagem"] }) })).status, 200);
    const ownerId = db.prepare("SELECT id FROM users WHERE email = ?").get(owner.email).id;
    assert.equal((await httpJson(`/api/admin/acessos/${ownerId}`, { method: "PUT", headers: H, body: JSON.stringify({ accesses: ["recepcao"] }) })).status, 400);

    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const caio = await loginAs("caio@clinica-a.com", "senha-inicial-forte");
    const lia = await loginAs("lia@clinica-a.com", "senha-inicial-forte");
    assert.deepEqual(caio.json.clinics.find((c) => c.id === clinicA.id).accesses, ["profissional"]);
    const HR = { "Content-Type": "application/json", Cookie: rita.cookie };
    const HC = { "Content-Type": "application/json", Cookie: caio.cookie };
    const HL = { "Content-Type": "application/json", Cookie: lia.cookie };

    // Cada um no seu quadrado.
    for (const [hdr, url] of [
      [HC, "/api/admin/finance/summary"],
      [HC, "/api/admin/whatsapp/conversations"],
      [HL, "/api/admin/overview"],
      [HR, "/api/admin/sus/search?q=I10"],
    ]) {
      assert.equal((await httpJson(url, { headers: hdr })).status, 403, url);
    }

    // 1) Recepcao poe na fila quem chegou sem hora marcada.
    const add = await httpJson("/api/admin/fila", {
      method: "POST",
      headers: HR,
      body: JSON.stringify({ name: "Joana Demanda", phone: "(11) 97777-1234", professionalId: prof.id, serviceId: service.id, queixa: "Tontura" }),
    });
    assert.equal(add.status, 201, JSON.stringify(add.json));
    const item = add.json.item;
    assert.equal(item.status, "waiting");
    assert.equal(item.chiefComplaint, "", "recepcao nao ve a queixa");
    assert.equal((await httpJson(`/api/admin/fila/${item.id}/escuta`, { method: "POST", headers: HR, body: "{}" })).status, 403);
    assert.equal((await httpJson(`/api/admin/fila/${item.id}/finalizar`, { method: "POST", headers: HR, body: "{}" })).status, 403);

    // 2) Escuta inicial pela enfermagem, com classificacao de risco.
    const esc = await httpJson(`/api/admin/fila/${item.id}/escuta`, {
      method: "POST",
      headers: HL,
      body: JSON.stringify({ pa: "150/95", fc: 98, sat: 97, temp: "36,8", queixa: "Tontura ao levantar", risk: "amarelo" }),
    });
    assert.equal(esc.status, 200, JSON.stringify(esc.json));
    assert.equal(esc.json.item.escuta.pa, "150/95");
    assert.equal(esc.json.item.escuta.temp, 36.8);
    const filaRita = (await httpJson("/api/admin/fila", { headers: HR })).json.items.find((i) => i.id === item.id);
    assert.equal(filaRita.risk, "amarelo", "recepcao ve a cor do risco");
    assert.equal(filaRita.escutaFeita, true);
    assert.equal(filaRita.escuta, null, "mas nao os sinais vitais");
    const filaCaio = (await httpJson("/api/admin/fila?mine=1", { headers: HC })).json;
    assert.ok(filaCaio.items.every((i) => i.professional.id === prof.id), "Minha fila: so os pacientes dele");
    assert.equal(filaCaio.items.find((i) => i.id === item.id).escuta.pa, "150/95");
    assert.equal(filaCaio.items[0].priceCents, null, "medico nao ve dinheiro na fila");

    // 3) Medico chama (TV), atende, pede exame e finaliza com retorno.
    assert.equal((await httpJson(`/api/admin/fila/${item.id}/chamar`, { method: "POST", headers: HC, body: "{}" })).json.item.status, "called");
    assert.equal((await httpJson(`/api/admin/fila/${item.id}/iniciar`, { method: "POST", headers: HC, body: "{}" })).json.item.status, "in_progress");
    const ex = await httpJson("/api/admin/exames", { method: "POST", headers: HC, body: JSON.stringify({ patientId: item.patient.id, names: ["Hemograma", "Ferritina"], appointmentId: item.id }) });
    assert.equal(ex.status, 201);
    const fin = await httpJson(`/api/admin/fila/${item.id}/finalizar`, { method: "POST", headers: HC, body: JSON.stringify({ tipo: "retorno", retornoDias: 30, recado: "Trazer os exames" }) });
    assert.equal(fin.json.item.status, "completed");
    assert.equal((await httpJson(`/api/admin/fila/${item.id}/finalizar`, { method: "POST", headers: HC, body: "{}" })).status, 409, "nao finaliza duas vezes");

    // 4) Recepcao recebe as tarefas: agendar retorno e receber pela consulta.
    let tasks = (await httpJson("/api/admin/tarefas", { headers: HR })).json.tasks.filter((t) => t.appointmentId === item.id);
    const ret = tasks.find((t) => t.kind === "agendar_retorno");
    assert.ok(ret && ret.detail === "Trazer os exames" && ret.dueDate, JSON.stringify(tasks));
    const cobrar = tasks.find((t) => t.kind === "cobrar");
    assert.equal(cobrar.amountCents, service.price_cents);
    assert.equal((await httpJson("/api/admin/tarefas", { headers: HC })).status, 403);
    const pay = await httpJson(`/api/admin/fila/${item.id}/pagamento`, { method: "POST", headers: HR, body: JSON.stringify({ method: "pix", amountCents: cobrar.amountCents }) });
    assert.equal(pay.status, 201);
    tasks = (await httpJson("/api/admin/tarefas", { headers: HR })).json.tasks;
    assert.ok(tasks.find((t) => t.id === cobrar.id).doneAt, "cobranca baixada");
    assert.equal(db.prepare("SELECT status FROM transactions WHERE id = ?").get(pay.json.transactionId).status, "paid");

    // 5) Exame: recepcao registra a chegada (com PDF), nao abre o resultado; medico avalia e deixa recado.
    const [hemo, ferr] = ex.json.exams;
    const fake = await httpJson(`/api/admin/exames/${hemo.id}/chegou`, {
      method: "POST",
      headers: HR,
      body: JSON.stringify({ file: { name: "x.pdf", mime: "application/pdf", dataBase64: Buffer.from("MZ executavel").toString("base64") } }),
    });
    assert.equal(fake.status, 400, "arquivo que nao e PDF de verdade e recusado");
    const arr = await httpJson(`/api/admin/exames/${hemo.id}/chegou`, {
      method: "POST",
      headers: HR,
      body: JSON.stringify({ file: { name: "hemograma.pdf", mime: "application/pdf", dataBase64: Buffer.from("%PDF-1.4 hemoglobina 9,1").toString("base64") } }),
    });
    assert.equal(arr.status, 200);
    assert.equal(arr.json.exam.status, "chegou");
    assert.equal(arr.json.exam.fileName, "", "recepcao nao ve nem o nome do arquivo");
    assert.equal((await httpJson(`/api/admin/exames/${hemo.id}/arquivo`, { headers: HR })).status, 403);
    const fileCaio = await httpJson(`/api/admin/exames/${hemo.id}/arquivo`, { headers: HC });
    assert.equal(fileCaio.status, 200);
    assert.ok(fileCaio.text.includes("hemoglobina"));
    assert.equal((await httpJson(`/api/admin/exames/${hemo.id}/entregue`, { method: "POST", headers: HR, body: "{}" })).status, 409, "so entrega depois da avaliacao");
    assert.equal((await httpJson(`/api/admin/exames/${hemo.id}/avaliar`, { method: "POST", headers: HR, body: "{}" })).status, 403);
    const av = await httpJson(`/api/admin/exames/${hemo.id}/avaliar`, {
      method: "POST",
      headers: HC,
      body: JSON.stringify({ resultNote: "Hb 9,1: anemia ferropriva", recado: "Agendar retorno esta semana", acao: "agendar_retorno" }),
    });
    assert.equal(av.json.exam.resultNote, "Hb 9,1: anemia ferropriva");
    const examsRita = (await httpJson(`/api/admin/exames?patientId=${item.patient.id}`, { headers: HR })).json.exams;
    const hemoRita = examsRita.find((e) => e.id === hemo.id);
    assert.equal(hemoRita.recado, "Agendar retorno esta semana");
    assert.equal(hemoRita.resultNote, "", "recepcao ve o recado, nunca o resultado");
    assert.ok(!JSON.stringify(examsRita).includes("anemia"));
    assert.equal(examsRita.find((e) => e.id === ferr.id).status, "pedido");
    tasks = (await httpJson("/api/admin/tarefas", { headers: HR })).json.tasks;
    assert.ok(tasks.some((t) => t.examId === hemo.id && t.kind === "exame_retorno" && !t.doneAt));
    assert.equal((await httpJson(`/api/admin/exames/${hemo.id}/entregue`, { method: "POST", headers: HR, body: "{}" })).status, 200);
    tasks = (await httpJson("/api/admin/tarefas", { headers: HR })).json.tasks;
    assert.ok(tasks.find((t) => t.examId === hemo.id).doneAt, "entregar fecha a tarefa do exame");

    // 6) Medico e enfermagem nao entram na distribuicao automatica do WhatsApp.
    const teamNow = (await httpJson("/api/admin/whatsapp/team", { headers: { Cookie: ownerCookie } })).json;
    assert.deepEqual(teamNow.members.find((m) => m.id === caioId).accesses, ["profissional"]);

    // 7) Outra clinica nao mexe na fila desta.
    const intruderNow = (await loginAs("intruso@teste.com", "nova-senha-bem-forte")).cookie;
    const cross = await httpJson(`/api/admin/fila/${item.id}/chamar`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: intruderNow, "X-Clinic-Id": clinicA.id }, body: "{}" });
    assert.equal(cross.status, 403);
    const crossOwn = await httpJson(`/api/admin/exames/${hemo.id}/arquivo`, { headers: { Cookie: intruderNow } });
    assert.equal(crossOwn.status, 404, "na propria clinica dele o exame nao existe");
  });

  await test("Configurações: dono cadastra, troca senha e apaga funcionário; recepção não mexe no WhatsApp; modo visitante", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const prof = db.prepare("SELECT id FROM professionals WHERE clinic_id = ? AND active = 1 LIMIT 1").get(clinicA.id);

    // Cadastro: validações e só o dono põe alguém na gestão.
    assert.equal((await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "X", email: "x@clinica-a.com", password: "curta", accesses: ["recepcao"] }) })).status, 400, "senha fraca");
    assert.equal((await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "X", email: "x@clinica-a.com", password: "senha-inicial-forte", accesses: [] }) })).status, 400, "sem equipe");
    const bia = await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Bia Recepção", email: "bia@clinica-a.com", password: "senha-inicial-forte", accesses: ["recepcao"] }) });
    assert.equal(bia.status, 201, JSON.stringify(bia.json));
    assert.equal((await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Bia", email: "bia@clinica-a.com", password: "senha-inicial-forte", accesses: ["recepcao"] }) })).status, 409, "e-mail repetido");
    const gil = await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Gil Gestor", email: "gil@clinica-a.com", password: "senha-inicial-forte", accesses: ["gestao"] }) });
    assert.equal(gil.status, 201, "o dono cadastra a gestão");
    const gilLogin = await loginAs("gil@clinica-a.com", "senha-inicial-forte");
    const HG = { "Content-Type": "application/json", Cookie: gilLogin.cookie };
    assert.equal((await httpJson("/api/admin/acessos", { method: "POST", headers: HG, body: JSON.stringify({ name: "Outro", email: "outro@clinica-a.com", password: "senha-inicial-forte", accesses: ["gestao"] }) })).status, 403, "gestor não cria gestor");
    const ownerId = db.prepare("SELECT id FROM users WHERE email = ?").get(owner.email).id;
    assert.equal((await httpJson(`/api/admin/acessos/${ownerId}`, { method: "DELETE", headers: HG })).status, 403, "ninguém apaga o dono");
    assert.equal((await httpJson(`/api/admin/acessos/${gil.json.id}/senha`, { method: "PUT", headers: HG, body: JSON.stringify({ password: "outra-senha-forte" }) })).status, 400, "a própria senha é pelo perfil");

    // Recepção trabalha, mas não mexe na configuração do WhatsApp nem da IA.
    const biaLogin = await loginAs("bia@clinica-a.com", "senha-inicial-forte");
    assert.equal(biaLogin.status, 200);
    const HB = { "Content-Type": "application/json", Cookie: biaLogin.cookie };
    assert.equal((await httpJson("/api/admin/whatsapp/status", { headers: HB })).status, 200, "recepção vê se está conectado");
    for (const [method, url] of [
      ["GET", "/api/admin/whatsapp/config"],
      ["PUT", "/api/admin/whatsapp/config"],
      ["POST", "/api/admin/whatsapp/provider"],
      ["POST", "/api/admin/whatsapp/connect"],
      ["POST", "/api/admin/whatsapp/disconnect"],
      ["POST", "/api/admin/whatsapp/webhook-token/rotate"],
      ["GET", "/api/admin/whatsapp/ai"],
      ["PUT", "/api/admin/whatsapp/ai/settings"],
      ["GET", "/api/admin/acessos"],
      ["POST", "/api/admin/acessos"],
    ]) {
      const r = await httpJson(url, { method, headers: HB, ...(method === "GET" ? {} : { body: "{}" }) });
      assert.equal(r.status, 403, `recepção barrada em ${method} ${url}`);
    }

    // Trocar senha: a sessão antiga cai e a senha nova vale.
    assert.equal((await httpJson(`/api/admin/acessos/${bia.json.id}/senha`, { method: "PUT", headers: H, body: JSON.stringify({ password: "curta" }) })).status, 400);
    assert.equal((await httpJson(`/api/admin/acessos/${bia.json.id}/senha`, { method: "PUT", headers: H, body: JSON.stringify({ password: "senha-nova-da-bia" }) })).status, 200);
    assert.equal((await httpJson("/api/admin/context", { headers: HB })).status, 401, "sessão antiga derrubada");
    assert.equal((await loginAs("bia@clinica-a.com", "senha-inicial-forte")).status, 401, "senha velha não entra");
    assert.equal((await loginAs("bia@clinica-a.com", "senha-nova-da-bia")).status, 200, "senha nova entra");

    // Quem trabalha em outra clínica: entra aqui com a conta dele, mas a senha só ele troca.
    const link = await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Intruso", email: "intruso@teste.com", password: "", accesses: ["recepcao"] }) });
    assert.equal(link.status, 201, JSON.stringify(link.json));
    assert.equal((await httpJson(`/api/admin/acessos/${link.json.id}/senha`, { method: "PUT", headers: H, body: JSON.stringify({ password: "tomei-sua-conta-123" }) })).status, 403, "não toma conta de outra clínica");
    assert.equal((await loginAs("intruso@teste.com", "nova-senha-bem-forte")).status, 200, "a senha dele continua a mesma");
    assert.equal((await httpJson(`/api/admin/acessos/${link.json.id}`, { method: "DELETE", headers: H })).status, 200);
    assert.equal((await loginAs("intruso@teste.com", "nova-senha-bem-forte")).status, 200, "sair desta clínica não desativa a conta dele na outra");

    // Apagar: sai da clínica, é desconectada e não entra mais.
    const del = await httpJson(`/api/admin/acessos/${bia.json.id}`, { method: "DELETE", headers: H });
    assert.equal(del.status, 200);
    assert.equal(del.json.deactivated, true);
    assert.equal((await loginAs("bia@clinica-a.com", "senha-nova-da-bia")).status, 401, "apagada não entra");
    assert.ok(!db.prepare("SELECT 1 FROM clinic_members WHERE user_id = ?").get(bia.json.id));
    backfillClinicMembers(db); // o que roda a cada vez que o servidor sobe
    assert.ok(!db.prepare("SELECT 1 FROM clinic_members WHERE user_id = ?").get(bia.json.id), "apagada não volta quando o servidor reinicia");

    // Modo visitante: o dono vê como a recepção (sem dado clínico) e nada é gravado.
    const pac = db.prepare("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1").get(clinicA.id);
    db.prepare("UPDATE patients SET allergies = 'Penicilina' WHERE id = ?").run(pac.id);
    const HV = { ...H, "X-Pulso-Ver-Como": "recepcao" };
    const fichaVisitante = await httpJson(`/api/admin/patients/${pac.id}`, { headers: HV });
    assert.equal(fichaVisitante.status, 200);
    assert.ok(!JSON.stringify(fichaVisitante.json).includes("Penicilina"), "como recepção, sem alergia");
    assert.ok(JSON.stringify((await httpJson(`/api/admin/patients/${pac.id}`, { headers: H })).json).includes("Penicilina"), "como dono, com alergia");
    assert.equal((await httpJson("/api/admin/finance/summary", { headers: HV })).status, 403, "como recepção, sem financeiro");
    assert.equal((await httpJson("/api/admin/acessos", { headers: HV })).status, 403, "como recepção, sem configurações");
    const grava = await httpJson("/api/admin/fila", { method: "POST", headers: HV, body: JSON.stringify({ name: "Teste", professionalId: prof.id }) });
    assert.equal(grava.status, 403);
    assert.equal(grava.json.code, "VISITOR_READ_ONLY");
    assert.equal((await httpJson("/api/admin/fila", { headers: { ...H, "X-Pulso-Ver-Como": "profissional" } })).status, 200, "como consultório");
    // Só a gestão usa o modo visitante.
    const rec = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    assert.equal((await httpJson("/api/admin/fila", { headers: { Cookie: rec.cookie, "X-Pulso-Ver-Como": "enfermagem" } })).status, 403, "recepção não vira enfermagem");
  });

  await test("Anexos do atendimento: médico anexa foto/PDF, arquivo falso é barrado, recepção não vê, servido em caixa de areia", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const pac = db.prepare("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1").get(clinicA.id);
    const caio = await loginAs("caio@clinica-a.com", "senha-inicial-forte");
    const HC = { "Content-Type": "application/json", Cookie: caio.cookie };
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n").toString("base64");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
    const html = Buffer.from("<html><script>alert(1)</script></html>").toString("base64");

    const up = await httpJson("/api/admin/anexos", { method: "POST", headers: HC, body: JSON.stringify({ patientId: pac.id, file: { name: "laudo.pdf", mime: "application/pdf", dataBase64: pdf } }) });
    assert.equal(up.status, 201, JSON.stringify(up.json));
    const foto = await httpJson("/api/admin/anexos", { method: "POST", headers: HC, body: JSON.stringify({ patientId: pac.id, file: { name: "../../ferida.png", mime: "image/png", dataBase64: png } }) });
    assert.equal(foto.status, 201);
    assert.ok(!foto.json.anexo.fileName.includes("/"), "nome sem caminho");
    const falso = await httpJson("/api/admin/anexos", { method: "POST", headers: HC, body: JSON.stringify({ patientId: pac.id, file: { name: "x.pdf", mime: "application/pdf", dataBase64: html } }) });
    assert.equal(falso.status, 400, "HTML fingindo ser PDF");
    assert.equal((await httpJson("/api/admin/anexos", { method: "POST", headers: HC, body: JSON.stringify({ patientId: pac.id, file: { name: "x.html", mime: "text/html", dataBase64: html } }) })).status, 400);

    const lista = await httpJson(`/api/admin/anexos?patientId=${pac.id}`, { headers: H });
    assert.equal(lista.status, 200);
    assert.ok(lista.json.anexos.length >= 2);

    const arq = await fetch(`${BASE}/api/admin/anexos/${up.json.anexo.id}/arquivo`, { headers: { Cookie: caio.cookie } });
    assert.equal(arq.status, 200);
    assert.match(arq.headers.get("content-security-policy") || "", /sandbox/);
    assert.equal(arq.headers.get("x-content-type-options"), "nosniff");

    // Recepção não vê nem anexa; outra clínica não acha.
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const HR = { "Content-Type": "application/json", Cookie: rita.cookie };
    assert.equal((await httpJson(`/api/admin/anexos?patientId=${pac.id}`, { headers: HR })).status, 403);
    assert.equal((await fetch(`${BASE}/api/admin/anexos/${up.json.anexo.id}/arquivo`, { headers: { Cookie: rita.cookie } })).status, 403);
    assert.equal((await httpJson("/api/admin/anexos", { method: "POST", headers: HR, body: JSON.stringify({ patientId: pac.id, file: { name: "a.pdf", mime: "application/pdf", dataBase64: pdf } }) })).status, 403);
    const intruso = await loginAs("intruso@teste.com", "nova-senha-bem-forte");
    assert.equal((await fetch(`${BASE}/api/admin/anexos/${up.json.anexo.id}/arquivo`, { headers: { Cookie: intruso.cookie } })).status, 404);

    // Apagar: quem anexou ou a gestão; outra pessoa da equipe clínica não.
    const lia = await loginAs("lia@clinica-a.com", "senha-inicial-forte");
    assert.equal((await httpJson(`/api/admin/anexos/${up.json.anexo.id}`, { method: "DELETE", headers: { "Content-Type": "application/json", Cookie: lia.cookie } })).status, 403);
    assert.equal((await httpJson(`/api/admin/anexos/${up.json.anexo.id}`, { method: "DELETE", headers: HC })).status, 200);
    assert.equal((await httpJson(`/api/admin/anexos/${foto.json.anexo.id}`, { method: "DELETE", headers: H })).status, 200, "a gestão apaga");
    assert.equal((await fetch(`${BASE}/api/admin/anexos/${up.json.anexo.id}/arquivo`, { headers: { Cookie: caio.cookie } })).status, 404);
  });

  await test("Serviços: código SUS (SIGTAP), apagar com histórico só desativa, médico novo ganha cadastro na agenda", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    // Código SUS: 10 dígitos, aceita com pontos e traço.
    const bad = await httpJson("/api/admin/studio/services", { method: "POST", headers: H, body: JSON.stringify({ name: "Consulta X", sigtapCode: "123" }) });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "INVALID_SIGTAP");
    const ok = await httpJson("/api/admin/studio/services", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ name: "Consulta clínica", durationMin: 30, priceCents: 20000, sigtapCode: "03.01.01.007-2", sigtapName: "CONSULTA MEDICA EM ATENCAO ESPECIALIZADA" }),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.service.sigtapCode, "0301010072");
    const keep = await httpJson(`/api/admin/studio/services/${ok.json.service.id}`, { method: "PUT", headers: H, body: JSON.stringify({ priceCents: 22000 }) });
    assert.equal(keep.json.service.sigtapCode, "0301010072", "Editar outro campo não apaga o código");
    const clear = await httpJson(`/api/admin/studio/services/${ok.json.service.id}`, { method: "PUT", headers: H, body: JSON.stringify({ sigtapCode: "" }) });
    assert.equal(clear.json.service.sigtapCode, "");
    await httpJson(`/api/admin/studio/services/${ok.json.service.id}`, { method: "PUT", headers: H, body: JSON.stringify({ sigtapCode: "0301010072", sigtapName: "CONSULTA" }) });

    // O prontuário (consultório) e a recepção leem os serviços; não editam.
    const caio = await loginAs("caio@clinica-a.com", "senha-inicial-forte");
    const lista = await httpJson("/api/admin/clinic-services", { headers: { Cookie: caio.cookie } });
    assert.equal(lista.status, 200);
    assert.ok(lista.json.services.some((sv) => sv.sigtapCode === "0301010072"));
    assert.equal((await httpJson("/api/admin/studio/services", { method: "POST", headers: { "Content-Type": "application/json", Cookie: caio.cookie }, body: JSON.stringify({ name: "X" }) })).status, 403);

    // Apagar serviço que já está na agenda só desativa.
    const usado = db.prepare("SELECT service_id FROM appointments WHERE clinic_id = ? AND service_id IS NOT NULL LIMIT 1").get(clinicA.id);
    const del = await httpJson(`/api/admin/studio/services/${usado.service_id}`, { method: "DELETE", headers: H });
    assert.equal(del.json.archived, true);
    assert.ok(db.prepare("SELECT 1 FROM services WHERE id = ? AND active = 0").get(usado.service_id), "continua no banco, desativado");
    db.prepare("UPDATE services SET active = 1 WHERE id = ?").run(usado.service_id);
    const delNovo = await httpJson(`/api/admin/studio/services/${ok.json.service.id}`, { method: "DELETE", headers: H });
    assert.equal(delNovo.json.archived, false, "Sem consulta: apaga de vez");

    // Funcionário novo do Consultório: o cadastro da agenda nasce junto, com nome, especialidade e registro.
    const doc = await httpJson("/api/admin/acessos", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ name: "Dra. Marta Lins", email: "marta@clinica-a.com", password: "senha-inicial-forte", accesses: ["profissional"], professionalRole: "Dermatologista", registry: "CRM-SP 123456" }),
    });
    assert.equal(doc.status, 201, JSON.stringify(doc.json));
    assert.equal(doc.json.professionalCreated, true);
    const marta = db.prepare("SELECT * FROM professionals WHERE id = ?").get(doc.json.professionalId);
    assert.equal(marta.name, "Dra. Marta Lins");
    assert.equal(marta.role, "Dermatologista");
    assert.equal(marta.registry, "CRM-SP 123456");
    assert.equal(marta.active, 1, "Já aparece na agenda e no site");
    assert.equal(db.prepare("SELECT professional_id FROM clinic_members WHERE user_id = ?").get(doc.json.id).professional_id, marta.id);
    // Senha fraca: nada é criado (nem o cadastro da agenda).
    const antes = db.prepare("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = ?").get(clinicA.id).n;
    const fraca = await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Dr. Fraco", email: "fraco@clinica-a.com", password: "123", accesses: ["profissional"] }) });
    assert.equal(fraca.status, 400);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = ?").get(clinicA.id).n, antes);
    // Recepção não ganha cadastro na agenda.
    const rec = await httpJson("/api/admin/acessos", { method: "POST", headers: H, body: JSON.stringify({ name: "Rui Recepção", email: "rui@clinica-a.com", password: "senha-inicial-forte", accesses: ["recepcao"] }) });
    assert.equal(rec.status, 201);
    assert.equal(rec.json.professionalId, null);
  });

  await test("Agentes de IA: triagem manda para o setor, agente do setor responde, passa para a equipe, pessoa assume", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const prompts = [];
    const llm = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const body = JSON.parse(b || "{}");
        const system = String(body.messages?.find((m) => m.role === "system")?.content || "");
        const last = String(body.messages?.at(-1)?.content || "").toLowerCase();
        prompts.push(system);
        let content = "Oi! Como posso ajudar?";
        if (system.includes('AGENTE "Lia"') && last.includes("boleto")) content = "Vou te passar para o setor de cobrança. [SETOR: Cobrança]";
        else if (system.includes('AGENTE "Fin"') && last.includes("humano")) content = "Claro, já te passo para a equipe. [ATENDENTE]";
        else if (system.includes('AGENTE "Fin"')) content = "Sou o Fin, te ajudo com o pagamento.";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    llm.listen(0, "127.0.0.1");
    await new Promise((r) => llm.once("listening", r));
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const v = fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 30));
      }
      return fn();
    };
    const hook = `/api/public/whatsapp/${clinicA.id}/webhook?token=${waToken}`;
    const inbound = (phone, text, id) =>
      httpJson(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone, senderName: "Paula", text: { message: text }, messageId: id }) });
    const contact = (phone) => db.prepare("SELECT * FROM wa_contacts WHERE clinic_id = ? AND phone = ?").get(clinicA.id, phone);
    const aiMsgs = (id) => db.prepare("SELECT * FROM wa_messages WHERE contact_id = ? AND author = 'IA' ORDER BY created_at, rowid").all(id);
    const events = (id) => db.prepare("SELECT body FROM wa_messages WHERE contact_id = ? AND direction = 'event' ORDER BY created_at, rowid").all(id).map((m) => m.body);
    try {
      await httpJson("/api/admin/whatsapp/ai/provider", {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ provider: "openai", apiKey: "sk-test-agentes", model: "gpt-4o-mini", baseUrl: `http://127.0.0.1:${llm.address().port}/v1` }),
      });
      await httpJson("/api/admin/whatsapp/ai/settings", { method: "PUT", headers: H, body: JSON.stringify({ autoReply: true, debounceSec: 0, keywords: [], welcome: { enabled: false }, away: { enabled: false } }) });
      const cob = (await httpJson("/api/admin/whatsapp/departments", { method: "POST", headers: H, body: JSON.stringify({ name: "Cobrança", memberIds: [] }) })).json.departments.find((d) => d.name === "Cobrança");

      // Só a gestão cria agente; agente pede nome; setor tem que ser da clínica.
      const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
      assert.equal((await httpJson("/api/admin/whatsapp/agents", { method: "POST", headers: { "Content-Type": "application/json", Cookie: rita.cookie }, body: JSON.stringify({ name: "X" }) })).status, 403);
      assert.equal((await httpJson("/api/admin/whatsapp/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "" }) })).status, 400);
      assert.equal((await httpJson("/api/admin/whatsapp/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "Y", departmentId: "dep_de_outra" }) })).status, 404);
      await httpJson("/api/admin/whatsapp/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "Lia", instructions: "Faça a triagem com carinho." }) });
      const t = (await httpJson("/api/admin/whatsapp/agents", { method: "POST", headers: H, body: JSON.stringify({ name: "Fin", departmentId: cob.id, instructions: "Fale de boletos e Pix." }) })).json;
      const lia = t.agents.find((a) => a.name === "Lia");
      const fin = t.agents.find((a) => a.name === "Fin");
      assert.equal(lia.departmentId, null);
      assert.equal(fin.departmentId, cob.id);

      // 1) Paciente novo: a triagem (Lia) pega, manda para Cobrança, e o Fin já responde.
      await inbound("5511944440001", "Oi, quero pagar meu boleto", "AG-1");
      let c = contact("5511944440001");
      await waitFor(() => aiMsgs(c.id).length >= 2);
      c = contact("5511944440001");
      assert.equal(c.department_id, cob.id, "Triagem mandou para Cobrança");
      assert.equal(c.assigned_agent_id, fin.id, "Agente do setor assumiu");
      const sent = aiMsgs(c.id).map((m) => ({ body: m.body, agent: JSON.parse(m.meta_json || "{}").agentName }));
      assert.equal(sent[0].agent, "Lia");
      assert.ok(!sent[0].body.includes("[SETOR"), "Marcador nunca vai para o paciente");
      assert.equal(sent[1].agent, "Fin");
      assert.ok(events(c.id).some((e) => e.includes("Atendida pelo agente Lia")));
      assert.ok(events(c.id).some((e) => e.includes("Lia transferiu para setor Cobrança")));
      const liaPrompt = prompts.find((p) => p.includes('AGENTE "Lia"'));
      assert.ok(liaPrompt.includes("assistente virtual") && liaPrompt.includes("Faça a triagem com carinho.") && liaPrompt.includes("Cobrança"));
      assert.ok(liaPrompt.includes("Nunca dê diagnóstico"), "Regras de saúde continuam no agente");
      const list = (await httpJson("/api/admin/whatsapp/conversations", { headers: { Cookie: ownerCookie } })).json.conversations.find((x) => x.id === c.id);
      assert.equal(list.assignedAgentName, "Fin");

      // 2) Paciente pede humano: o Fin passa para a equipe e sai.
      await inbound("5511944440001", "Quero falar com um humano", "AG-2");
      await waitFor(() => !contact("5511944440001").assigned_agent_id);
      c = contact("5511944440001");
      assert.equal(c.assigned_agent_id, null);
      assert.equal(c.needs_human, 1);
      assert.ok(events(c.id).some((e) => e.includes("Fin passou para a equipe")));
      const n = aiMsgs(c.id).length;
      await inbound("5511944440001", "Alô?", "AG-3");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(aiMsgs(c.id).length, n, "Depois de passar para a equipe, a IA não volta sozinha");

      // 3) A equipe devolve para o agente; depois a dona assume e o agente sai.
      const back = await httpJson(`/api/admin/whatsapp/conversations/${c.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ agentId: fin.id }) });
      assert.equal(back.status, 200);
      assert.equal(back.json.conversation.assignedAgentId, fin.id);
      assert.equal(contact("5511944440001").needs_human, 0);
      const ownerId = db.prepare("SELECT id FROM users WHERE email = ?").get(owner.email).id;
      const take = await httpJson(`/api/admin/whatsapp/conversations/${c.id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ userId: ownerId }) });
      assert.equal(take.json.conversation.assignedAgentId, null);
      assert.equal(take.json.conversation.assignedUserId, ownerId);

      // 4) Agente desligado não pega conversa; apagar devolve as conversas dele.
      await httpJson(`/api/admin/whatsapp/agents/${lia.id}`, { method: "PUT", headers: H, body: JSON.stringify({ name: "Lia", active: false }) });
      await inbound("5511944440002", "Bom dia", "AG-4");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(contact("5511944440002").assigned_agent_id, null, "Lia desligada");
      await httpJson(`/api/admin/whatsapp/conversations/${contact("5511944440002").id}/assign`, { method: "POST", headers: H, body: JSON.stringify({ departmentId: cob.id }) });
      assert.equal(contact("5511944440002").assigned_agent_id, fin.id, "Mandar para o setor entrega ao agente de lá");
      await httpJson(`/api/admin/whatsapp/agents/${fin.id}`, { method: "DELETE", headers: H });
      assert.equal(contact("5511944440002").assigned_agent_id, null);
    } finally {
      await httpJson("/api/admin/whatsapp/ai/settings", { method: "PUT", headers: H, body: JSON.stringify({ autoReply: false }) });
      for (const a of (await httpJson("/api/admin/whatsapp/team", { headers: { Cookie: ownerCookie } })).json.agents || []) {
        await httpJson(`/api/admin/whatsapp/agents/${a.id}`, { method: "DELETE", headers: H });
      }
      llm.close();
    }
  });

  await test("Recuperação: manda pelo WhatsApp do Pulso, fica na conversa e no histórico; recuperado e dispensado gravam certo", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const http = await import("node:http");
    const gwSent = [];
    const gw = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        gwSent.push(JSON.parse(b || "{}"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    gw.listen(0, "127.0.0.1");
    await new Promise((r) => gw.once("listening", r));
    try {
      await httpJson("/api/admin/whatsapp/config", { method: "PUT", headers: H, body: JSON.stringify({ provider: "waha", fields: { url: `http://127.0.0.1:${gw.address().port}`, apiKey: "k" } }) });
      await httpJson("/api/admin/whatsapp/provider", { method: "POST", headers: H, body: JSON.stringify({ provider: "waha" }) });
      const pat = db.prepare("SELECT id, name, phone FROM patients WHERE clinic_id = ? AND length(phone) >= 10 LIMIT 1").get(clinicA.id);
      const payload = { patientId: pat.id, queueType: "overdue_return", potentialCents: 35000, scriptTitle: "Retorno", text: "Oi! Já faz um tempo da sua última consulta. Vamos marcar o retorno?" };

      // Só a gestão (quem vê o Radar).
      const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
      assert.equal((await httpJson("/api/admin/whatsapp/recovery-send", { method: "POST", headers: { "Content-Type": "application/json", Cookie: rita.cookie }, body: JSON.stringify(payload) })).status, 403);
      assert.equal((await httpJson("/api/admin/whatsapp/recovery-send", { method: "POST", headers: H, body: JSON.stringify({ ...payload, queueType: "x" }) })).status, 400);

      const antes = db.prepare("SELECT COUNT(*) AS n FROM recovery_actions WHERE clinic_id = ?").get(clinicA.id).n;
      const ok = await httpJson("/api/admin/whatsapp/recovery-send", { method: "POST", headers: H, body: JSON.stringify(payload) });
      assert.equal(ok.status, 201, JSON.stringify(ok.json));
      assert.ok(gwSent.some((g) => JSON.stringify(g).includes("marcar o retorno")), "Saiu pelo WhatsApp da clínica");
      const conv = db.prepare("SELECT * FROM wa_contacts WHERE id = ?").get(ok.json.conversationId);
      assert.equal(conv.patient_id, pat.id, "Conversa ligada à ficha");
      assert.ok(db.prepare("SELECT 1 FROM wa_messages WHERE contact_id = ? AND direction = 'out' AND body LIKE '%marcar o retorno%'").get(conv.id), "Fica na conversa");
      assert.equal(ok.json.action.status, "contacted");
      assert.equal(ok.json.action.channel, "whatsapp");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recovery_actions WHERE clinic_id = ?").get(clinicA.id).n, antes + 1);

      // Recuperado e dispensado (a tela manda "outcome"): antes viravam "contatado".
      const rec = await httpJson("/api/admin/recovery/actions", { method: "POST", headers: H, body: JSON.stringify({ patientId: pat.id, queueType: "overdue_return", outcome: "recovered", potentialCents: 35000 }) });
      assert.equal(rec.json.action.status, "recovered");
      assert.equal(rec.json.action.recoveredCents, 35000);
      const dis = await httpJson("/api/admin/recovery/actions", { method: "POST", headers: H, body: JSON.stringify({ patientId: pat.id, queueType: "overdue_return", outcome: "dismissed" }) });
      assert.equal(dis.json.action.status, "dismissed");

      // WhatsApp fora do ar: a mensagem fica na conversa como não enviada e não conta como contato.
      gw.close();
      await new Promise((r) => setTimeout(r, 50));
      const n = db.prepare("SELECT COUNT(*) AS n FROM recovery_actions WHERE clinic_id = ?").get(clinicA.id).n;
      const off = await httpJson("/api/admin/whatsapp/recovery-send", { method: "POST", headers: H, body: JSON.stringify({ ...payload, text: "Tentativa com o WhatsApp fora" }) });
      assert.equal(off.status, 502);
      assert.equal(off.json.code, "NOT_SENT");
      assert.equal(off.json.message.status, "failed");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recovery_actions WHERE clinic_id = ?").get(clinicA.id).n, n);
    } finally {
      gw.close();
    }
  });

  await test("Relatórios e contratos: números do mês, pacote com parcelas e sessões, convênio com teto e cobrança, só a gestão", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const now = new Date().toISOString();
    const prof = db.prepare("SELECT id, commission_pct FROM professionals WHERE clinic_id = ? AND active = 1 ORDER BY created_at LIMIT 1").get(clinicA.id);
    const svc = db.prepare("SELECT id, price_cents FROM services WHERE clinic_id = ? AND price_cents > 0 ORDER BY created_at LIMIT 1").get(clinicA.id);
    const pats = db.prepare("SELECT id FROM patients WHERE clinic_id = ? ORDER BY created_at LIMIT 2").all(clinicA.id);
    const ap = (id, patient, day, status, price = svc.price_cents) =>
      db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min, status, price_cents, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'consultation', 'Teste', ?, ?, 30, ?, ?, ?, ?)`).run(id, clinicA.id, patient, prof.id, svc.id, `2030-03-${day}T10:00:00-03:00`, `2030-03-${day}T10:30:00-03:00`, status, price, now, now);
    ap("apt_rel_1", pats[0].id, "04", "completed");
    ap("apt_rel_2", pats[1].id, "05", "completed");
    ap("apt_rel_3", pats[1].id, "06", "no_show");
    ap("apt_rel_4", pats[1].id, "07", "cancelled");
    db.prepare(`INSERT INTO appointments (id, clinic_id, patient_id, professional_id, service_id, kind, title, starts_at, ends_at, duration_min, status, price_cents, created_at, updated_at)
      VALUES ('apt_rel_prev', ?, ?, ?, ?, 'consultation', 'Teste', '2030-02-10T10:00:00-03:00', '2030-02-10T10:30:00-03:00', 30, 'completed', 100, ?, ?)`).run(clinicA.id, pats[0].id, prof.id, svc.id, now, now);
    const tx = (id, type, amount, status, due, paid) =>
      db.prepare(`INSERT INTO transactions (id, clinic_id, professional_id, type, category, description, amount_cents, method, status, due_date, paid_at, created_at)
        VALUES (?, ?, ?, ?, 'consulta', 'Teste', ?, 'pix', ?, ?, ?, ?)`).run(id, clinicA.id, type === "income" ? prof.id : null, type, amount, status, due, paid, now);
    tx("tx_rel_1", "income", 50000, "paid", "2030-03-04", "2030-03-04T12:00:00-03:00");
    tx("tx_rel_2", "expense", 20000, "paid", "2030-03-10", "2030-03-10T12:00:00-03:00");
    tx("tx_rel_3", "income", 7000, "pending", "2030-03-20", null);

    const rep = await httpJson("/api/admin/reports/month?month=2030-03", { headers: H });
    assert.equal(rep.status, 200, JSON.stringify(rep.json));
    const s = rep.json.summary;
    assert.equal(s.completed, 2);
    assert.equal(s.noShow, 1);
    assert.equal(s.cancelled, 1);
    assert.equal(s.noShowRate, 33.3);
    assert.equal(s.producedCents, svc.price_cents * 2);
    assert.equal(s.receivedCents, 50000);
    assert.equal(s.expensesCents, 20000);
    assert.equal(s.receivablePendingCents, 7000);
    const payout = Math.round((50000 * prof.commission_pct) / 100);
    assert.equal(s.payoutCents, payout);
    assert.equal(s.resultCents, 50000 - 20000 - payout);
    assert.equal(rep.json.previous.summary.completed, 1, "Compara com o mês anterior");
    assert.equal(rep.json.byProfessional.find((x) => x.professionalId === prof.id).completed, 2);
    assert.equal((await httpJson("/api/admin/reports/month?month=2030-13", { headers: H })).json.month.length, 7, "Mês inválido cai no mês atual");

    // Relatório é da gestão. A recepção fecha contrato com paciente; convênio continua com a gestão.
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const RH = { "Content-Type": "application/json", Cookie: rita.cookie };
    assert.equal((await httpJson("/api/admin/reports/month", { headers: RH })).status, 403);
    const ritaList = await httpJson("/api/admin/contracts?kind=convenio", { headers: RH });
    assert.equal(ritaList.status, 200, "Recepção lista contratos");
    assert.ok(ritaList.json.contracts.every((c) => c.kind === "paciente"), "Recepção só vê contrato de paciente");
    assert.equal((await httpJson("/api/admin/contracts", { method: "POST", headers: RH, body: JSON.stringify({ kind: "convenio", title: "X" }) })).status, 403, "Recepção não cria convênio");
    assert.equal((await httpJson("/api/admin/contracts", { method: "POST", headers: RH, body: JSON.stringify({ kind: "paciente", title: "Pacote", items: [] }) })).json.code, "INVALID_PATIENT", "Recepção cria contrato de paciente");
    assert.equal((await httpJson("/api/admin/contracts/payers", { headers: RH })).status, 200);

    // Contrato de paciente: rascunho -> ativo gera parcelas; valor travado; cancelar cancela o que falta.
    assert.equal((await httpJson("/api/admin/contracts", { method: "POST", headers: H, body: JSON.stringify({ kind: "paciente", title: "Pacote", items: [] }) })).json.code, "INVALID_PATIENT");
    const pc = await httpJson("/api/admin/contracts", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ kind: "paciente", title: "Pacote 3 consultas", patientId: pats[0].id, items: [{ serviceId: svc.id, qty: 3, unitCents: 10000 }], totalCents: 30001, installments: 3, firstDueDate: "2030-03-01", startsOn: "2030-03-01" }),
    });
    assert.equal(pc.status, 201, JSON.stringify(pc.json));
    const c1 = pc.json.contract;
    assert.match(c1.number, /^CT-\d{4}-\d{3}$/);
    assert.equal(c1.status, "rascunho");
    assert.equal(c1.sessions.total, 3);
    assert.equal(c1.sessions.used, 1, "Atendimento feito do paciente no serviço conta como sessão");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE contract_id = ?").get(c1.id).n, 0, "Rascunho não lança nada");
    const act = await httpJson(`/api/admin/contracts/${c1.id}/status`, { method: "POST", headers: H, body: JSON.stringify({ status: "ativo" }) });
    assert.equal(act.status, 200, JSON.stringify(act.json));
    assert.equal(act.json.installmentsCreated, 3);
    const sched = act.json.contract.schedule;
    assert.equal(sched.reduce((n, t) => n + t.amountCents, 0), 30001, "Parcelas somam o total");
    assert.deepEqual(sched.map((t) => t.dueDate), ["2030-03-01", "2030-04-01", "2030-05-01"]);
    assert.equal((await httpJson(`/api/admin/contracts/${c1.id}/status`, { method: "POST", headers: H, body: JSON.stringify({ status: "ativo" }) })).status, 409);
    assert.equal((await httpJson(`/api/admin/contracts/${c1.id}`, { method: "PUT", headers: H, body: JSON.stringify({ totalCents: 100 }) })).json.code, "CONTRACT_LOCKED");
    assert.equal((await httpJson(`/api/admin/contracts/${c1.id}`, { method: "DELETE", headers: H })).status, 409, "Ativo não se apaga");
    await httpJson(`/api/admin/finance/transactions/${sched[0].id}/pay`, { method: "POST", headers: H, body: "{}" });

    // Recepção cobra a parcela no Pix (copia e cola + WhatsApp) e marca como recebida.
    const ctClinic = db.prepare("SELECT clinic_id FROM contracts WHERE id = ?").get(c1.id).clinic_id;
    const oldKey = db.prepare("SELECT pix_key FROM clinics WHERE id = ?").get(ctClinic).pix_key;
    db.prepare("UPDATE clinics SET pix_key = '' WHERE id = ?").run(ctClinic);
    assert.equal((await httpJson(`/api/admin/contracts/${c1.id}/parcelas/${sched[1].id}/pix`, { method: "POST", headers: RH, body: "{}" })).json.code, "NO_PIX_KEY", "Sem chave Pix avisa");
    db.prepare("UPDATE clinics SET pix_key = 'financeiro@clinica-a.com', pix_key_type = 'email' WHERE id = ?").run(ctClinic);
    const ppix = await httpJson(`/api/admin/contracts/${c1.id}/parcelas/${sched[1].id}/pix`, { method: "POST", headers: RH, body: "{}" });
    assert.equal(ppix.status, 200, JSON.stringify(ppix.json));
    assert.match(ppix.json.payload, /^000201/, "Pix copia e cola no padrão do Banco Central");
    assert.ok(ppix.json.qrDataUrl.startsWith("data:image/png"), "QR do Pix");
    assert.equal(ppix.json.amountCents, sched[1].amountCents);
    assert.equal((await httpJson(`/api/admin/contracts/${c1.id}/parcelas/${sched[0].id}/pix`, { method: "POST", headers: RH, body: "{}" })).json.code, "NOT_PENDING", "Parcela paga não gera Pix");
    const rec = await httpJson(`/api/admin/contracts/${c1.id}/parcelas/${sched[1].id}/recebido`, { method: "POST", headers: RH, body: JSON.stringify({ method: "dinheiro" }) });
    assert.equal(rec.status, 200, JSON.stringify(rec.json));
    assert.equal(db.prepare("SELECT status, method FROM transactions WHERE id = ?").get(sched[1].id).method, "dinheiro");
    db.prepare("UPDATE clinics SET pix_key = ? WHERE id = ?").run(oldKey, ctClinic);
    const cancel = await httpJson(`/api/admin/contracts/${c1.id}/status`, { method: "POST", headers: H, body: JSON.stringify({ status: "cancelado" }) });
    assert.equal(cancel.json.installmentsCancelled, 1);
    assert.equal(db.prepare("SELECT status FROM transactions WHERE id = ?").get(sched[0].id).status, "paid", "Parcela paga continua paga");

    // Contrato a partir de proposta já cobrada: a cobrança da proposta entra no contrato, sem cobrar duas vezes.
    const prop = await httpJson(`/api/admin/patients/${pats[1].id}/proposals`, { method: "POST", headers: H, body: JSON.stringify({ title: "Plano teste", items: [{ name: "Item", qty: 1, unitCents: 40000 }], depositCents: 10000 }) });
    await httpJson(`/api/admin/proposals/${prop.json.proposal.id}`, { method: "PATCH", headers: H, body: JSON.stringify({ status: "accepted" }) });
    const pc2 = await httpJson("/api/admin/contracts", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ kind: "paciente", title: "Plano teste", patientId: pats[1].id, proposalId: prop.json.proposal.id, totalCents: 40000, installments: 2 }),
    });
    const act2 = await httpJson(`/api/admin/contracts/${pc2.json.contract.id}/status`, { method: "POST", headers: H, body: JSON.stringify({ status: "ativo" }) });
    assert.equal(act2.json.contract.schedule.reduce((n, t) => n + t.amountCents, 0), 40000, "Sinal da proposta + parcelas = total");
    assert.equal(act2.json.contract.schedule.length, 3);
    assert.equal((await httpJson("/api/admin/contracts", { method: "POST", headers: H, body: JSON.stringify({ kind: "paciente", title: "Outro", patientId: pats[0].id, proposalId: prop.json.proposal.id, totalCents: 100 }) })).json.code, "INVALID_PROPOSAL");

    // Convênio: tabela, teto, atendimento "pago por", produção e cobrança do mês.
    assert.equal((await httpJson("/api/admin/contracts", { method: "POST", headers: H, body: JSON.stringify({ kind: "convenio", title: "Sem nome", items: [{ serviceId: svc.id, unitCents: 1 }] }) })).json.code, "INVALID_CLIENT");
    const cv = await httpJson("/api/admin/contracts", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ kind: "convenio", clientType: "prefeitura", clientName: "Prefeitura Teste", title: "Consultas", items: [{ serviceId: svc.id, unitCents: 15000 }], monthlyCapCents: 20000, billingDay: 10, startsOn: "2030-03-01", endsOn: "2030-12-31" }),
    });
    assert.equal(cv.status, 201, JSON.stringify(cv.json));
    const cid = cv.json.contract.id;
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_1/payer`, { method: "PUT", headers: RH, body: JSON.stringify({ contractId: cid }) })).json.code, "INVALID_PAYER", "Rascunho não paga");
    await httpJson(`/api/admin/contracts/${cid}/status`, { method: "POST", headers: H, body: JSON.stringify({ status: "ativo" }) });
    assert.ok((await httpJson("/api/admin/contracts/payers", { headers: RH })).json.payers.some((p) => p.id === cid));
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_1/payer`, { method: "PUT", headers: RH, body: JSON.stringify({ contractId: cid }) })).status, 200, "Recepção marca na agenda");
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_2/payer`, { method: "PUT", headers: H, body: JSON.stringify({ contractId: cid }) })).status, 200);
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_prev/payer`, { method: "PUT", headers: H, body: JSON.stringify({ contractId: cid }) })).json.code, "OUT_OF_TERM");
    const det = await httpJson(`/api/admin/contracts/${cid}?month=2030-03`, { headers: H });
    assert.equal(det.json.contract.production.completed, 2);
    assert.equal(det.json.contract.production.totalCents, 30000, "Vale o preço da tabela");
    assert.equal(det.json.contract.production.billableCents, 20000, "Limitado ao teto");
    const bill = await httpJson(`/api/admin/contracts/${cid}/bill`, { method: "POST", headers: H, body: JSON.stringify({ month: "2030-03" }) });
    assert.equal(bill.status, 201, JSON.stringify(bill.json));
    assert.equal(bill.json.amountCents, 20000);
    assert.equal(bill.json.dueDate, "2030-04-10");
    assert.equal((await httpJson(`/api/admin/contracts/${cid}/bill`, { method: "POST", headers: H, body: JSON.stringify({ month: "2030-03" }) })).json.code, "ALREADY_BILLED");
    const rep2 = await httpJson("/api/admin/reports/month?month=2030-03", { headers: H });
    const pref = rep2.json.byPayer.find((x) => x.contractId === cid);
    assert.equal(pref.name, "Prefeitura Teste");
    assert.equal(pref.completed, 2);
    assert.equal(rep2.json.summary.producedCents, 30000, "Produção usa o preço do convênio");
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_2/payer`, { method: "PUT", headers: H, body: JSON.stringify({ contractId: null }) })).json.payerName, "Particular");

    // Outra clínica não enxerga: dona só da clínica B.
    const donoB = `usr_${crypto.randomBytes(6).toString("hex")}`;
    db.prepare("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, 'Dono B', 'dono@clinica-b.com', ?, 'owner', ?, 1, ?)").run(donoB, hashPassword("senha-do-dono-b-1"), clinicB.id, now);
    db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(donoB, clinicB.id, now);
    const BH = { "Content-Type": "application/json", Cookie: (await loginAs("dono@clinica-b.com", "senha-do-dono-b-1")).cookie };
    assert.equal((await httpJson(`/api/admin/contracts/${cid}`, { headers: BH })).status, 404);
    assert.equal((await httpJson(`/api/admin/contracts/${cid}/bill`, { method: "POST", headers: BH, body: JSON.stringify({ month: "2030-04" }) })).status, 404);
    assert.equal((await httpJson(`/api/admin/appointments/apt_rel_1/payer`, { method: "PUT", headers: BH, body: JSON.stringify({ contractId: null }) })).status, 404);
    assert.equal((await httpJson("/api/admin/contracts", { headers: BH })).json.contracts.length, 0);
    assert.equal((await httpJson("/api/admin/reports/month?month=2030-03", { headers: BH })).json.summary.completed, 0);
  });

  await testSus("Radar SUS da clínica: preço SUS de cada serviço, código que saiu da tabela, preço que caiu, contrato × tabela, selo do menu, só a gestão", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const comps = getSusStatus(susDb).competencias.map((c) => (typeof c === "string" ? c : c.code));
    const [latest, previous] = comps;
    // Um código igual nas duas tabelas, um que saiu da última e um que ficou mais barato.
    const same = susDb.prepare(`SELECT a.codigo, a.valor_amb_cents AS v FROM sus_procedimentos a JOIN sus_procedimentos b ON b.codigo = a.codigo AND b.competencia = ?
      WHERE a.competencia = ? AND a.valor_amb_cents > 0 AND a.valor_amb_cents = b.valor_amb_cents LIMIT 1`).get(previous, latest);
    const gone = susDb.prepare(`SELECT codigo FROM sus_procedimentos p WHERE competencia = ? AND NOT EXISTS (SELECT 1 FROM sus_procedimentos q WHERE q.competencia = ? AND q.codigo = p.codigo) LIMIT 1`).get(previous, latest);
    const down = susDb.prepare(`SELECT a.codigo, a.valor_amb_cents AS v, b.valor_amb_cents AS old FROM sus_procedimentos a JOIN sus_procedimentos b ON b.codigo = a.codigo AND b.competencia = ?
      WHERE a.competencia = ? AND a.valor_amb_cents < b.valor_amb_cents LIMIT 1`).get(previous, latest);
    assert.ok(same && gone && down, "A base de teste tem os três casos");

    const svcs = db.prepare("SELECT id FROM services WHERE clinic_id = ? AND active = 1 ORDER BY sort_order LIMIT 4").all(clinicA.id);
    const link = async (id, code) =>
      assert.equal((await httpJson(`/api/admin/studio/services/${id}`, { method: "PUT", headers: H, body: JSON.stringify({ sigtapCode: code, sigtapName: "Teste" }) })).status, 200);
    await link(svcs[0].id, same.codigo);
    await link(svcs[1].id, gone.codigo);
    await link(svcs[2].id, down.codigo);
    await link(svcs[3].id, "");

    const r = await httpJson("/api/admin/sus/clinica", { headers: H });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.indexed, true);
    assert.equal(r.json.competencia, latest);
    const by = (id) => r.json.services.find((x) => x.serviceId === id);
    assert.equal(by(svcs[0].id).susCents, same.v, "Preço SUS do serviço");
    assert.ok(["ok", "regra"].includes(by(svcs[0].id).status));
    assert.equal(by(svcs[1].id).status, "revogado", "Código que saiu da tabela");
    assert.equal(by(svcs[2].id).status, "caiu");
    assert.equal(by(svcs[2].id).prevCents, down.old);
    assert.ok(by(svcs[2].id).pct < 0);
    assert.equal(by(svcs[3].id).status, "sem_codigo");
    assert.ok(r.json.summary.alerts >= 2);
    assert.equal(r.json.summary.unlinked, r.json.services.filter((x) => !x.sigtapCode).length);

    // Contrato com prefeitura: quantas vezes a tabela do SUS ele paga.
    const cv = await httpJson("/api/admin/contracts", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ kind: "convenio", clientType: "prefeitura", clientName: "Prefeitura Radar", title: "Consultas", items: [{ serviceId: svcs[0].id, unitCents: same.v * 3 }] }),
    });
    assert.equal(cv.status, 201, JSON.stringify(cv.json));
    const r2 = await httpJson("/api/admin/sus/clinica", { headers: H });
    const ct = r2.json.contracts.find((c) => c.id === cv.json.contract.id);
    assert.equal(ct.items[0].susCents, same.v);
    assert.equal(ct.items[0].multiplier, 3);

    // Selo do menu = alertas desta clínica.
    const ov = await httpJson("/api/admin/overview", { headers: H });
    assert.equal(ov.json.susClinicAlerts, r2.json.summary.alerts);

    // Recepção não vê o Radar; outra clínica não vê os serviços desta.
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    assert.equal((await httpJson("/api/admin/sus/clinica", { headers: { Cookie: rita.cookie } })).status, 403);
    const BH = { Cookie: (await loginAs("dono@clinica-b.com", "senha-do-dono-b-1")).cookie };
    const rb = await httpJson("/api/admin/sus/clinica", { headers: BH });
    assert.equal(rb.status, 200);
    assert.ok(!rb.json.services.some((x) => svcs.some((s) => s.id === x.serviceId)));
    assert.ok(!rb.json.contracts.some((c) => c.id === cv.json.contract.id));
  });

  await test("Testar atendimento: IA responde sozinha, manda para o setor certo e passa para a equipe em assunto de saúde", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    const me = (await httpJson("/api/admin/whatsapp/team", { headers: H })).json;
    for (const nome of ["Recepção", "Agendamento", "Financeiro", "Pós-consulta"]) {
      if (!me.departments.some((d) => d.name === nome)) await httpJson("/api/admin/whatsapp/departments", { method: "POST", headers: H, body: JSON.stringify({ name: nome }) });
    }
    const r0 = await httpJson("/api/admin/whatsapp/simulador", { method: "POST", headers: H, body: JSON.stringify({ reset: true }) });
    assert.equal(r0.status, 200, JSON.stringify(r0.json));
    const r1 = await httpJson("/api/admin/whatsapp/simulador", { method: "POST", headers: H, body: JSON.stringify({ text: "Quero marcar uma consulta" }) });
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    assert.ok(r1.json.passos.some((p) => p.tipo === "setor" && /Agendamento/.test(p.texto)), JSON.stringify(r1.json.passos));
    assert.ok(r1.json.passos.some((p) => p.tipo === "ia"));
    const id = r1.json.conversation.id;
    const msgs = (await httpJson(`/api/admin/whatsapp/conversations/${id}/messages`, { headers: H })).json.messages;
    assert.ok(msgs.some((m) => m.direction === "out" && m.author === "IA"), "IA respondeu");
    const r2 = await httpJson("/api/admin/whatsapp/simulador", { method: "POST", headers: H, body: JSON.stringify({ text: "Quanto custa? Posso pagar no pix?" }) });
    assert.ok(r2.json.passos.some((p) => /Financeiro/.test(p.texto)));
    const r3 = await httpJson("/api/admin/whatsapp/simulador", { method: "POST", headers: H, body: JSON.stringify({ text: "Estou com muita dor depois do procedimento" }) });
    assert.ok(r3.json.passos.some((p) => p.tipo === "equipe"), "Saúde vai para pessoa");
    assert.equal(db.prepare("SELECT needs_human FROM wa_contacts WHERE id = ?").get(id).needs_human, 1);
  });

  await test("Fotos: logo, capa, galeria e foto do profissional pela gestão; cada um troca a própria; só imagem de verdade; aparece no site", async () => {
    const H = { "Content-Type": "application/json", Cookie: ownerCookie };
    // PNG de 1x1 de verdade.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const file = { name: "logo.png", mime: "image/png", dataBase64: png };
    const logo = await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "logo", file }) });
    assert.equal(logo.status, 201, JSON.stringify(logo.json));
    assert.match(logo.json.logoUrl, /^\/midia\/[\w-]+\/img_[\w-]+\.png$/);
    const served = await fetch(`${BASE}${logo.json.logoUrl}`);
    assert.equal(served.status, 200, "Foto servida em /midia");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    const fora = await fetch(`${BASE}/midia/%2e%2e/%2e%2e/pulso.sqlite`);
    assert.ok(!(await fora.text()).startsWith("SQLite format"), "Nada fora das fotos");
    assert.equal((await fetch(`${BASE}/midia/x/img_a.html`)).status, 404, "Só imagem");
    // Um "PNG" que é HTML não entra.
    const fake = Buffer.from("<script>alert(1)</script>").toString("base64");
    assert.equal((await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "galeria", file: { name: "x.png", mime: "image/png", dataBase64: fake } }) })).json.code, "INVALID_FILE");
    assert.equal((await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "galeria", file: { name: "x.svg", mime: "image/svg+xml", dataBase64: fake } }) })).json.code, "INVALID_FILE", "SVG não entra");
    const gal = await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "galeria", file }) });
    assert.equal(gal.status, 201);
    assert.ok(gal.json.gallery.some((g) => g.url === gal.json.url));
    const capa = await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "capa", file }) });
    assert.equal(capa.json.heroImage, capa.json.url);
    const prof = capa.json.professionals[0];
    const pf = await httpJson("/api/admin/midia", { method: "POST", headers: H, body: JSON.stringify({ alvo: "profissional", professionalId: prof.id, file }) });
    assert.equal(pf.json.professionals.find((p) => p.id === prof.id).avatarUrl, pf.json.url);
    // O site público mostra logo, capa e a foto do profissional.
    const clinicRow = db.prepare("SELECT slug FROM clinics WHERE logo_url = ?").get(logo.json.logoUrl);
    const pub = await httpJson(`/api/public/clinic/${clinicRow.slug}`);
    assert.equal(pub.json.clinic.logoUrl, logo.json.logoUrl);
    assert.equal(pub.json.clinic.heroImage, capa.json.url);
    // Tirar da galeria apaga o arquivo.
    const del = await httpJson("/api/admin/midia", { method: "DELETE", headers: H, body: JSON.stringify({ alvo: "galeria", url: gal.json.url }) });
    assert.ok(!del.json.gallery.some((g) => g.url === gal.json.url));
    assert.equal((await fetch(`${BASE}${gal.json.url}`)).status, 404);
    // Recepção não troca foto da clínica, mas troca a própria.
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const RH = { "Content-Type": "application/json", Cookie: rita.cookie };
    assert.equal((await httpJson("/api/admin/midia", { method: "POST", headers: RH, body: JSON.stringify({ alvo: "logo", file }) })).status, 403);
    const mine = await httpJson("/api/admin/midia/minha-foto", { method: "POST", headers: RH, body: JSON.stringify({ file }) });
    assert.equal(mine.status, 201, JSON.stringify(mine.json));
    assert.equal((await httpJson("/api/admin/me/perfil", { headers: RH })).json.user.avatarUrl, mine.json.avatarUrl);
  });

  await test("IA: grava tokens e custo, respeita o teto do mês e o modelo de cada uso; recepção não usa o assistente", async () => {
    const { createAiService } = await import("../server/ai.mjs");
    const clinicId = db.prepare("SELECT id FROM clinics ORDER BY created_at LIMIT 1").get().id;
    let ultimoModelo = "";
    const fetchFalso = async (_url, init) => {
      ultimoModelo = JSON.parse(init.body).model;
      return new Response(JSON.stringify({ content: [{ type: "text", text: "Hipóteses: A, B." }], usage: { input_tokens: 1000, output_tokens: 500 } }), { status: 200 });
    };
    const ai = createAiService(db, { setHooks() {} }, { log: {}, fetchImpl: fetchFalso });
    ai.saveProviderConfig(clinicId, { provider: "anthropic", apiKey: "chave-de-teste", model: "claude-sonnet-5-5" });
    ai.saveSettings(clinicId, { modelos: { medico: "claude-haiku-5-5" }, custos: { dolar: 5, tetoMensalReais: 0 } });
    const r = await ai.assistenteMedico(clinicId, { contexto: "Idade: 40 anos", messages: [{ role: "user", content: "Diferenciais?" }], who: "Dra. Teste" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(ultimoModelo, "claude-haiku-5-5", "o assistente usa o modelo escolhido para ele");
    const u = db.prepare("SELECT * FROM ai_usage WHERE clinic_id = ? AND feature = 'medico' ORDER BY created_at DESC LIMIT 1").get(clinicId);
    assert.equal(u.input_tokens, 1000);
    assert.equal(u.output_tokens, 500);
    // Haiku 5.5: US$ 0,10 entrada e US$ 0,50 saída por milhão -> 0,0001 + 0,00025 = US$ 0,00035
    assert.equal(u.cost_usd_micros, 350);
    const g = ai.gastos(clinicId);
    assert.ok(g.chamadas >= 1 && g.porUso.some((x) => x.id === "medico"));
    // Teto atingido: a IA para.
    db.prepare("INSERT INTO ai_usage (id, clinic_id, feature, provider, model, cost_usd_micros, created_at) VALUES ('aiu_teto', ?, 'whatsapp', 'anthropic', 'x', 10000000, ?)").run(clinicId, new Date().toISOString());
    ai.saveSettings(clinicId, { custos: { tetoMensalReais: 10 } });
    const bloqueada = await ai.assistenteMedico(clinicId, { messages: [{ role: "user", content: "De novo?" }] });
    assert.equal(bloqueada.ok, false);
    assert.equal(bloqueada.limite, true);
    db.prepare("DELETE FROM ai_usage WHERE clinic_id = ?").run(clinicId);
    // Recepção nunca chega no assistente.
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const resp = await httpJson("/api/admin/fila/qualquer/ia", { method: "POST", headers: { "Content-Type": "application/json", Cookie: rita.cookie }, body: JSON.stringify({ messages: [{ role: "user", content: "oi" }] }) });
    assert.equal(resp.status, 403);
  });

  // ======================================================================
  // Segurança: o mesmo padrão rodado no ZapFlow em 03/12 (CORS, maiúsculas,
  // SSRF, escopo de token, webhook, limite de tentativas) + conversas.
  // ======================================================================
  {
    // A conta demo já foi desativada no teste de produção: a suíte usa a dona da clínica A.
    const dona = await loginAs(owner.email, owner.password);
    assert.equal(dona.status, 200, dona.text);
    adminCookie = dona.cookie;
  }
  await test("Primeiro acesso: dono só com a clínica de exemplo cria a dele; demo e equipe nunca veem; exemplo não é alterado", async () => {
    const { hashPassword: hp } = await import("../server/db.mjs");
    const novoId = `usr_${crypto.randomBytes(6).toString("hex")}`;
    db.prepare("UPDATE clinics SET exemplo = 1 WHERE id = ?").run(clinicA.id);
    try {
      db.prepare("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, 'Joana Lima', 'joana@nova.com', ?, 'owner', ?, 1, ?)").run(novoId, hp("senha-da-joana-123"), clinicA.id, new Date().toISOString());
      db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(novoId, clinicA.id, new Date().toISOString());
      const joana = await loginAs("joana@nova.com", "senha-da-joana-123");
      const J = { "Content-Type": "application/json", Cookie: joana.cookie };
      const st = await httpJson("/api/admin/primeiro-acesso", { headers: J });
      assert.equal(st.status, 200, st.text);
      assert.equal(st.json.mostrar, true);
      assert.equal(st.json.modo, "criar");
      // Não dá para "concluir" nem virar profissional na clínica de exemplo.
      assert.equal((await httpJson("/api/admin/primeiro-acesso/eu-atendo", { method: "POST", headers: J, body: "{}" })).status, 409);
      assert.equal((await httpJson("/api/admin/primeiro-acesso/concluir", { method: "POST", headers: J, body: "{}" })).status, 409);
      // Recepção da clínica não vê o assistente.
      const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
      const rst = await httpJson("/api/admin/primeiro-acesso", { headers: { Cookie: rita.cookie } });
      assert.ok(rst.status === 403 || rst.json?.mostrar === false, `recepção não vê (${rst.status})`);

      // Cria a clínica dela e segue no modo "completar".
      const nova = await httpJson("/api/admin/agency/clinics", { method: "POST", headers: J, body: JSON.stringify({ name: "Clínica Bem Viver", city: "Campinas", state: "SP", whatsapp: "19999990000", depositRequired: false }) });
      assert.equal(nova.status, 201, nova.text);
      const cid = nova.json.clinic.id;
      const JC = { ...J, "X-Clinic-Id": cid };
      assert.equal(db.prepare("SELECT google_rating, google_reviews_count FROM clinics WHERE id = ?").get(cid).google_rating, 0, "clínica nova sem nota inventada");
      const st2 = await httpJson("/api/admin/primeiro-acesso", { headers: JC });
      assert.equal(st2.json.modo, "completar", JSON.stringify(st2.json));
      assert.equal(st2.json.clinica.nome, "Clínica Bem Viver");
      const eu = await httpJson("/api/admin/primeiro-acesso/eu-atendo", { method: "POST", headers: JC, body: JSON.stringify({ funcao: "Pediatra", registro: "CRM-SP 1234" }) });
      assert.equal(eu.status, 200, eu.text);
      const m = db.prepare("SELECT accesses, professional_id FROM clinic_members WHERE user_id = ? AND clinic_id = ?").get(novoId, cid);
      assert.ok(m.professional_id && m.accesses.includes("gestao") && m.accesses.includes("profissional"), JSON.stringify(m));
      // De novo não duplica o cadastro.
      await httpJson("/api/admin/primeiro-acesso/eu-atendo", { method: "POST", headers: JC, body: JSON.stringify({ funcao: "Pediatra", registro: "" }) });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM professionals WHERE clinic_id = ?").get(cid).n, 1);
      const fim = await httpJson("/api/admin/primeiro-acesso/concluir", { method: "POST", headers: JC, body: "{}" });
      assert.equal(fim.status, 200);
      const st3 = await httpJson("/api/admin/primeiro-acesso", { headers: JC });
      assert.equal(st3.json.mostrar, false, "terminou: não aparece mais");
      // A clínica de exemplo continua igual para ela (não pede de novo "criar").
      const st4 = await httpJson("/api/admin/primeiro-acesso", { headers: { ...J, "X-Clinic-Id": clinicA.id } });
      assert.equal(st4.json.mostrar, false);
    } finally {
      db.prepare("UPDATE clinics SET exemplo = 0 WHERE id = ?").run(clinicA.id);
    }
  });

  await test("Segurança/CORS: outra origem (até outra porta do próprio PC) não lê a API nem grava com a sessão", async () => {
    const H = { Cookie: adminCookie };
    for (const origem of ["http://localhost:9999", "http://127.0.0.1:5555", "http://192.168.0.10", "https://site-malicioso.test"]) {
      const leitura = await fetch(`${BASE}/api/admin/overview`, { headers: { ...H, Origin: origem } });
      assert.equal(leitura.headers.get("access-control-allow-origin"), null, `${origem} não recebe CORS`);
      const post = await fetch(`${BASE}/api/admin/whatsapp/ai/settings`, { method: "PUT", headers: { ...H, Origin: origem, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(post.status, 403, `gravar vindo de ${origem} é bloqueado (CSRF)`);
    }
    const mesma = await fetch(`${BASE}/api/admin/whatsapp/ai/settings`, { method: "PUT", headers: { ...H, Origin: BASE, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(mesma.status, 200, "a própria interface continua funcionando");
  });

  await test("Segurança/maiúsculas: /API/Admin sem sessão é 401 e a recepção não lê prontuário trocando a caixa da URL", async () => {
    for (const p of ["/API/admin/overview", "/Api/Admin/patients", "/api/ADMIN/fila", "/API/ADMIN/WHATSAPP/AI"]) {
      assert.equal((await fetch(BASE + p)).status, 401, `${p} precisa de login`);
    }
    const rita = await loginAs("rita@clinica-a.com", "senha-inicial-forte");
    const RH = { Cookie: rita.cookie };
    const pac = db.prepare("SELECT id FROM patients WHERE clinic_id = ? AND allergies != '' LIMIT 1").get(clinicA.id) || db.prepare("SELECT id FROM patients WHERE clinic_id = ? LIMIT 1").get(clinicA.id);
    for (const base of ["/api/admin", "/API/ADMIN", "/Api/Admin"]) {
      const notas = await fetch(`${BASE}${base}/patients/${pac.id}/notes`, { headers: RH });
      assert.notEqual(notas.status, 200, `${base}/patients/:id/notes não abre para a recepção`);
      const ficha = await fetch(`${BASE}${base}/patients/${pac.id}`, { headers: RH });
      if (ficha.status === 200) {
        const j = await ficha.json();
        assert.ok(!j.patient?.allergies, `${base}/patients/:id não mostra alergia para a recepção`);
      }
      assert.notEqual((await fetch(`${BASE}${base}/whatsapp/ai`, { headers: RH })).status, 200, `${base}/whatsapp/ai é só da gestão`);
    }
  });

  await test("Segurança/SSRF: porteiro barra a rede interna em todos os jeitos de escrever; webhook de clínica não lê a rede interna", async () => {
    const { isPrivateAddress, safeFetch } = await import("../server/net-guard.mjs");
    for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.3.4", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "::ffff:7f00:1", "::ffff:127.0.0.1", "fe80::1", "fc00::1", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
      assert.equal(isPrivateAddress(ip), true, `${ip} é interno`);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPrivateAddress(ip), false, `${ip} é público`);

    // Serviço "interno" na própria máquina: conta quantas requisições chegaram.
    const http = await import("node:http");
    const interno = { hits: 0 };
    const srv = http.createServer((req, res) => {
      interno.hits += 1;
      res.end("segredo-da-nuvem");
    });
    srv.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const pi = srv.address().port;
    try {
      for (const u of [`http://127.0.0.1:${pi}/`, `http://[::ffff:7f00:1]:${pi}/`, `http://localhost:${pi}/`, `http://user:senha@example.com/`, "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd"]) {
        await assert.rejects(() => safeFetch(u, { timeoutMs: 2000 }), `porteiro recusa ${u}`);
      }
      assert.equal(interno.hits, 0, "nenhuma requisição chegou no serviço interno");

      // Webhook da clínica em produção: recusado ao salvar e na hora de entregar.
      const H = { "Content-Type": "application/json", Cookie: adminCookie };
      const antes = process.env.PULSO_ALLOW_PRIVATE_GATEWAYS;
      process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = "0";
      try {
        for (const url of [`http://127.0.0.1:${pi}/hook`, "http://169.254.169.254/latest/meta-data/iam/", `http://[::ffff:7f00:1]:${pi}/`]) {
          const r = await httpJson("/api/admin/webhooks", { method: "POST", headers: H, body: JSON.stringify({ name: "Teste SSRF", url, events: ["appointment.created"] }) });
          assert.equal(r.status, 400, `webhook para ${url} é recusado: ${JSON.stringify(r.json)}`);
        }
      } finally {
        if (antes === undefined) delete process.env.PULSO_ALLOW_PRIVATE_GATEWAYS;
        else process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = antes;
      }
      // Cadastrado quando era permitido (no PC da clínica) e entregue em produção: não chega.
      const criado = await httpJson("/api/admin/webhooks", { method: "POST", headers: H, body: JSON.stringify({ name: "n8n local", url: `http://127.0.0.1:${pi}/hook`, events: ["appointment.created"] }) });
      assert.equal(criado.status, 201, JSON.stringify(criado.json));
      const wid = criado.json.webhook?.id || criado.json.id;
      process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = "0";
      try {
        const t = await httpJson(`/api/admin/webhooks/${wid}/test`, { method: "POST", headers: H, body: "{}" });
        assert.ok(!JSON.stringify(t.json || {}).includes("segredo-da-nuvem"), "a resposta interna não volta para a clínica");
      } finally {
        if (antes === undefined) delete process.env.PULSO_ALLOW_PRIVATE_GATEWAYS;
        else process.env.PULSO_ALLOW_PRIVATE_GATEWAYS = antes;
      }
      assert.equal(interno.hits, 0, "a entrega em produção não chegou no serviço interno");
      await httpJson(`/api/admin/webhooks/${wid}`, { method: "DELETE", headers: H });
    } finally {
      srv.close();
    }
  });

  await test("Segurança/webhook do WhatsApp: sem token ou com token errado nada entra; mídia não escapa da pasta; outra clínica não abre a conversa", async () => {
    const hook = `/api/public/whatsapp/${clinicA.id}/webhook`;
    const falsa = { phone: "5566900000999", body: "mensagem forjada", pushName: "Forjado" };
    for (const q of ["", "?token=errado", "?token=" + "a".repeat(40)]) {
      const r = await httpJson(hook + q, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(falsa) });
      assert.equal(r.status, 401, `webhook${q || " sem token"} é recusado`);
    }
    assert.equal(db.prepare("SELECT 1 FROM wa_contacts WHERE clinic_id = ? AND phone LIKE '%900000999%'").get(clinicA.id), undefined, "nada foi salvo");
    const H = { Cookie: adminCookie };
    for (const f of ["..%2F..%2Fpulso.sqlite", "..%2Fsecrets.json", "wa_x.sqlite", "%2Fetc%2Fpasswd"]) {
      const r = await fetch(`${BASE}/api/admin/whatsapp/media/${f}`, { headers: H });
      assert.ok(r.status === 404 || r.status === 400, `mídia ${f} não abre (${r.status})`);
      const txt = await r.text();
      assert.ok(!txt.includes("SQLite format"), "o banco nunca sai pela mídia");
    }
    const conversa = db.prepare("SELECT id FROM wa_contacts WHERE clinic_id = ? LIMIT 1").get(clinicA.id);
    if (conversa) {
      const intruso = (await loginAs("intruso@teste.com", "nova-senha-bem-forte")).cookie;
      const r = await httpJson(`/api/admin/whatsapp/conversations/${conversa.id}`, { headers: { Cookie: intruso } });
      assert.ok(r.status === 404 || r.status === 403, `outra clínica não abre a conversa (${r.status})`);
      const env = await httpJson(`/api/admin/whatsapp/conversations/${conversa.id}/messages`, { method: "POST", headers: { Cookie: intruso, "Content-Type": "application/json" }, body: JSON.stringify({ text: "oi" }) });
      assert.ok(env.status === 404 || env.status === 403, `outra clínica não manda mensagem na conversa (${env.status})`);
    }
  });

  await test("Segurança/agendamento público: quem sabe o telefone não lê nem troca a ficha; triagem só soma alergia; link não usa Host forjado", async () => {
    const pac = db.prepare("SELECT id, phone FROM patients WHERE clinic_id = ? AND phone != '' ORDER BY id LIMIT 1").get(clinicA.id);
    db.prepare("UPDATE patients SET name = 'Maria Original', cpf = '111.111.111-11', email = 'maria@real.test', allergies = 'Dipirona', medications = 'Losartana', blood_type = 'O+' WHERE id = ?").run(pac.id);
    const pub = await httpJson(`/api/public/clinic/${clinicA.slug}`);
    const svc = pub.json.services[0];
    const prof = pub.json.professionals[0];
    const slots = await httpJson(`/api/public/clinic/${clinicA.slug}/slots?serviceId=${svc.id}&professionalId=${prof.id}&days=21`);
    const livre = slots.json.slots.filter((x) => x.available !== false).at(-1);
    const book = await httpJson(`/api/public/clinic/${clinicA.slug}/book`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-Host": "site-falso.test", Host: "site-falso.test" },
      body: JSON.stringify({ serviceId: svc.id, professionalId: prof.id, startsAt: livre.startsAt, patientName: "Invasor Trocando Nome", patientPhone: pac.phone, patientEmail: "invasor@x.test", cpf: "999.999.999-99", chiefComplaint: "Teste" }),
    });
    assert.equal(book.status, 201, JSON.stringify(book.json));
    assert.ok(!JSON.stringify(book.json).includes("site-falso"), "link não pode usar o Host do pedido");
    assert.ok(!origemPublica(db).includes("site-falso"));
    const ficha = { ...db.prepare("SELECT name, cpf, email FROM patients WHERE id = ?").get(pac.id) };
    assert.deepEqual(ficha, { name: "Maria Original", cpf: "111.111.111-11", email: "maria@real.test" });
    // O link da triagem vai para quem agendou: nada da ficha antiga.
    const tok = book.json.appointment.triageToken;
    const tri = await httpJson(`/api/public/triage/${tok}`);
    assert.equal(tri.status, 200);
    const dump = JSON.stringify(tri.json);
    for (const segredo of ["Dipirona", "Losartana", "111.111.111-11", "Original", "O+"]) assert.ok(!dump.includes(segredo), `triagem vazou ${segredo}`);
    // Formulário vazio não apaga; alergia nova soma; CPF e sangue não são trocados.
    await httpJson(`/api/public/triage/${tok}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chiefComplaint: "Dor de cabeça", allergies: "", medications: "", cpf: "222.222.222-22", bloodType: "AB-", consentLgpd: true }) });
    let depois = { ...db.prepare("SELECT allergies, medications, cpf, blood_type FROM patients WHERE id = ?").get(pac.id) };
    assert.deepEqual(depois, { allergies: "Dipirona", medications: "Losartana", cpf: "111.111.111-11", blood_type: "O+" });
    await httpJson(`/api/public/triage/${tok}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chiefComplaint: "Dor de cabeça", allergies: "Penicilina", medications: "nenhum", consentLgpd: true }) });
    depois = db.prepare("SELECT allergies, medications FROM patients WHERE id = ?").get(pac.id);
    assert.equal(depois.allergies, "Dipirona; Penicilina");
    assert.equal(depois.medications, "Losartana");
  });

  await test("Segurança/recepção e equipe: salvar a ficha não devolve dado clínico; só o dono cria ou tira admin; TV com código", async () => {
    const now = new Date().toISOString();
    const criar = (id, email, role, accesses) => {
      db.prepare("INSERT INTO users (id, name, email, password_hash, role, default_clinic_id, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)").run(id, email, email, hashPassword("senha-forte-da-equipe-1"), role, clinicA.id, now);
      db.prepare("INSERT INTO clinic_members (user_id, clinic_id, role, accesses, created_at) VALUES (?, ?, ?, ?, ?)").run(id, clinicA.id, role, accesses, now);
    };
    criar("usr_sec_rec", "rec@seg.test", "atendente", "recepcao");
    criar("usr_sec_adm", "adm@seg.test", "admin", "gestao");
    criar("usr_sec_enf", "enf@seg.test", "atendente", "enfermagem");
    const H = async (email) => ({ "Content-Type": "application/json", Cookie: (await loginAs(email, "senha-forte-da-equipe-1")).cookie, "X-Clinic-Id": clinicA.id });
    const rec = await H("rec@seg.test");
    const adm = await H("adm@seg.test");
    const enf = await H("enf@seg.test");

    const pid = db.prepare("SELECT id FROM patients WHERE clinic_id = ? AND allergies != '' LIMIT 1").get(clinicA.id).id;
    const alergia = db.prepare("SELECT allergies FROM patients WHERE id = ?").get(pid).allergies;
    const lida = await httpJson(`/api/admin/patients/${pid}`, { headers: rec });
    assert.ok(!JSON.stringify(lida.json).includes(alergia), "leitura da recepção sem alergia");
    const salva = await httpJson(`/api/admin/patients/${pid}`, { method: "PATCH", headers: rec, body: "{}" });
    assert.ok(salva.status < 500, salva.text);
    assert.ok(!JSON.stringify(salva.json).includes(alergia), "resposta do PATCH da recepção não pode trazer alergia");
    assert.equal(db.prepare("SELECT allergies FROM patients WHERE id = ?").get(pid).allergies, alergia, "e nada é apagado");

    // Admin que não é dono não cria nem tira admin pela equipe do WhatsApp.
    const novoAdm = await httpJson("/api/admin/whatsapp/team/members", { method: "POST", headers: adm, body: JSON.stringify({ name: "Outro Admin", email: "outro-adm@seg.test", password: "senha-inicial-forte", role: "admin" }) });
    assert.equal(novoAdm.status, 403, novoAdm.text);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'outro-adm@seg.test'").get().n, 0);
    const tira = await httpJson("/api/admin/whatsapp/team/members/usr_sec_adm", { method: "DELETE", headers: { ...adm } });
    assert.equal(tira.status, 403);
    const atendente = await httpJson("/api/admin/whatsapp/team/members", { method: "POST", headers: adm, body: JSON.stringify({ name: "Atendente Nova", email: "atendente-nova@seg.test", password: "senha-inicial-forte" }) });
    assert.equal(atendente.status, 201, atendente.text);
    const dono = await httpJson("/api/admin/whatsapp/team/members", { method: "POST", headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id }, body: JSON.stringify({ name: "Admin do Dono", email: "admin-do-dono@seg.test", password: "senha-inicial-forte", role: "admin" }) });
    assert.equal(dono.status, 201, dono.text);

    // TV: recepção pega o código; enfermagem não; sem código nada sai.
    const k = await httpJson(`/api/admin/tv/chave?slug=${clinicA.slug}`, { headers: rec });
    assert.equal(k.status, 200);
    assert.equal((await httpJson(`/api/admin/tv/chave?slug=${clinicA.slug}`, { headers: enf })).status, 403);
    assert.equal((await httpJson(`/api/public/tv/${clinicA.slug}`)).status, 401);
    assert.equal((await httpJson(`/api/public/tv/${clinicA.slug}?k=${encodeURIComponent(k.json.key)}`)).status, 200);
  });

  await test("LGPD: gestão baixa os dados do paciente; remover arquiva quem tem prontuário e apaga quem nunca foi atendido; recepção não faz nenhum dos dois", async () => {
    const G = { "Content-Type": "application/json", Cookie: adminCookie, "X-Clinic-Id": clinicA.id };
    const rec = { "Content-Type": "application/json", Cookie: (await loginAs("rec@seg.test", "senha-forte-da-equipe-1")).cookie, "X-Clinic-Id": clinicA.id };
    const comFicha = db.prepare("SELECT p.id FROM patients p WHERE p.clinic_id = ? AND EXISTS (SELECT 1 FROM clinical_notes n WHERE n.patient_id = p.id) LIMIT 1").get(clinicA.id).id;
    const notas = db.prepare("SELECT COUNT(*) AS n FROM clinical_notes WHERE patient_id = ?").get(comFicha).n;

    assert.equal((await httpJson(`/api/admin/patients/${comFicha}/export`, { headers: rec })).status, 403);
    const exp = await httpJson(`/api/admin/patients/${comFicha}/export`, { headers: G });
    assert.equal(exp.status, 200, exp.text);
    assert.match(exp.headers.get("content-disposition") || "", /attachment/);
    assert.equal(exp.json.paciente.id, comFicha);
    assert.equal(exp.json.prontuario.length, notas);
    assert.ok(!/token|password_hash|file_path/.test(exp.text), "arquivo não leva token, senha nem caminho do servidor");

    assert.equal((await httpJson(`/api/admin/patients/${comFicha}`, { method: "DELETE", headers: rec })).status, 403);
    const arq = await httpJson(`/api/admin/patients/${comFicha}`, { method: "DELETE", headers: G });
    assert.equal(arq.status, 200, arq.text);
    assert.equal(arq.json.archived, true);
    assert.ok(db.prepare("SELECT archived_at FROM patients WHERE id = ?").get(comFicha).archived_at);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM clinical_notes WHERE patient_id = ?").get(comFicha).n, notas, "prontuário continua guardado");
    const lista = await httpJson("/api/admin/patients", { headers: G });
    assert.ok(!JSON.stringify(lista.json).includes(comFicha), "arquivado some da lista");

    const now = new Date().toISOString();
    db.prepare("INSERT INTO patients (id, clinic_id, name, phone, created_at, updated_at) VALUES ('pat_lgpd_lead', ?, 'Contato Só Do Site', '11900001111', ?, ?)").run(clinicA.id, now, now);
    const apaga = await httpJson("/api/admin/patients/pat_lgpd_lead", { method: "DELETE", headers: G });
    assert.equal(apaga.json.archived, false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM patients WHERE id = 'pat_lgpd_lead'").get().n, 0);
    const acoes = db.prepare("SELECT action FROM audit_log WHERE action IN ('patient.export', 'patient.archive', 'patient.delete')").all().map((r) => r.action);
    for (const a of ["patient.export", "patient.archive", "patient.delete"]) assert.ok(acoes.includes(a), `auditoria sem ${a}`);

    // Termos e aviso de privacidade no ar.
    for (const pagina of ["/privacidade.html", "/termos-de-uso.html"]) {
      const r = await fetch(`${BASE}${pagina}`);
      if (r.status !== 404) assert.equal(r.status, 200, pagina);
    }
  });

  await test("Segurança/token da API: só pelo cabeçalho, não entra no painel e tentativas erradas em sequência são limitadas (429)", async () => {
    const H = { "Content-Type": "application/json", Cookie: adminCookie };
    const nova = await httpJson("/api/admin/api-keys", { method: "POST", headers: H, body: JSON.stringify({ name: "Teste de escopo", scopes: ["read"] }) });
    const chave = nova.json?.apiKey;
    assert.ok(chave && chave.startsWith("pls_"), JSON.stringify(nova.json));
    assert.equal((await fetch(`${BASE}/api/v1/patients`, { headers: { Authorization: `Bearer ${chave}` } })).status, 200, "pelo cabeçalho funciona");
    assert.equal((await fetch(`${BASE}/api/v1/patients?api_key=${chave}`)).status, 401, "chave na URL não vale");
    assert.equal((await fetch(`${BASE}/api/v1/patients?token=${chave}`)).status, 401, "chave na URL não vale");
    for (const p of ["/api/admin/overview", "/api/admin/patients", "/api/admin/whatsapp/ai", "/api/auth/me"]) {
      const r = await fetch(BASE + p, { headers: { Authorization: `Bearer ${chave}`, "X-API-Key": chave } });
      assert.ok(r.status === 401 || (p === "/api/auth/me" && !(await r.json()).authenticated), `${p} não aceita a chave da API`);
    }
    // Por último: depois disto o IP de teste fica bloqueado por 10 minutos.
    const status = [];
    for (let i = 0; i < 24; i++) status.push((await fetch(`${BASE}/api/v1/patients`, { headers: { Authorization: `Bearer pls_live_errada_${i}` } })).status);
    assert.ok(status.includes(429), `tentativas seguidas são limitadas: ${status.join(",")}`);
  });

  await test("Rate limit por IP nas rotas sem login: escrita e leitura em baldes separados, 429 com Retry-After", async () => {
    const mini = express();
    mini.use(createIpRateLimit({ prefix: "t", windowMs: 60_000, maxRead: 3, maxWrite: 2 }));
    mini.all("/x", (_req, res) => res.json({ ok: true }));
    const srv = mini.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const url = `http://127.0.0.1:${srv.address().port}/x`;
    try {
      const posts = [];
      for (let i = 0; i < 3; i++) posts.push(await fetch(url, { method: "POST" }));
      assert.deepEqual(posts.map((r) => r.status), [200, 200, 429]);
      assert.ok(Number(posts[2].headers.get("retry-after")) >= 1);
      assert.equal((await posts[2].json()).code, "RATE_LIMITED");
      const gets = [];
      for (let i = 0; i < 4; i++) gets.push((await fetch(url)).status);
      assert.deepEqual(gets, [200, 200, 200, 429], "leitura tem balde próprio");
    } finally {
      srv.close();
    }
  });

  await test("Rate limit montado em /api/public e /api/v1; webhook do WhatsApp fora do limite", async () => {
    const src = fs.readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
    const iWa = src.indexOf('app.use("/api/public/whatsapp"');
    const iLim = src.indexOf('app.use("/api/public", publicRateLimit)');
    const iPub = src.indexOf('app.use("/api/public", createPublicRouter');
    assert.ok(iWa >= 0 && iWa < iLim && iLim < iPub, "limite depois do webhook e antes do router público");
    assert.ok(src.indexOf('app.use("/api/v1", apiV1RateLimit)') < src.indexOf('app.use("/api/v1", createPublicApiV1Router'));
  });

  await test("Produção exige PULSO_PUBLIC_URL https; fora de produção não exige", async () => {
    const antes = { env: process.env.NODE_ENV, url: process.env.PULSO_PUBLIC_URL };
    const restaura = (k, v) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
    try {
      delete process.env.PULSO_PUBLIC_URL;
      process.env.NODE_ENV = "development";
      assert.doesNotThrow(() => assertPublicUrlConfig());
      process.env.NODE_ENV = "production";
      assert.throws(() => assertPublicUrlConfig(), /PULSO_PUBLIC_URL/);
      process.env.PULSO_PUBLIC_URL = "http://pulso.exemplo.com.br";
      assert.throws(() => assertPublicUrlConfig(), /https/);
      process.env.PULSO_PUBLIC_URL = "nao-e-url";
      assert.throws(() => assertPublicUrlConfig());
      process.env.PULSO_PUBLIC_URL = "https://pulso.exemplo.com.br";
      assert.doesNotThrow(() => assertPublicUrlConfig());
    } finally {
      restaura("NODE_ENV", antes.env);
      restaura("PULSO_PUBLIC_URL", antes.url);
    }
  });

  await test("Webhook appointment.*: bloco padrão `appointment` com telefone, sem dado clínico, pelas 3 grafias de id", async () => {
    const a = db.prepare("SELECT id, clinic_id FROM appointments WHERE patient_id IS NOT NULL AND service_id IS NOT NULL LIMIT 1").get();
    assert.ok(a, "seed tem consulta com paciente");
    for (const p of [{ appointment_id: a.id }, { appointmentId: a.id }, { id: a.id }]) {
      const b = appointmentWebhookBlock(db, a.clinic_id, p);
      assert.equal(b.id, a.id);
      assert.ok(b.patient?.phone, "telefone do paciente");
      assert.ok(b.starts_at && b.status && b.clinic_slug && b.professional?.name && b.service?.name);
      const texto = JSON.stringify(b);
      for (const k of ["chief_complaint", "allergies", "triage", "cpf", "notes"]) assert.ok(!texto.includes(k), `sem ${k}`);
    }
    assert.equal(appointmentWebhookBlock(db, "cli_outra", { appointment_id: a.id }), null, "não cruza clínica");
    assert.equal(appointmentWebhookBlock(db, a.clinic_id, { foo: 1 }), null);
  });

  await test("Sessão do WhatsApp (Baileys): gravada cifrada, relida igual, sessão antiga em texto puro é recifrada", async () => {
    const baileys = await import("@whiskeysockets/baileys");
    const pasta = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-wa-auth-"));
    try {
      const { state, saveCreds } = await useEncryptedFileAuthState(pasta, baileys);
      await saveCreds();
      await state.keys.set({ "pre-key": { "1": { public: Buffer.from("chave-publica"), private: Buffer.from("segredo-do-numero") } } });
      for (const arquivo of fs.readdirSync(pasta)) {
        const bruto = fs.readFileSync(path.join(pasta, arquivo), "utf8");
        assert.ok(bruto.startsWith("enc1:"), `${arquivo} cifrado`);
        assert.ok(!bruto.includes("noiseKey") && !Buffer.from(bruto).includes(Buffer.from("segredo-do-numero").toString("base64")), `${arquivo} sem texto puro`);
      }
      const relida = await useEncryptedFileAuthState(pasta, baileys);
      assert.deepEqual(JSON.stringify(relida.state.creds, baileys.BufferJSON.replacer), JSON.stringify(state.creds, baileys.BufferJSON.replacer));
      const { 1: pk } = await relida.state.keys.get("pre-key", ["1"]);
      assert.equal(Buffer.from(pk.private).toString(), "segredo-do-numero");

      // Sessão criada antes desta versão (texto puro): abre e passa a ser cifrada.
      const antigo = path.join(pasta, "pre-key-2.json");
      fs.writeFileSync(antigo, JSON.stringify({ private: Buffer.from("legado") }, baileys.BufferJSON.replacer));
      const { 2: legado } = await relida.state.keys.get("pre-key", ["2"]);
      assert.equal(Buffer.from(legado.private).toString(), "legado");
      assert.ok(fs.readFileSync(antigo, "utf8").startsWith("enc1:"), "recifrado ao ler");

      // Arquivo adulterado: vira ausente (novo QR), nunca dado inválido.
      fs.writeFileSync(antigo, "enc1:AAAA");
      const { 2: adulterado } = await relida.state.keys.get("pre-key", ["2"]);
      assert.equal(adulterado, null);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  });

} finally {
  server.close();
  try { db.close(); } catch {}
  try { closeSusDatabase(); } catch {}
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.unlinkSync(tmpDb + suffix); } catch {}
  }
  try { fs.rmSync(tmpWaDir, { recursive: true, force: true }); } catch {}
}

console.log(`\nResultado: ${passed} passou, ${failed} falhou${skipped ? `, ${skipped} pulados` : ""}.\n`);
if (failed > 0) {
  for (const f of failures) {
    console.error(`DETALHE [${f.name}]:`, f.err);
  }
  process.exit(1);
}