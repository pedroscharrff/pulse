# Checklist de deploy por clínica

Uma instância do Pulso por clínica: um container, um volume, um banco. Marque cada item antes de entregar o acesso à clínica.

## 1. Servidor

- [ ] Disco criptografado (LUKS ou o volume criptografado do provedor). O banco não é criptografado inteiro.
- [ ] Firewall: só 80/443 abertos para fora. A porta 4320 só fica acessível para o proxy.
- [ ] Atualizações automáticas de segurança do sistema ligadas.
- [ ] Acesso SSH só por chave, sem senha e sem login de root.

## 2. Container

- [ ] Imagem gerada a partir de uma tag ou commit fixo do fork, nunca de `main` solta.
- [ ] Volume persistente em `/app/data`.
- [ ] `NODE_ENV=production`.
- [ ] `PULSO_PUBLIC_URL=https://<domínio da clínica>`. Sem ela, o servidor não sobe.
- [ ] `PULSO_TRUST_PROXY` com o IP ou a rede do proxy. Sem ele, o limite por IP vê todos os pedidos como vindos do mesmo IP.
- [ ] `PULSO_SECRET_KEY` (64 caracteres hex, gerados com `openssl rand -hex 32`) vindo do cofre de segredos da plataforma, não do arquivo em `/app/data`.
  - Guarde uma cópia fora do servidor (gerenciador de senhas da equipe). **Sem essa chave, as senhas de integração e os tokens gravados no banco ficam ilegíveis, inclusive no backup.**
- [ ] `PULSO_SETUP_TOKEN` definido, ou o código de instalação lido do log logo depois do deploy.

## 3. HTTPS e domínio

- [ ] Proxy com HTTPS válido (Dokploy, Coolify, Caddy ou Nginx com Let's Encrypt).
- [ ] HTTP redireciona para HTTPS.
- [ ] Limite de requisições também no proxy para `/api/public` e `/api/v1`. O limite do Pulso fica na memória e zera quando o container reinicia.

## 4. Backup

- [ ] Bucket S3 exclusivo da clínica (R2, Backblaze B2, S3 ou MinIO), com criptografia do lado do servidor e versionamento ligados.
- [ ] Chave de acesso só para esse bucket, guardada em `LITESTREAM_ACCESS_KEY_ID` e `LITESTREAM_SECRET_ACCESS_KEY`.
- [ ] `LITESTREAM_REPLICA_URL` definida. No log, procure `replicating to`.
- [ ] **Teste de restauração antes de entregar:** suba um segundo container com um volume vazio e as mesmas variáveis. Ele precisa subir com os dados da clínica (no log aparece a restauração, não `no matching backups found`). Depois apague o container de teste.
- [ ] Backup diário de `/app/data` sem o `pulso.sqlite*`: fotos, exames, mídia e sessão do WhatsApp, que o Litestream não copia.
- [ ] Repetir o teste de restauração a cada 3 meses.

## 5. Primeiro acesso

- [ ] Conta dona criada com o código de instalação; senha forte, guardada pela clínica.
- [ ] Usuários da equipe criados com o papel certo (recepção, médico, gestão). A recepção não deve ter papel clínico.
- [ ] Chave Pix da clínica conferida com um Pix de teste de R$ 0,01.
- [ ] Link da TV da recepção aberto só no aparelho da recepção.

## 6. WhatsApp e integração

- [ ] Conexão de WhatsApp testada **só com o número de teste (cobaia)**, nunca com o número comercial real.
- [ ] Integração com o whaticketv2: chave `pls_` gerada em Agência & API e salva no card do Pulso em Integrações. Webhook cadastrado no Pulso (Agência & API → Webhooks) com a URL e o **segredo** mostrados no card, em **Só consultas**. **Testar disparo** tem que responder HTTP 200; 401 é segredo errado.
- [ ] Lembrete de consulta ligado no whaticketv2 (Integrações → Pulso) só depois de testar com o cobaia: marcar, remarcar e cancelar uma consulta dele. Vale para consulta marcada ou alterada depois de ligar; as que já estavam na agenda não ganham lembrete.

## 7. LGPD

- [ ] Termos de uso e política de privacidade publicados com os dados da clínica (controladora) e do operador.
- [ ] Contrato de operador (DPA) assinado com a clínica.
- [ ] Contato do encarregado (DPO) da clínica registrado.
