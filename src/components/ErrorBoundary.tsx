import React from "react";

/**
 * Se uma tela quebra, mostra o aviso no lugar dela em vez de deixar tudo em branco. Também cobre a aba
 * que ficou aberta durante uma atualização: a tela antiga não existe mais no servidor, e recarregar resolve.
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { falhou: boolean }> {
  state = { falhou: false };

  static getDerivedStateFromError() {
    return { falhou: true };
  }

  render() {
    if (!this.state.falhou) return this.props.children;
    return (
      <div className="panel" role="alert" style={{ padding: 28, margin: "24px auto", width: "min(460px, 100%)" }}>
        <p className="panel-title">Esta tela não abriu</p>
        <p className="panel-sub">O que já estava salvo continua salvo. Recarregue a página; se acontecer de novo, avise o suporte.</p>
        <button type="button" className="btn btn-primary" style={{ marginTop: 14 }} onClick={() => window.location.reload()}>
          Recarregar
        </button>
      </div>
    );
  }
}
