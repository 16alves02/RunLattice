import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";

type DeletionInventoryEntry = {
  connectionId: string;
  provider: string;
  name: string;
  credentialsCiphertext: string;
  encryptionContext: string;
  status: "PENDING" | "REVOKED" | "MANUAL_REQUIRED";
};

export function attestManualCredentialRevocation(inventory: Prisma.JsonValue, connectionId: string) {
  if (!Array.isArray(inventory)) return { matched: false, inventory: inventory as Prisma.InputJsonValue };
  const updated = inventory.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, Prisma.JsonValue>;
    if (record.connectionId !== connectionId || record.status !== "MANUAL_REQUIRED") return item;
    return { ...record, status: "REVOKED" };
  });
  const matched = updated.some((item) => item && typeof item === "object" && !Array.isArray(item)
    && "connectionId" in item && item.connectionId === connectionId && "status" in item && item.status === "REVOKED");
  return { matched, inventory: updated as unknown as Prisma.InputJsonValue };
}

type WorkspaceDeletionRequestResult =
  | { accepted: true; alreadyRequested: boolean }
  | { accepted: false; reason: "not_found" | "owner_required" };

export async function requestWorkspaceDeletion(input: {
  organizationId: string;
  userId: string;
  now?: Date;
}, database: PrismaClient = prisma): Promise<WorkspaceDeletionRequestResult> {
  const now = input.now ?? new Date();

  return database.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.organizationId}, 0))`;

    const organization = await transaction.organization.findUnique({
      where: { id: input.organizationId },
      select: { id: true, status: true },
    });
    if (!organization) return { accepted: false as const, reason: "not_found" as const };

    const membership = await transaction.member.findFirst({
      where: { organizationId: input.organizationId, userId: input.userId },
      select: { role: true },
    });
    if (!membership || !membership.role.split(",").some((role) => role.trim() === "owner")) {
      return { accepted: false as const, reason: "owner_required" as const };
    }

    const existing = await transaction.workspaceDeletion.findUnique({
      where: { organizationId: input.organizationId },
      select: { status: true },
    });
    if (existing) return { accepted: true as const, alreadyRequested: true };

    const [customer, subscription, connections, aiCredentials] = await Promise.all([
      transaction.billingCustomer.findUnique({
        where: { organizationId: input.organizationId },
        select: { stripeCustomerId: true, checkoutSessionId: true },
      }),
      transaction.billingSubscription.findUnique({
        where: { organizationId: input.organizationId },
        select: { stripeCustomerId: true, stripeSubscriptionId: true },
      }),
      transaction.integrationConnection.findMany({
        where: { organizationId: input.organizationId },
        select: { id: true, provider: true, name: true, credentialsCiphertext: true },
        orderBy: { createdAt: "asc" },
      }),
      transaction.aIProviderCredential.findMany({
        where: { organizationId: input.organizationId },
        select: { id: true, provider: true, model: true },
        orderBy: { createdAt: "asc" },
      }),
    ]);

    const inventory: DeletionInventoryEntry[] = connections.map((connection) => ({
      connectionId: connection.id,
      provider: connection.provider,
      name: connection.name,
      credentialsCiphertext: connection.credentialsCiphertext,
      encryptionContext: `${input.organizationId}:${connection.provider}`,
      status: connection.provider === "http" ? "MANUAL_REQUIRED" : "PENDING",
    }));
    for (const credential of aiCredentials) {
      inventory.push({
        connectionId: `ai:${credential.id}`,
        provider: `ai:${credential.provider}`,
        name: credential.model,
        credentialsCiphertext: "",
        encryptionContext: "",
        status: "MANUAL_REQUIRED",
      });
    }

    const changed = await transaction.organization.updateMany({
      where: { id: input.organizationId, status: "ACTIVE" },
      data: { status: "DELETING", deletionRequestedAt: now },
    });
    if (changed.count !== 1) {
      const current = await transaction.workspaceDeletion.findUnique({
        where: { organizationId: input.organizationId },
        select: { status: true },
      });
      if (current) return { accepted: true as const, alreadyRequested: true };
      return { accepted: false as const, reason: "not_found" as const };
    }

    await transaction.workflow.updateMany({
      where: { organizationId: input.organizationId, status: "ACTIVE" },
      data: { status: "PAUSED" },
    });
    await transaction.workflowRun.updateMany({
      where: { workflow: { organizationId: input.organizationId }, status: "QUEUED" },
      data: {
        status: "CANCELLED",
        finishedAt: now,
        error: "Workspace deletion was requested; queued execution was cancelled.",
      },
    });
    await transaction.$executeRaw`
      UPDATE "WorkflowRunContinuation" c
      SET "status" = 'FAILED',
          "completedAt" = ${now},
          "claimToken" = NULL,
          "lastError" = 'Workspace deletion was requested; queued execution was cancelled.'
      FROM "WorkflowRun" r
      INNER JOIN "Workflow" w ON w."id" = r."workflowId"
      WHERE c."runId" = r."id"
        AND w."organizationId" = ${input.organizationId}
        AND r."status" = 'CANCELLED'
        AND c."status" IN ('PENDING', 'DISPATCHED')
    `;

    await transaction.workspaceDeletion.create({
      data: {
        organizationId: input.organizationId,
        requestedByUserId: input.userId,
        status: "REQUESTED",
        requestedAt: now,
        stripeCustomerId: customer?.stripeCustomerId ?? subscription?.stripeCustomerId ?? null,
        stripeSubscriptionId: subscription?.stripeSubscriptionId ?? null,
        stripeCheckoutSessionId: customer?.checkoutSessionId ?? null,
        providerRevocationInventory: inventory as unknown as Prisma.InputJsonValue,
        attempts: 0,
        nextAttemptAt: now,
      },
    });

    return { accepted: true as const, alreadyRequested: false };
  }, { maxWait: 10_000, timeout: 20_000 });
}
