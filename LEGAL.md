# LEGAL.md — RunLattice

> Auditoria técnica/documental preliminar. Não é parecer jurídico nem certificação de conformidade.
> Estado: Fase 0 em curso. Última atualização: 2026-12-05.
> Branch: `legal/audit-2026-12-05`. Base auditada: `main` (snapshot identificado por tree SHA `cc3a483f748b6446386cdb64797adf21aa308893`).

## 1. Identificação e stack confirmada
- Framework: Next.js 16 + React 19 + TypeScript.
- Dados: PostgreSQL via Prisma 6; Redis/BullMQ para filas e execução de workers.
- Autenticação: Better Auth; sessões, contas OAuth e 2FA aparecem no schema.
- Pagamentos: Stripe Billing (dependência e rotas; modo live controlado por configuração).
- Email: Resend (transacional; variável de ambiente documentada).
- Alojamento: documentação e configuração apontam para Railway; confirmar serviços/regiões atuais nos painéis.
- Integrações: Google OAuth/Sheets/Gmail e Slack; fornecedor IA opcional (OpenAI/Anthropic/Google), com BYOK.
- Analytics opcional: Plausible, carregado pelo componente após consentimento explícito.

## 2. Mapa de dados — inventário inicial do schema
| Categoria/campos | Origem/finalidade | Localização | Retenção |
|---|---|---|---|
| Utilizador: id, nome, email, emailVerified, 2FA, imagem, timestamps | Registo/conta | PostgreSQL | Não confirmada |
| Sessão: token, expiração, IP, user-agent, userId, organização ativa | Login/segurança | PostgreSQL | Expiração definida; limpeza efetiva por confirmar |
| Account: providerId, accountId, access/refresh/id tokens, scope, password | Login OAuth/credenciais | PostgreSQL | Não confirmada |
| TwoFactor: secret, backupCodes, tentativas, bloqueio | MFA/segurança | PostgreSQL | Até eliminação/rotação por confirmar |
| Verification: identifier, value, expiresAt | Verificação/autenticação | PostgreSQL | Expiração no modelo; purga por confirmar |
| Organization, Member, Invitation: nome, slug, logo, metadata, emails, roles, status, datas | Workspaces/convites | PostgreSQL | Não confirmada |
| Workflow: nome, descrição, definição JSON, trigger, webhook secret cifrado, owner/workspace | Automação | PostgreSQL | Não confirmada |
| WorkflowRun/Step/Outbox: input/output, erros, estados, timestamps, tentativas | Execução/diagnóstico | PostgreSQL; filas Redis | Não confirmada |
| Integrações: provider, nome, credenciais cifradas, OAuth states/verifier | Integrações | PostgreSQL | Não confirmada |
| Billing: customer/subscription IDs, plano, estado, eventos Stripe | Subscrição | PostgreSQL + Stripe | Obrigações fiscais/contratuais por confirmar |
| AI usage/provider credentials: prompts/contexto, consumo, modelo, credenciais BYOK | Planeamento IA opcional | PostgreSQL + fornecedor escolhido | Por confirmar |
| RateLimit e logs operacionais | Segurança/abuso | PostgreSQL, Railway/infra | Por confirmar |

Este inventário deriva do schema e dos ficheiros versionados; falta confirmar payloads reais, logs do alojamento e dados nos painéis.

## 3. Terceiros identificados no código/configuração
| Serviço | Função/dados possíveis | Evidência | Região/contrato |
|---|---|---|---|
| Railway | App, worker, Redis e metadados operacionais | docs/DEPLOYMENT.md, .env.example | Região atual e DPA por confirmar |
| Supabase | PostgreSQL (referido em documentação de infra) | docs/PRIVACY-POLICY-DRAFT.md | Projeto/região/contrato por confirmar |
| Resend | Email transacional, endereço e conteúdo necessário | src/lib/email.ts, .env.example | Região/DPA por confirmar |
| Stripe | Cliente, subscrição e eventos de faturação | src/lib/stripe.ts, rotas billing | Região/DPA por confirmar |
| Plausible | Analytics opcional após consentimento | src/components/cookie-consent.tsx | Região/contrato por confirmar |
| Google | OAuth e APIs ligadas pelo utilizador | src/lib/google-oauth.ts, integrations | Acesso e retenção conforme conta/contrato |
| Slack | OAuth e envio de mensagens | src/lib/slack-oauth.ts, integrations | Acesso e retenção conforme conta/contrato |
| OpenAI / Anthropic / Google AI | Prompt e contexto de workflow, apenas se ativado | src/lib/ai-provider.ts, .env.example | Configuração, região e treino por confirmar |

Não foi provado que todos os serviços estão ativos em produção.

## 4. Promessas e textos legais encontrados
- Política de privacidade: `docs/PRIVACY-POLICY-DRAFT.md`, expressamente marcada como rascunho.
- Termos: `docs/TERMS-OF-SERVICE-DRAFT.md`, expressamente marcados como rascunho.
- DPA: `docs/DATA-PROCESSING-AGREEMENT-DRAFT.md`, rascunho.
- Cookies: `src/components/cookie-consent.tsx` oferece “Reject optional” e “Allow analytics”; analytics Plausible só é injetado após aceitação. A reabertura das preferências é um botão flutuante, mas ligação no rodapé ainda não comprovada.
- Layout define idioma HTML `en`; não há prova nesta leitura de ligações legais em rodapé/registo/checkout.
- Política menciona regiões e serviços que carecem de confirmação no painel.

## 5. Países e tipo de cliente
Pendente de resposta do responsável: países onde há utilizadores e se são particulares, empresas ou ambos. Até resposta, análise provisória assume UE/EEE e Portugal como mercado inicial, sem afirmar que seja a distribuição real.

## 6. Limitações desta fase
Não tenho acesso aos painéis Railway, Supabase, Stripe, Resend, Plausible, Google Cloud ou Slack; contratos/DPA, logs de produção, configuração de DNS, checkout real e estado atual dos serviços não foram verificados. Não foram instaladas dependências nem executados testes/deploys.

## 7. Pontos de auditoria
Os 18 pontos serão preenchidos pela ordem pedida, com veredicto, evidência, correção permitida e teste. Nenhuma cláusula legal será considerada publicada ou validada sem aprovação do responsável e revisão jurídica.
