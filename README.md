<p align="center"><a href="#bugs-e-prs"><img src="https://img.shields.io/badge/%F0%9F%90%9E%20Bugs%20e%20PRs-leia%20antes%20de%20abrir-ef4444?style=for-the-badge" alt="Bugs e PRs: leia antes de abrir"></a></p>

> [!IMPORTANT]
> **Atualização de segurança (05/12/2026).** Se você baixou o Pulso antes e o `git pull` der erro, rode uma vez dentro da pasta:
> ```
> git fetch origin
> git reset --hard origin/main
> ```
> Atenção: isso descarta alterações que você tenha feito no código. Depois disso o `git pull` volta a funcionar normalmente.

<div align="center">

<img src="docs/assets/pulsinho.png" width="112" alt="Pulsinho, o mascote do Pulso" />

# Pulso

**Sistema para clínicas. Grátis, aberto e rodando no seu PC ou VPS.**

Agenda com sinal no Pix, recepção com caixa, prontuário com corpo 3D, WhatsApp com IA, financeiro, CRM e o site da clínica no mesmo lugar, sem mensalidade.

[![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-22c55e?style=flat-square)](./LICENSE)
[![Node 22.13+](https://img.shields.io/badge/node-22.13%2B-3b82f6?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![React 19](https://img.shields.io/badge/react-19-4f46e5?style=flat-square&logo=react&logoColor=white)](https://react.dev)
[![Pix](https://img.shields.io/badge/Pix-QR%20na%20hora-32BCAD?style=flat-square&logo=pix&logoColor=white)](#recepção-e-caixa)
[![Open source](https://img.shields.io/badge/open%20source-0800-1f56ff?style=flat-square)](#)

<br />

<a href="#instalação-rápida"><img src="https://img.shields.io/badge/%E2%AC%87%20Como%20instalar-1f56ff?style=for-the-badge" alt="Como instalar" height="44" /></a>
&nbsp;
<a href="https://x.com/mongarde_"><img src="https://img.shields.io/badge/Siga%20no%20X-000000?style=for-the-badge&logo=x&logoColor=white" alt="Seguir @mongarde_ no X" height="44" /></a>

<br /><br />

<img src="docs/post-x/pulso-x.jpg" alt="Pulso: sistema para clínicas, grátis e de código aberto" width="100%" />

</div>

## 🚧 Pedágio

O Pulso é grátis. O pedágio não custa nada, só faz isso aqui antes de instalar:

- [ ] [Seguir o @mongarde_ no X](https://x.com/mongarde_)
- [ ] [Visitar o deidegraca.com.br](https://deidegraca.com.br)
- [ ] ⭐ Dar uma estrela aqui no Pulso

## Instalação rápida

**Mac ou Linux:**

```bash
git clone https://github.com/matheusmongarde/pulse.git
cd pulse
./instalar.sh
npm start
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/matheusmongarde/pulse.git
cd pulse
powershell -ExecutionPolicy Bypass -File instalar.ps1
npm start
```

Abra <http://127.0.0.1:4320/admin> e crie a conta de quem manda na clínica. Precisa do Node.js 22.13 ou mais novo. Prefere Docker? Veja [Docker e Dokploy](#docker-e-dokploy).

Quer só dar uma olhada antes? Abra <http://127.0.0.1:4320/admin?demo> e entre na clínica de exemplo, cheia de pacientes, agenda e caixa de três meses. Também dá para ver como cada pessoa da equipe enxerga o sistema: `?demo=recepcao`, `?demo=enfermagem` ou `?demo=medico`.

## Atualizações

- **25/12/2026 · Lembrete segue o telefone novo.** Trocar o telefone na ficha do paciente avisa o whaticketv2, e o lembrete das consultas futuras vai para o número novo. ⚠️ Precisa do whaticketv2 1.218.1 ou mais novo.
- **25/12/2026 · Lembrete de consulta funcionando com o whaticketv2.** A tela de webhooks ganhou o campo **Segredo**, que faltava: sem ele o whaticketv2 recusava tudo e nenhum lembrete saía. Ela também passa a avisar **cancelamento e remarcação**, para o paciente não ser lembrado de consulta cancelada ou no horário velho, e **Testar disparo** mostra o resultado de verdade. ⚠️ Webhook criado antes por essa tela continua com a lista antiga de eventos: apague e crie de novo.
- **25/12/2026 · Caixa, integrações e auditoria.** Consulta cancelada não deixa mais o sinal em **a receber** (a atualização acerta também as antigas). Se o paciente avisou que pagou, o valor continua lá para conferir e devolver. **Webhook que falha é reenviado** por cerca de 15 h; ⚠️ quem integra pode receber o mesmo evento mais de uma vez e deve ignorar `id` repetido. Abrir exame ou anexo fica registrado, com quem viu e de qual paciente. Atualizar o servidor não corta mais o que estava sendo salvo, e uma tela que falha mostra um aviso em vez de ficar em branco.
- **25/12/2026 · Chave Pix conferida ao salvar.** ⚠️ O painel recusa chave incompleta ou do tipo errado; antes ela era aceita e todo agendamento com sinal pelo site dava erro. Se a sua chave é um **celular**, confira em **Financeiro → Trocar chave** se o tipo continua Celular: salvar o Estúdio do site podia trocar para CPF.
- **25/12/2026 · Erro agora deixa rastro.** Quando algo falha no servidor, a tela mostra um **código do erro** e o log guarda a causa com o mesmo código ([como achar](#apareceu-um-código-do-erro)). Antes a falha sumia. Os testes também passam a rodar sozinhos no GitHub a cada pull request.
- **24/12/2026 · Reserva sem sinal agora expira.** Quem agenda pelo site e não paga o sinal em até 24 h (ou até 2 h antes da consulta) perde a reserva, e o horário volta para a agenda. O paciente vê o prazo na tela e avisa com **Já paguei**. Reservas feitas antes da atualização não expiram. O **Baixar sinal** do painel passou a gravar a baixa, e o Pix avisado pelo paciente continua na agenda até a recepção conferir. A pré-triagem só é aceita com a autorização de privacidade marcada.
- **05/12/2026 · LGPD.** Termos de uso e aviso de privacidade (com link no agendamento, na triagem e no login), **Baixar dados** e **Remover** na ficha do paciente (quem já foi atendido é arquivado e o prontuário fica guardado 20 anos) e consentimento da triagem que não vem mais marcado.
- **05/12/2026 · Correção de segurança, atualize.** ⚠️ O agendamento pelo site não mexe mais na ficha de quem já é paciente (antes, quem sabia o telefone trocava o nome e via CPF, alergias e remédios no link da triagem). A triagem agora só **soma** alergias e remédios, nunca apaga. A recepção não recebe dado clínico nem na resposta de quando salva a ficha. Os links que vão para o paciente usam o endereço da clínica, não o que vem no pedido (configure `PULSO_PUBLIC_URL` no servidor). Só o dono cria ou tira alguém da gestão. E a **TV da recepção agora abre com um código**: clique em **TV** no painel e use o endereço que aparece (termina em `?k=...`) no aparelho da recepção.
- **05/12/2026 · Primeira versão. 🫀** O Pulso sai do forno: agenda com sinal no Pix, recepção que recebe no Pix (QR na hora), no dinheiro (com troco) ou no cartão e fecha o caixa do dia, fila com chamada na TV por voz, prontuário com CID-10, SIGTAP e corpo 3D com zoom onde você aponta, WhatsApp com IA, financeiro, CRM, relatórios, contratos, Radar SUS e o site da clínica. Vem muito mais por aí.

## Sobre

Sistema de gestão para clínicas particulares e credenciadas ao SUS. Junta o site que agenda sozinho, a recepção, o consultório e a gestão numa aplicação local, com dados em SQLite na sua máquina.

> Cada pessoa da equipe vê só o que é dela, no espírito do PEC: a recepção cuida de fila, agenda, conversas e caixa e **nunca vê prontuário**; a enfermagem faz a escuta; quem atende abre o prontuário; a gestão vê tudo.

## O que o sistema reúne

- **Site da clínica e agendamento:** página pronta com fotos, serviços e horários livres. O paciente marca sozinho e paga o sinal no Pix; horário ocupado é recusado e reserva sem sinal expira sozinha.
- **Agenda Blindada:** dia e semana, encaixes, bloqueios, confirmação e reagendamento pelo link do paciente.
- **Recepção e caixa:** fila do dia, chegada, Pix com QR e copia e cola gerado na hora, dinheiro com troco, cartão, e o caixa de hoje separado por forma de pagamento.
- **Fila e TV:** chamada na TV da recepção com voz em português, sala de espera ao vivo e prioridade por risco. A TV abre com um código secreto no link: clique em **TV** no painel e use esse endereço no aparelho.
- **Prontuário:** evolução com CID-10 (15.615) e SIGTAP (5.572), problemas do paciente, exames, anexos, impressão A4 e mapa do corpo em 3D.
- **Conversas no WhatsApp:** todas as conversas da clínica num lugar, setores, e uma IA que responde, triagem e passa para a equipe em assunto de saúde.
- **CRM e recuperação:** funil Kanban, orçamentos parados, faltas e retornos vencidos com mensagem pronta.
- **Financeiro:** quanto entrou, quanto sobrou, repasse por profissional, recibo A4 e cobrança Pix.
- **Relatórios e contratos:** números do mês, pacotes com parcelas e sessões, convênios com teto.
- **Radar SUS:** base oficial DATASUS/SIGTAP, preço SUS de cada serviço e mudanças da tabela mês a mês.
- **Agência e API:** clone uma clínica de exemplo, chaves de API e webhooks para n8n, ZapFlow e afins.

## Telas

| | |
| --- | --- |
| ![Raio-X do dia](docs/raiox-hormozi.png) | ![Recepção recebendo no Pix](docs/recepcao-pix.png) |
| **Raio-X do dia:** caixa garantido, dinheiro em risco e a fila do que fazer agora. | **Recepção:** Pix com QR na hora, dinheiro com troco e o caixa de hoje. |
| ![Prontuário com corpo 3D](docs/prontuario-3d.png) | ![Agenda](docs/agenda.png) |
| **Prontuário:** problemas, evolução e o corpo 3D para marcar onde dói. | **Agenda Blindada:** sala de espera, sinal no Pix e encaixes. |
| ![Conversas](docs/conversas.png) | ![Financeiro](docs/financeiro.png) |
| **Conversas:** WhatsApp da clínica por setor, com IA. | **Financeiro:** recebido, sobra do mês e repasse. |
| ![CRM](docs/crm-kanban.png) | ![Site da clínica](docs/landing.png) |
| **CRM Kanban:** do lead do site ao paciente fiel. | **Site da clínica:** agenda sozinho, com sinal no Pix. |
| ![Relatórios](docs/relatorios.png) | ![TV da recepção](docs/modo-tv.png) |
| **Relatórios:** atendimentos, faltas e receita do mês. | **TV da recepção:** chama o paciente por voz. |

## Recepção e caixa

A recepcionista recebe direto na fila do dia, em **Atendimentos**. Todo paciente com valor em aberto tem o botão **Receber**, já com o que falta pagar (preço menos o sinal do site).

| Forma | Como funciona |
| --- | --- |
| **Pix** | O Pulso gera o QR e o copia e cola na hora, com a chave Pix da clínica e o valor certo. O paciente paga, cai direto na conta da clínica, e a recepção confirma em **Pix caiu, confirmar**. Se ele pagar a chave sem o QR, é só escolher Pix e confirmar. |
| **Dinheiro** | Informe quanto o paciente entregou e o Pulso mostra o troco. |
| **Débito ou crédito** | Passou na maquininha, confirma. |

Ao lado da fila fica o **Caixa de hoje**: o total do dia e quanto entrou em dinheiro, Pix, débito e crédito. O dinheiro é o que tem que estar na gaveta no fim do dia. Relatórios, despesas e repasse ficam com a gestão.

A chave Pix da clínica é cadastrada pela gestão em **Estúdio do Site**. Sem ela, o botão de gerar QR avisa o que falta.

## Tecnologias

- **Interface:** React 19, TypeScript, Vite, three.js (corpo 3D) e lucide-react.
- **Servidor:** Node.js, Express 5 e módulos ES.
- **Persistência:** SQLite local (`node:sqlite`), com as tabelas criadas e atualizadas pelo próprio servidor.
- **Integrações:** Pix EMVCo com QR, WhatsApp, provedores de IA com chave própria, base DATASUS/SIGTAP, webhooks e API v1.

## Requisitos

- Node.js 22.13 ou superior (recomendado: a versão LTS).
- npm (vem junto com o Node).
- No Linux sem Docker, o pacote `libarchive-tools` (`sudo apt install libarchive-tools`), para importar a base do SUS. Na imagem Docker já vem.
- Para WhatsApp, IA e outras integrações, as contas e chaves de cada serviço, configuradas dentro do Pulso.

## Instalação e execução

Com o instalador (instala as dependências e gera a interface):

```bash
git clone https://github.com/matheusmongarde/pulse.git
cd pulse
./instalar.sh        # no Windows: powershell -ExecutionPolicy Bypass -File instalar.ps1
npm start
```

Ou na mão:

```bash
npm ci
npm run build
npm start
```

Abra <http://127.0.0.1:4320>. O site da clínica fica na raiz e o painel em `/admin`.

### Docker e Dokploy

O repositório tem um `Dockerfile`.

```bash
docker build -t pulso .
docker run -d --name pulso --restart unless-stopped -p 4320:4320 -v pulso-data:/app/data pulso
```

Abra <http://127.0.0.1:4320/admin>. Para parar e iniciar de novo: `docker stop pulso` e `docker start pulso`. Os dados continuam no volume `pulso-data`.

**No Dokploy:** crie um serviço do tipo **Application**, escolha **GitHub** como fonte e informe `https://github.com/matheusmongarde/pulse`. O Dokploy acha o `Dockerfile` sozinho. Coloque a porta do container `4320`, ligue um domínio com HTTPS pelo proxy da plataforma e adicione um volume persistente com destino **`/app/data`**.

- **`/app/data` é obrigatório:** é ali que ficam o banco, a chave de criptografia, a sessão do WhatsApp, fotos, exames e anexos. Sem o volume, tudo some a cada deploy.
- **Crie sua conta logo depois do deploy.** Em produção, a primeira conta pede o **código de instalação** que aparece no log do servidor ao iniciar (ou o valor de `PULSO_SETUP_TOKEN`).
- Faça backup de `/app/data` antes de atualizar. Para atualizar, faça o redeploy mantendo o mesmo volume.
- **Backup contínuo do banco (recomendado):** a imagem traz o [Litestream](https://litestream.io). Defina `LITESTREAM_REPLICA_URL` (ex.: `s3://bucket/pulso`; R2, Backblaze e MinIO aceitam `?endpoint=...`) e as credenciais `LITESTREAM_ACCESS_KEY_ID` / `LITESTREAM_SECRET_ACCESS_KEY`. Cada escrita vai para o bucket em ~1 s; se o volume sumir, o container restaura o banco sozinho ao subir. Sem a variável, nada muda. O Litestream copia só o `pulso.sqlite`: fotos, exames, mídia e a sessão do WhatsApp continuam precisando do backup de `/app/data`. Checklist completo em [`docs/DEPLOY-CLINICA.md`](docs/DEPLOY-CLINICA.md).

### Num servidor (VPS), use um domínio com HTTPS

Coloque um proxy com HTTPS na frente: o do Dokploy ou Coolify, Caddy (`seu-dominio { reverse_proxy 127.0.0.1:4320 }`) ou Nginx com Let's Encrypt. Se o proxy estiver em outra máquina, informe-o em `PULSO_TRUST_PROXY`. Com `NODE_ENV=production` o Pulso desliga a demonstração, fecha o CORS e passa a pedir o código de instalação.

| Variável | Para quê |
| --- | --- |
| `PORT` / `HOST` | Porta (padrão `4320`) e endereço (padrão `127.0.0.1`; no Docker, `0.0.0.0`). |
| `NODE_ENV=production` | Modo produção: sem demo, CORS fechado e código de instalação. |
| `PULSO_SETUP_TOKEN` | Código de instalação fixo (senão um aleatório sai no log). |
| `PULSO_PUBLIC_URL` | Endereço da clínica na internet (ex.: `https://pulso.suaclinica.com.br`). É ele que vai nos links de confirmação, triagem e Pix. **Obrigatória com `NODE_ENV=production`** (precisa ser `https://`; sem ela o servidor não sobe). Fora de produção, sem ela, o Pulso usa o endereço por onde a equipe entrou no painel. |
| `PULSO_TRUST_PROXY` | Proxy reverso confiável (ex.: `1`, `loopback`, `10.0.0.0/8`). |
| `PULSO_DEMO=1` ou `0` | Liga ou desliga a clínica de demonstração. |
| `PULSO_PUBLIC_RATE_READ` / `PULSO_PUBLIC_RATE_WRITE` | Limite por IP em `/api/public` a cada 10 min (padrão `600` leituras / `30` escritas). |
| `PULSO_V1_RATE_READ` / `PULSO_V1_RATE_WRITE` | Limite por IP em `/api/v1` por minuto (padrão `300` / `120`). |
| `LITESTREAM_REPLICA_URL` | Liga o backup contínuo do banco (só no Docker). Ex.: `s3://bucket/pulso?endpoint=https://<conta>.r2.cloudflarestorage.com`. |
| `LITESTREAM_ACCESS_KEY_ID` / `LITESTREAM_SECRET_ACCESS_KEY` | Credenciais do bucket. Use uma chave só deste bucket. |

O limite fica na memória do processo. Atrás de proxy, configure `PULSO_TRUST_PROXY` (senão todos os pedidos parecem vir do mesmo IP) e repita o limite no proxy.

### Desenvolvimento

Em um terminal, o servidor:

```bash
npm start
```

Em outro, o Vite:

```bash
npm run dev
```

## Primeiro acesso

Na primeira vez que abre o painel, o Pulso pede a conta de quem manda na clínica e depois guia o primeiro acesso, passo a passo:

1. **Clínica:** nome, especialidade, WhatsApp e endereço.
2. **Horário:** dias e horas de atendimento.
3. **Equipe:** se você também atende e quem mais atende.
4. **Serviços:** o que a clínica oferece e quanto custa.
5. **Pagamento:** chave Pix e se cobra sinal no agendamento.

Dá para pular e voltar depois. Recepção, enfermagem e profissionais entram com o acesso que a gestão der para cada um.

### Esqueceu a senha?

No computador ou servidor onde o Pulso roda, na pasta do projeto:

```bash
node scripts/usuario.mjs --email voce@clinica.com --senha 'SenhaNovaForte!2026'
```

No Docker: `docker exec -it pulso node scripts/usuario.mjs --email voce@clinica.com --senha '...'`.

### Apareceu um código do erro?

Procure o código no log do servidor. Ali estão a hora, a rota e a causa:

```bash
docker logs pulso 2>&1 | grep -A 12 a1b2c3d4
```

Sem Docker, o log sai no terminal onde o `npm start` está rodando. O registro não leva o corpo do pedido, o que foi digitado na busca nem o token dos links do paciente.

## Comandos disponíveis

| Comando | Uso |
| --- | --- |
| `npm run dev` | Inicia a interface Vite para desenvolvimento. |
| `npm run build` | Gera a interface de produção em `dist/`. |
| `npm run typecheck` | Verifica os tipos TypeScript sem emitir arquivos. |
| `npm start` | Inicia o servidor Express e serve a aplicação. |
| `npm test` | Roda a bateria de testes: Pix, agenda, fila, recepção e caixa, prontuário, SUS, IA e segurança. Os 4 testes da tabela do SUS são pulados se ela ainda não foi sincronizada no Radar SUS. No GitHub, roda a cada pull request (`.github/workflows/testes.yml`). |

## Estrutura do projeto

```text
server/                 API, SQLite, regras de negócio e integrações
server/fila.mjs         Fila do dia, recepção, caixa, exames e tarefas
server/pix.mjs          Pix EMVCo (payload, CRC16 e QR)
server/erros.mjs        Resposta de erro e registro no log
server/datasus.mjs      Base DATASUS/SIGTAP e diferenças do mês
server/whatsapp.mjs     WhatsApp e conversas
server/ai.mjs           IA das conversas e do consultório
src/                    Aplicação React e telas
public/anatomia/        Modelo 3D do corpo
scripts/                Testes e utilitários (usuário, dados de exemplo)
docs/                   Documentação e prints
data/                   Banco local, chaves e arquivos (nunca vai para o git)
```

## Dados e segurança

- O banco e os arquivos da clínica ficam em `data/`. Faça backup dessa pasta antes de atualizar ou migrar.
- **Não publique nem inclua `data/`, bancos SQLite, chaves, tokens ou sessões do WhatsApp em commits, pacotes ou prints.** Perder a chave local impede ler os segredos que já estavam cifrados.
- A recepção nunca recebe dado clínico: o servidor corta o prontuário antes de responder, não só a tela.
- Senhas com scrypt, sessão HttpOnly, proteção contra força bruta e CSRF, CORS fechado, webhooks que não alcançam a rede interna e chaves de API limitadas.
- A sessão do WhatsApp por QR (`data/whatsapp/sessions`) é gravada cifrada com a mesma chave. Em produção, passe a chave por `PULSO_SECRET_KEY` (64 caracteres hex) em vez de deixá-la no arquivo dentro de `data/`: assim quem copia a pasta não leva junto a chave que abre os segredos.
- O banco **não é criptografado inteiro** (só senhas, chaves e tokens são). Use disco criptografado no servidor (FileVault, BitLocker, LUKS ou o volume criptografado do seu provedor) e backup criptografado.

## LGPD, termos e privacidade

Dados de saúde são **dados sensíveis** pela LGPD. A clínica que instala o Pulso é a controladora deles. O que o Pulso já faz por ela:

- **Aviso de privacidade pronto** para o paciente, em [`/privacidade.html`](./POLITICA-DE-PRIVACIDADE.md), com link no agendamento, na triagem e no login. Troque os campos entre colchetes pelos dados da sua clínica.
- **[Termos de uso](./TERMOS-DE-USO.md)** do software, em `/termos-de-uso.html`.
- **Cópia dos dados (art. 18):** na ficha do paciente, a gestão clica em **Baixar dados** e recebe um arquivo com cadastro, consultas, prontuário, exames, pagamentos e conversas.
- **Saída do cadastro:** **Remover** na ficha. Quem já foi atendido é **arquivado** (some das listas e do CRM, e o prontuário fica guardado 20 anos, como manda a Lei 13.787/2018). Quem nunca foi atendido é apagado de verdade.
- **Consentimento sem caixa marcada:** na triagem o paciente marca sozinho que leu o aviso; sem isso, o servidor não grava nada.
- **Registro de acessos:** login, exportação, remoção e mudanças sensíveis ficam no registro de auditoria.
- **Cada um vê o seu:** recepção sem prontuário, TV só com primeiro nome e inicial, link de triagem secreto.

## Documentação relacionada

- [Visão do produto](./docs/VISAO-DO-PRODUTO.md)
- [Módulos e telas](./docs/MODULOS-E-TELAS.md)
- [Arquitetura e API](./docs/ARQUITETURA-E-API.md)
- [DATASUS e SUS](./docs/DATASUS-E-SUS.md)
- [Checklist de deploy por clínica](./docs/DEPLOY-CLINICA.md)
- [Guia de design](./DESIGN.md)
- [Termos de uso](./TERMOS-DE-USO.md)
- [Aviso de privacidade](./POLITICA-DE-PRIVACIDADE.md)

## Projeto

Pulso é desenvolvido por [Matheus Mongarde](https://github.com/matheusmongarde).

### Créditos

- Mascote feito com o [Open Bot Avatar](https://github.com/DominikScholz/open-bot-avatar) (MIT).
- Modelo 3D do corpo: *Écorché*, licença [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) (veja `public/anatomia`).
- Tabelas SIGTAP, CID-10 e municípios: dados públicos do DATASUS e do IBGE.

## Bugs e PRs

**Este projeto é de vocês.** O código está inteiro aqui, de graça. Baixe, modifique, adapte para o seu cliente, venda, monte sua empresa em cima dele e vá ganhar dinheiro. Sério, fique à vontade: foi para isso que ele foi aberto.

**Não aceitamos Pull Requests.** 🙏 Não é falta de humildade: PR foge do escopo do projeto e atrapalha o desenvolvimento local. Quer algo diferente? Faça um fork e deixe do seu jeito. Os Pull Requests estão desligados neste repositório.

**Achou um bug ou um problema?** Abra uma [issue](../../issues) contando o que aconteceu e como reproduzir. A gente vai ter o maior prazer do mundo em corrigir. 💙

**Não colocamos empresas comerciais nos nossos projetos.** Todas as funções são grátis, 0800, para todo mundo. Integração, patrocínio ou serviço pago de terceiro não entra, nem por PR nem por issue.

**Bots abrindo PR e issue automática:** economizem seus tokens. Vão ser fechados sem leitura. 😄
