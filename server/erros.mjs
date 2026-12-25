import crypto from "node:crypto";

/**
 * Rota do pedido sem os dados que vão no endereço: "/api/admin/patients/:id", nunca o id, o token do
 * link do paciente ou a busca (nome, CPF). O prefixo é o que sobra antes do trecho que a rota descreve.
 */
function rotaSemDados(req) {
  const padrao = req.route?.path;
  const partes = req.originalUrl.split("?")[0].replace(/\/+$/, "").split("/");
  if (typeof padrao !== "string") return partes[1] === "api" ? `${partes.slice(0, 3).join("/")}/…` : "(página do site)";
  const trechos = padrao.split("/").filter(Boolean);
  return [...partes.slice(0, partes.length - trechos.length), ...trechos].join("/") || "/";
}

/**
 * Responde um erro. De 500 para cima a causa vai para o log do servidor, com um código que também
 * aparece na tela de quem viu o erro. A resposta não leva a mensagem técnica.
 */
export function responderErro(res, err, mensagem = "Erro interno no servidor.", code = "INTERNAL_ERROR") {
  const { req } = res;
  const status = Number(err?.status || err?.statusCode) || 500;
  let error = String(err?.message || mensagem);
  let errorId;
  if (status >= 500) {
    errorId = crypto.randomBytes(4).toString("hex");
    error = `${mensagem} Código do erro: ${errorId}.`;
    // Só pilha e causa: o objeto inteiro pode carregar o corpo do pedido.
    const causa = err?.cause ? `\n  causa: ${err.cause.stack || err.cause}` : "";
    (req.app.locals.log || console).error?.(
      `[erro ${status}] ${errorId} ${new Date().toISOString()} ${req.method} ${rotaSemDados(req)} clinica=${req.clinic?.id || "-"}\n${err?.stack || err}${causa}`,
    );
  }
  if (res.headersSent) return req.socket.destroy(); // resposta já começou: não dá mais para trocar por um erro
  if (!req.originalUrl.startsWith("/api/")) return res.status(status).type("text/plain").send(status >= 500 ? error : mensagem);
  return res.status(status).json({ error, code: err?.code || code, errorId });
}
