/**
 * Testes de regressão independentes da suíte principal: banco próprio e sem a base DATASUS.
 * Rodar só este arquivo: node --test scripts/regressoes.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pulso-regressao-"));
process.env.PULSO_SECRET_KEY_FILE = path.join(tmp, ".secret.key");
process.env.PULSO_SUS_DB_PATH = path.join(tmp, "sus.sqlite");

const { createApp } = await import("../server/index.mjs");
const { closeSusDatabase, extractBdsiaPackage } = await import("../server/datasus.mjs");
const { hashPassword } = await import("../server/db.mjs");

const SLUG = "dra-helena-vilar"; // clínica de exemplo (cli_helena)
let db, server, base;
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

before(async () => {
  const semLimite = (_req, _res, next) => next();
  const criado = createApp({
    dbPath: path.join(tmp, "db.sqlite"),
    susDbPath: path.join(tmp, "sus.sqlite"),
    whatsappDir: path.join(tmp, "wa"),
    examesDir: path.join(tmp, "exames"),
    midiaDir: path.join(tmp, "midia"),
    publicRateLimit: semLimite,
    silent: true,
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
