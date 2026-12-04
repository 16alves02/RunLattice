import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { decryptSecret } from "@/lib/secrets";
import { getStripe } from "@/lib/stripe";
import { syncWorkflowSchedule } from "@/lib/schedule";

type InventoryStatus = "PENDING" | "REVOKED" | "MANUAL_REQUIRED";
type InventoryEntry = {
  connectionId: string;
  provider: string;
  name: string;
  credentialsCiphertext: string;
  encryptionContext: string;
  status: InventoryStatus;
};

class PermanentDeletionError extends Error {}

function parseInventory(value: Prisma.JsonValue): InventoryEntry[] {
  if (!Array.isArray(value)) throw new PermanentDeletionError("Workspace deletion inventory is invalid.");
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new PermanentDeletionError("Workspace deletion inventory contains an invalid entry.");
    }
    const record = item as unknown as Record<string, Prisma.JsonValue>;
    if (typeof record.connectionId !== "string" || typeof record.provider !== "string"
      || typeof record.name !== "string" || typeof record.credentialsCiphertext !== "string"
      || typeof record.encryptionContext !== "string"
      || !["PENDING", "REVOKED", "MANUAL_REQUIRED"].includes(String(record.status))) {
      throw new PermanentDeletionError("Workspace deletion inventory contains an invalid entry.");
    }
    return {
      connectionId: record.connectionId,
      provider: record.provider,
      name: record.name,
      credentialsCiphertext: record.credentialsCiphertext,
      encryptionContext: record.encryptionContext,
      status: record.status as InventoryStatus,
    };
  });
}

function parseCredentials(ciphertext: string, context: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(decryptSecret(ciphertext, context));
  } catch {
    throw new PermanentDeletionError("A stored provider credential could not be decrypted; local data was retained.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PermanentDeletionError("A stored provider credential is invalid; local data was retained.");
  }
  return value as Record<string, unknown>;
}

async function revokeGoogle(refreshToken: string) {
  const response = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshToken }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Google token revocation could not be confirmed.");
}

async function revokeSlackToken(token: string) {
  const response = await fetch("https://slack.com/api/auth.revoke", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Slack token revocation could not be confirmed.");
  const result: unknown = await response.json();
  if (result && typeof result === "object" && "ok" in result && result.ok === true
    && "revoked" in result && result.revoked === true) return;
  if (result && typeof result === "object" && "error" in result && result.error === "invalid_auth") return;
  throw new Error("Slack token revocation could not be confirmed.");
}

async function revokeDiscordWebhook(webhookUrl: string) {
  let url: URL;
  try { url = new URL(webhookUrl); }
  catch { throw new PermanentDeletionError("A Discord webhook URL is invalid; local data was retained."); }
  if (url.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(url.hostname)
    || !url.pathname.startsWith("/api/webhooks/") || url.username || url.password || url.search || url.hash) {
    throw new PermanentDeletionError("A Discord webhook URL failed the provider safety check; local data was retained.");
  }
  const response = await fetch(url, {
    method: "DELETE",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok && response.status !== 404) throw new Error("Discord webhook revocation could not be confirmed.");
}

async function claimDeletion(database: PrismaClient, now: Date) {
  const token = randomUUID();
  return database.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<Array<{ organizationId: string }>>`
      SELECT "organizationId"
      FROM "WorkspaceDeletion"
      WHERE "status" IN ('REQUESTED', 'PROCESSING')
        AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < ${now})
      ORDER BY "requestedAt" ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;
    const row = rows[0];
    if (!row) return null;
    const updated = await transaction.workspaceDeletion.updateMany({
      where: {
        organizationId: row.organizationId,
        status: { in: ["REQUESTED", "PROCESSING"] },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }],
      },
      data: {
        status: "PROCESSING",
        leaseToken: token,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
        lastError: null,
      },
    });
    if (updated.count !== 1) return null;
    const deletion = await transaction.workspaceDeletion.findUnique({
      where: { organizationId: row.organizationId },
      select: { organizationId: true, requestedAt: true, attempts: true, stripeCustomerId: true, stripeSubscriptionId: true, stripeCheckoutSessionId: true, stripeReconciledAt: true, portalSessionRequestedAt: true, schedulesRemovedAt: true, providerRevocationInventory: true },
    });
    return deletion ? { ...deletion, leaseToken: token } : null;
  });
}

async function renewDeletionLease(database: PrismaClient, organizationId: string, leaseToken: string) {
  const renewed = await database.workspaceDeletion.updateMany({
    where: { organizationId, leaseToken, status: "PROCESSING" },
    data: { leaseExpiresAt: new Date(Date.now() + 120_000) },
  });
  if (renewed.count !== 1) throw new Error("Workspace deletion lease was lost.");
}

async function deferDeletion(database: PrismaClient, organizationId: string, leaseToken: string, message: string, delayMs = 30_000) {
  await database.workspaceDeletion.updateMany({
    where: { organizationId, leaseToken, status: "PROCESSING" },
    data: {
      status: "REQUESTED",
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: new Date(Date.now() + delayMs),
      lastError: message,
    },
  });
}

async function retryDeletion(database: PrismaClient, organizationId: string, leaseToken: string, message: string) {
  await database.workspaceDeletion.updateMany({
    where: { organizationId, leaseToken, status: "PROCESSING" },
    data: {
      status: "REQUESTED",
      attempts: { increment: 1 },
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: new Date(Date.now() + 60_000),
      lastError: message,
    },
  });
}

async function blockDeletion(database: PrismaClient, organizationId: string, leaseToken: string, message: string) {
  await database.workspaceDeletion.updateMany({
    where: { organizationId, leaseToken, status: "PROCESSING" },
    data: {
      status: "BLOCKED",
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      lastError: message,
    },
  });
}

async function cancelStripeResources(input: {
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripeCheckoutSessionId: string | null;
  organizationId: string;
  renewLease: () => Promise<void>;
}) {
  if (!input.stripeCustomerId && !input.stripeSubscriptionId && !input.stripeCheckoutSessionId) return;
  const stripe = getStripe();
  const subscriptionIds = new Set<string>();
  let stripeCustomerDeleted = false;
  if (input.stripeCustomerId) {
    await input.renewLease();
    const customer = await stripe.customers.retrieve(input.stripeCustomerId);
    stripeCustomerDeleted = "deleted" in customer && customer.deleted === true;
    if (!("deleted" in customer) && customer.metadata.organizationId !== input.organizationId) {
      throw new PermanentDeletionError("Stripe customer does not match the retained workspace identity.");
    }
  }
  if (input.stripeSubscriptionId) subscriptionIds.add(input.stripeSubscriptionId);
  await input.renewLease();
  if (input.stripeCustomerId && !stripeCustomerDeleted) {
    let exhaustedOpenSessions = false;
    for (let pageNumber = 0; pageNumber <= 20; pageNumber += 1) {
      await input.renewLease();
      const page = await stripe.checkout.sessions.list({
        customer: input.stripeCustomerId,
        status: "open",
        limit: 100,
      });
      if (page.data.length === 0) {
        exhaustedOpenSessions = true;
        break;
      }
      if (pageNumber === 20) throw new Error("Too many open Stripe Checkout sessions to reconcile safely.");
      for (const session of page.data) {
        await input.renewLease();
        try {
          await stripe.checkout.sessions.expire(session.id);
        } catch (error) {
          const currentSession = await stripe.checkout.sessions.retrieve(session.id);
          if (currentSession.status === "open") throw error;
          if (currentSession.status === "complete" && currentSession.subscription) {
            subscriptionIds.add(typeof currentSession.subscription === "string" ? currentSession.subscription : currentSession.subscription.id);
          }
        }
      }
    }
    if (!exhaustedOpenSessions) throw new Error("Too many open Stripe Checkout sessions to reconcile safely.");
  }
  if (input.stripeCheckoutSessionId) {
    await input.renewLease();
    const session = await stripe.checkout.sessions.retrieve(input.stripeCheckoutSessionId);
    const sessionOrganizationId = session.metadata?.organizationId;
    const sessionClientReferenceId = session.client_reference_id;
    if ((!sessionOrganizationId && !sessionClientReferenceId)
      || (sessionOrganizationId && sessionOrganizationId !== input.organizationId)
      || (sessionClientReferenceId && sessionClientReferenceId !== input.organizationId)) {
      throw new PermanentDeletionError("Stripe checkout session does not match the retained workspace identity.");
    }
    const sessionCustomerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
    if (input.stripeCustomerId && sessionCustomerId !== input.stripeCustomerId) {
      throw new PermanentDeletionError("Stripe checkout session does not match the retained workspace customer.");
    }
    if (session.status === "open") {
      try {
        await stripe.checkout.sessions.expire(input.stripeCheckoutSessionId);
      } catch (error) {
        const currentSession = await stripe.checkout.sessions.retrieve(input.stripeCheckoutSessionId);
        if (currentSession.status === "open") throw error;
        if (currentSession.status === "complete" && currentSession.subscription) {
          subscriptionIds.add(typeof currentSession.subscription === "string" ? currentSession.subscription : currentSession.subscription.id);
        }
      }
    } else if (session.status === "complete" && typeof session.subscription === "string") {
      subscriptionIds.add(session.subscription);
    } else if (session.status === "complete" && session.subscription && typeof session.subscription === "object") {
      subscriptionIds.add(session.subscription.id);
    }
  }
  // The customer may have completed checkout after the deletion request took its snapshot.
  if (input.stripeCustomerId && !stripeCustomerDeleted) {
    let startingAfter: string | undefined;
    while (true) {
      await input.renewLease();
      const page = await stripe.subscriptions.list({
        customer: input.stripeCustomerId,
        status: "all",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      for (const subscription of page.data) subscriptionIds.add(subscription.id);
      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
  }
  for (const subscriptionId of subscriptionIds) {
    await input.renewLease();
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const subscriptionCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
    if (!input.stripeCustomerId && subscription.metadata.organizationId !== input.organizationId) {
      throw new PermanentDeletionError("Stripe subscription does not match the retained workspace identity.");
    }
    if (input.stripeCustomerId && subscriptionCustomerId !== input.stripeCustomerId) {
      throw new PermanentDeletionError("Stripe subscription does not match the retained workspace customer.");
    }
    if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired") {
      await stripe.subscriptions.cancel(subscriptionId);
    }
    const verified = await stripe.subscriptions.retrieve(subscriptionId);
    if (verified.status !== "canceled" && verified.status !== "incomplete_expired") {
      throw new Error("Stripe subscription cancellation could not be verified.");
    }
  }
}

async function processInventoryEntry(
  database: PrismaClient,
  organizationId: string,
  leaseToken: string,
  inventory: InventoryEntry[],
  entry: InventoryEntry,
) {
  await database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const deletion = await transaction.workspaceDeletion.findUnique({
      where: { organizationId },
      select: { leaseToken: true, status: true },
    });
    if (!deletion || deletion.status !== "PROCESSING" || deletion.leaseToken !== leaseToken) {
      throw new Error("Workspace deletion lease was lost.");
    }

    const current = entry.connectionId.startsWith("ai:")
      ? null
      : await transaction.integrationConnection.findFirst({
          where: { id: entry.connectionId, organizationId },
          select: { id: true, provider: true, name: true, credentialsCiphertext: true },
        });

    if (current && current.provider !== entry.provider) {
      throw new PermanentDeletionError("An integration connection changed provider during workspace deletion.");
    }

    if (entry.provider === "google" && current) {
      const identityLockKey = `google-account:${entry.name}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identityLockKey}, 0))`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${entry.connectionId}, 0))`;
      const shared = await transaction.integrationConnection.count({
        where: { provider: "google", name: entry.name, id: { not: entry.connectionId } },
      });
      if (shared === 0) {
        const credentials = parseCredentials(current.credentialsCiphertext, entry.encryptionContext);
        if (typeof credentials.refreshToken !== "string" || !credentials.refreshToken) {
          throw new PermanentDeletionError("A Google connection has no usable refresh token; local data was retained.");
        }
        await revokeGoogle(credentials.refreshToken);
      }
      const removed = await transaction.integrationConnection.deleteMany({
        where: { id: entry.connectionId, organizationId, provider: "google", credentialsCiphertext: current.credentialsCiphertext },
      });
      if (removed.count !== 1) throw new Error("The Google connection changed during workspace deletion.");
    } else if (entry.provider === "slack" && current) {
      const teamId = /\((T[A-Z0-9]{8,})\)$/.exec(entry.name)?.[1];
      if (!teamId) throw new PermanentDeletionError("A Slack workspace identity is invalid; local data was retained.");
      const identityLockKey = `slack-team:${teamId}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identityLockKey}, 0))`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${entry.connectionId}, 0))`;
      const shared = await transaction.integrationConnection.count({
        where: { provider: "slack", name: { endsWith: `(${teamId})` }, id: { not: entry.connectionId } },
      });
      if (shared === 0) {
        const credentials = parseCredentials(current.credentialsCiphertext, entry.encryptionContext);
        if (typeof credentials.accessToken !== "string" || !credentials.accessToken) {
          throw new PermanentDeletionError("A Slack connection has no usable access token; local data was retained.");
        }
        if (typeof credentials.refreshToken === "string" && credentials.refreshToken) {
          await revokeSlackToken(credentials.refreshToken);
        }
        const accessExpired = typeof credentials.expiresAt === "string"
          && Number.isFinite(Date.parse(credentials.expiresAt)) && Date.parse(credentials.expiresAt) <= Date.now();
        if (!accessExpired) await revokeSlackToken(credentials.accessToken);
      }
      const removed = await transaction.integrationConnection.deleteMany({
        where: { id: entry.connectionId, organizationId, provider: "slack", credentialsCiphertext: current.credentialsCiphertext },
      });
      if (removed.count !== 1) throw new Error("The Slack connection changed during workspace deletion.");
    } else if (entry.provider === "discord" && current) {
      const credentials = parseCredentials(current.credentialsCiphertext, entry.encryptionContext);
      if (typeof credentials.webhookUrl !== "string" || !credentials.webhookUrl) {
        throw new PermanentDeletionError("A Discord connection has no usable webhook URL; local data was retained.");
      }
      await revokeDiscordWebhook(credentials.webhookUrl);
      const removed = await transaction.integrationConnection.deleteMany({
        where: { id: entry.connectionId, organizationId, provider: "discord", credentialsCiphertext: current.credentialsCiphertext },
      });
      if (removed.count !== 1) throw new Error("The Discord connection changed during workspace deletion.");
    } else if (entry.provider === "http" || entry.provider.startsWith("ai:") || (current && !["google", "slack", "discord"].includes(entry.provider))) {
      // User-owned API keys cannot be revoked safely without provider-specific APIs.
      // Keep the encrypted material and block final deletion until the owner confirms revocation.
      inventory = inventory.map((item) => item.connectionId === entry.connectionId
        ? { ...item, status: "MANUAL_REQUIRED" as const }
        : item);
    } else if (current) {
      inventory = inventory.map((item) => item.connectionId === entry.connectionId
        ? { ...item, status: "MANUAL_REQUIRED" as const }
        : item);
    }

    if (entry.status !== "MANUAL_REQUIRED" && !entry.connectionId.startsWith("ai:") && !current) {
      inventory = inventory.map((item) => item.connectionId === entry.connectionId
        ? { ...item, status: "REVOKED" as const }
        : item);
    } else if (entry.provider === "google" || entry.provider === "slack" || entry.provider === "discord") {
      inventory = inventory.map((item) => item.connectionId === entry.connectionId
        ? { ...item, status: "REVOKED" as const }
        : item);
    }

    const saved = await transaction.workspaceDeletion.updateMany({
      where: { organizationId, leaseToken, status: "PROCESSING" },
      data: { providerRevocationInventory: inventory as unknown as Prisma.InputJsonValue, leaseExpiresAt: new Date(Date.now() + 120_000) },
    });
    if (saved.count !== 1) throw new Error("Workspace deletion inventory lease was lost.");
  }, { maxWait: 10_000, timeout: 25_000 });
}

async function removeWorkspaceSchedules(database: PrismaClient, organizationId: string, renewLease: () => Promise<void>) {
  const workflows = await database.workflow.findMany({
    where: { organizationId, triggerType: "SCHEDULE" },
    select: { id: true },
  });
  for (const workflow of workflows) {
    await renewLease();
    await syncWorkflowSchedule({
      workflowId: workflow.id,
      status: "PAUSED",
      triggerType: "SCHEDULE",
      definition: { nodes: [], edges: [] },
    });
  }
}

async function deleteWorkspaceRunBatch(database: PrismaClient, organizationId: string, leaseToken: string) {
  const batch = await database.workflowRun.findMany({
    where: { workflow: { organizationId } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
    select: { id: true },
  });
  if (batch.length === 0) return 0;
  return database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const deletion = await transaction.workspaceDeletion.findUnique({ where: { organizationId }, select: { status: true, leaseToken: true } });
    if (!deletion || deletion.status !== "PROCESSING" || deletion.leaseToken !== leaseToken) return null;
    const activeRuns = await transaction.workflowRun.count({ where: { workflow: { organizationId }, status: { in: ["QUEUED", "RUNNING"] } } });
    if (activeRuns > 0) return null;
    const renewed = await transaction.workspaceDeletion.updateMany({
      where: { organizationId, leaseToken, status: "PROCESSING" },
      data: { leaseExpiresAt: new Date(Date.now() + 120_000) },
    });
    if (renewed.count !== 1) return null;
    const deleted = await transaction.workflowRun.deleteMany({ where: { id: { in: batch.map((run) => run.id) }, workflow: { organizationId } } });
    return deleted.count;
  }, { maxWait: 10_000, timeout: 25_000 });
}

async function deleteWorkspaceWebhookBatch(database: PrismaClient, organizationId: string, leaseToken: string) {
  const batch = await database.webhookDelivery.findMany({
    where: { workflow: { organizationId } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 250,
    select: { id: true },
  });
  if (batch.length === 0) return 0;
  return database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const deletion = await transaction.workspaceDeletion.findUnique({ where: { organizationId }, select: { status: true, leaseToken: true } });
    if (!deletion || deletion.status !== "PROCESSING" || deletion.leaseToken !== leaseToken) return null;
    const activeRuns = await transaction.workflowRun.count({ where: { workflow: { organizationId }, status: { in: ["QUEUED", "RUNNING"] } } });
    if (activeRuns > 0) return null;
    const renewed = await transaction.workspaceDeletion.updateMany({
      where: { organizationId, leaseToken, status: "PROCESSING" },
      data: { leaseExpiresAt: new Date(Date.now() + 120_000) },
    });
    if (renewed.count !== 1) return null;
    const deleted = await transaction.webhookDelivery.deleteMany({ where: { id: { in: batch.map((delivery) => delivery.id) }, workflow: { organizationId } } });
    return deleted.count;
  }, { maxWait: 10_000, timeout: 25_000 });
}

async function deleteWorkspaceWorkflowBatch(database: PrismaClient, organizationId: string, leaseToken: string) {
  const batch = await database.workflow.findMany({
    where: { organizationId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 10,
    select: { id: true },
  });
  if (batch.length === 0) return 0;
  return database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const deletion = await transaction.workspaceDeletion.findUnique({ where: { organizationId }, select: { status: true, leaseToken: true } });
    if (!deletion || deletion.status !== "PROCESSING" || deletion.leaseToken !== leaseToken) return null;
    const activeRuns = await transaction.workflowRun.count({ where: { workflow: { organizationId }, status: { in: ["QUEUED", "RUNNING"] } } });
    if (activeRuns > 0) return null;
    const renewed = await transaction.workspaceDeletion.updateMany({
      where: { organizationId, leaseToken, status: "PROCESSING" },
      data: { leaseExpiresAt: new Date(Date.now() + 120_000) },
    });
    if (renewed.count !== 1) return null;
    const deleted = await transaction.workflow.deleteMany({ where: { id: { in: batch.map((workflow) => workflow.id) }, organizationId } });
    return deleted.count;
  }, { maxWait: 10_000, timeout: 25_000 });
}

async function finalizeDeletion(database: PrismaClient, organizationId: string, leaseToken: string) {
  return database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const deletion = await transaction.workspaceDeletion.findUnique({
      where: { organizationId },
      select: { status: true, leaseToken: true, requestedAt: true, portalSessionRequestedAt: true, providerRevocationInventory: true },
    });
    if (!deletion || deletion.status !== "PROCESSING" || deletion.leaseToken !== leaseToken) return "lease_lost" as const;

    const inventory = parseInventory(deletion.providerRevocationInventory);
    if (inventory.some((entry) => entry.status !== "REVOKED")) return "manual_required" as const;

    const activeRuns = await transaction.workflowRun.count({
      where: { workflow: { organizationId }, status: { in: ["QUEUED", "RUNNING"] } },
    });
    const activeAIReservations = await transaction.aiUsageEvent.count({ where: { organizationId, status: "RESERVED" } });
    if (activeRuns > 0 || activeAIReservations > 0) return "active_runs" as const;
    const [remainingWorkflows, remainingRuns, remainingWebhookDeliveries] = await Promise.all([
      transaction.workflow.count({ where: { organizationId } }),
      transaction.workflowRun.count({ where: { workflow: { organizationId } } }),
      transaction.webhookDelivery.count({ where: { workflow: { organizationId } } }),
    ]);
    if (remainingWorkflows > 0 || remainingRuns > 0 || remainingWebhookDeliveries > 0) return "workspace_data_remaining" as const;
    const billingGraceEndsAt = Math.max(
      deletion.requestedAt.getTime() + 10 * 60_000,
      (deletion.portalSessionRequestedAt?.getTime() ?? 0) + 6 * 60_000,
    );
    if (Date.now() < billingGraceEndsAt) return "grace_period" as const;

    const organization = await transaction.organization.findUnique({
      where: { id: organizationId },
      select: { status: true },
    });
    if (organization && organization.status !== "DELETING") return "workspace_state_changed" as const;
    if (organization) await transaction.organization.delete({ where: { id: organizationId } });

    const completed = await transaction.workspaceDeletion.updateMany({
      where: { organizationId, leaseToken, status: "PROCESSING" },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        providerRevocationInventory: [],
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        lastError: null,
      },
    });
    if (completed.count !== 1) throw new Error("Workspace deletion completion could not be committed.");
    return "completed" as const;
  }, { maxWait: 10_000, timeout: 30_000 });
}

export async function processWorkspaceDeletionBatch(database: PrismaClient) {
  const deletion = await claimDeletion(database, new Date());
  if (!deletion) return { claimed: false, completed: false, blocked: false, deferred: false };

  const { organizationId, leaseToken, attempts } = deletion;
  try {
    const staleReservationCutoff = new Date(Date.now() - 5 * 60_000);
    await database.aiUsageEvent.updateMany({
      where: { organizationId, status: "RESERVED", createdAt: { lt: staleReservationCutoff } },
      data: { status: "FAILED" },
    });
    const [activeRuns, activeAIReservations] = await Promise.all([
      database.workflowRun.count({ where: { workflow: { organizationId }, status: { in: ["QUEUED", "RUNNING"] } } }),
      database.aiUsageEvent.count({ where: { organizationId, status: "RESERVED" } }),
    ]);
    if (activeRuns > 0 || activeAIReservations > 0) {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for already-running workflow executions to finish.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    const pendingCheckout = await database.billingCustomer.findFirst({
      where: {
        organizationId,
        checkoutRequestId: { not: null },
        checkoutSessionId: null,
        checkoutRequestedAt: { gt: new Date(Date.now() - 5 * 60_000) },
      },
      select: { id: true },
    });
    if (pendingCheckout) {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for an in-flight Stripe Checkout session to finish or expire.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }

    const billingGraceEndsAt = Math.max(
      deletion.requestedAt.getTime() + 10 * 60_000,
      (deletion.portalSessionRequestedAt?.getTime() ?? 0) + 6 * 60_000,
    );
    const finalScheduleRemovalDue = Date.now() >= billingGraceEndsAt
      && (!deletion.schedulesRemovedAt || deletion.schedulesRemovedAt.getTime() < billingGraceEndsAt);
    if (!deletion.schedulesRemovedAt || finalScheduleRemovalDue) {
      await removeWorkspaceSchedules(database, organizationId, () => renewDeletionLease(database, organizationId, leaseToken));
      const schedulesRemoved = await database.workspaceDeletion.updateMany({
        where: { organizationId, leaseToken, status: "PROCESSING" },
        data: { schedulesRemovedAt: new Date(), leaseExpiresAt: new Date(Date.now() + 120_000) },
      });
      if (schedulesRemoved.count !== 1) throw new Error("Workspace deletion lease was lost after schedule removal.");
    }

    const finalReconciliationDone = Boolean(deletion.stripeReconciledAt && deletion.stripeReconciledAt.getTime() >= billingGraceEndsAt);
    const finalReconciliationDue = Date.now() >= billingGraceEndsAt && !finalReconciliationDone;
    const stripeResourcesExist = Boolean(deletion.stripeCustomerId || deletion.stripeSubscriptionId || deletion.stripeCheckoutSessionId);
    const stripeReconciliationDue = stripeResourcesExist && (!deletion.stripeReconciledAt
      || (!finalReconciliationDone && Date.now() - deletion.stripeReconciledAt.getTime() >= 60_000) || finalReconciliationDue);
    if (stripeReconciliationDue) {
      await cancelStripeResources({
        organizationId,
        stripeCustomerId: deletion.stripeCustomerId,
        stripeSubscriptionId: deletion.stripeSubscriptionId,
        stripeCheckoutSessionId: deletion.stripeCheckoutSessionId,
        renewLease: () => renewDeletionLease(database, organizationId, leaseToken),
      });
      const reconciled = await database.workspaceDeletion.updateMany({
        where: { organizationId, leaseToken, status: "PROCESSING" },
        data: { stripeReconciledAt: new Date(), leaseExpiresAt: new Date(Date.now() + 120_000) },
      });
      if (reconciled.count !== 1) throw new Error("Workspace deletion lease was lost after Stripe reconciliation.");
    }

    let inventory = parseInventory(deletion.providerRevocationInventory);
    for (const entry of inventory) {
      if (entry.status !== "PENDING") continue;
      await renewDeletionLease(database, organizationId, leaseToken);
      await processInventoryEntry(database, organizationId, leaseToken, inventory, entry);
      const latest = await database.workspaceDeletion.findUnique({
        where: { organizationId },
        select: { providerRevocationInventory: true },
      });
      if (!latest) throw new Error("Workspace deletion record disappeared during provider revocation.");
      inventory = parseInventory(latest.providerRevocationInventory);
    }

    if (inventory.some((entry) => entry.status === "MANUAL_REQUIRED")) {
      await blockDeletion(database, organizationId, leaseToken, "Manual revocation is required for one or more user-owned API credentials. Revoke them at their provider, then confirm each item.");
      return { claimed: true, completed: false, blocked: true, deferred: false };
    }

    const runBatch = await deleteWorkspaceRunBatch(database, organizationId, leaseToken);
    if (runBatch === null) {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for active workflow executions or a current deletion lease.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (runBatch > 0) {
      await deferDeletion(database, organizationId, leaseToken, `Removing workflow run history in batches (${runBatch} removed).`, 1_000);
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }

    const webhookBatch = await deleteWorkspaceWebhookBatch(database, organizationId, leaseToken);
    if (webhookBatch === null) {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for active workflow executions or a current deletion lease.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (webhookBatch > 0) {
      await deferDeletion(database, organizationId, leaseToken, `Removing webhook delivery history in batches (${webhookBatch} removed).`, 1_000);
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }

    const workflowBatch = await deleteWorkspaceWorkflowBatch(database, organizationId, leaseToken);
    if (workflowBatch === null) {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for active workflow executions or a current deletion lease.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (workflowBatch > 0) {
      await deferDeletion(database, organizationId, leaseToken, `Removing workflow definitions in batches (${workflowBatch} removed).`, 1_000);
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }

    const result = await finalizeDeletion(database, organizationId, leaseToken);
    if (result === "completed") return { claimed: true, completed: true, blocked: false, deferred: false };
    if (result === "active_runs") {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for already-running workflow executions to finish.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (result === "grace_period") {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for in-flight billing sessions and portal links to expire before final deletion.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (result === "manual_required") {
      await blockDeletion(database, organizationId, leaseToken, "Manual provider revocation is required before local workspace data can be removed.");
      return { claimed: true, completed: false, blocked: true, deferred: false };
    }
    if (result === "workspace_data_remaining") {
      await deferDeletion(database, organizationId, leaseToken, "Waiting for workspace workflow data to finish deleting.");
      return { claimed: true, completed: false, blocked: false, deferred: true };
    }
    if (result !== "lease_lost") {
      await blockDeletion(database, organizationId, leaseToken, "Workspace state changed unexpectedly; manual review is required.");
      return { claimed: true, completed: false, blocked: true, deferred: false };
    }
    return { claimed: true, completed: false, blocked: false, deferred: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Workspace deletion failed.";
    if (error instanceof PermanentDeletionError || attempts >= 4) {
      await blockDeletion(database, organizationId, leaseToken, message);
      return { claimed: true, completed: false, blocked: true, deferred: false };
    }
    await retryDeletion(database, organizationId, leaseToken, message);
    return { claimed: true, completed: false, blocked: false, deferred: true };
  }
}
