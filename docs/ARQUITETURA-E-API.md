# Arquitetura Técnica, Bancos e API

## Stack & Princípios

- **Runtime:** Node.js `>= 22.13.0` (ESM nativo, `node:sqlite` embutido — zero dependência de compilação nativa C++).
- **Backend:** Express `5.1.0`, CORS, geração de QR Code (`qrcode`), Pix EMVCo/CRC16 puro em JS (`server/pix.mjs`), calendário ICS RFC 5545 (`server/ics.mjs`) e assinaturas HMAC para webhooks (`server/webhooks.mjs`).
- **Frontend:** React `19.1`, TypeScript `5.8`, Vite `6.3`, `lucide-react`, fontes empacotadas localmente (`@fontsource-variable/plus-jakarta-sans` e `@fontsource/ibm-plex-mono`) e **bundle splitting** via `React.lazy` + `Suspense` em `src/App.tsx`.
- **Persistência:** dois bancos SQLite locais em `data/`:
  - `data/pulso.sqlite` — dados operacionais multi-clínica (clínicas, usuários, sessões, profissionais, serviços, agendamentos, bloqueios, pacientes, prontuários SOAP, propostas, ações de recuperação, transações financeiras, chaves API e webhooks).
  - `data/sus.sqlite` — base oficial DATASUS/SIA-SUS (competências históricas, procedimentos SIGTAP, CID-10, regras de CBO/CID, compatibilidades e municípios IBGE).

---

## Estrutura de Pastas

```text
pulso/
├── data/                    # Bancos SQLite (pulso.sqlite, sus.sqlite) e cache DATASUS
├── docs/                    # Documentação completa e prints reais do produto
├── public/                  # Ativos públicos (imagens clínicas, favicon)
├── scripts/
│   ├── run-tests.mjs        # Suíte principal (E2E e unitários)
│   └── regressoes.test.mjs  # Testes de regressão (banco próprio, sem a tabela do SUS)
├── server/
│   ├── index.mjs            # Entrada Express 5, middlewares, montagem de rotas e SPA fallback
│   ├── db.mjs               # Schema SQLite multi-clínica e helpers de query
│   ├── seed.mjs             # Seed realista com 2 clínicas demo prontas
│   ├── erros.mjs            # Resposta de erro e registro no log (todo erro 500 passa por aqui)
│   ├── auth.mjs             # Autenticação com cookie HttpOnly e proteção de rotas
│   ├── pix.mjs              # Gerador de payload BR Code EMVCo + CRC16-CCITT + QR Code
│   ├── ics.mjs              # Gerador de arquivos .ics padrão RFC 5545
│   ├── datasus.mjs          # Coletor FTP DATASUS, slice 7z seguro, parser DBF, Diff e Anti-Glosa
│   ├── webhooks.mjs         # Disparo de eventos com assinatura HMAC-SHA256 e logs
│   ├── routes-public.mjs    # API pública (Landing, slots, booking, portal paciente, TV)
│   ├── routes-admin.mjs     # API Admin (Overview, Agenda, CRM, Ficha 360, Prontuário, Propostas)
│   ├── routes-growth.mjs    # API Growth (Radar, Financeiro, Estúdio, Agência, API v1, Webhooks)
│   └── routes-sus.mjs       # API SUS (Status, Sync FTP, Diff, Busca, Validador, Simulador, IBGE)
└── src/
    ├── App.tsx              # Roteamento SPA com React.lazy + Suspense
    ├── lib/                 # Cliente API tipado (api.ts) e roteador leve (router.ts)
    ├── components/          # AdminShell, AuthGate, BookingDrawer, PatientDrawer360, OnboardingModal, PulsoLogo
    ├── pages/               # Landing, Confirm, Triage, Proposal, TvPanel e 9 páginas Admin
    └── styles/              # tokens.css, clinical.css, admin.css, crm-radar-tv.css, modules-polish.css
```

---

## Mapa de Rotas da API

### Erros
Toda resposta de erro traz `error` (texto para a pessoa) e, em geral, `code`. Em falha interna (500) vem também `errorId`, o mesmo código gravado no log do servidor junto com a rota e a causa.

### Saúde
- `GET /api/health` — status do servidor e dos bancos.

### API Pública (`server/routes-public.mjs`, montada em `/api/public`)
- `GET /clinics` · `GET /clinic` · `GET /clinic/:slug` — dados públicos da clínica.
- `GET /clinic/:slug/slots` — cálculo de horários disponíveis (respeitando expediente, agendamentos e bloqueios).
- `POST /clinic/:slug/book` — criação de agendamento com prevenção de double-booking (`409`) e geração de sinal Pix. `depositDueAt` traz até quando pagar.
  - **Reserva sem sinal expira.** O prazo é de 24 h e termina no máximo 2 h antes da consulta (com menos de 1 h para pagar, não expira). Vencido, o servidor cancela a consulta (`depositStatus: "expired"`), cancela a cobrança, libera o horário e dispara `appointment.cancelled` com `reason`. A checagem roda ao ligar e a cada minuto.
  - Só vale para reserva feita pelo site com Pix gerado. Não expira quem avisou que pagou, confirmou presença, já teve baixa ou foi alterado pela equipe ou pela API.
  - Pix que aparece depois do prazo (aviso do paciente ou baixa da recepção) devolve a reserva se o horário ainda estiver livre; senão, `409 RESERVATION_EXPIRED`.
- `GET/POST /confirm/:token` — visualização e confirmação/reagendamento 1-clique.
- `GET/POST /triage/:token` — formulário de pré-triagem digital. O envio exige `consentLgpd: true`; sem isso, `400 CONSENT_REQUIRED` e nada é gravado.
- `GET/POST /proposal/:token` — proposta de tratamento online com aceite e Pix.
- `GET /appointment/:token/ics` — download de convite de agenda `.ics`.
- `GET /tv/:slug` — estado ao vivo da fila e chamada atual para o Modo TV.

### API Admin (`server/routes-admin.mjs`, montada em `/api/admin`)
- `GET /context` · `GET /overview` — contexto da clínica ativa e métricas do Raio-X do Dia.
- `GET/POST /appointments` · `GET/PATCH/DELETE /appointments/:id` — gestão completa da agenda e bloqueios. O `DELETE` apaga bloqueio; consulta é só cancelada, nunca apagada.
- `POST /appointments/:id/{status, checkin, call-tv, confirm-deposit}` — transições da Sala de Espera, chamada na TV e baixa de Pix.
- `GET/POST /patients` · `GET/PATCH/DELETE /patients/:id` · `POST /patients/:id/stage` — CRM Kanban e Ficha 360°.
- `POST /patients/:id/notes` — evoluções SOAP do prontuário. Não se editam nem se apagam (405 `NOTE_IMMUTABLE`): a correção é um adendo, com `amendsNoteId`.
- `GET /proposals` · `POST /patients/:id/proposals` · `PATCH /proposals/:id` — propostas comerciais.

### API Growth, Estúdio, Agência & API v1 (`server/routes-growth.mjs`)
- **Radar:** `GET /recovery`, `POST /recovery/actions`, `PATCH /recovery/actions/:id`.
- **Financeiro:** `GET /finance/summary`, `GET/POST /finance/transactions`, `POST /finance/pix-charge`, `POST /finance/transactions/:id/pay`, `PATCH/DELETE /finance/transactions/:id`.
- **Estúdio do Site:** `GET /studio`, `PUT/PATCH /studio/clinic`, `PUT /studio/{hours, testimonials, faqs}`, CRUD em `/studio/services` e `/studio/professionals`.
- **Modo Agência:** `GET/POST /agency/clinics`, `POST /agency/clinics/clone`, `DELETE /agency/clinics/:id` (409 `CLINIC_HAS_RECORDS` se houver prontuário de paciente).
- **Chaves API & Webhooks:** CRUD em `/api-keys` e `/webhooks`, `POST /webhooks/:id/test`, `GET /webhooks/logs`, `GET /webhooks/:id/logs`.
- **API Externa v1 (`/api/v1/*`, autenticada por chave `pls_...`):** `GET /clinic`, `GET/POST /patients`, `GET/POST /appointments`, `POST /appointments/:id/confirm`, `GET /recovery`, `GET /finance/summary`, `POST /pix/charge`.
  - `GET /slots?date=AAAA-MM-DD&days=1..14&serviceId=&professionalId=&durationMin=`: horários livres, com o mesmo cálculo da página de agendamento (expediente, almoço e conflitos).
  - `POST /appointments/:id/reschedule` `{ startsAt, professionalId? }`: remarca. Devolve `409 SLOT_CONFLICT` se o horário estiver ocupado. Dispara `appointment.rescheduled`.
  - `POST /appointments/:id/cancel` `{ reason? }`: cancela. Dispara `appointment.cancelled`.
  - Remarcar e cancelar só valem para consulta `scheduled` ou `confirmed`; nos outros status a resposta é `409 INVALID_STATUS`. Os dois pedem escopo `write` e registram a chave usada nas observações da consulta.
  - `GET /appointments?updatedSince=ISO-8601`: conciliação. Devolve o que mudou desde o horário informado, em ordem de alteração e até 500 por vez, com `updatedAt` para paginar. Serve para quem perdeu um webhook.
- **Eventos do webhook:** `events` aceita o nome do evento, `*` (todos) ou o começo com `.*` (`appointment.*` = tudo de consulta).
- **Lembrete de consulta:** quem envia é o whaticketv2, a partir dos eventos `appointment.*`. O Pulso não manda lembrete próprio, para o paciente não receber dois. Trocar o telefone na ficha dispara `appointment.updated` para cada consulta futura do paciente.
- **Entrega de webhook:** qualquer resposta fora de 2xx, ou nenhuma em 5 s, é refeita depois de 1 min, 5 min, 30 min, 2 h e 12 h, com o endereço e o segredo atuais. O evento e o `id` são os mesmos em todas as tentativas; `X-Pulso-Timestamp` e a assinatura são novos. O bloco `data.appointment` traz a consulta **como está na hora do envio**: um `appointment.created` atrasado de consulta já cancelada chega com `status: "cancelled"`. O resto de `data` conta o que aconteceu na hora do evento. Quem recebe deve ignorar `id` repetido e confiar em `data.appointment`. `attempts` e `nextAttemptAt` aparecem em `GET /webhooks/logs`. Desligar o webhook descarta o que estava na fila; o botão Testar não repete.

### API SUS / DATASUS (`server/routes-sus.mjs`, montada em `/api/sus`)
- `GET /status` · `GET /packages` · `POST /sync`
- `GET /diff` · `GET /search` · `GET /procedures/:codigo`
- `POST /validate` · `POST /simulate` · `GET /municipios`

---

## Comandos Úteis & Testes

| Comando | O que faz |
| --- | --- |
| `npm run typecheck` | Valida tipos TypeScript (`tsc --noEmit`) |
| `npm run build` | Gera bundle de produção com splitting em `dist/` |
| `npm start` | Inicia servidor Express 5 na porta `4320` (configurável via `PORT`) |
| `npm test` | Executa `scripts/run-tests.mjs` e `scripts/regressoes.test.mjs` (no GitHub, a cada pull request) |
| `docker build -t pulso .` | Empacota a aplicação para VPS / Dokploy |

