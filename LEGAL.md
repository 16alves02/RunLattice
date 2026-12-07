# LEGAL.md — RunLattice

> Auditoria técnica/documental preliminar. Não é parecer jurídico nem certificação de conformidade.
> Estado: Fase 0 em curso. Última atualização: 2026-12-05.
> Branch: `legal/audit-2026-12-05`. Base auditada: `main` (snapshot identificado por tree SHA `cc3a483f748b6446386cdb64797adf21aa308893`).


## Enquadramento territorial confirmado pelo titular — 2026-12-05
- **Mercados de referência:** Portugal e União Europeia (UE), conforme confirmação expressa do titular nesta conversa.
- Esta confirmação define o âmbito geográfico inicial da auditoria; não confirma que o serviço esteja legalmente estabelecido, efetivamente comercializado ou acessível apenas nesses territórios.
- **Lei aplicável, entidade responsável, público B2C/B2B, idade mínima e países de alojamento/transferência:** por confirmar em separado.
- A análise deve considerar, conforme o produto e o papel efetivo de cada parte, RGPD, legislação portuguesa complementar, regras europeias de consumo e comércio eletrónico, e regras aplicáveis a comunicações eletrónicas/cookies. Não assumir que todas as normas se aplicam a todos os projetos da mesma forma.
- Até confirmação do público e do modelo comercial, os veredictos relativos a DPA, termos de consumo, faturação e cancelamento mantêm-se condicionais.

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

## 8. Fase 0 — verificação aprofundada do código (2026-12-05)

### Schema e fluxos confirmados
- prisma/schema.prisma contém User (nome, email, verificação, imagem, datas), Session (token, expiração, IP, user-agent, userId, organização ativa), Account (identificadores de provider, access/refresh/id tokens, scope e campo password), TwoFactor (secret, backupCodes, falhas e bloqueio) e Verification (identifier, value, expiração).
- Workspaces: Organization (nome, slug, logo, metadata), Member (papel e relações) e Invitation (email, papel, estado, expiração).
- Workflow.definition, descrições, triggers e webhookSecretCiphertext. WorkflowRun.input/output/error e WorkflowRunStep.result/error podem conter dados pessoais ou segredos inseridos pelo cliente; o schema não classifica esses payloads nem estabelece prazos próprios.
- Integrações: IntegrationConnection.credentialsCiphertext, AIProviderCredential.secretCiphertext, estados OAuth Google/Slack e GoogleOAuthState.codeVerifierCiphertext.
- AiUsageEvent guarda provider/model/status/billing/tokens; a chamada externa de IA pode receber prompts e contexto do workflow. O conteúdo efetivo e a política de retenção do provider têm de ser confirmados no fluxo/configuração.
- Faturação: IDs Stripe de customer/subscription/price, plano, estado, período, cancelamento e eventos Stripe. Não há evidência no schema de armazenamento de números completos de cartão.
- src/components/cookie-consent.tsx usa localStorage com escolha binária accepted/rejected e só injeta Plausible após accepted. Os botões usam btn-quiet e btn-primary; igualdade visual carece de teste renderizado. Não há prova de categorias granulares ou registo de versão/data da escolha.
- src/app/layout.tsx define lang="en". A landing page tem apenas copyright/early access no rodapé; não foram encontrados links legais no JSX dessa página.
- src/app/billing/page.tsx apresenta preços mensais/anuais, 14 dias de trial e limites descritos como valores iniciais a calibrar. O texto chama-lhes propostas comerciais e o checkout só aparece quando variáveis Stripe estão configuradas. Checkout real, confirmação por email e cancelamento devem ser verificados em ambiente de teste.

### Terceiros e fluxos confirmados no código
- Resend: src/lib/email.ts envia endereço, assunto e texto para api.resend.com quando RESEND_API_KEY e EMAIL_FROM estão definidos.
- Stripe: src/lib/stripe.ts usa API Stripe; live mode exige STRIPE_LIVE_MODE_ENABLED=true além de chave live.
- Plausible: script externo plausible.io, condicionado a aceitação no componente.
- Google/Slack: integrações OAuth e APIs em src/lib/google-oauth.ts, google-sheets.ts, gmail-message.ts, slack-oauth.ts e slack-message.ts.
- Provedores de IA: OpenAI/Anthropic/Google AI podem receber prompts/contexto se o recurso for ativado. A ativação e região de cada provider não foram verificadas.
- PostgreSQL/Redis e alojamento: código/schema confirmam dependência de PostgreSQL e BullMQ/Redis; não comprovam região, DPA ou backups em produção. A política draft refere Supabase e Railway Redis em região US; reconciliar com painéis e infraestrutura efetivamente ligada.

### Pendências concretas da Fase 0
1. Confirmar no Railway/Supabase infraestrutura ativa, regiões de Postgres/Redis, backups, logs, retenção e contratos.
2. Inspecionar fluxos completos de signup, password reset, OAuth, AI, integrações, Stripe checkout/portal/webhooks e exportação/eliminação de conta.
3. Confirmar se política, termos e DPA estão acessíveis a partir do site e do registo/checkout.
4. Fixar retenções por tabela, filas, logs, emails, dados de IA, integrações e backups.
5. Confirmar países e natureza B2B/B2C antes de fechar termos, IVA, cancelamento, informação pré-contratual e regras de marketing.

**Estado da Fase 0:** inventário de schema e principais fornecedores substancialmente aprofundado; configuração de produção, retenções e contratos continuam não comprovados. Não atribuir ainda pontuação nem veredicto aos 18 pontos.


## Ponto 1/18 — Política de privacidade vs. tratamento real

**Veredicto: ❓ NÃO COMPROVADO**

**Evidência**
- docs/PRIVACY-POLICY-DRAFT.md declara expressamente “Draft only” e pede confirmação de campos, logs e retenção antes da publicação.
- O schema Prisma confirma sessões com IP/user-agent, contas OAuth com tokens, 2FA, convites, workflows, inputs/outputs/erros, credenciais de integrações cifradas, credenciais BYOK, eventos de utilização de IA e identificadores/eventos Stripe.
- src/lib/email.ts envia endereço, assunto e texto para Resend; src/lib/stripe.ts integra Stripe; os módulos Google/Slack e o provider IA representam destinatários adicionais condicionais.
- A própria política declara retenção por definir e transferências/regiões por confirmar. A landing page não apresenta links legais no rodapé observado e não foi demonstrado o acesso à política no registo/checkout.
- O texto descreve alguns fornecedores e categorias de dados, mas ainda não existe prova de correspondência integral com o ambiente de produção, logs, filas, backups, prompts/contexto de IA e retenção de cada sistema.

**Risco prático**
Um utilizador ou cliente pode não receber informação completa sobre dados enviados a fornecedores, retenção e transferências. Uma política correta apenas em rascunho não satisfaz a necessidade operacional de informar antes da recolha.

**Ação nesta fase**
Não publicar nem reescrever a política final. Primeiro confirmar infraestrutura, fornecedores ativos, fluxos, retenção e países. Depois reconciliar o texto e disponibilizá-lo nos pontos de recolha/contratação.


### Revisão complementar do ponto 1 — Portugal/UE e informação ainda não validada
- Âmbito territorial confirmado pelo titular: Portugal e UE. A política mantém campos em aberto para entidade responsável, morada, email de privacidade, períodos de conservação e transferências.
- O rascunho identifica Supabase (região EU West/Ireland), Railway (Redis em região dos EUA), Resend, Stripe e fornecedores IA opcionais. Estes dados são afirmações do rascunho e ainda carecem de confirmação nos painéis/contratos atuais.
- O rascunho descreve uso profissional/empresarial, mas o modelo B2B/B2C e a eventual disponibilização a consumidores não foram confirmados pelo titular.
- O texto está marcado “Draft only”; não foi demonstrado que esteja publicado nem ligado ao registo, à landing page e ao checkout. Manter ❓ até validar publicação e correspondência com produção.

### Referências de enquadramento — Portugal/UE (para revisão jurídica)
- RGPD: informação ao titular (artigos 12–14), bases de licitude (artigo 6), subcontratantes (artigo 28), transferências internacionais (capítulo V) e DPIA (artigo 35).
- Cookies/armazenamento no terminal: Diretiva 2002/58/CE, artigo 5.º, n.º 3, e Lei portuguesa n.º 41/2004, artigo 5.º; confirmar redação nacional consolidada e aplicação concreta.
- Se existir contratação B2C à distância: Diretiva 2011/83/UE e transposição portuguesa, incluindo informação pré-contratual, confirmação em suporte duradouro e botão inequívoco de obrigação de pagamento.
- Nota: não exigir consentimento como base universal para todos os tratamentos; documentar a base correta por finalidade. A CNPD esclarece que a execução do contrato pode ser a base adequada para o tratamento necessário ao serviço.

## Ponto 2/18 — Termos, âmbito do serviço e responsabilidade

**Veredicto: ❓ NÃO COMPROVADO**

**Evidência**
- docs/TERMS-OF-SERVICE-DRAFT.md declara “Draft only. Not approved for publication or customer acceptance”.
- A entidade contratante, morada, número de registo/NIF, contacto, lei aplicável e foro estão em placeholders.
- A secção 12 não fixa exclusões/limites de responsabilidade; remete expressamente para revisão em função da entidade, tipo de cliente e direito português/UE.
- A secção 7 descreve renovação automática, períodos mensal/anual, VAT, cancelamento e reembolsos, mas ordena não publicar até a configuração real estar pronta.
- O texto distingue B2B/consumidor apenas como decisão pendente. A landing page observada não apresenta link para os termos.

**Risco prático**
Sem termos aprovados e acessíveis, não há prova das condições aceites pelo cliente, do âmbito real do serviço, dos limites de utilização, da suspensão, da exportação/cessação nem das condições de pagamento e cancelamento. Uma cláusula de responsabilidade excessiva ou incompatível com direitos imperativos pode não produzir o efeito pretendido.

**Ação nesta fase**
Manter o documento como rascunho. Confirmar entidade, mercados e B2B/B2C; fechar serviço realmente disponível, planos, renovação, cancelamento, reembolsos, suporte e tratamento de dados; submeter as cláusulas de responsabilidade e lei aplicável a revisão jurídica.


## Ponto 3/18 — Aceitação expressa, prova e versão dos termos

**Veredicto: ❌ FALHA**

**Evidência**
- src/app/sign-up/page.tsx apresenta apenas nome, email e password; não contém checkbox nem ligação para Termos/Política antes de criar conta.
- O submit chama authClient.signUp.email() e cria workspace sem enviar versão dos termos, timestamp de aceitação ou identificador da política.
- prisma/schema.prisma não contém modelo/campo de aceitação de termos, versão, data/hora ou prova de consentimento.
- Better Auth autentica a conta, mas a configuração em src/lib/auth.ts não acrescenta enforcement de aceitação contratual.

**Risco prático**
Não há prova técnica de que o utilizador recebeu e aceitou uma versão específica dos termos antes da criação da conta. Em caso de disputa, não existe no modelo analisado um registo fiável de versão e momento de aceitação.

**Ação necessária**
Adicionar checkbox desmarcada por defeito, links para versões publicadas e bloqueio no servidor/API de registo, com registo imutável de userId, versão/document hash, timestamp e origem. Não implementar ainda: alterar o fluxo de registo exige aprovação explícita do responsável.


## Ponto 4/18 — Escolha de cookies/analytics, rejeição equivalente e revisão

**Veredicto: ❌ FALHA PARCIAL**

**Evidência**
- src/components/cookie-consent.tsx não injeta Plausible antes de a escolha ser accepted; a escolha é guardada em localStorage e pode ser revista através do botão “Privacy settings”.
- A rejeição usa className="btn btn-quiet" e a aceitação usa className="btn btn-primary".
- src/app/globals.css define btn-primary com fundo preenchido e cor de destaque, enquanto btn-quiet tem background transparente. A rejeição tem, portanto, menor destaque visual do que a aceitação.
- A escolha persiste localmente como accepted/rejected; não existe registo de versão/data no servidor. A revisão é possível, mas não há categorias granulares.

**Risco prático**
A apresentação pode induzir mais pessoas a aceitar analytics do que escolher rejeitar. A preferência é revisível, mas a interface não oferece escolhas com destaque equivalente.

**Ação necessária**
Dar aos botões “Rejeitar opcionais” e “Aceitar analytics” dimensões, contraste e hierarquia equivalentes; manter ambos igualmente acessíveis em mobile. Confirmar no teste de rede que a rejeição impede o carregamento de Plausible. Alteração visual/consentimento fica pendente de aprovação antes de modificar o fluxo.


## Ponto 5/18 — Ausência de trackers antes de consentimento

**Veredicto: ❓ NÃO COMPROVADO (implementação de código parcialmente favorável)**

**Evidência**
- src/components/cookie-consent.tsx só cria o script Plausible quando consent === "accepted"; a escolha rejected não o injeta.
- src/app/layout.tsx inclui CookieConsent, e a landing page observada não contém outros scripts de analytics no JSX.
- O código não prova o tráfego efetivo do browser, tags adicionadas por configuração de produção, cookies de infraestrutura ou pedidos disparados por terceiros.
- Não foi executada captura de rede antes da escolha, após rejeitar e após aceitar; também não foi inspecionado o armazenamento/cookies reais do browser.

**Risco prático**
Um script ou pedido externo não identificado pode transmitir identificadores/IP antes da escolha. O código de consentimento, isoladamente, não demonstra o comportamento do deployment.

**Ação necessária**
Teste manual com perfil limpo: Network + Application/Storage antes da escolha, após rejeitar e após aceitar; exportar HAR sem credenciais e verificar scripts, cookies, localStorage e requests. Não marcar como conforme até esse teste.


## Ponto 6/18 — DPA para clientes empresariais

**Veredicto: ❓ NÃO COMPROVADO (documento-modelo existe, execução não provada)**

**Evidência**
- docs/DATA-PROCESSING-AGREEMENT-DRAFT.md declara que não é um acordo assinado nem juridicamente aprovado.
- Identidade e morada do processador, contactos, autorização de subprocessadores, regiões, retenções e medidas técnicas estão por completar.
- O próprio rascunho exige que o DPA esteja disponível antes de tratar dados pessoais em nome do cliente.
- Os planos Teams/Business e o modelo Organization/Member indicam utilização por equipas, mas o responsável ainda não confirmou se aceita clientes empresariais.

**Risco prático**
Um cliente empresarial pode introduzir dados pessoais de trabalhadores, clientes ou fornecedores sem acordo de tratamento completo e executável, deixando indefinidas instruções, subprocessadores, transferências, incidentes, auditorias e eliminação.

**Ação necessária**
Confirmar B2B/B2C. Se B2B, finalizar, aprovar e disponibilizar o DPA antes de ativar processamento para clientes; completar anexos com regiões e subprocessadores reais.


## Ponto 7/18 — Lista pública de subprocessadores

**Veredicto: ❌ FALHA**

**Evidência**
- A árvore completa de main não contém página pública ou ficheiro destinado a publicação como lista de subprocessadores.
- docs/DATA-PROCESSING-AGREEMENT-DRAFT.md contém uma tabela interna no Anexo B, mas está incompleta, assinalada para verificação e não é uma lista pública.
- Fornecedores identificados no código incluem Railway/infra PostgreSQL e Redis, Resend, Stripe, Plausible, Google, Slack e providers de IA quando ativados. Entidades legais, serviços exatos, regiões e subprocessadores próprios ainda não estão confirmados.

**Risco prático**
Clientes não conseguem saber, num local único e atualizado, que fornecedores podem receber dados, para que finalidade e em que regiões. O anexo contratual incompleto não resolve a transparência pública.

**Ação necessária**
Criar lista pública versionada apenas depois de confirmar fornecedores ativos, entidades legais, serviços, finalidades, regiões e links para DPAs/subprocessadores de cada fornecedor.


## Ponto 8/18 — Exportação, eliminação e dados retidos legalmente

**Veredicto: ❌ FALHA**

**Evidência**
- O schema Prisma contém dados de conta, sessões, OAuth, 2FA, workspaces, workflows, execuções, credenciais, IA e faturação.
- A árvore de src/app e src/app/api não apresenta fluxo de exportação de conta nem endpoint/interface de eliminação de conta identificado.
- src/components/security-sessions.tsx permite revogar sessões; isso não elimina a conta nem os dados associados.
- Não foi identificado processo de eliminação de filas Redis, logs, backups, credenciais externas ou dados em Stripe/Resend/Google/Slack.
- O DPA draft deixa exportação/eliminação e períodos de retenção por definir.

**Risco prático**
Um titular pode não conseguir obter uma cópia completa ou pedir eliminação de forma autónoma. Mesmo que uma conta seja apagada manualmente na base de dados, dados em filas, logs, backups e fornecedores externos podem permanecer.

**Ação necessária**
Definir fluxo autenticado de exportação e eliminação, inventário de sistemas/fornecedores, retenções legais e prazos de backups. A eliminação deve tratar credenciais/revogações em fornecedores e documentar dados que têm de ser conservados. Não implementar eliminação de dados nesta fase sem aprovação explícita.


## Ponto 9/18 — Chamadas IA, dados enviados e utilização para treino

**Veredicto: ❓ NÃO COMPROVADO (controlos técnicos parciais)**

**Evidência**
- .env.example define AI_ASSISTANT_ENABLED=false por defeito; a rota workflow-plan recusa pedidos se a variável não estiver explicitamente ativa.
- src/app/api/ai/workflow-plan/route.ts envia o prompt escrito pelo utilizador e contexto de integrações para generateAICompletion. Não envia automaticamente o histórico completo do workflow, mas o utilizador pode inserir dados pessoais no prompt.
- src/lib/ai-provider.ts envia systemPrompt/userPrompt para endpoints OpenAI, Anthropic ou Google Gemini.
- BYOK permite ao administrador do workspace escolher provider/model e guardar chave cifrada; o código não define as opções de retenção/treino do fornecedor nem obtém prova de configuração de privacidade da conta do cliente.
- O uso regista provider, model, estado e contagem de tokens; não foi encontrado armazenamento do texto do prompt em AiUsageEvent.
- Os termos draft avisam para não enviar segredos, dados sensíveis ou informação confidencial; não foi demonstrado aviso equivalente no momento de introduzir o prompt.

**Risco prático**
Os prompts podem conter dados pessoais ou confidenciais e são enviados a terceiros. A chave BYOK não garante, por si, que o fornecedor não use dados para treino, retenção ou revisão humana; isso depende dos termos e configurações da conta do fornecedor.

**Ação necessária**
Manter IA desativada por defeito até confirmar contratos, settings de data use/training, retenção e transferências para cada provider; apresentar aviso antes do envio e documentar o que é enviado. Não ativar providers nem alterar configurações sem aprovação explícita.


## Ponto 10/18 — Certificações, badges e claims de conformidade

**Veredicto: ⚪ N/A (sem certificação formal identificada)**

**Evidência**
- A landing page usa um ícone ShieldCheck e o texto “Workspace security”, mas não declara SOC 2, ISO 27001, HIPAA, certificação RGPD ou selo de auditoria independente.
- Não foram encontrados logótipos de certificação ou badges de conformidade no JSX/metadata da landing page revistos.
- Os rascunhos descrevem controlos técnicos como RLS, AES-256-GCM e webhook signing, mas exigem validação em produção e não são certificações.

**Limite**
Manter a distinção entre descrever funcionalidades de segurança e alegar certificação. Qualquer badge futuro exige certificado válido, âmbito, entidade certificadora e data de validade verificáveis.


## Ponto 11/18 — Promessas de uptime/suporte vs. monitorização e backups

**Veredicto: ⚪ N/A (sem SLA/uptime prometido no texto revisto)**

**Evidência**
- docs/TERMS-OF-SERVICE-DRAFT.md, secção 9, diz que o serviço está em evolução e que não há compromisso de uptime ou tempo de resposta salvo SLA escrito separado.
- A landing page identifica o produto como Early access e não publica percentagem de uptime nem tempos de suporte.
- Existem endpoints/infra de health e workers, mas não foram consultados painéis de monitorização, backups, incidentes, RTO/RPO ou status page.

**Limite**
N/A significa apenas que não foi encontrada promessa pública de SLA. Se forem anunciados uptime, suporte prioritário ou recuperação garantida, será necessário demonstrar monitorização, backups testados, status e capacidade operacional.


## Ponto 12/18 — Informação prévia de faturação recorrente e confirmação

**Veredicto: ❌ FALHA**

**Evidência**
- src/app/billing/page.tsx apresenta preços fixos em código: €11,99/€34,99/€99,99 por mês e equivalentes anuais, e indica trial de 14 dias.
- src/app/api/billing/route.ts cria Checkout em mode="subscription", recolhe método de pagamento sempre e configura trial_period_days:14; quando o trial termina, a subscrição pode começar a cobrar automaticamente.
- O mesmo route usa IDs de preço Stripe vindos de variáveis de ambiente, mas não consulta/compara o valor e a moeda desses Price IDs com os valores hardcoded que a página mostra.
- A página não apresenta junto do botão de compra um aviso claro de renovação automática, preço após o trial, data de início da cobrança, frequência e cancelamento.
- docs/TERMS-OF-SERVICE-DRAFT.md contém cláusula de renovação automática, mas está marcado como não aprovado/não publicável.
- src/lib/email.ts só implementa emails de verificação e reset de password. O webhook billing atualiza estado/eventos, mas não envia confirmação contratual de subscrição. Emails Stripe podem existir no dashboard, mas não foram verificados.

**Risco prático**
O cliente pode iniciar um trial com cartão e não perceber com clareza quando começa a cobrança, quanto será cobrado e como evitar a renovação. Se o Price ID no Stripe divergir do preço hardcoded, pode existir diferença entre o preço apresentado e o efetivamente cobrado.

**Ação necessária**
Antes de ativar checkout live: sincronizar os preços apresentados com os Price IDs reais; mostrar preço total, intervalo, trial, primeira data/valor de cobrança, renovação automática e cancelamento imediatamente antes do botão final; enviar confirmação duradoura em email e testar todos os cenários. Não alterar checkout/pagamentos sem aprovação explícita.


## Ponto 13/18 — Cancelamento online, estado do fornecedor/BD e confirmação

**Veredicto: ❓ NÃO COMPROVADO (fluxo técnico parcial)**

**Evidência**
- src/app/api/billing/route.ts cria sessão Stripe Billing Portal para o customer e devolve URL; src/components/billing-actions.tsx apresenta “Manage subscription” quando existe customer.
- src/lib/billing.ts sincroniza status, currentPeriodEnd e cancelAtPeriodEnd da subscrição Stripe para PostgreSQL.
- O webhook trata customer.subscription.updated/deleted e invoice.payment_failed, validando assinatura e deduplicando eventos.
- A configuração efetiva do Stripe Billing Portal (se permite cancelamento, se exige contacto, se oculta opções) está no Dashboard e não foi consultada.
- Não foi executado cancelamento de teste de ponta a ponta. Não foi identificada confirmação de cancelamento por email enviada pela própria app.

**Risco prático**
O botão “Manage subscription” pode existir sem o portal estar configurado para permitir cancelamento simples. Se o webhook falhar ou a sincronização não ocorrer, o estado mostrado na app pode divergir do estado Stripe.

**Ação necessária**
Em modo Stripe test, criar subscrição, cancelar online, verificar portal, webhook, estado PostgreSQL e UI; confirmar email/recibo e data efetiva de fim. Não alterar portal nem subscrições sem aprovação explícita.


## Ponto 14/18 — Acessibilidade automatizada e manual

**Veredicto: ❓ NÃO COMPROVADO**

**Evidência**
- package.json/CI executam TypeScript, ESLint, Vitest e build; não foi identificado axe-core, jest-axe ou Lighthouse CI no workflow.
- A página de registo usa labels associados aos inputs e mensagens role="alert", mas isso não demonstra cobertura de todos os fluxos.
- Não foram executados testes manuais de teclado, foco visível, zoom/reflow, contraste, NVDA/VoiceOver ou leitor de ecrã móvel.

**Risco prático**
Problemas de navegação, foco, semântica, contraste ou anúncios de estado podem impedir pessoas com deficiência de criar conta, configurar workflows ou gerir pagamentos.

**Ação necessária**
Adicionar auditoria automatizada adequada sem a tratar como certificação; executar testes manuais por fluxo e browser/leitor de ecrã. Não instalar dependências nesta fase sem aprovação.


## Ponto 15/18 — Logos, testemunhos, fotografias, avaliações e números

**Veredicto: ⚪ N/A PARA TESTEMUNHOS/ENDOSSOS; números internos parcialmente verificados**

**Evidência**
- src/app/page.tsx usa apenas a marca RunLattice e uma ilustração explicitamente identificada como “Illustrative workflow”; não apresenta logótipos de clientes, testemunhos, fotografias de pessoas ou avaliações.
- O ícone ShieldCheck representa uma funcionalidade de segurança, não um selo de certificação.
- Os limites dos planos apresentados em src/app/billing/page.tsx coincidem com PLAN_LIMITS em src/lib/billing-core.ts.
- Os preços hardcoded não foram reconciliados com os Price IDs do Stripe; esse risco está registado no ponto 12.

**Ação necessária**
Manter a ilustração identificada como ilustrativa. Antes de publicar logos, testemunhos, métricas ou resultados de clientes, obter autorização escrita e manter prova da origem. Confirmar preços no Stripe antes de checkout live.


## Ponto 16/18 — Licenças de imagens, fontes, ícones, vídeo e áudio

**Veredicto: ❓ NÃO COMPROVADO (inventário pequeno; proveniência não documentada)**

**Evidência**
- A árvore de main contém três versões SVG do logótipo RunLattice; não foram encontrados ficheiros de fotografia, vídeo, áudio ou fontes.
- src/app/globals.css usa Arial/Helvetica/sans-serif do sistema.
- package.json inclui lucide-react para ícones; a licença da dependência será verificada no ponto 17.
- Não foi encontrado inventário de origem/autoria dos SVGs nem registo de autorização de terceiros.

**Risco prático**
Se algum SVG ou ícone tiver sido copiado de um recurso externo sem cumprir a licença/atribuição, o facto de o projeto ter LICENSE próprio não regulariza esse uso.

**Ação necessária**
Confirmar que os logótipos são originais e registar a origem/licença de qualquer recurso de terceiros. Manter lista de assets com autor, URL/origem, licença e prova de autorização.


## Ponto 17/18 — Licenças de dependências diretas e transitivas

**Veredicto: ❓ NÃO COMPROVADO (inventário lockfile concluído; obrigações de distribuição por fechar)**

**Evidência**
- package-lock.json v3 contém 572 entradas incluindo raiz; 571 dependências com campo de licença preenchido.
- Predominam MIT, ISC, Apache-2.0, BSD, BlueOak, MPL-2.0 e outras licenças permissivas/recíprocas.
- Existem pacotes opcionais @img/sharp-libvips-* com LGPL-3.0-or-later e variantes com expressões combinadas Apache-2.0 AND LGPL-3.0-or-later; sharp é dependência direta de produção e a plataforma de deploy pode instalar um binário libvips específico.
- caniuse-lite declara CC-BY-4.0, que exige atribuição nos termos da licença.
- Não foram encontrados identificadores GPL-3/AGPL/SSPL nem campos de licença em falta no lockfile. O lockfile não substitui a leitura dos textos de licença nem prova o que é incluído no bundle final.

**Risco prático**
A distribuição de binários com componentes LGPL pode exigir avisos, acesso ao texto de licença e cumprimento de condições de relinking/fornecimento de fonte correspondente. A atribuição CC-BY também não pode ser ignorada. Não é uma conclusão de incompatibilidade; é uma obrigação a validar.

**Ação necessária**
Gerar SBOM e notices a partir do build real Linux/produção; identificar o pacote sharp-libvips efetivamente distribuído; incluir LGPL/CC-BY e notices exigidos; confirmar se a app distribui os binários ou apenas usa ferramentas de build. Não instalar scanners/dependências sem aprovação.


## Ponto 18/18 — Emails de marketing, opt-in e unsubscribe

**Veredicto: ⚪ N/A (emails transacionais identificados; marketing não encontrado)**

**Evidência**
- src/lib/email.ts implementa emails transacionais de verificação de conta e recuperação de password através de Resend.
- Não foi identificado fluxo de newsletter, campanhas, segmentação comercial ou lista de marketing.
- Não foi identificado mecanismo de opt-in/unsubscribe para marketing; não é necessário se não forem enviados emails promocionais.

**Limite**
N/A mantém-se enquanto Resend for usado apenas para mensagens estritamente transacionais. Se forem adicionadas campanhas, será necessário opt-in separado, registo de prova e unsubscribe funcional em cada mensagem.

---

## Fase 2 — verificação do checkout Stripe e da informação pré-contratual (2026-12-06)

**Resultado: ❌ INFORMAÇÃO PRÉVIA INSUFICIENTE NO ECRÃ DA APP; configuração Stripe externa por confirmar**

Evidência direta:
- `src/app/billing/page.tsx` mostra preços mensais fixos (€11,99, €34,99 e €99,99), equivalentes anuais e um período experimental de 14 dias.
- O mesmo ecrã não apresenta, junto do botão que inicia o checkout, uma explicação clara de que a subscrição se renova automaticamente após o trial, o preço exato que será cobrado, o intervalo de cobrança e o momento da primeira cobrança.
- `src/app/api/billing/route.ts` usa Price IDs configurados por variáveis de ambiente, cria Checkout Session com `mode: "subscription"`, `payment_method_collection: "always"` e `trial_period_days: 14`. Se o método de pagamento não estiver disponível no fim do trial, a configuração `missing_payment_method: "cancel"` manda cancelar a subscrição.
- O preço visível no frontend é hardcoded; o preço cobrado depende do Price ID configurado no Stripe. A igualdade entre os dois valores não está demonstrada sem consultar o Stripe Dashboard.
- Não foi identificado checkbox de aceitação de termos no ecrã de billing nem registo de versão/aceitação ligado à criação da Checkout Session.
- O webhook valida a assinatura Stripe, deduplica eventos e sincroniza o estado da subscrição para PostgreSQL. Isto é evidência favorável para a sincronização, mas não prova a configuração do portal nem um cancelamento de ponta a ponta.

**Conclusão corrigida:** a existência de trial e de checkout de subscrição está provada no código. A apresentação de preços e trial, isoladamente, não demonstra informação pré-contratual suficientemente clara sobre renovação e primeira cobrança. O preço exibido pode divergir do Price ID real. A configuração Stripe e o cancelamento continuam dependentes de verificação externa.

**Plano de correção — não executado**
1. Comparar todos os Price IDs mensais/anuais com os preços apresentados no ecrã, incluindo moeda, intervalo, impostos e eventual desconto anual.
2. Antes de abrir Stripe Checkout, apresentar claramente: duração do trial, data/condição da primeira cobrança, preço total e periodicidade após trial, renovação automática e forma de cancelar.
3. Repetir a informação essencial no Checkout, sem depender apenas de uma página anterior.
4. Registar versão dos termos e prova de aceitação quando juridicamente adequado, sem confundir aceitação contratual com consentimento RGPD.
5. Verificar no Stripe Dashboard que o Billing Portal permite cancelamento online, sem passos desnecessários nem contacto obrigatório.
6. Executar cenário completo em Stripe test: trial, método de pagamento, primeira cobrança, falha de pagamento, cancelamento antes/depois do trial, webhook repetido e estado final na app.
7. Rever confirmação em suporte duradouro/email e guardar evidência do teste.

**Bloqueio:** não alterar preços, Price IDs, trial, método de pagamento, portal, termos ou comportamento de subscrição sem aprovação explícita. Não executar checkout live nem deploy.

## Follow-up de implementação — 6 de dezembro de 2026

- **Checkout recorrente:** a UI exige confirmação explícita da avaliação de 14 dias, da conversão automática, do preço/periodicidade, dos impostos aplicáveis e do momento da primeira cobrança (fim do trial, salvo cancelamento anterior). O servidor rejeita pedidos sem `acceptedRecurringBilling: true` e sem correspondência exata com `BILLING_TERMS_VERSION`.
- O checkout guarda versão dos termos, instante UTC e utilizador que aceitou nos metadados da sessão e da subscrição Stripe.
- A página consulta os Stripe Price IDs ativos e só disponibiliza preços EUR com recorrência compatível. Deixou de apresentar os valores comerciais como se fossem necessariamente os preços ativos no Stripe.
- **Bloqueio intencional:** checkout permanece indisponível até existir uma versão revista (`BILLING_TERMS_VERSION`) e um URL HTTPS publicado (`TERMS_OF_SERVICE_URL`). Não foram publicados termos nem ativado billing live.
- Foram adicionados testes unitários à configuração/validação da versão dos termos e à elegibilidade dos preços Stripe (ativo, EUR, montante positivo inteiro e intervalo exato mensal/anual). A rota usa a mesma função testada antes de criar a Checkout Session. **Execução de testes/build ainda não confirmada** nesta sessão; não declarar esta alteração validada.


## Atualização de implementação — 2026-12-07

- No branch `legal/audit-2026-12-05`, os botões “Reject optional” e “Allow analytics” passaram a usar a mesma classe visual (`btn-quiet`), removendo a diferença de destaque entre rejeitar e aceitar.
- Ambos têm agora altura mínima de 44 px e, em ecrãs pequenos, ocupam colunas iguais no layout existente.
- Esta alteração corrige a assimetria de apresentação identificada no ponto 4/18 ao nível do código. O ponto **não fica ainda conforme**: falta validar a interface em browser/dispositivo e confirmar por captura de rede que a rejeição impede todos os pedidos de analytics.
- Os rascunhos legais continuam sem publicação; não houve deploy nem ativação de analytics.
