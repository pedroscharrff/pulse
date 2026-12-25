import React, { useCallback, useEffect, useState } from "react";
import {
  Building2,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Trash2,
  Webhook,
} from "lucide-react";
import { api, formatDateBr, type AdminContextResponse } from "../lib/api";

type AgencyTab = "clinics" | "apikeys" | "webhooks";

interface AgencyClinic {
  id: string;
  slug: string;
  name: string;
  specialty: string;
  city?: string;
  state?: string;
  primaryColor?: string;
  isDemo?: boolean;
}

interface ApiKeyItem {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  active: boolean;
  lastUsedAt?: string | null;
  createdAt: string;
}

interface WebhookItem {
  id: string;
  name: string;
  url: string;
  secretMasked?: string;
  events: string[];
  active: boolean;
  stats?: {
    totalDeliveries?: number;
    okDeliveries?: number;
    lastStatusCode?: number;
    lastOk?: boolean;
  };
}

export const AdminAgency: React.FC<{
  context: AdminContextResponse | null;
  onSelectClinic?: (clinicId: string) => void;
  onRefreshContext?: () => void;
}> = ({ context, onSelectClinic, onRefreshContext }) => {
  const [tab, setTab] = useState<AgencyTab>("clinics");
  const [clinics, setClinics] = useState<AgencyClinic[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookItem[]>([]);
  const [newKeyPlain, setNewKeyPlain] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [erro, setErro] = useState("");

  // Clonador de clínica-demo em 15s
  const [cloneName, setCloneName] = useState("");
  const [cloneSpecialty, setCloneSpecialty] = useState("Odontologia Estética & Implantes");
  const [cloneCity, setCloneCity] = useState("Curitiba");
  const [cloneBusy, setCloneBusy] = useState(false);

  // Nova API key
  const [keyName, setKeyName] = useState("");

  // Novo Webhook
  const [whName, setWhName] = useState("");
  const [whUrl, setWhUrl] = useState("");
  const [whSecret, setWhSecret] = useState("");
  const [whEvents, setWhEvents] = useState("appointment.*");
  const [newSecret, setNewSecret] = useState("");

  const loadAll = useCallback(async () => {
    const [cRes, kRes, wRes] = await Promise.all([
      api.growth.listAgencyClinics(),
      api.growth.listApiKeys(),
      api.growth.listWebhooks(),
    ]);
    setClinics((cRes.clinics as AgencyClinic[]) || []);
    setApiKeys((kRes.apiKeys as ApiKeyItem[]) || []);
    setWebhooks((wRes.webhooks as WebhookItem[]) || []);
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll, context?.clinic?.id]);

  const handleCloneDemo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneName.trim()) return;
    setCloneBusy(true);
    setFeedback("");
    try {
      const res = await api.growth.cloneAgencyClinic({
        name: cloneName.trim(),
        specialty: cloneSpecialty.trim(),
        city: cloneCity.trim(),
        sourceClinicId: context?.clinic?.id,
      });
      setCloneName("");
      await loadAll();
      onRefreshContext?.();
      const created = res.clinic as AgencyClinic | undefined;
      setFeedback(
        created
          ? `Clínica-demo "${created.name}" criada com agenda, serviços e pacientes prontos.`
          : "Clínica-demo criada com sucesso.",
      );
    } finally {
      setCloneBusy(false);
    }
  };

  const handleDeleteClinic = async (c: AgencyClinic) => {
    if (!window.confirm(`Excluir "${c.name}"? Agenda, pacientes, conversas e financeiro dela são apagados para sempre.`)) return;
    setFeedback("");
    setErro("");
    try {
      await api.growth.deleteAgencyClinic(c.id);
      await loadAll();
      onRefreshContext?.();
      setFeedback(`Clínica "${c.name}" excluída.`);
    } catch (err) {
      setErro(err instanceof Error ? err.message : "Não foi possível excluir a clínica.");
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName.trim()) return;
    const res = await api.growth.createApiKey({
      name: keyName.trim(),
      scopes: ["read", "write"],
    });
    setKeyName("");
    setNewKeyPlain(String(res.plainKey || res.key || ""));
    await loadAll();
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!whName.trim() || !whUrl.trim()) return;
    setFeedback("");
    setErro("");
    setNewSecret("");
    try {
      const res = await api.growth.createWebhook({
        name: whName.trim(),
        url: whUrl.trim(),
        secret: whSecret.trim(),
        events: [whEvents],
        active: true,
      });
      // Segredo criado aqui: quem recebe precisa dele para conferir a assinatura.
      if (!whSecret.trim()) setNewSecret((res.webhook as { secret: string }).secret);
      setWhName("");
      setWhUrl("");
      setWhSecret("");
      await loadAll();
      setFeedback("Webhook criado. Use Testar disparo para conferir.");
    } catch (err) {
      setErro(err instanceof Error ? err.message : "Não foi possível criar o webhook.");
    }
  };

  const handleTestWebhook = async (id: string) => {
    setFeedback("");
    setErro("");
    try {
      const { delivery } = await api.growth.testWebhook(id);
      await loadAll();
      if (delivery.ok) setFeedback(`Webhook testado com sucesso (HTTP ${delivery.statusCode}).`);
      else setErro(`O teste não foi aceito: ${delivery.errorMessage}.${delivery.statusCode === 401 ? " Confira o segredo." : ""}`);
    } catch (err) {
      setErro(err instanceof Error ? err.message : "Não foi possível testar o webhook.");
    }
  };

  const copyText = (id: string, value: string) => {
    navigator.clipboard?.writeText(value).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1800);
  };

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div className="page-head">
        <div>
          <span className="page-eyebrow">Multi-Clínica · API v1 · Webhooks HMAC</span>
          <h1 className="page-title">Agência & integrações</h1>
          <p className="page-sub">
            Clone uma clínica-demo em segundos para prospecção, gere chaves API v1 (<span className="mono">pls_...</span>) e conecte ZapFlow, n8n ou Garimpo via Webhooks.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary" onClick={loadAll}>
            <RefreshCw size={15} /> Atualizar
          </button>
        </div>
      </div>

      {feedback && <div className="p360-feedback-ok">{feedback}</div>}
      {erro && <div className="p360-feedback-err" role="alert">{erro}</div>}

      <div className="seg-tabs" role="tablist">
        <button
          type="button"
          className={`seg-tab${tab === "clinics" ? " is-active" : ""}`}
          onClick={() => setTab("clinics")}
        >
          <Building2 size={15} /> Multi-Clínicas ({clinics.length})
        </button>
        <button
          type="button"
          className={`seg-tab${tab === "apikeys" ? " is-active" : ""}`}
          onClick={() => setTab("apikeys")}
        >
          <KeyRound size={15} /> Chaves API v1 ({apiKeys.length})
        </button>
        <button
          type="button"
          className={`seg-tab${tab === "webhooks" ? " is-active" : ""}`}
          onClick={() => setTab("webhooks")}
        >
          <Webhook size={15} /> Webhooks ({webhooks.length})
        </button>
      </div>

      {tab === "clinics" && (
        <div style={{ display: "grid", gap: 16 }}>
          <form
            className="panel inline-form-grid"
            onSubmit={handleCloneDemo}
          >
            <div>
              <label className="field-label">Clonar Clínica-Demo em 15s (Nome do prospect)</label>
              <input
                className="input"
                placeholder="Ex: Instituto Sorriso Prime"
                value={cloneName}
                onChange={(e) => setCloneName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">Especialidade</label>
              <input
                className="input"
                value={cloneSpecialty}
                onChange={(e) => setCloneSpecialty(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Cidade</label>
              <input
                className="input"
                value={cloneCity}
                onChange={(e) => setCloneCity(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={cloneBusy}>
              <Rocket size={15} /> {cloneBusy ? "Clonando..." : "Gerar Demo"}
            </button>
          </form>

          <div
            className="agency-grid"
          >
            {clinics.map((c) => {
              const isActive = c.id === context?.clinic?.id;
              return (
                <div
                  key={c.id}
                  className="panel"
                  style={{
                    padding: 18,
                    display: "grid",
                    gap: 10,
                    borderColor: isActive ? "var(--acao)" : "var(--borda)",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                    <div>
                      <strong>{c.name}</strong>
                      <div style={{ fontSize: 12, color: "var(--tinta-2)" }}>
                        {c.specialty} {c.city ? `· ${c.city}` : ""}
                      </div>
                    </div>
                    {isActive && <span className="badge badge-ok">Ativa</span>}
                  </div>
                  <div className="mono" style={{ fontSize: 12, color: "var(--tinta-2)" }}>
                    /?clinic={c.slug}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {!isActive && onSelectClinic && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onSelectClinic(c.id)}
                      >
                        Assumir no Painel
                      </button>
                    )}
                    <a
                      href={`/?clinic=${encodeURIComponent(c.slug)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-secondary btn-sm"
                    >
                      <ExternalLink size={13} /> Site
                    </a>
                    <a
                      href={`/tv/${encodeURIComponent(c.slug)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-secondary btn-sm"
                    >
                      Modo TV
                    </a>
                    {clinics.length > 1 && !isActive && (
                      <button
                        type="button"
                        className="pulso-icon-btn"
                        onClick={() => void handleDeleteClinic(c)}
                        aria-label="Excluir clínica"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === "apikeys" && (
        <div style={{ display: "grid", gap: 14 }}>
          <form
            className="panel"
            onSubmit={handleCreateKey}
            style={{ padding: 16, display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}
          >
            <div style={{ flex: 1, minWidth: 240 }}>
              <label className="field-label">Nome da integração (n8n, ZapFlow, CRM externo)</label>
              <input
                className="input"
                placeholder="Ex: Fluxo n8n Produção"
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                required
              />
            </div>
            <button type="submit" className="btn btn-primary">
              <Plus size={15} /> Gerar chave API v1
            </button>
          </form>

          {newKeyPlain && (
            <div className="p360-feedback-ok" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <div>
                <strong>Copie agora (exibida uma única vez):</strong>{" "}
                <code className="mono">{newKeyPlain}</code>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => copyText("newkey", newKeyPlain)}
              >
                {copiedId === "newkey" ? <Check size={14} /> : <Copy size={14} />}
                Copiar
              </button>
            </div>
          )}

          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ textAlign: "left", padding: "10px 14px" }}>Nome</th>
                  <th style={{ textAlign: "left", padding: "10px 14px" }}>Prefixo</th>
                  <th style={{ textAlign: "left", padding: "10px 14px" }}>Escopos</th>
                  <th style={{ textAlign: "right", padding: "10px 14px" }}>Ações</th>
                </tr>
              </thead>
              <tbody>
                {apiKeys.map((k) => (
                  <tr key={k.id} style={{ borderTop: "1px solid var(--borda)" }}>
                    <td style={{ padding: "10px 14px", fontWeight: 600 }}>{k.name}</td>
                    <td className="mono" style={{ padding: "10px 14px" }}>{k.keyPrefix}•••</td>
                    <td className="mono" style={{ padding: "10px 14px", fontSize: 12 }}>
                      {(k.scopes || []).join(", ")}
                    </td>
                    <td style={{ padding: "10px 14px", textAlign: "right" }}>
                      <button
                        type="button"
                        className="pulso-icon-btn"
                        onClick={async () => {
                          await api.growth.deleteApiKey(k.id);
                          await loadAll();
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "webhooks" && (
        <div style={{ display: "grid", gap: 14 }}>
          <form
            className="panel inline-form-grid"
            onSubmit={handleCreateWebhook}
          >
            <div>
              <label className="field-label">Nome</label>
              <input
                className="input"
                placeholder="ZapFlow / n8n"
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">URL de destino (HTTPS ou local)</label>
              <input
                className="input mono"
                placeholder="https://seu-n8n.com/webhook/pulso"
                value={whUrl}
                onChange={(e) => setWhUrl(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label" htmlFor="wh-secret">Segredo</label>
              <input
                id="wh-secret"
                className="input mono"
                placeholder="Vazio cria um"
                value={whSecret}
                onChange={(e) => setWhSecret(e.target.value)}
                maxLength={160}
                autoComplete="off"
              />
            </div>
            <div>
              <label className="field-label" htmlFor="wh-events">Eventos</label>
              <select id="wh-events" className="input" value={whEvents} onChange={(e) => setWhEvents(e.target.value)}>
                <option value="appointment.*">Só consultas</option>
                <option value="*">Todos</option>
              </select>
            </div>
            <button type="submit" className="btn btn-primary">
              <Plus size={15} /> Adicionar
            </button>
          </form>

          {newSecret && (
            <div className="p360-feedback-ok" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <div>
                <strong>Copie o segredo agora (exibido uma única vez):</strong>{" "}
                <code className="mono">{newSecret}</code>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => copyText("newsecret", newSecret)}>
                {copiedId === "newsecret" ? <Check size={14} /> : <Copy size={14} />}
                Copiar
              </button>
            </div>
          )}

          <div style={{ display: "grid", gap: 10 }}>
            {webhooks.map((w) => (
              <div
                key={w.id}
                className="panel"
                style={{
                  padding: 16,
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 10,
                }}
              >
                <div>
                  <strong>{w.name}</strong>
                  <div className="mono" style={{ fontSize: 12, color: "var(--tinta-2)" }}>{w.url}</div>
                  <div style={{ fontSize: 12, color: "var(--tinta-2)", marginTop: 4 }}>
                    Eventos: {(w.events || []).join(", ")} · Entregas OK: {w.stats?.okDeliveries || 0}/
                    {w.stats?.totalDeliveries || 0}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleTestWebhook(w.id)}
                  >
                    <Play size={13} /> Testar disparo
                  </button>
                  <button
                    type="button"
                    className="pulso-icon-btn"
                    onClick={async () => {
                      await api.growth.deleteWebhook(w.id);
                      await loadAll();
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
