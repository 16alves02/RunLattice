import { Queue, Worker, type Job } from "bullmq";
import { createBullMqWorkflowRunPublisher } from "../src/lib/bullmq-publisher";
import { randomUUID } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";
import { decryptSecret, encryptSecret } from "../src/lib/secrets";
import { recoverStaleWorkflowRuns } from "../src/lib/run-recovery";
import { createRunStepIfLeaseOwned } from "../src/lib/run-lease";
import { persistRunStepCheckpoint } from "../src/lib/run-checkpoint";
import { dispatchPendingWorkflowRuns } from "../src/lib/outbox";
import { createInitialWorkflowExecutionState } from "../src/lib/initial-continuation";
import { dispatchPendingWorkflowContinuations } from "../src/lib/continuation-dispatch";
import { consumeWorkflowContinuationBatch } from "../src/lib/continuation-consumer";
import { executeWorkflowContinuation } from "../src/lib/continuation-executor";
import { createQuotaBoundWorkflowRun } from "../src/lib/run-quota";
import { PLAN_LIMITS, resolveEntitledPlan } from "../src/lib/billing-core";
import { renderInputTemplate } from "../src/lib/template";
import { resolveNextExecutionNode, validateExecutableWorkflow } from "../src/lib/execution";
import { evaluateCondition } from "../src/lib/condition";
import { workflowDefinitionSchema, createIntegrationConnectionSchema } from "../src/lib/validation";
import type { DiscordActionConfig, SlackActionConfig, GmailActionConfig, GoogleSheetsAppendConfig, GoogleSheetsReadConfig, HttpActionConfig, WorkflowDefinition } from "../src/lib/types";
import { ActionOutcomeUnknownError, isAmbiguousSideEffectStatus, isWithinAllowedHttpsBase, requestPublicHttps } from "../src/lib/safe-http";
import { extractJsonResponseValue, toPersistableHttpActionResult } from "../src/lib/http-response";
import { getScheduleQueue, syncWorkflowSchedule } from "../src/lib/schedule";
import { isIntegrationActionAvailable } from "../src/lib/integrations";
import { buildGmailRawMessage } from "../src/lib/gmail-message";
import { parseGoogleSheetsAppendResponse, parseGoogleSheetsAppendValues, parseGoogleSheetsReadResponse, readGoogleSheetsJsonResponse } from "../src/lib/google-sheets";
import { buildSlackMessagePayload, parseSlackMessageResponse } from "../src/lib/slack-message";
import { assertBullMqWorkflowQueueDrained } from "../src/lib/queue-migration-readiness";
import { processWorkspaceDeletionBatch } from "../src/lib/workspace-deletion-worker";

const prisma = new PrismaClient();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
  throw new Error("DATABASE_URL must be a valid PostgreSQL connection URI.");
}
void prisma.$connect().then(() => {
  console.info("[worker] PostgreSQL connection established.");
}).catch((error: unknown) => {
  console.error("[worker] PostgreSQL connection failed:", error instanceof Error ? error.message : "Unknown error");
  process.exit(1);
});
const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required to start the worker.");

const parsedUrl = new URL(redisUrl);
const connection = {
  host: parsedUrl.hostname,
  port: Number(parsedUrl.port || 6379),
  username: parsedUrl.username || undefined,
  password: parsedUrl.password || undefined,
  maxRetriesPerRequest: null,
  ...(parsedUrl.protocol === "rediss:" ? { tls: {} } : {}),
};
class WorkspaceDeletionRequestedError extends Error {}

async function assertWorkspaceActiveForRun(organizationId: string) {
  const workspace = await prisma.organization.findUnique({ where: { id: organizationId }, select: { status: true } });
  if (!workspace || workspace.status !== "ACTIVE") {
    throw new WorkspaceDeletionRequestedError("Workspace deletion was requested; the workflow stopped after its current node.");
  }
}

interface WorkflowJob {
  runId: string;
  workflowId: string;
}

interface ExecutionStep {
  nodeId: string;
  title: string;
  status: "SUCCEEDED" | "FAILED";
  startedAt: string;
  finishedAt: string;
  result?: Prisma.InputJsonObject;
  error?: string;
}

function serializeSteps(steps: ExecutionStep[]): Prisma.InputJsonArray {
  return steps.map((step): Prisma.InputJsonObject => ({
    nodeId: step.nodeId,
    title: step.title,
    status: step.status,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
    ...(step.result ? { result: step.result } : {}),
    ...(step.error ? { error: step.error } : {}),
  }));
}

function getSafeWebhookUrl(ciphertext: string, connectionName: string, organizationId: string) {
  let credentials: unknown;
  try {
    credentials = JSON.parse(decryptSecret(ciphertext, `${organizationId}:discord`));
  } catch {
    throw new Error("The stored Discord connection could not be decrypted.");
  }

  const webhookUrl = credentials && typeof credentials === "object" && "webhookUrl" in credentials
    ? credentials.webhookUrl
    : null;
  const validated = createIntegrationConnectionSchema.safeParse({
    provider: "discord",
    name: connectionName,
    webhookUrl,
  });
  if (!validated.success || typeof webhookUrl !== "string") {
    throw new Error("The stored Discord webhook URL is invalid.");
  }

  return webhookUrl;
}

async function executeDiscordAction(config: DiscordActionConfig, organizationId: string, input: unknown) {
  if (!config.connectionId || !config.message?.trim()) throw new Error("The Discord action is missing its connection or message.");

  const integrationConnection = await prisma.integrationConnection.findFirst({
    where: {
      id: config.connectionId,
      organizationId,
      provider: "discord",
    },
    select: { credentialsCiphertext: true, name: true },
  });
  if (!integrationConnection) throw new Error("The Discord connection is unavailable in this workspace.");

  const webhookUrl = getSafeWebhookUrl(integrationConnection.credentialsCiphertext, integrationConnection.name, organizationId);
  const message = renderInputTemplate(config.message, input);
  let response: Response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ActionOutcomeUnknownError("Discord did not respond within the 10-second action timeout; delivery outcome may be unknown.");
  }

  if (response.status >= 300 && response.status < 400) {
    throw new ActionOutcomeUnknownError("Discord redirected the webhook request; message delivery may be unknown. RunLattice will not automatically resend it.");
  }
  if (!response.ok) {
    if (isAmbiguousSideEffectStatus(response.status)) {
      throw new ActionOutcomeUnknownError(`Discord returned HTTP ${response.status}; message delivery may be unknown. RunLattice will not automatically resend it.`);
    }
    throw new Error(`Discord rejected the message with HTTP ${response.status}.`);
  }

  return { httpStatus: response.status };
}

async function getGoogleAccessToken(connectionId: string, organizationId: string, requiredScope: string) {
  const connection = await prisma.integrationConnection.findFirst({
    where: { id: connectionId, organizationId, provider: "google" },
    select: { id: true, credentialsCiphertext: true },
  });
  if (!connection) throw new Error("The Google account connection is unavailable in this workspace.");

  function readCredentials(ciphertext: string) {
    let credentials: unknown;
    try { credentials = JSON.parse(decryptSecret(ciphertext, `${organizationId}:google`)); }
    catch { throw new Error("The stored Google account credentials could not be decrypted."); }
    if (!credentials || typeof credentials !== "object"
      || !("accessToken" in credentials) || typeof credentials.accessToken !== "string"
      || !("refreshToken" in credentials) || typeof credentials.refreshToken !== "string"
      || !("expiresAt" in credentials) || typeof credentials.expiresAt !== "string"
      || !("scope" in credentials) || typeof credentials.scope !== "string" || !credentials.refreshToken) {
      throw new Error("The stored Google account credentials are invalid.");
    }
    if (!credentials.scope.split(" ").includes(requiredScope)) {
      throw new Error("This Google account has not granted the permission required for this action. Reconnect it from Integrations.");
    }
    const expiresAt = Date.parse(credentials.expiresAt);
    if (!Number.isFinite(expiresAt)) throw new Error("The stored Google token expiry is invalid.");
    return { credentials, expiresAt };
  }

  const initial = readCredentials(connection.credentialsCiphertext);
  if (initial.expiresAt > Date.now() + 60_000) return initial.credentials.accessToken;

  return prisma.$transaction(async (transaction) => {
    // Serialize refresh with reconnect and removal for this exact connection.
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`;
    const current = await transaction.integrationConnection.findFirst({
      where: { id: connectionId, organizationId, provider: "google" },
      select: { id: true, credentialsCiphertext: true },
    });
    if (!current) throw new Error("The Google account connection was removed before its token could be refreshed.");
    const latest = readCredentials(current.credentialsCiphertext);
    if (latest.expiresAt > Date.now() + 60_000) return latest.credentials.accessToken;

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error("Google OAuth client credentials are not configured on the worker.");
    const refreshToken = latest.credentials.refreshToken;
    if (typeof refreshToken !== "string" || !refreshToken) throw new Error("Google refresh token is missing; reconnect this Google account.");
    let response: Response;
    try {
      response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch { throw new Error("Google could not refresh the account access token."); }
    if (!response.ok) throw new Error("Google rejected the account refresh token. Reconnect this Google account.");
    const refreshed: unknown = await response.json();
    if (!refreshed || typeof refreshed !== "object" || !("access_token" in refreshed)
      || typeof refreshed.access_token !== "string" || !refreshed.access_token
      || !("expires_in" in refreshed) || typeof refreshed.expires_in !== "number"
      || refreshed.expires_in < 60 || refreshed.expires_in > 86_400) {
      throw new Error("Google returned an invalid refreshed access token.");
    }
    const updatedCredentials = {
      ...latest.credentials,
      accessToken: refreshed.access_token,
      expiresAt: new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
    };
    const updated = await transaction.integrationConnection.updateMany({
      where: { id: current.id, organizationId, provider: "google", credentialsCiphertext: current.credentialsCiphertext },
      data: { credentialsCiphertext: encryptSecret(JSON.stringify(updatedCredentials), `${organizationId}:google`) },
    });
    if (updated.count !== 1) throw new Error("The Google account connection changed during token refresh. Retry the workflow.");
    return refreshed.access_token;
  }, { maxWait: 10_000, timeout: 20_000 });
}

async function getSlackAccessToken(connectionId: string, organizationId: string) {
  return prisma.$transaction(async (transaction) => {
    // Slack refresh tokens are single-use. Serialize refreshes across all worker processes.
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`;
    const connection = await transaction.integrationConnection.findFirst({
      where: { id: connectionId, organizationId, provider: "slack" },
      select: { id: true, credentialsCiphertext: true },
    });
    if (!connection) throw new Error("The Slack workspace connection is unavailable in this workspace.");

    let credentials: unknown;
    try { credentials = JSON.parse(decryptSecret(connection.credentialsCiphertext, `${organizationId}:slack`)); }
    catch { throw new Error("The stored Slack workspace credentials could not be decrypted."); }
    if (!credentials || typeof credentials !== "object"
      || !("accessToken" in credentials) || typeof credentials.accessToken !== "string" || !credentials.accessToken
      || !("scope" in credentials) || typeof credentials.scope !== "string"
      || !("teamId" in credentials) || typeof credentials.teamId !== "string") {
      throw new Error("The stored Slack workspace credentials are invalid.");
    }
    if (!credentials.scope.split(",").map((scope) => scope.trim()).includes("chat:write")) {
      throw new Error("The Slack app has not granted chat:write. Reconnect the Slack workspace.");
    }

    const expiresAt = "expiresAt" in credentials && typeof credentials.expiresAt === "string"
      ? Date.parse(credentials.expiresAt) : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(expiresAt) && expiresAt !== Number.POSITIVE_INFINITY) {
      throw new Error("The stored Slack token expiry is invalid.");
    }
    if (expiresAt > Date.now() + 60_000) return credentials.accessToken;
    if (!("refreshToken" in credentials) || typeof credentials.refreshToken !== "string" || !credentials.refreshToken) {
      throw new Error("The Slack bot token has expired. Reconnect the Slack workspace.");
    }

    const clientId = process.env.SLACK_CLIENT_ID;
    const clientSecret = process.env.SLACK_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error("Slack OAuth client credentials are not configured on the worker.");
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
    let response: Response;
    try {
      response = await fetch("https://slack.com/api/oauth.v2.access", {
        method: "POST",
        headers: { authorization: `Basic ${basicAuth}`, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credentials.refreshToken }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Slack could not refresh the workspace access token. Reconnect if the refresh outcome is unknown.");
    }
    if (!response.ok) throw new Error("Slack rejected the workspace token refresh. Reconnect the Slack workspace.");
    const refreshed: unknown = await response.json();
    if (!refreshed || typeof refreshed !== "object" || !("ok" in refreshed) || refreshed.ok !== true
      || !("access_token" in refreshed) || typeof refreshed.access_token !== "string" || !refreshed.access_token
      || !("expires_in" in refreshed) || typeof refreshed.expires_in !== "number"
      || refreshed.expires_in < 60 || refreshed.expires_in > 86_400
      || !("refresh_token" in refreshed) || typeof refreshed.refresh_token !== "string" || !refreshed.refresh_token
      || !("token_type" in refreshed) || refreshed.token_type !== "bot"
      || !("scope" in refreshed) || typeof refreshed.scope !== "string"
      || !refreshed.scope.split(",").map((scope) => scope.trim()).includes("chat:write")) {
      throw new Error("Slack returned an invalid rotated access token.");
    }

    const updatedCredentials = {
      ...credentials,
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token,
      expiresAt: new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
      scope: refreshed.scope,
    };
    const updated = await transaction.integrationConnection.updateMany({
      where: { id: connection.id, organizationId, provider: "slack" },
      data: { credentialsCiphertext: encryptSecret(JSON.stringify(updatedCredentials), `${organizationId}:slack`) },
    });
    if (updated.count !== 1) throw new Error("The Slack workspace connection changed during token refresh. Retry the workflow.");
    return refreshed.access_token;
  }, { maxWait: 10_000, timeout: 20_000 });
}

async function executeSlackAction(config: SlackActionConfig, organizationId: string, input: unknown) {
  if (!config.connectionId) throw new Error("The Slack action is missing its workspace connection.");
  const channel = renderInputTemplate(config.channel, input, 40);
  const message = renderInputTemplate(config.message, input, 40_000);
  const payload = buildSlackMessagePayload(channel, message);
  const accessToken = await getSlackAccessToken(config.connectionId, organizationId);

  let response: Response;
  try {
    response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ActionOutcomeUnknownError("Slack did not respond within the 15-second send timeout; message delivery may be unknown. RunLattice will not automatically resend it.");
  }
  if (!response.ok) {
    if (isAmbiguousSideEffectStatus(response.status)) {
      throw new ActionOutcomeUnknownError(`Slack returned HTTP ${response.status}; message delivery may be unknown. RunLattice will not automatically resend it.`);
    }
    throw new Error(`Slack rejected the message with HTTP ${response.status}.`);
  }
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new ActionOutcomeUnknownError("Slack accepted the HTTP request but returned an unreadable response; message delivery may be unknown.");
  }
  if (result && typeof result === "object" && "ok" in result && result.ok === false
    && "error" in result && typeof result.error === "string"
    && ["internal_error", "fatal_error", "service_unavailable", "request_timeout"].includes(result.error)) {
    throw new ActionOutcomeUnknownError(`Slack reported ${result.error}; message delivery may be unknown. RunLattice will not automatically resend it.`);
  }
  if (result && typeof result === "object" && "ok" in result && result.ok === true) {
    try { return parseSlackMessageResponse(result); }
    catch {
      throw new ActionOutcomeUnknownError("Slack reported success but returned an invalid message confirmation; delivery outcome may be unknown.");
    }
  }
  return parseSlackMessageResponse(result);
}

async function executeGmailAction(config: GmailActionConfig, organizationId: string, input: unknown) {
  if (!config.connectionId) throw new Error("The Gmail action is missing its Google account connection.");
  const toValue = renderInputTemplate(config.to, input, 1_000);
  const subject = renderInputTemplate(config.subject, input, 500);
  const body = renderInputTemplate(config.body, input, 100_000);
  const raw = buildGmailRawMessage(toValue, subject, body);
  const accessToken = await getGoogleAccessToken(config.connectionId, organizationId, "https://www.googleapis.com/auth/gmail.send");

  let response: Response;
  try {
    response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ raw }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ActionOutcomeUnknownError("Gmail did not respond within the 15-second send timeout; the email delivery outcome may be unknown.");
  }
  if (!response.ok) {
    if (isAmbiguousSideEffectStatus(response.status)) {
      throw new ActionOutcomeUnknownError(`Gmail returned HTTP ${response.status}; email delivery may be unknown. RunLattice will not automatically resend it.`);
    }
    throw new Error(`Gmail rejected the email with HTTP ${response.status}. Reconnect the account if Google reports an authorization error.`);
  }
  return { httpStatus: response.status };
}

async function executeGoogleSheetsRead(config: GoogleSheetsReadConfig, organizationId: string) {
  if (!config.connectionId) throw new Error("The Google Sheets action is missing its Google account connection.");
  const accessToken = await getGoogleAccessToken(config.connectionId, organizationId, "https://www.googleapis.com/auth/spreadsheets");
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}/values/${encodeURIComponent(config.range)}`);
  url.searchParams.set("majorDimension", "ROWS");
  let response: Response;
  try {
    response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error("Google Sheets read request timed out or could not be completed.");
  }
  if (!response.ok) throw new Error(`Google Sheets rejected the read request with HTTP ${response.status}.`);
  const payload = await readGoogleSheetsJsonResponse(response);
  return parseGoogleSheetsReadResponse(payload);
}

async function executeGoogleSheetsAppend(config: GoogleSheetsAppendConfig, organizationId: string, input: unknown) {
  if (!config.connectionId) throw new Error("The Google Sheets action is missing its Google account connection.");
  const rendered = renderInputTemplate(config.valuesJson, input, 65_536, true);
  const values = parseGoogleSheetsAppendValues(rendered);
  const accessToken = await getGoogleAccessToken(config.connectionId, organizationId, "https://www.googleapis.com/auth/spreadsheets");
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}/values/${encodeURIComponent(config.range)}:append`);
  url.searchParams.set("valueInputOption", "RAW");
  url.searchParams.set("insertDataOption", "INSERT_ROWS");
  url.searchParams.set("includeValuesInResponse", "false");
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ majorDimension: "ROWS", values }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ActionOutcomeUnknownError("Google Sheets did not respond within the 15-second append timeout; rows may have been added. RunLattice will not automatically retry this operation.");
  }
  if (!response.ok) {
    if (isAmbiguousSideEffectStatus(response.status)) {
      throw new ActionOutcomeUnknownError(`Google Sheets returned HTTP ${response.status}; rows may have been added. RunLattice will not automatically retry this operation.`);
    }
    throw new Error(`Google Sheets rejected the append request with HTTP ${response.status}.`);
  }
  try {
    const payload = await readGoogleSheetsJsonResponse(response);
    return parseGoogleSheetsAppendResponse(payload);
  } catch {
    throw new ActionOutcomeUnknownError("Google Sheets returned a successful append response that RunLattice could not validate; rows may have been added.");
  }
}

async function executeHttpAction(config: HttpActionConfig, organizationId: string, input: unknown) {
  if (!config.connectionId || !config.url.trim()) {
    throw new Error("The HTTP action is missing its connection or destination URL.");
  }

  const integrationConnection = await prisma.integrationConnection.findFirst({
    where: {
      id: config.connectionId,
      organizationId,
      provider: "http",
    },
    select: { credentialsCiphertext: true },
  });
  if (!integrationConnection) throw new Error("The HTTP API connection is unavailable in this workspace.");

  let credentials: unknown;
  try {
    credentials = JSON.parse(decryptSecret(integrationConnection.credentialsCiphertext, `${organizationId}:http`));
  } catch {
    throw new Error("The stored HTTP API credentials could not be decrypted.");
  }

  if (!credentials || typeof credentials !== "object" || !("apiKey" in credentials)
    || typeof credentials.apiKey !== "string" || !credentials.apiKey
    || !("apiKeyHeader" in credentials)
    || (credentials.apiKeyHeader !== "authorization" && credentials.apiKeyHeader !== "x-api-key")
    || !("baseUrl" in credentials) || typeof credentials.baseUrl !== "string") {
    throw new Error("The stored HTTP API credentials are invalid.");
  }

  const url = renderInputTemplate(config.url, input, 2_000);
  if (!isWithinAllowedHttpsBase(credentials.baseUrl, url)) {
    throw new Error("The HTTP action destination must remain inside the HTTPS origin and base path configured for this API connection.");
  }
  const body = config.body ? renderInputTemplate(config.body, input, 65_536, true) : "";
  if (body) {
    try { JSON.parse(body); }
    catch { throw new Error("The rendered HTTP request body must be valid JSON."); }
  }
  let response;
  try {
    response = await requestPublicHttps({
      url,
      method: config.method,
      headers: {
        [credentials.apiKeyHeader]: credentials.apiKey,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });
  } catch (error) {
    if (error instanceof ActionOutcomeUnknownError) throw error;
    throw new Error("The external HTTPS request failed or was blocked by RunLattice security controls.");
  }

  if (response.status < 200 || response.status >= 300) {
    if (config.method !== "GET" && isAmbiguousSideEffectStatus(response.status)) {
      throw new ActionOutcomeUnknownError(`The external API returned HTTP ${response.status}; the write outcome may be unknown. RunLattice will not automatically retry it.`);
    }
    throw new Error(`The external API returned HTTP ${response.status}.`);
  }
  if (config.responsePath?.trim()) {
    try {
      const responseValue = extractJsonResponseValue(response.body, config.responsePath.trim());
      return { httpStatus: response.status, responseValue };
    } catch {
      throw new ActionOutcomeUnknownError("The external API returned a successful response, but RunLattice could not parse the requested response field; the external operation may already have completed.");
    }
  }
  return { httpStatus: response.status };
}

async function executeAction(node: WorkflowDefinition["nodes"][number], organizationId: string, input: unknown) {
  if (!node.config || !("integrationId" in node.config) || !node.config.connectionId) {
    throw new Error(`Action "${node.title}" has not been configured.`);
  }
  if (!isIntegrationActionAvailable(node.config.integrationId, node.config.actionId)) {
    throw new Error(`Action "${node.title}" uses an integration operation that is not available.`);
  }
  if (node.config.integrationId === "discord" && node.config.actionId === "send_message") {
    if (!node.config.message?.trim()) throw new Error("The Discord action is missing its message.");
    return executeDiscordAction(node.config, organizationId, input);
  }
  if (node.config.integrationId === "slack" && node.config.actionId === "send_message") {
    return executeSlackAction(node.config, organizationId, input);
  }
  if (node.config.integrationId === "gmail" && node.config.actionId === "send_email") {
    return executeGmailAction(node.config, organizationId, input);
  }
  if (node.config.integrationId === "google-sheets" && node.config.actionId === "read_rows") {
    return executeGoogleSheetsRead(node.config, organizationId);
  }
  if (node.config.integrationId === "google-sheets" && node.config.actionId === "append_rows") {
    return executeGoogleSheetsAppend(node.config, organizationId, input);
  }
  if (node.config.integrationId === "http" && node.config.actionId === "request") {
    return executeHttpAction(node.config, organizationId, input);
  }
  throw new Error(`Action "${node.title}" is not supported by this worker version.`);
}

const dispatchQueue = new Queue<WorkflowJob>("workflow-runs", { connection });
const pgmqExecutionEnabled = process.env.RUNLATTICE_EXECUTION_PROVIDER === "pgmq";
let pgmqReady = !pgmqExecutionEnabled;

// BullMQ remains the active provider; its adapter is tested independently.
const workflowRunPublisher = createBullMqWorkflowRunPublisher(dispatchQueue);

const workerHeartbeatKey = "runlattice:worker:heartbeat";
async function refreshWorkerHeartbeat() {
  try {
    const client = await dispatchQueue.client as unknown as {
      set: (key: string, value: string, expiryMode: "EX", ttl: number) => Promise<unknown>;
    };
    await client.set(workerHeartbeatKey, Date.now().toString(), "EX", 90);
  } catch (error) {
    console.error("[worker] Unable to refresh service heartbeat:", error instanceof Error ? error.message : "Unknown error");
  }
}
const workerHeartbeatTimer = setInterval(() => void refreshWorkerHeartbeat(), 30_000);
workerHeartbeatTimer.unref();
void refreshWorkerHeartbeat();

const scheduleWorker = new Worker<{ workflowId: string }>("workflow-schedules", async (job) => {
  if (job.name !== "scheduled-trigger" || !job.data.workflowId) return { skipped: true };
  const workflow = await prisma.workflow.findFirst({
    where: { id: job.data.workflowId, status: "ACTIVE", triggerType: "SCHEDULE" },
    select: { id: true, organizationId: true, definition: true },
  });
  if (!workflow) return { skipped: true, reason: "Scheduled workflow is no longer active." };

  const parsed = workflowDefinitionSchema.safeParse(workflow.definition);
  if (!parsed.success) {
    console.error("[scheduler] Skipped a workflow with an invalid saved definition.");
    return { skipped: true };
  }
  const trigger = parsed.data.nodes.find((node) => node.kind === "trigger");
  if (!trigger?.config || !("triggerType" in trigger.config) || trigger.config.triggerType !== "SCHEDULE") {
    return { skipped: true, reason: "Workflow no longer has a schedule trigger." };
  }

  if (!workflow.organizationId) return { skipped: true, reason: "Scheduled workflow has no workspace." };
  const quota = await createQuotaBoundWorkflowRun({
    organizationId: workflow.organizationId,
    workflowId: workflow.id,
    create: (transaction) => {
      const input = { triggerType: "SCHEDULE", scheduledAt: new Date().toISOString() };
      return transaction.workflowRun.create({
        data: {
          workflowId: workflow.id,
          input,
          ...createInitialWorkflowExecutionState(parsed.data, input),
          outboxEvent: { create: {} },
        },
        select: { id: true },
      });
    },
  });
  if (!quota.allowed) {
    console.warn(`[scheduler] skipped scheduled run: ${quota.reason} (${quota.used}/${quota.limit})`);
    return { skipped: true, reason: quota.reason === "workspace_deleting"
      ? "Workspace is being deleted; scheduled run was not created."
      : quota.reason === "active_workflow_limit"
        ? "Workflow is outside the active workflow allowance for this plan."
        : "Workspace monthly run quota reached." };
  }
  console.info(`[scheduler] queued scheduled run ${quota.data.id}`);
  return { runId: quota.data.id };
}, { connection, concurrency: 5 });

async function syncActiveSchedules() {
  const workflows = await prisma.workflow.findMany({
    where: { status: "ACTIVE", triggerType: "SCHEDULE" },
    select: { id: true, status: true, triggerType: true, definition: true },
  });
  for (const workflow of workflows) {
    try {
      await syncWorkflowSchedule({
        workflowId: workflow.id,
        status: workflow.status,
        triggerType: workflow.triggerType,
        definition: workflow.definition as unknown as WorkflowDefinition,
      });
    } catch (error) {
      console.error("[scheduler] Unable to synchronize a scheduled workflow:", error instanceof Error ? error.message : "Unknown error");
    }
  }
}

void syncActiveSchedules().catch((error: unknown) => {
  console.error("[scheduler] Initial schedule synchronization failed:", error instanceof Error ? error.message : "Unknown error");
});
const scheduleSyncTimer = setInterval(() => {
  void syncActiveSchedules().catch((error: unknown) => {
    console.error("[scheduler] Schedule synchronization failed:", error instanceof Error ? error.message : "Unknown error");
  });
}, 60_000);
scheduleSyncTimer.unref();


const worker = pgmqExecutionEnabled ? null : new Worker<WorkflowJob>("workflow-runs", async (job: Job<WorkflowJob>) => {
  const { runId, workflowId } = job.data;
  const run = await prisma.workflowRun.findUnique({ where: { id: runId } });
  if (!run || run.workflowId !== workflowId) {
    console.error("[worker] A queued run references a missing or mismatched workflow.");
    return { skipped: true };
  }

  // A run with a persisted cursor/context belongs to the PGMQ continuation
  // engine. Never restart it from the trigger through the legacy BullMQ loop.
  if (run.currentNodeId !== null || run.executionContext !== null) {
    console.warn("[worker] Skipped a checkpointed run in legacy BullMQ mode; reconcile it through the PGMQ provider.");
    return { skipped: true, reason: "Run is checkpointed for PGMQ execution." };
  }

  const admissionWorkflow = await prisma.workflow.findUnique({
    where: { id: workflowId },
    select: { status: true, organizationId: true },
  });
  if (!admissionWorkflow || admissionWorkflow.status !== "ACTIVE" || !admissionWorkflow.organizationId) {
    await prisma.workflowRun.updateMany({
      where: { id: runId, workflowId, status: "QUEUED" },
      data: { status: "CANCELLED", finishedAt: new Date(), error: "Workflow is unavailable, inactive or not assigned to a workspace." },
    });
    return { skipped: true, reason: "Workflow is unavailable, inactive or not assigned to a workspace." };
  }

  // Admission and the RUNNING transition share a workspace lock, so workers
  // cannot race past the plan's concurrency ceiling.
  const leaseToken = randomUUID();
  const admission = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${admissionWorkflow.organizationId!}, 0))::text AS lock_value`;
    const workspace = await transaction.organization.findUnique({
      where: { id: admissionWorkflow.organizationId! },
      select: { status: true },
    });
    if (!workspace || workspace.status !== "ACTIVE") {
      await transaction.workflowRun.updateMany({
        where: { id: runId, workflowId, status: "QUEUED" },
        data: { status: "CANCELLED", finishedAt: new Date(), error: "Workspace is being deleted; queued execution was cancelled." },
      });
      return { claimed: false, capacityReached: false as const };
    }
    const subscription = await transaction.billingSubscription.findUnique({
      where: { organizationId: admissionWorkflow.organizationId! },
      select: { plan: true, status: true, currentPeriodEnd: true },
    });
    const plan = resolveEntitledPlan(subscription);
    const limit = PLAN_LIMITS[plan].concurrentRuns;
    const running = await transaction.workflowRun.count({
      where: { status: "RUNNING", workflow: { organizationId: admissionWorkflow.organizationId! } },
    });
    if (running >= limit) return { claimed: false, capacityReached: true as const };

    const result = await transaction.workflowRun.updateMany({
      where: { id: runId, workflowId, status: "QUEUED" },
      data: { status: "RUNNING", startedAt: new Date(), heartbeatAt: new Date(), leaseToken, error: null },
    });
    return { claimed: result.count === 1, capacityReached: false as const };
  });

  if (!admission.claimed && admission.capacityReached) {
    try {
      await dispatchQueue.add(
        "execute-workflow",
        { runId, workflowId },
        {
          jobId: `${runId}-capacity-${Math.floor(Date.now() / 5_000)}`,
          delay: 5_000,
          attempts: 1,
          removeOnComplete: 500,
          removeOnFail: 1_000,
        },
      );
      return { deferred: true, reason: "Workspace concurrency limit reached; run deferred." };
    } catch (error) {
      await prisma.workflowRun.updateMany({
        where: { id: runId, workflowId, status: "QUEUED" },
        data: { status: "FAILED", finishedAt: new Date(), error: "The run could not be deferred while the workspace concurrency limit was reached." },
      });
      throw error;
    }
  }
  if (!admission.claimed) return { skipped: true, reason: "Run was already claimed or completed." };

  const heartbeatTimer = setInterval(() => {
    void prisma.workflowRun.updateMany({
      where: { id: runId, status: "RUNNING", leaseToken },
      data: { heartbeatAt: new Date() },
    }).catch((error: unknown) => {
      console.error("[worker] Unable to refresh run heartbeat:", error instanceof Error ? error.message : "Unknown error");
    });
  }, 20_000);
  heartbeatTimer.unref();

  const ownsLease = async () => {
    const current = await prisma.workflowRun.findFirst({
      where: { id: runId, status: "RUNNING", leaseToken },
      select: { id: true },
    });
    return Boolean(current);
  };

  try {
  const workflow = await prisma.workflow.findUnique({ where: { id: workflowId } });
  if (!workflow || workflow.status !== "ACTIVE" || !workflow.organizationId) {
    await prisma.workflowRun.updateMany({
      where: { id: runId, status: "RUNNING", leaseToken },
      data: {
        status: "CANCELLED",
        error: "Workflow is unavailable, inactive or not assigned to a workspace.",
        finishedAt: new Date(),
        heartbeatAt: null,
        leaseToken: null,
      },
    });
    return { skipped: true };
  }

  const steps: ExecutionStep[] = [];
  const executionContext: Record<string, unknown> = run.input && typeof run.input === "object" && !Array.isArray(run.input)
    ? { ...(run.input as Record<string, unknown>), steps: {} }
    : { value: run.input, steps: {} };
  try {
    const parsedDefinition = workflowDefinitionSchema.safeParse(workflow.definition);
    if (!parsedDefinition.success) throw new Error("The saved workflow definition is invalid.");

    const definition = parsedDefinition.data as WorkflowDefinition;
    validateExecutableWorkflow(definition);
    let currentNode = definition.nodes.find((node) => node.kind === "trigger");
    const visitedNodes = new Set<string>();
    while (currentNode) {
      await assertWorkspaceActiveForRun(workflow.organizationId);
      const node = currentNode;
      if (visitedNodes.has(node.id)) throw new Error("Workflow connections contain a cycle.");
      visitedNodes.add(node.id);
      const startedAt = new Date().toISOString();
      if (!(await ownsLease())) throw new Error("Execution lease was lost; this worker stopped.");
      await job.updateProgress({ currentNode: node.id, completed: steps.length, total: definition.nodes.length });
      const ledgerStep = await createRunStepIfLeaseOwned(prisma, {
        runId,
        leaseToken,
        nodeId: node.id,
        title: node.title,
        kind: node.kind,
      });
      if (!ledgerStep) {
        throw new Error("Execution lease was lost before the step record could be created.");
      }

      try {
        let result: ExecutionStep["result"];
        if (node.kind === "trigger") {
          result = {};
        } else if (node.kind === "condition") {
          if (!node.config || !("operator" in node.config)) throw new Error(`Condition "${node.title}" has no valid rule.`);
          result = { condition: evaluateCondition(node.config, executionContext) };
        } else {
          if (!(await ownsLease())) throw new Error("Execution lease was lost before the external action.");
          await assertWorkspaceActiveForRun(workflow.organizationId);
          result = await executeAction(node, workflow.organizationId, executionContext);
        }

        if (result && typeof result === "object" && !Array.isArray(result)) {
          (executionContext.steps as Record<string, unknown>)[node.id] = result;
        }
        const persistedResult = result && typeof result === "object" && !Array.isArray(result)
          && "responseValue" in result
          ? toPersistableHttpActionResult(result as { httpStatus: number; responseValue?: string | number | boolean | null })
          : result;
        const finishedAt = new Date();
        steps.push({
          nodeId: node.id,
          title: node.title,
          status: "SUCCEEDED",
          startedAt,
          finishedAt: finishedAt.toISOString(),
          ...(persistedResult ? { result: persistedResult } : {}),
        });
        const nextNode = resolveNextExecutionNode(definition, node, executionContext);
        const checkpointed = await persistRunStepCheckpoint(prisma, {
          runId,
          leaseToken,
          stepId: ledgerStep.id,
          nextNodeId: nextNode?.id ?? null,
          executionContext: executionContext as Prisma.InputJsonValue,
          stepResult: (persistedResult ?? {}) as Prisma.InputJsonValue,
          output: { executionMode: "LIVE", steps: serializeSteps(steps) },
          finishedAt,
          // The legacy worker still runs the entire workflow inline. Do not enqueue
          // continuation records until the one-node-per-message consumer is active.
          enqueueContinuation: false,
        });
        if (!checkpointed) throw new Error("Execution lease was lost while saving the completed step.");
        currentNode = nextNode;
      } catch (error) {
        const safeMessage = error instanceof Error ? error.message : "The workflow step failed.";
        if (error instanceof WorkspaceDeletionRequestedError) {
          await prisma.workflowRunStep.update({
            where: { id: ledgerStep.id, run: { is: { status: "RUNNING", leaseToken } } },
            data: { status: "CANCELLED", finishedAt: new Date(), error: safeMessage },
          });
          throw error;
        }
        await prisma.workflowRunStep.update({
          where: { id: ledgerStep.id, run: { is: { status: "RUNNING", leaseToken } } },
          data: {
            status: node.kind === "action" && error instanceof ActionOutcomeUnknownError ? "OUTCOME_UNKNOWN" : "FAILED",
            finishedAt: new Date(),
            error: safeMessage,
          },
        });
        steps.push({
          nodeId: node.id,
          title: node.title,
          status: "FAILED",
          startedAt,
          finishedAt: new Date().toISOString(),
          error: safeMessage,
        });
        throw new Error(safeMessage);
      }

    }

    const output = {
      executionMode: "LIVE",
      steps: serializeSteps(steps),
      message: "Workflow actions completed successfully.",
    };
    await prisma.workflowRun.updateMany({
      where: { id: runId, status: "RUNNING", leaseToken },
      data: { status: "SUCCEEDED", output, error: null, finishedAt: new Date(), heartbeatAt: null, leaseToken: null },
    });
    return output;
  } catch (error) {
    const message = error instanceof Error ? error.message : "The workflow execution failed.";
    const cancelled = error instanceof WorkspaceDeletionRequestedError;
    const output = {
      executionMode: "LIVE",
      steps: serializeSteps(steps),
      message: cancelled ? "Workflow cancelled because workspace deletion was requested." : "Workflow execution stopped after a failed step.",
    };
    await prisma.workflowRun.updateMany({
      where: { id: runId, status: "RUNNING", leaseToken },
      data: { status: cancelled ? "CANCELLED" : "FAILED", output, error: message, finishedAt: new Date(), heartbeatAt: null, leaseToken: null },
    });
    if (cancelled) {
      console.info("[worker] Workflow run cancelled because its workspace is being deleted.");
      return { cancelled: true };
    }
    console.error("[worker] Workflow execution failed:", message);
    return { success: false };
  }
  } finally {
    clearInterval(heartbeatTimer);
  }
}, { connection, concurrency: 10 });

worker?.on("completed", (job) => console.info(`[worker] run ${job.id} processed`));
worker?.on("failed", (job, error) => console.error(`[worker] queue job ${job?.id ?? "unknown"} failed: ${error.message}`));
worker?.on("error", (error) => console.error(`[worker] worker error: ${error.message}`));

async function dispatchOutbox() {
  if (pgmqExecutionEnabled) return;
  try {
    const count = await dispatchPendingWorkflowRuns(prisma, workflowRunPublisher);
    if (count > 0) console.info(`[worker] dispatched ${count} workflow run(s) from outbox`);
  } catch (error) {
    console.error("[worker] Outbox dispatch failed:", error instanceof Error ? error.message : "Unknown error");
  }
}

const outboxTimer = setInterval(() => void dispatchOutbox(), 2_000);
outboxTimer.unref();
void dispatchOutbox();

async function assertPgmqExecutionReady() {
  // BullMQ and PGMQ must never compete for the same legacy run jobs during cutover.
  await assertBullMqWorkflowQueueDrained(dispatchQueue);

  const queues = await prisma.$queryRaw<Array<{ queueExists: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM pgmq.list_queues()
      WHERE queue_name = 'workflow_continuations'
    ) AS "queueExists"
  `;
  if (queues[0]?.queueExists !== true) {
    throw new Error("PGMQ queue workflow_continuations is missing. Create it only after enabling the extension and reviewing the migration plan.");
  }

  const legacyRunning = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS "count"
    FROM "WorkflowRun" r
    WHERE r."status" = 'RUNNING'
      AND NOT EXISTS (
        SELECT 1
        FROM "WorkflowRunContinuation" c
        WHERE c."runId" = r."id"
          AND c."status" = 'CLAIMED'
          AND c."claimToken" = r."leaseToken"
      )
  `;
  if ((legacyRunning[0]?.count ?? 0) > 0) {
    throw new Error("PGMQ execution cannot start while legacy workflow runs without a matching claimed continuation lease are still RUNNING.");
  }

  const unseeded = await prisma.$queryRaw<Array<{ count: number }>>`
    SELECT COUNT(*)::int AS "count"
    FROM "WorkflowRun" r
    WHERE r."status" = 'QUEUED'
      AND (
        r."currentNodeId" IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM "WorkflowRunContinuation" c
          WHERE c."runId" = r."id"
            AND c."nodeId" = r."currentNodeId"
            AND c."status" IN ('PENDING', 'DISPATCHED')
        )
      )
  `;
  if ((unseeded[0]?.count ?? 0) > 0) {
    throw new Error("PGMQ execution cannot start: queued runs without a matching pending continuation must be reconciled first.");
  }

  pgmqReady = true;
  console.info("[worker] PGMQ continuation execution is ready.");
  await dispatchPgmqContinuations();
  await consumePgmqContinuations();
}

async function dispatchPgmqContinuations() {
  if (!pgmqExecutionEnabled || !pgmqReady) return;
  try {
    const count = await dispatchPendingWorkflowContinuations(prisma, { batchSize: 25 });
    if (count > 0) console.info(`[worker] dispatched ${count} continuation(s) to PGMQ`);
  } catch (error) {
    console.error("[worker] PGMQ continuation dispatch failed:", error instanceof Error ? error.message : "Unknown error");
  }
}

async function consumePgmqContinuations() {
  if (!pgmqExecutionEnabled || !pgmqReady) return;
  try {
    const result = await consumeWorkflowContinuationBatch(prisma, {
      execute: (continuationId) => executeWorkflowContinuation(prisma, {
        continuationId,
        leaseToken: randomUUID(),
      }, {
        executeAction,
        isOutcomeUnknown: (error) => error instanceof ActionOutcomeUnknownError,
        serializeResult: (result) => result && typeof result === "object" && !Array.isArray(result)
          && "responseValue" in result
          ? toPersistableHttpActionResult(result as { httpStatus: number; responseValue?: string | number | boolean | null })
          : (result && typeof result === "object" ? result : {}) as Prisma.InputJsonValue,
      }),
    }, {
      batchSize: 1,
      visibilityTimeoutSeconds: 120,
    });
    if (result.acknowledged > 0 || result.deferred > 0) {
      console.info(`[worker] PGMQ batch read=${result.read} acknowledged=${result.acknowledged} deferred=${result.deferred}`);
    }
  } catch (error) {
    console.error("[worker] PGMQ continuation consumer failed:", error instanceof Error ? error.message : "Unknown error");
  }
}

let pgmqPollRunning = false;
let pgmqPollTask: Promise<void> | null = null;
let pgmqStartupTask: Promise<void> | null = null;
let workerShuttingDown = false;
async function pollPgmqContinuations() {
  if (!pgmqReady || pgmqPollRunning || workerShuttingDown) return;
  pgmqPollRunning = true;
  const task = (async () => {
    try {
      const unseeded = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS "count"
        FROM "WorkflowRun" r
        WHERE r."status" = 'QUEUED'
          AND (
            r."currentNodeId" IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM "WorkflowRunContinuation" c
              WHERE c."runId" = r."id"
                AND c."nodeId" = r."currentNodeId"
                AND c."status" IN ('PENDING', 'DISPATCHED')
            )
          )
      `;
      if ((unseeded[0]?.count ?? 0) > 0) {
        throw new Error("A queued run has no matching continuation. Confirm the Web and Worker provider flags and reconcile the run before continuing.");
      }
      await dispatchPgmqContinuations();
      await consumePgmqContinuations();
    } catch (error) {
      console.error("[worker] PGMQ poll safety check failed:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      pgmqPollRunning = false;
    }
  })();
  pgmqPollTask = task;
  try {
    await task;
  } finally {
    if (pgmqPollTask === task) pgmqPollTask = null;
  }
}

if (pgmqExecutionEnabled) {
  pgmqStartupTask = assertPgmqExecutionReady().catch((error: unknown) => {
    console.error("[worker] PGMQ startup safety check failed:", error instanceof Error ? error.message : "Unknown error");
    process.exit(1);
  });
  void pgmqStartupTask;
}
const pgmqTimer = setInterval(() => void pollPgmqContinuations(), 2_000);
pgmqTimer.unref();

async function recoverStaleRuns() {
  const recovered = await recoverStaleWorkflowRuns(prisma);
  if (recovered > 0) {
    console.warn(`[worker] reconciled ${recovered} stale run(s); unstarted PGMQ claims may be requeued, and uncertain external actions are never retried`);
  }
}

const recoveryTimer = setInterval(() => {
  void recoverStaleRuns().catch((error: unknown) => {
    console.error("[worker] Stale-run recovery failed:", error instanceof Error ? error.message : "Unknown error");
  });
}, 60_000);
recoveryTimer.unref();
void recoverStaleRuns().catch((error: unknown) => {
  console.error("[worker] Initial stale-run recovery failed:", error instanceof Error ? error.message : "Unknown error");
});

let workspaceDeletionRunning = false;
async function processWorkspaceDeletions() {
  if (workspaceDeletionRunning || workerShuttingDown) return;
  workspaceDeletionRunning = true;
  try {
    const result = await processWorkspaceDeletionBatch(prisma);
    if (result.completed) console.info("[worker] A workspace deletion completed after provider and billing reconciliation.");
    else if (result.blocked) console.warn("[worker] A workspace deletion is blocked pending manual credential revocation or review.");
    else if (result.deferred) console.info("[worker] Workspace deletion deferred until active runs or transient external operations finish.");
  } catch (error) {
    console.error("[worker] Workspace deletion processor failed:", error instanceof Error ? error.message : "Unknown error");
  } finally {
    workspaceDeletionRunning = false;
  }
}
const workspaceDeletionTimer = setInterval(() => void processWorkspaceDeletions(), 15_000);
workspaceDeletionTimer.unref();
void processWorkspaceDeletions();

async function shutdown(signal: string) {
  console.info(`[worker] ${signal} received; closing gracefully`);
  workerShuttingDown = true;
  clearInterval(recoveryTimer);
  clearInterval(workspaceDeletionTimer);
  clearInterval(workerHeartbeatTimer);
  clearInterval(outboxTimer);
  clearInterval(pgmqTimer);
  clearInterval(scheduleSyncTimer);
  const pgmqTasks = [pgmqStartupTask, pgmqPollTask].filter((task): task is Promise<void> => task !== null);
  await Promise.allSettled(pgmqTasks);
  await scheduleWorker.close();
  await getScheduleQueue().close();
  if (worker) await worker.close();
  await dispatchQueue.close();
  await prisma.$disconnect();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
