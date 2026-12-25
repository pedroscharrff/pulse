import express from "express";
import { createActiveClinicMiddleware, createRequireAuth } from "./auth.mjs";
import { responderErro } from "./erros.mjs";
import { buildClinicSusRadar } from "./sus-clinica.mjs";
import {
  GRUPOS_SIGTAP,
  computeCompetenciaDiff,
  getProcedureDetail,
  getSusStatus,
  listLocalPackages,
  listMunicipios,
  listRemotePackages,
  openSusDatabase,
  resolveDatasusDir,
  resolveSusDbPath,
  searchSusCatalog,
  simulateMunicipalityContract,
  syncDatasusPackage,
  validateAntiGlosa,
} from "./datasus.mjs";

export function createSusAdminRouter(
  db,
  { susDbPath = resolveSusDbPath(), packagesDir = resolveDatasusDir() } = {},
) {
  const router = express.Router();
  const requireAuth = createRequireAuth(db);

  router.use(requireAuth);
  router.use(createActiveClinicMiddleware(db));

  const getSus = () => openSusDatabase(susDbPath);

  // GET /api/admin/sus/clinica — os serviços e contratos desta clínica na tabela SUS.
  router.get("/clinica", (req, res) => {
    try {
      res.json(buildClinicSusRadar(db, getSus(), req.clinic.id));
    } catch (err) {
      responderErro(res, err, "Não foi possível ler a tabela SUS.", "SUS_CLINIC_ERROR");
    }
  });

  // GET /api/admin/sus/status
  router.get("/status", (_req, res) => {
    try {
      const susDb = getSus();
      const status = getSusStatus(susDb, packagesDir);
      res.json({
        ...status,
        grupos: Object.entries(GRUPOS_SIGTAP).map(([code, label]) => ({ code, label })),
      });
    } catch (err) {
      responderErro(res, err, "Não foi possível ler a tabela SUS.", "SUS_STATUS_ERROR");
    }
  });

  // GET /api/admin/sus/packages?remote=1
  router.get("/packages", async (req, res) => {
    const susDb = getSus();
    const localPackages = listLocalPackages(packagesDir);
    const importedRows = susDb
      .prepare("SELECT filename, competencia, revision, source, imported_at, competencias_json, stats_json FROM sus_packages ORDER BY imported_at DESC")
      .all();
    const importedMap = new Map(importedRows.map((r) => [r.filename.toLowerCase(), r]));

    const checkRemote = req.query.remote !== "0" && req.query.remote !== "false";
    let remotePackages = [];
    let ftpAvailable = false;
    let ftpError = null;

    if (checkRemote) {
      try {
        remotePackages = await listRemotePackages({ timeoutMs: 6500 });
        ftpAvailable = true;
      } catch (err) {
        ftpError = err.message || "Não foi possível consultar o FTP oficial do DATASUS.";
      }
    }

    const localSet = new Set(localPackages.map((p) => p.filename.toLowerCase()));

    res.json({
      ftpAvailable,
      ftpError,
      localPackages: localPackages.map((p) => {
        const imp = importedMap.get(p.filename.toLowerCase());
        return {
          ...p,
          indexed: Boolean(imp),
          importedAt: imp?.imported_at || null,
          competencias: imp ? JSON.parse(imp.competencias_json || "[]") : [],
        };
      }),
      remotePackages: remotePackages.slice(0, 24).map((p) => {
        const imp = importedMap.get(p.filename.toLowerCase());
        return {
          ...p,
          downloaded: localSet.has(p.filename.toLowerCase()),
          indexed: Boolean(imp),
          importedAt: imp?.imported_at || null,
        };
      }),
      remoteTotalCount: remotePackages.length,
    });
  });

  // POST /api/admin/sus/sync
  router.post("/sync", async (req, res) => {
    try {
      const body = req.body || {};
      const filename = body.filename ? String(body.filename).trim() : null;
      const source = ["auto", "local", "ftp"].includes(String(body.source || "auto"))
        ? String(body.source || "auto")
        : "auto";
      const force = Boolean(body.force);

      const result = await syncDatasusPackage({
        filename,
        source,
        force,
        susDbPath,
        packagesDir,
      });

      const status = getSusStatus(getSus(), packagesDir);
      res.json({
        ok: true,
        sync: result,
        status,
      });
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao sincronizar pacote DATASUS.",
        code: "SUS_SYNC_ERROR",
      });
    }
  });

  // GET /api/admin/sus/diff?from=202610&to=202611&q=&group=&limit=120
  router.get("/diff", (req, res) => {
    try {
      const susDb = getSus();
      const diff = computeCompetenciaDiff(susDb, {
        from: req.query.from ? String(req.query.from).trim() : null,
        to: req.query.to ? String(req.query.to).trim() : null,
        search: req.query.q ? String(req.query.q) : "",
        group: req.query.group ? String(req.query.group) : "",
        limit: req.query.limit ? Number(req.query.limit) : 120,
      });
      res.json(diff);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao calcular diff de competências.",
        code: "SUS_DIFF_ERROR",
      });
    }
  });

  // GET /api/admin/sus/search?q=...&type=all|sigtap|cid|cbo&competencia=...&onlyPriced=1&limit=25
  router.get("/search", (req, res) => {
    try {
      const susDb = getSus();
      const result = searchSusCatalog(susDb, {
        q: req.query.q ? String(req.query.q) : "",
        type: req.query.type ? String(req.query.type).toLowerCase() : "all",
        competencia: req.query.competencia ? String(req.query.competencia).trim() : null,
        group: req.query.group ? String(req.query.group) : "",
        financiamento: req.query.financiamento ? String(req.query.financiamento) : "",
        complexidade: req.query.complexidade ? String(req.query.complexidade) : "",
        onlyPriced: req.query.onlyPriced === "1" || req.query.onlyPriced === "true",
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha na busca do catálogo SUS.",
        code: "SUS_SEARCH_ERROR",
      });
    }
  });

  // GET /api/admin/sus/cids/:codigo — o CID e os procedimentos que o SUS aceita com ele.
  router.get("/cids/:codigo", (req, res) => {
    try {
      const susDb = getSus();
      const code = String(req.params.codigo || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
      const cid = susDb.prepare("SELECT codigo, descricao, restr_sexo, estadio FROM sus_cids WHERE codigo = ? ORDER BY is_current DESC LIMIT 1").get(code);
      if (!cid) return res.status(404).json({ error: "CID não encontrado.", code: "SUS_CID_NOT_FOUND" });
      const cmp = susDb.prepare("SELECT MAX(competencia) AS c FROM sus_procedimentos").get()?.c || null;
      const rows = cmp
        ? susDb
            .prepare(`SELECT p.codigo, p.descricao, p.valor_amb_cents, p.valor_total_cents, pc.principal
                      FROM sus_pacid pc JOIN sus_procedimentos p ON p.competencia = pc.competencia AND p.codigo9 = pc.codigo9
                      WHERE pc.competencia = ? AND pc.cid = ? ORDER BY pc.principal DESC, p.codigo LIMIT 80`)
            .all(cmp, code)
        : [];
      const total = cmp ? susDb.prepare("SELECT COUNT(*) AS n FROM sus_pacid WHERE competencia = ? AND cid = ?").get(cmp, code).n : 0;
      const sexo = { M: "Só masculino", F: "Só feminino" }[cid.restr_sexo] || "Ambos os sexos";
      return res.json({
        codigo: cid.codigo,
        descricao: cid.descricao,
        sexoLabel: sexo,
        competencia: cmp,
        total,
        procedures: rows.map((r) => ({
          codigo: r.codigo,
          codigoFormatado: r.codigo.replace(/^(\d{2})(\d{2})(\d{2})(\d{3})(\d)$/, "$1.$2.$3.$4-$5"),
          descricao: r.descricao,
          cents: r.valor_amb_cents > 0 ? r.valor_amb_cents : r.valor_total_cents,
          principal: r.principal === "S",
        })),
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || "Falha ao carregar o CID.", code: "SUS_CID_ERROR" });
    }
  });

  // GET /api/admin/sus/procedures/:codigo?competencia=202611
  router.get("/procedures/:codigo", (req, res) => {
    try {
      const susDb = getSus();
      const detail = getProcedureDetail(susDb, req.params.codigo, {
        competencia: req.query.competencia ? String(req.query.competencia).trim() : null,
      });
      if (!detail) {
        return res.status(404).json({
          error: "Procedimento SIGTAP não encontrado na competência solicitada.",
          code: "SUS_PROCEDURE_NOT_FOUND",
        });
      }
      return res.json(detail);
    } catch (err) {
      return res.status(400).json({
        error: err.message || "Falha ao carregar detalhe do procedimento.",
        code: "SUS_PROCEDURE_ERROR",
      });
    }
  });

  // POST /api/admin/sus/validate
  router.post("/validate", (req, res) => {
    try {
      const susDb = getSus();
      const report = validateAntiGlosa(susDb, req.body || {});
      res.json(report);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao validar regras anti-glosa.",
        code: "SUS_VALIDATE_ERROR",
      });
    }
  });

  // POST /api/admin/sus/simulate
  router.post("/simulate", (req, res) => {
    try {
      const susDb = getSus();
      const simulation = simulateMunicipalityContract(susDb, req.body || {});
      res.json(simulation);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao simular credenciamento municipal.",
        code: "SUS_SIMULATE_ERROR",
      });
    }
  });

  // GET /api/admin/sus/municipios?q=&uf=&condicao=&sort=teto_desc&limit=40&offset=0
  router.get("/municipios", (req, res) => {
    try {
      const susDb = getSus();
      const result = listMunicipios(susDb, {
        q: req.query.q ? String(req.query.q) : "",
        uf: req.query.uf ? String(req.query.uf) : "",
        condicao: req.query.condicao ? String(req.query.condicao) : "",
        sort: req.query.sort ? String(req.query.sort) : "teto_desc",
        limit: req.query.limit ? Number(req.query.limit) : 40,
        offset: req.query.offset ? Number(req.query.offset) : 0,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Falha ao consultar municípios IBGE.",
        code: "SUS_MUNICIPIOS_ERROR",
      });
    }
  });

  return router;
}
