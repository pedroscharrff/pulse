import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  Copy,
  Download,
  FileText,
  FlaskConical,
  LayoutDashboard,
  MessageCircle,
  Paperclip,
  Plus,
  Printer,
  Save,
  Stethoscope,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import {
  api,
  formatCurrency,
  formatDateBr,
  type AdminContextResponse,
} from "../lib/api";
import { BodyMap, bodyMarkSummary, type BodyMark, type BodyMarkHistory } from "./BodyMap";
import { ExamesPanel } from "./ExamesPanel";
import { AnexosPanel } from "./AnexosPanel";
import { ProblemasPanel } from "./ProblemasPanel";
import { FolhaDeRosto } from "./FolhaDeRosto";
import { DocumentoClinico } from "./DocumentoClinico";
import { accessesOf, canSeeClinical } from "../lib/spaces";

interface PatientDetailPayload {
  clinic?: {
    name?: string;
    logoUrl?: string;
    specialty?: string;
    address?: string;
    city?: string;
    state?: string;
    phone?: string;
    email?: string;
  };
  patient: {
    id: string;
    name: string;
    phone: string;
    email?: string;
    cpf?: string;
    birthDate?: string;
    stage: string;
    estimatedValueCents: number;
    source?: string;
    allergies?: string;
    medications?: string;
    bloodType?: string;
    chiefComplaint?: string;
    triage?: Record<string, unknown>;
    tags?: string[];
    notes?: string;
    whatsappUrl?: string;
  };
  redacted?: boolean;
  appointments?: Array<{
    id: string;
    startsAt: string;
    status: string;
    risk?: string;
    escuta?: import("../lib/api").Escuta;
    serviceTitle?: string;
    professionalName?: string;
    priceCents?: number;
    depositStatus?: string;
  }>;
  notes?: Array<{
    id: string;
    createdAt: string;
    amendsNoteId?: string | null;
    professionalName?: string;
    professionalRole?: string;
    professionalRegistry?: string;
    type?: string;
    subjective?: string;
    objective?: string;
    assessment?: string;
    plan?: string;
    cidCode?: string;
    cidLabel?: string;
    sigtapCode?: string;
    sigtapLabel?: string;
    prescription?: Array<{ drug?: string; medication?: string; dosage: string; instructions: string }>;
    bodyMarks?: BodyMark[];
  }>;
  proposals?: Array<{
    id: string;
    token: string;
    title: string;
    status: string;
    totalCents: number;
    createdAt: string;
    publicUrl?: string;
    items?: Array<{ title: string; qty?: number; unitCents?: number; totalCents?: number }>;
  }>;
  transactions?: Array<{
    id: string;
    description: string;
    type: string;
    status: string;
    amountCents: number;
    method?: string;
    dueDate?: string;
    paidAt?: string | null;
  }>;
}

const STAGES = [
  { key: "lead_site", label: "Lead do Site" },
  { key: "agendado", label: "Agendado" },
  { key: "confirmado_pix", label: "Confirmado (Pix)" },
  { key: "avaliado", label: "Avaliado" },
  { key: "em_tratamento", label: "Em Tratamento" },
  { key: "retorno_vip", label: "Retorno VIP" },
];

type DrawerTab = "folha" | "resumo" | "prontuario" | "exames" | "anexos" | "propostas" | "financeiro";

type DesfechoTipo = "liberar" | "retorno" | "encaminhar";

interface SusMatch {
  code: string;
  formattedCode?: string;
  label: string;
  priceCents?: number;
}

export const PatientDrawer360: React.FC<{
  patientId: string | null;
  context: AdminContextResponse | null;
  onClose: () => void;
  onChanged: () => void;
  /** Aberta pela fila: o profissional esta atendendo esta consulta e finaliza por aqui. */
  atendimento?: { appointmentId: string; onFinished?: () => void } | null;
  /** Tela cheia (pagina do atendimento), em vez da gaveta por cima da lista. */
  asPage?: boolean;
}> = ({ patientId, context, onClose, onChanged, atendimento = null, asPage = false }) => {
  const accesses = accessesOf(context?.clinics, context?.clinic?.id);
  const isGestao = accesses.includes("gestao");
  const canMoney = isGestao || accesses.includes("recepcao");
  const canPlans = canMoney || accesses.includes("profissional");
  const canProblems = isGestao || accesses.includes("profissional");
  const myProfessionalId = context?.clinics?.find((c) => c.id === context?.clinic?.id)?.professionalId || "";
  // Quem assina a evolução: a própria pessoa. Gestão sem cadastro de profissional só assina pelo único da clínica.
  const signerId =
    myProfessionalId || (isGestao && context?.professionals?.length === 1 ? context.professionals[0].id : "");
  const [data, setData] = useState<PatientDetailPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<DrawerTab>("resumo");
  const [desfecho, setDesfecho] = useState<{ open: boolean; tipo: DesfechoTipo; retornoDias: string; encaminhamento: string; recado: string; busy: boolean }>({
    open: false,
    tipo: "liberar",
    retornoDias: "30",
    encaminhamento: "",
    recado: "",
    busy: false,
  });
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);

  // Resumo editable form
  const [form, setForm] = useState({
    name: "",
    phone: "",
    email: "",
    cpf: "",
    birthDate: "",
    bloodType: "",
    allergies: "",
    medications: "",
    chiefComplaint: "",
    estimatedValueReais: "",
    notes: "",
  });

  // Prontuário SOAP + CID-10 + SIGTAP
  const [soap, setSoap] = useState({
    type: "evolucao",
    professionalId: "",
    subjective: "",
    objective: "",
    assessment: "",
    plan: "",
  });
  // Adendo: a próxima evolução corrige ou completa esta (a original não muda).
  const [adendoDe, setAdendoDe] = useState<NonNullable<PatientDetailPayload["notes"]>[number] | null>(null);
  const noteFormRef = useRef<HTMLFormElement>(null);
  useEffect(() => setAdendoDe(null), [patientId]);
  // Assistente de IA do atendimento: lê o rascunho e põe texto num campo do SOAP.
  const soapRef = useRef(soap);
  soapRef.current = soap;
  useEffect(() => {
    const pedir = (e: Event) => {
      const d = (e as CustomEvent<{ soap?: Record<string, string> }>).detail;
      if (d) d.soap = { subjective: soapRef.current.subjective, objective: soapRef.current.objective, assessment: soapRef.current.assessment, plan: soapRef.current.plan };
    };
    const inserir = (e: Event) => {
      const { campo, texto } = (e as CustomEvent<{ campo: "subjective" | "objective" | "assessment" | "plan"; texto: string }>).detail || {};
      if (!campo || !texto) return;
      setSoap((prev) => ({ ...prev, [campo]: prev[campo] ? `${prev[campo].trimEnd()}\n${texto}` : texto }));
    };
    window.addEventListener("pulso:soap-pedir", pedir);
    window.addEventListener("pulso:soap-inserir", inserir);
    return () => {
      window.removeEventListener("pulso:soap-pedir", pedir);
      window.removeEventListener("pulso:soap-inserir", inserir);
    };
  }, []);
  const [cidQuery, setCidQuery] = useState("");
  const [cidMatches, setCidMatches] = useState<SusMatch[]>([]);
  const [selectedCid, setSelectedCid] = useState<SusMatch | null>(null);
  const [sigtapQuery, setSigtapQuery] = useState("");
  const [sigtapMatches, setSigtapMatches] = useState<SusMatch[]>([]);
  const [selectedSigtap, setSelectedSigtap] = useState<SusMatch | null>(null);
  // Serviços da clínica que já têm código SUS: atalho para o procedimento mais comum.
  const [clinicSvcs, setClinicSvcs] = useState<Array<{ name: string; code: string; label: string }>>([]);
  const [bodyMarks, setBodyMarks] = useState<BodyMark[]>([]);
  const [rxItems, setRxItems] = useState<Array<{ drug: string; dosage: string; instructions: string }>>([
    { drug: "", dosage: "", instructions: "" },
  ]);

  // Nova Proposta
  const [propTitle, setPropTitle] = useState("");
  const [propNotes, setPropNotes] = useState("");
  const [propItems, setPropItems] = useState<Array<{ title: string; qty: number; unitReais: string }>>([
    { title: "", qty: 1, unitReais: "" },
  ]);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  // Impressão A4
  const [printDoc, setPrintDoc] = useState<{
    kind: "receita" | "atestado" | "guia" | "relatorio";
    note: NonNullable<PatientDetailPayload["notes"]>[number];
  } | null>(null);

  const loadPatient = useCallback(async () => {
    if (!patientId) return;
    setLoading(true);
    try {
      const raw = (await api.admin.getPatient(patientId)) as unknown as PatientDetailPayload & {
        clinicalNotes?: PatientDetailPayload["notes"];
      };
      // O servidor devolve as evolucoes em "clinicalNotes".
      const res: PatientDetailPayload = { ...raw, notes: raw.notes || raw.clinicalNotes || [] };
      setData(res);
      const p = res.patient;
      setForm({
        name: p.name || "",
        phone: p.phone || "",
        email: p.email || "",
        cpf: p.cpf || "",
        birthDate: p.birthDate || "",
        bloodType: p.bloodType || "",
        allergies: p.allergies || "",
        medications: p.medications || "",
        chiefComplaint: p.chiefComplaint || "",
        estimatedValueReais: p.estimatedValueCents ? (p.estimatedValueCents / 100).toFixed(2) : "",
        notes: p.notes || "",
      });
      if (!soap.professionalId && signerId) {
        setSoap((prev) => ({ ...prev, professionalId: signerId }));
      }
    } catch (err) {
      setFeedback({
        kind: "err",
        msg: err instanceof Error ? err.message : "Erro ao carregar ficha do paciente.",
      });
    } finally {
      setLoading(false);
    }
  }, [patientId, context]);

  useEffect(() => {
    if (patientId) {
      setTab(canSeeClinical(accesses) ? (atendimento ? "prontuario" : "folha") : "resumo");
      setDesfecho((d) => ({ ...d, open: false, tipo: "liberar", recado: "", encaminhamento: "" }));
      setFeedback(null);
    }
    // Só ao trocar de paciente: salvar recarrega o contexto, e isso não pode tirar a pessoa da aba.
  }, [patientId]);

  useEffect(() => {
    void loadPatient();
  }, [loadPatient]);

  // Autocomplete CID-10 real (15.615 códigos)
  useEffect(() => {
    const q = cidQuery.trim();
    if (q.length < 2) {
      setCidMatches([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.sus.search({ q, type: "cid", limit: 8 });
        const rows = (res.cids || []) as Array<Record<string, unknown>>;
        setCidMatches(
          rows.map((r) => ({
            code: String(r.codigo || r.code || ""),
            label: String(r.descricao || r.label || ""),
          })),
        );
      } catch {
        setCidMatches([]);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [cidQuery]);

  useEffect(() => {
    // Só quem tem acesso clínico usa o campo SIGTAP (a recepção nem vê o prontuário).
    if (!canSeeClinical(accesses) || !patientId) return;
    let alive = true;
    api.growth
      .clinicServices()
      .then((r) => {
        if (!alive) return;
        setClinicSvcs(r.services.filter((sv) => sv.sigtapCode).map((sv) => ({ name: sv.name, code: sv.sigtapCode, label: sv.sigtapName || sv.name })));
      })
      .catch(() => alive && setClinicSvcs([]));
    return () => {
      alive = false;
    };
  }, [accesses.join(), patientId]);

  const fmtSigtap = (c: string) =>
    c.length === 10 ? `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c.slice(9)}` : c;

  // Autocomplete SIGTAP/SUS real (5.572 procedimentos)
  useEffect(() => {
    const q = sigtapQuery.trim();
    if (q.length < 2) {
      setSigtapMatches([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.sus.search({ q, type: "sigtap", limit: 8 });
        const rows = ((res as unknown as { procedures?: Array<Record<string, unknown>> }).procedures || res.sigtap || []) as Array<Record<string, unknown>>;
        setSigtapMatches(
          rows.map((r) => ({
            code: String(r.codigo || ""),
            formattedCode: String(r.codigoFormatado || r.codigo || ""),
            label: String(r.descricao || ""),
            priceCents: Number(r.valorTotalCents || r.valorAmbCents || 0),
          })),
        );
      } catch {
        setSigtapMatches([]);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [sigtapQuery]);

  if (!patientId) return null;

  const patient = data?.patient;
  const hasRealAllergy =
    Boolean(patient?.allergies) &&
    !/^(nenhuma|nao|não|sem alergia|nada|n\/a)/i.test((patient?.allergies || "").trim());

  // LGPD: o paciente pode pedir os dados dele e pedir para sair do cadastro.
  const baixarDados = async () => {
    if (!patient) return;
    try {
      const dados = await api.admin.exportPatient(patient.id);
      const url = URL.createObjectURL(new Blob([JSON.stringify(dados, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `dados-${patient.name.normalize("NFD").replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      setFeedback({ kind: "ok", msg: "Arquivo baixado. Entregue ao paciente por um canal seguro." });
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Não deu para gerar o arquivo." });
    }
  };

  const removerPaciente = async () => {
    if (!patient) return;
    const ok = window.confirm(
      `Remover ${patient.name} do cadastro?\n\nSe já foi atendido, a ficha é arquivada: some das listas e do CRM, e o prontuário fica guardado por 20 anos (lei). Se nunca foi atendido, os dados são apagados.`,
    );
    if (!ok) return;
    try {
      const r = await api.admin.deletePatient(patient.id);
      window.alert(r.message);
      onChanged();
      onClose();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Não deu para remover." });
    }
  };

  const handleStageChange = async (newStage: string) => {
    if (!patient) return;
    try {
      await api.admin.movePatientStage(patient.id, newStage);
      setFeedback({ kind: "ok", msg: "Etapa atualizada no funil." });
      await loadPatient();
      onChanged();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Erro ao mudar etapa." });
    }
  };

  const handleSaveResumo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!patient) return;
    try {
      const valCents = Math.round(
        (parseFloat(form.estimatedValueReais.replace(",", ".")) || 0) * 100,
      );
      const cadastro: Record<string, unknown> = {
        name: form.name,
        phone: form.phone,
        email: form.email,
        cpf: form.cpf,
        birthDate: form.birthDate,
      };
      if (canMoney) cadastro.estimatedValueCents = valCents;
      if (clinical) {
        Object.assign(cadastro, {
          bloodType: form.bloodType,
          allergies: form.allergies,
          medications: form.medications,
          chiefComplaint: form.chiefComplaint,
          notes: form.notes,
        });
      }
      await api.admin.updatePatient(patient.id, cadastro);
      setFeedback({ kind: "ok", msg: clinical ? "Ficha salva." : "Cadastro salvo." });
      await loadPatient();
      onChanged();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Erro ao salvar." });
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!patient) return;
    if (!soap.subjective.trim() && !soap.objective.trim() && !soap.assessment.trim() && !soap.plan.trim() && bodyMarks.length === 0) {
      setFeedback({ kind: "err", msg: "Preencha ao menos um campo da evolução ou marque uma região do corpo." });
      return;
    }
    try {
      const cleanRx = rxItems
        .filter((r) => r.drug.trim())
        .map((r) => ({ medication: r.drug.trim(), dosage: r.dosage, instructions: r.instructions }));
      await api.admin.addClinicalNote(patient.id, {
        type: soap.type,
        professionalId: soap.professionalId || signerId || undefined,
        amendsNoteId: adendoDe?.id,
        subjective: soap.subjective,
        objective: soap.objective,
        assessment: soap.assessment,
        plan: soap.plan,
        cidCode: selectedCid?.code || "",
        cidLabel: selectedCid?.label || "",
        sigtapCode: selectedSigtap?.code || "",
        sigtapLabel: selectedSigtap?.label || "",
        prescription: cleanRx,
        bodyMarks,
      });
      setSoap((s) => ({ ...s, subjective: "", objective: "", assessment: "", plan: "" }));
      setSelectedCid(null);
      setSelectedSigtap(null);
      setCidQuery("");
      setSigtapQuery("");
      setRxItems([{ drug: "", dosage: "", instructions: "" }]);
      setBodyMarks([]);
      setAdendoDe(null);
      setFeedback({ kind: "ok", msg: adendoDe ? "Adendo registrado no prontuário." : "Evolução registrada no prontuário." });
      await loadPatient();
      onChanged();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Erro ao registrar nota." });
    }
  };

  const handleCreateProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!patient) return;
    const validItems = propItems
      .filter((it) => it.title.trim())
      .map((it) => ({
        title: it.title.trim(),
        qty: Math.max(1, Number(it.qty) || 1),
        unitCents: Math.round((parseFloat(it.unitReais.replace(",", ".")) || 0) * 100),
      }));
    if (!propTitle.trim() || validItems.length === 0) {
      setFeedback({ kind: "err", msg: "Informe o título e ao menos um item do plano." });
      return;
    }
    try {
      await api.admin.createProposal(patient.id, {
        title: propTitle.trim(),
        notes: propNotes.trim(),
        items: validItems,
      });
      setPropTitle("");
      setPropNotes("");
      setPropItems([{ title: "", qty: 1, unitReais: "" }]);
      setFeedback({ kind: "ok", msg: "Proposta criada com link Pix pronto." });
      await loadPatient();
      onChanged();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Erro ao criar proposta." });
    }
  };

  const copyProposalLink = (token: string) => {
    const url = `${window.location.origin}/p/${token}`;
    navigator.clipboard?.writeText(url).catch(() => {});
    setCopiedToken(token);
    window.setTimeout(() => setCopiedToken(null), 2000);
  };

  const finalizar = async () => {
    if (!atendimento) return;
    if (desfecho.tipo === "encaminhar" && !desfecho.encaminhamento.trim()) {
      setFeedback({ kind: "err", msg: "Diga para onde o paciente vai ser encaminhado." });
      return;
    }
    setDesfecho((d) => ({ ...d, busy: true }));
    try {
      await api.fila.finalizar(atendimento.appointmentId, {
        tipo: desfecho.tipo,
        retornoDias: desfecho.tipo === "retorno" ? Number(desfecho.retornoDias) || 30 : undefined,
        encaminhamento: desfecho.encaminhamento,
        recado: desfecho.recado,
      });
      atendimento.onFinished?.();
      onChanged();
      onClose();
    } catch (err) {
      setFeedback({ kind: "err", msg: err instanceof Error ? err.message : "Não deu para finalizar." });
      setDesfecho((d) => ({ ...d, busy: false }));
    }
  };

  const markHistory: BodyMarkHistory[] = (data?.notes || []).flatMap((n) =>
    (n.bodyMarks || []).map((m) => ({ ...m, date: n.createdAt })),
  );

  const clinical = canSeeClinical(accesses) && !data?.redacted;

  const totalPaidCents = (data?.transactions || [])
    .filter((t) => t.type === "income" && t.status === "paid")
    .reduce((acc, t) => acc + t.amountCents, 0);

  return (
    <>
      <div
        className={asPage ? "p360-page" : "drawer-backdrop"}
        onMouseDown={(e) => {
          if (!asPage && e.target === e.currentTarget) onClose();
        }}
      >
        <div
          className={`drawer drawer-360${asPage ? " is-page" : ""}`}
          role={asPage ? "region" : "dialog"}
          aria-modal={asPage ? undefined : true}
          aria-label={asPage ? "Atendimento" : "Ficha 360 do paciente"}
        >
          <div className="drawer-head">
            <div className="p360-head-stack">
              <div className="p360-head-top">
                <div className="p360-title-wrap">
                  <h2 className="p360-name">{patient?.name || "Carregando ficha..."}</h2>
                  <div className="p360-contact-line">
                    <span className="mono">{patient?.phone || "—"}</span>
                    {patient?.email && <span>· {patient.email}</span>}
                    {patient?.cpf && <span className="mono">· CPF {patient.cpf}</span>}
                  </div>
                </div>
                {asPage ? (
                  <button type="button" className="btn btn-secondary btn-sm p360-back" onClick={onClose}>
                    <ArrowLeft size={15} /> Voltar para a fila
                  </button>
                ) : (
                  <button type="button" className="pulso-icon-btn" onClick={onClose} aria-label="Fechar ficha">
                    <X size={18} />
                  </button>
                )}
              </div>

              {patient && (
                <div className="p360-stage-row">
                  <div className="p360-stage-picker">
                    <label htmlFor="p360-stage" className="field-label" style={{ margin: 0 }}>
                      Etapa:
                    </label>
                    <select
                      id="p360-stage"
                      className="p360-stage-select"
                      value={patient.stage}
                      onChange={(e) => handleStageChange(e.target.value)}
                    >
                      {STAGES.map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {isGestao && (
                    <>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={baixarDados} title="Cópia de tudo o que a clínica guarda deste paciente (LGPD)">
                        <Download size={14} />
                        Baixar dados
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={removerPaciente} title="O paciente pediu para sair do cadastro">
                        <Trash2 size={14} />
                        Remover
                      </button>
                    </>
                  )}

                  {patient.whatsappUrl && (
                    <a
                      href={patient.whatsappUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-secondary btn-sm"
                    >
                      <MessageCircle size={14} />
                      WhatsApp
                    </a>
                  )}
                </div>
              )}

              {clinical && hasRealAllergy && (
                <div className="p360-allergy-banner" role="alert">
                  <AlertTriangle size={16} />
                  <span>
                    <strong>Alergia registrada:</strong> {patient?.allergies}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="p360-tabs" role="tablist">
            {clinical && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === "folha"}
                className={`p360-tab${tab === "folha" ? " is-active" : ""}`}
                onClick={() => setTab("folha")}
              >
                <LayoutDashboard size={14} /> Folha de rosto
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={tab === "resumo"}
              className={`p360-tab${tab === "resumo" ? " is-active" : ""}`}
              onClick={() => setTab("resumo")}
            >
              {clinical ? "Cadastro & Triagem" : "Cadastro"}
            </button>
            {clinical && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === "prontuario"}
                className={`p360-tab${tab === "prontuario" ? " is-active" : ""}`}
                onClick={() => setTab("prontuario")}
              >
                <Stethoscope size={14} /> Prontuário ({data?.notes?.length || 0})
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={tab === "exames"}
              className={`p360-tab${tab === "exames" ? " is-active" : ""}`}
              onClick={() => setTab("exames")}
            >
              <FlaskConical size={14} /> Exames
            </button>
            {clinical && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === "anexos"}
                className={`p360-tab${tab === "anexos" ? " is-active" : ""}`}
                onClick={() => setTab("anexos")}
              >
                <Paperclip size={14} /> Anexos
              </button>
            )}
            {canPlans && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "propostas"}
              className={`p360-tab${tab === "propostas" ? " is-active" : ""}`}
              onClick={() => setTab("propostas")}
            >
              <FileText size={14} /> Planos ({data?.proposals?.length || 0})
            </button>
            )}
            {canMoney && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "financeiro"}
              className={`p360-tab${tab === "financeiro" ? " is-active" : ""}`}
              onClick={() => setTab("financeiro")}
            >
              <Wallet size={14} /> Financeiro
            </button>
            )}
          </div>

          <div className="drawer-body">
            {feedback && (
              <div className={feedback.kind === "ok" ? "p360-feedback-ok" : "p360-feedback-err"}>
                {feedback.msg}
              </div>
            )}

            {loading && !data ? (
              <div style={{ padding: 24, color: "var(--tinta-2)" }}>Carregando histórico 360°...</div>
            ) : (
              <>
                {canMoney && (
                <div className="p360-kpi-strip">
                  <div className="p360-kpi-cell">
                    <span className="p360-kpi-label">Valor em Jogo</span>
                    <span className="p360-kpi-val mono">
                      {formatCurrency(patient?.estimatedValueCents || 0)}
                    </span>
                  </div>
                  <div className="p360-kpi-cell">
                    <span className="p360-kpi-label">Já Pago</span>
                    <span className="p360-kpi-val mono">{formatCurrency(totalPaidCents)}</span>
                  </div>
                  <div className="p360-kpi-cell">
                    <span className="p360-kpi-label">Consultas</span>
                    <span className="p360-kpi-val mono">{data?.appointments?.length || 0}</span>
                  </div>
                </div>
                )}

                {tab === "folha" && clinical && patient && (
                  <FolhaDeRosto
                    patientId={patient.id}
                    allergies={patient.allergies}
                    medications={patient.medications}
                    bloodType={patient.bloodType}
                    notes={data?.notes || []}
                    appointments={(data?.appointments || []) as never}
                    onOpenTab={(t) => setTab(t)}
                    canEditProblems={canProblems}
                  />
                )}

                {tab === "exames" && patient && (
                  <ExamesPanel patientId={patient.id} accesses={accesses} appointmentId={atendimento?.appointmentId} />
                )}

                {tab === "anexos" && patient && clinical && (
                  <AnexosPanel patientId={patient.id} appointmentId={atendimento?.appointmentId} canDeleteAll={isGestao} />
                )}

                {tab === "resumo" && (
                  <form className="p360-section" onSubmit={handleSaveResumo}>
                    <div className="p360-section-head">
                      <h3 className="p360-section-title">{clinical ? "Cadastro e dados clínicos" : "Cadastro do paciente"}</h3>
                      <button type="submit" className="btn btn-primary btn-sm">
                        <Save size={14} /> Salvar ficha
                      </button>
                    </div>
                    <div className="p360-form-grid">
                      <div>
                        <label className="field-label">Nome completo</label>
                        <input
                          className="input"
                          value={form.name}
                          onChange={(e) => setForm({ ...form, name: e.target.value })}
                          required
                        />
                      </div>
                      <div>
                        <label className="field-label">Telefone / WhatsApp</label>
                        <input
                          className="input mono"
                          value={form.phone}
                          onChange={(e) => setForm({ ...form, phone: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="field-label">E-mail</label>
                        <input
                          className="input"
                          value={form.email}
                          onChange={(e) => setForm({ ...form, email: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="field-label">CPF</label>
                        <input
                          className="input mono"
                          value={form.cpf}
                          onChange={(e) => setForm({ ...form, cpf: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="field-label">Nascimento</label>
                        <input
                          type="date"
                          className="input"
                          value={form.birthDate}
                          onChange={(e) => setForm({ ...form, birthDate: e.target.value })}
                        />
                      </div>
                      {canMoney && (
                      <div>
                        <label className="field-label">Valor estimado (R$)</label>
                        <input
                          className="input mono"
                          value={form.estimatedValueReais}
                          onChange={(e) => setForm({ ...form, estimatedValueReais: e.target.value })}
                        />
                      </div>
                      )}
                      {clinical && (
                      <>
                      <div className="p360-span-2">
                        <label className="field-label">Alergias (destaque vermelho no topo)</label>
                        <input
                          className="input"
                          value={form.allergies}
                          onChange={(e) => setForm({ ...form, allergies: e.target.value })}
                          placeholder="Ex: Dipirona, Penicilina ou Nenhuma conhecida"
                        />
                      </div>
                      <div className="p360-span-2">
                        <label className="field-label">Medicamentos em uso</label>
                        <input
                          className="input"
                          value={form.medications}
                          onChange={(e) => setForm({ ...form, medications: e.target.value })}
                        />
                      </div>
                      <div className="p360-span-2">
                        <label className="field-label">Queixa principal</label>
                        <textarea
                          className="textarea"
                          rows={2}
                          value={form.chiefComplaint}
                          onChange={(e) => setForm({ ...form, chiefComplaint: e.target.value })}
                        />
                      </div>
                      </>
                      )}
                    </div>

                    {!clinical && (
                      <p className="ex-privacy">
                        Alergias, queixa, triagem e prontuário ficam com a equipe clínica. A recepção cuida do cadastro.
                      </p>
                    )}

                    {clinical && patient?.triage && Object.keys(patient.triage).length > 0 && (
                      <div className="p360-triage-box">
                        <div className="p360-section-title" style={{ marginBottom: 8 }}>
                          Pré-Triagem Digital Preenchida
                        </div>
                        <div className="p360-triage-grid">
                          {Object.entries(patient.triage).map(([k, v]) => (
                            <div key={k}>
                              <span className="p360-triage-key">{k}: </span>
                              <span>{String(v)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </form>
                )}

                {tab === "prontuario" && clinical && (
                  <div className="p360-section">
                    <section className="p360-section p360-problemas">
                      <div className="p360-section-head">
                        <h3 className="p360-section-title">Problemas do paciente</h3>
                        <span className="p360-hint">Marque “Resolvido” quando a queixa acabar. O histórico fica guardado.</span>
                      </div>
                      {patient && <ProblemasPanel patientId={patient.id} canEdit={canProblems} refreshKey={data?.notes?.length || 0} />}
                    </section>
                    <form ref={noteFormRef} onSubmit={handleAddNote} className="p360-section">
                      <div className="p360-section-head">
                        <h3 className="p360-section-title">
                          {adendoDe
                            ? `Adendo à evolução de ${formatDateBr(adendoDe.createdAt)} · ${adendoDe.professionalName || "Profissional"}`
                            : "Nova evolução"}
                        </h3>
                        <div className="p360-inline-actions">
                          {adendoDe && (
                            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdendoDe(null)}>
                              Cancelar adendo
                            </button>
                          )}
                          <button type="submit" className="btn btn-primary btn-sm">
                            <Plus size={14} /> {adendoDe ? "Registrar adendo" : "Registrar evolução"}
                          </button>
                        </div>
                      </div>

                      <div className="p360-bodymap">
                        <div className="p360-bodymap-head">
                          <span className="field-label">Mapa do corpo</span>
                          {bodyMarks.length > 0 && (
                            <span className="badge badge-info">
                              {bodyMarks.length} {bodyMarks.length === 1 ? "região" : "regiões"}
                            </span>
                          )}
                        </div>
                        <BodyMap marks={bodyMarks} onChange={setBodyMarks} history={markHistory} />
                      </div>

                      <div className="p360-form-grid">
                        <div className="p360-sus-field">
                          <label className="field-label">CID-10 Oficial (15.615 códigos)</label>
                          {selectedCid ? (
                            <div className="p360-selected-chip">
                              <span className="mono">{selectedCid.code}</span> — {selectedCid.label}
                              <button
                                type="button"
                                className="p360-chip-clear"
                                onClick={() => setSelectedCid(null)}
                              >
                                <X size={13} />
                              </button>
                            </div>
                          ) : (
                            <>
                              <input
                                className="input"
                                placeholder="Buscar CID (ex: I10, diabetes, enxaqueca)..."
                                value={cidQuery}
                                onChange={(e) => setCidQuery(e.target.value)}
                              />
                              {cidMatches.length > 0 && (
                                <div className="p360-sus-dropdown">
                                  {cidMatches.map((m) => (
                                    <button
                                      key={m.code}
                                      type="button"
                                      className="p360-sus-opt"
                                      onClick={() => {
                                        setSelectedCid(m);
                                        setCidMatches([]);
                                        setCidQuery("");
                                      }}
                                    >
                                      <div className="p360-sus-opt-main">
                                        <span className="p360-sus-code">{m.code}</span>
                                        <span className="p360-sus-desc">{m.label}</span>
                                      </div>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        <div className="p360-sus-field">
                          <label className="field-label">Procedimento SIGTAP / SUS</label>
                          {selectedSigtap ? (
                            <div className="p360-selected-chip">
                              <span className="mono">{selectedSigtap.formattedCode || selectedSigtap.code}</span>{" "}
                              — {selectedSigtap.label}
                              <button
                                type="button"
                                className="p360-chip-clear"
                                onClick={() => setSelectedSigtap(null)}
                              >
                                <X size={13} />
                              </button>
                            </div>
                          ) : (
                            <>
                              <input
                                className="input"
                                placeholder="Buscar SIGTAP (ex: eletrocardiograma, 030101)..."
                                value={sigtapQuery}
                                onChange={(e) => setSigtapQuery(e.target.value)}
                              />
                              {!sigtapQuery.trim() && clinicSvcs.length > 0 && (
                                <div className="p360-svc-chips" aria-label="Serviços da clínica">
                                  {clinicSvcs.slice(0, 8).map((sv) => (
                                    <button
                                      key={sv.code + sv.name}
                                      type="button"
                                      className="p360-svc-chip"
                                      title={`${fmtSigtap(sv.code)} — ${sv.label}`}
                                      onClick={() => setSelectedSigtap({ code: sv.code, formattedCode: fmtSigtap(sv.code), label: sv.label })}
                                    >
                                      {sv.name}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {sigtapMatches.length > 0 && (
                                <div className="p360-sus-dropdown">
                                  {sigtapMatches.map((m) => (
                                    <button
                                      key={m.code}
                                      type="button"
                                      className="p360-sus-opt"
                                      onClick={() => {
                                        setSelectedSigtap(m);
                                        setSigtapMatches([]);
                                        setSigtapQuery("");
                                      }}
                                    >
                                      <div className="p360-sus-opt-main">
                                        <span className="p360-sus-code">{m.formattedCode}</span>
                                        <span className="p360-sus-desc">{m.label}</span>
                                      </div>
                                      {m.priceCents ? (
                                        <span className="p360-sus-price">
                                          {formatCurrency(m.priceCents)}
                                        </span>
                                      ) : null}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        <div>
                          <label className="field-label">S · Subjetivo (relato)</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={soap.subjective}
                            onChange={(e) => setSoap({ ...soap, subjective: e.target.value })}
                          />
                        </div>
                        <div>
                          <label className="field-label">O · Objetivo (exame físico)</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={soap.objective}
                            onChange={(e) => setSoap({ ...soap, objective: e.target.value })}
                          />
                        </div>
                        <div>
                          <label className="field-label">A · Avaliação / Hipótese</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={soap.assessment}
                            onChange={(e) => setSoap({ ...soap, assessment: e.target.value })}
                          />
                        </div>
                        <div>
                          <label className="field-label">P · Plano / Conduta</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={soap.plan}
                            onChange={(e) => setSoap({ ...soap, plan: e.target.value })}
                          />
                        </div>
                      </div>

                      <div className="p360-rx-editor">
                        <div className="p360-section-head">
                          <span className="field-label" style={{ margin: 0 }}>
                            Prescrição (para Receita A4)
                          </span>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              setRxItems([...rxItems, { drug: "", dosage: "", instructions: "" }])
                            }
                          >
                            <Plus size={13} /> Item
                          </button>
                        </div>
                        {rxItems.map((rx, idx) => (
                          <div key={idx} className="p360-rx-row">
                            <input
                              className="input"
                              placeholder="Medicamento"
                              value={rx.drug}
                              onChange={(e) => {
                                const next = [...rxItems];
                                next[idx] = { ...rx, drug: e.target.value };
                                setRxItems(next);
                              }}
                            />
                            <input
                              className="input"
                              placeholder="Posologia"
                              value={rx.dosage}
                              onChange={(e) => {
                                const next = [...rxItems];
                                next[idx] = { ...rx, dosage: e.target.value };
                                setRxItems(next);
                              }}
                            />
                            <input
                              className="input"
                              placeholder="Orientação"
                              value={rx.instructions}
                              onChange={(e) => {
                                const next = [...rxItems];
                                next[idx] = { ...rx, instructions: e.target.value };
                                setRxItems(next);
                              }}
                            />
                          </div>
                        ))}
                      </div>
                    </form>

                    <div className="p360-list" style={{ marginTop: 16 }}>
                      {(data?.notes || []).length === 0 ? (
                        <div style={{ color: "var(--tinta-2)", padding: 12 }}>
                          Nenhuma evolução clínica registrada ainda.
                        </div>
                      ) : (
                        (data?.notes || []).map((n) => (
                          <div key={n.id} className="p360-list-row">
                            <div className="p360-row-top">
                              <strong>
                                {formatDateBr(n.createdAt)} · {n.professionalName || "Profissional"}
                              </strong>
                              <div className="p360-inline-actions">
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  title="Corrigir ou completar sem alterar o registro original"
                                  onClick={() => {
                                    setAdendoDe(n);
                                    noteFormRef.current?.scrollIntoView({ block: "start" });
                                  }}
                                >
                                  Adendo
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setPrintDoc({ kind: "relatorio", note: n })}
                                >
                                  <Printer size={13} /> Relatório
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setPrintDoc({ kind: "receita", note: n })}
                                >
                                  Receita
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setPrintDoc({ kind: "atestado", note: n })}
                                >
                                  Atestado
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setPrintDoc({ kind: "guia", note: n })}
                                >
                                  Guia
                                </button>
                              </div>
                            </div>
                            {(n.cidCode || n.sigtapCode || n.amendsNoteId) && (
                              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
                                {n.amendsNoteId && (
                                  <span className="badge badge-warn">
                                    Adendo à evolução de{" "}
                                    {formatDateBr((data?.notes || []).find((o) => o.id === n.amendsNoteId)?.createdAt || "")}
                                  </span>
                                )}
                                {n.cidCode && (
                                  <span className="badge badge-info mono">
                                    CID {n.cidCode} {n.cidLabel ? `· ${n.cidLabel}` : ""}
                                  </span>
                                )}
                                {n.sigtapCode && (
                                  <span className="badge badge-neutral mono">
                                    SIGTAP {n.sigtapCode} {n.sigtapLabel ? `· ${n.sigtapLabel}` : ""}
                                  </span>
                                )}
                              </div>
                            )}
                            {(n.bodyMarks || []).length > 0 && (
                              <div className="p360-mark-chips">
                                {(n.bodyMarks || []).map((m, i) => (
                                  <span key={i} className={`p360-mark-chip k-${m.kind}`}>
                                    {bodyMarkSummary(m)}
                                  </span>
                                ))}
                              </div>
                            )}
                            <div className="p360-soap-block">
                              {n.subjective && (
                                <div className="p360-soap-line">
                                  <strong>S:</strong> {n.subjective}
                                </div>
                              )}
                              {n.objective && (
                                <div className="p360-soap-line">
                                  <strong>O:</strong> {n.objective}
                                </div>
                              )}
                              {n.assessment && (
                                <div className="p360-soap-line">
                                  <strong>A:</strong> {n.assessment}
                                </div>
                              )}
                              {n.plan && (
                                <div className="p360-soap-line">
                                  <strong>P:</strong> {n.plan}
                                </div>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {tab === "propostas" && canPlans && (
                  <div className="p360-section">
                    <form onSubmit={handleCreateProposal} className="p360-section">
                      <div className="p360-section-head">
                        <h3 className="p360-section-title">Novo Plano / Orçamento com Pix</h3>
                        <button type="submit" className="btn btn-primary btn-sm">
                          <Plus size={14} /> Gerar proposta
                        </button>
                      </div>
                      <div className="p360-form-grid">
                        <div className="p360-span-2">
                          <label className="field-label">Título do plano</label>
                          <input
                            className="input"
                            placeholder="Ex: Protocolo Longevidade 90 dias"
                            value={propTitle}
                            onChange={(e) => setPropTitle(e.target.value)}
                          />
                        </div>
                      </div>
                      {propItems.map((it, idx) => (
                        <div key={idx} className="p360-prop-item-row">
                          <input
                            className="input"
                            placeholder="Procedimento / etapa"
                            value={it.title}
                            onChange={(e) => {
                              const next = [...propItems];
                              next[idx] = { ...it, title: e.target.value };
                              setPropItems(next);
                            }}
                          />
                          <input
                            type="number"
                            min={1}
                            className="input mono"
                            value={it.qty}
                            onChange={(e) => {
                              const next = [...propItems];
                              next[idx] = { ...it, qty: Number(e.target.value) || 1 };
                              setPropItems(next);
                            }}
                          />
                          <input
                            className="input mono"
                            placeholder="Valor R$"
                            value={it.unitReais}
                            onChange={(e) => {
                              const next = [...propItems];
                              next[idx] = { ...it, unitReais: e.target.value };
                              setPropItems(next);
                            }}
                          />
                          {propItems.length > 1 && (
                            <button
                              type="button"
                              className="pulso-icon-btn"
                              onClick={() => setPropItems(propItems.filter((_, i) => i !== idx))}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>
                      ))}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ alignSelf: "flex-start" }}
                        onClick={() =>
                          setPropItems([...propItems, { title: "", qty: 1, unitReais: "" }])
                        }
                      >
                        <Plus size={13} /> Adicionar item
                      </button>
                    </form>

                    <div className="p360-list" style={{ marginTop: 16 }}>
                      {(data?.proposals || []).length === 0 ? (
                        <div style={{ color: "var(--tinta-2)", padding: 12 }}>
                          Nenhum orçamento enviado para este paciente.
                        </div>
                      ) : (
                        (data?.proposals || []).map((pr) => (
                          <div key={pr.id} className="p360-list-row">
                            <div className="p360-row-top">
                              <div>
                                <strong>{pr.title}</strong>
                                <div style={{ fontSize: 12, color: "var(--tinta-2)" }}>
                                  {formatDateBr(pr.createdAt)} ·{" "}
                                  <span className="mono">{formatCurrency(pr.totalCents)}</span>
                                </div>
                              </div>
                              <div className="p360-inline-actions">
                                <span className="badge badge-neutral">{pr.status}</span>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => copyProposalLink(pr.token)}
                                >
                                  {copiedToken === pr.token ? <Check size={13} /> : <Copy size={13} />}
                                  {copiedToken === pr.token ? "Copiado" : "Link /p/"}
                                </button>
                              </div>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {tab === "financeiro" && canMoney && (
                  <div className="p360-section">
                    <h3 className="p360-section-title">Agendamentos ({data?.appointments?.length || 0})</h3>
                    <div className="p360-list">
                      {(data?.appointments || []).map((a) => (
                        <div key={a.id} className="p360-list-row">
                          <div className="p360-row-top">
                            <span>
                              <Calendar size={13} style={{ verticalAlign: "middle", marginRight: 6 }} />
                              <strong>{a.serviceTitle || "Consulta"}</strong> · {formatDateBr(a.startsAt)}
                            </span>
                            <span className="badge badge-neutral">{a.status}</span>
                          </div>
                        </div>
                      ))}
                    </div>

                    <h3 className="p360-section-title" style={{ marginTop: 16 }}>
                      Transações ({data?.transactions?.length || 0})
                    </h3>
                    <div className="p360-list">
                      {(data?.transactions || []).map((tx) => (
                        <div key={tx.id} className="p360-list-row">
                          <div className="p360-row-top">
                            <div>
                              <strong>{tx.description}</strong>
                              <div style={{ fontSize: 12, color: "var(--tinta-2)" }}>
                                {tx.method || "pix"} · {tx.dueDate ? formatDateBr(tx.dueDate) : "—"}
                              </div>
                            </div>
                            <div style={{ textAlign: "right" }}>
                              <div className="mono" style={{ fontWeight: 700 }}>
                                {formatCurrency(tx.amountCents)}
                              </div>
                              <span
                                className={`badge ${tx.status === "paid" ? "badge-ok" : "badge-warn"}`}
                              >
                                {tx.status === "paid" ? "Pago" : "Pendente"}
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {atendimento && clinical && (
            <div className={`p360-atend${desfecho.open ? " is-open" : ""}`}>
              {!desfecho.open ? (
                <div className="p360-atend-bar">
                  <span className="p360-atend-live" aria-hidden="true" />
                  <span className="p360-atend-text">
                    <strong>Em atendimento</strong>
                    <span>Registre a evolução e finalize quando terminar.</span>
                  </span>
                  {(data?.notes || []).length > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setPrintDoc({ kind: "relatorio", note: (data?.notes || [])[0] })}
                      title="Relatório da última evolução, para imprimir ou salvar em PDF"
                    >
                      <Printer size={16} /> Relatório
                    </button>
                  )}
                  <button type="button" className="btn btn-primary" onClick={() => setDesfecho((d) => ({ ...d, open: true }))}>
                    <Check size={16} /> Finalizar atendimento
                  </button>
                </div>
              ) : (
                <div className="p360-desfecho">
                  <div className="p360-desfecho-head">
                    <strong>Desfecho</strong>
                    <span>O que a recepção faz depois</span>
                  </div>
                  <div className="p360-desfecho-opts" role="radiogroup" aria-label="Desfecho do atendimento">
                    {(
                      [
                        ["liberar", "Liberar", "Atendimento concluído"],
                        ["retorno", "Retorno", "A recepção agenda"],
                        ["encaminhar", "Encaminhar", "Outro serviço"],
                      ] as Array<[DesfechoTipo, string, string]>
                    ).map(([k, label, hint]) => (
                      <button
                        key={k}
                        type="button"
                        role="radio"
                        aria-checked={desfecho.tipo === k}
                        className={`p360-desfecho-opt${desfecho.tipo === k ? " is-on" : ""}`}
                        onClick={() => setDesfecho((d) => ({ ...d, tipo: k }))}
                      >
                        <strong>{label}</strong>
                        <span>{hint}</span>
                      </button>
                    ))}
                  </div>
                  {desfecho.tipo === "retorno" && (
                    <div className="p360-desfecho-row">
                      <label className="field-label" htmlFor="ret-dias">
                        Retorno em
                      </label>
                      <div className="p360-ret-chips">
                        {["7", "15", "30", "60", "90", "180"].map((d) => (
                          <button
                            key={d}
                            type="button"
                            className={`ex-chip${desfecho.retornoDias === d ? " is-on" : ""}`}
                            onClick={() => setDesfecho((x) => ({ ...x, retornoDias: d }))}
                          >
                            {d} dias
                          </button>
                        ))}
                        <input
                          id="ret-dias"
                          className="input mono p360-ret-input"
                          inputMode="numeric"
                          value={desfecho.retornoDias}
                          onChange={(e) => setDesfecho((x) => ({ ...x, retornoDias: e.target.value.replace(/\D/g, "").slice(0, 3) }))}
                          aria-label="Dias até o retorno"
                        />
                      </div>
                    </div>
                  )}
                  {desfecho.tipo === "encaminhar" && (
                    <div className="p360-desfecho-row">
                      <label className="field-label" htmlFor="encaminha">
                        Encaminhar para
                      </label>
                      <input
                        id="encaminha"
                        className="input"
                        value={desfecho.encaminhamento}
                        onChange={(e) => setDesfecho((x) => ({ ...x, encaminhamento: e.target.value }))}
                        placeholder="Ex: Cardiologia, UPA, fisioterapia"
                      />
                    </div>
                  )}
                  <div className="p360-desfecho-row">
                    <label className="field-label" htmlFor="recado-rec">
                      Recado para a recepção (sem dado clínico)
                    </label>
                    <input
                      id="recado-rec"
                      className="input"
                      value={desfecho.recado}
                      onChange={(e) => setDesfecho((x) => ({ ...x, recado: e.target.value }))}
                      placeholder="Ex: trazer os exames no retorno"
                    />
                  </div>
                  <div className="p360-desfecho-foot">
                    <button type="button" className="btn btn-ghost" onClick={() => setDesfecho((d) => ({ ...d, open: false }))}>
                      Voltar
                    </button>
                    <button type="button" className="btn btn-primary" disabled={desfecho.busy} onClick={() => void finalizar()}>
                      <Check size={16} /> {desfecho.busy ? "Finalizando…" : "Finalizar e avisar a recepção"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {printDoc && patient && (
        <DocumentoClinico
          kind={printDoc.kind}
          note={printDoc.note}
          clinic={data?.clinic}
          patient={{ name: patient.name, cpf: patient.cpf, birthDate: patient.birthDate, phone: patient.phone }}
          onClose={() => setPrintDoc(null)}
        />
      )}
    </>
  );
};

