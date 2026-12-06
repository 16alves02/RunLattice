import { describe, expect, it, vi } from "vitest";
import { processWorkspaceDeletionBatch } from "@/lib/workspace-deletion-worker";

function createDatabase(input: {
  inventory?: unknown[];
  activeRuns?: number;
  activeAIReservations?: number;
  runs?: Array<{ id: string }>;
  pendingCheckout?: boolean;
} = {}) {
  const deletion = {
    organizationId: "workspace-1",
    status: "PROCESSING" as string,
    requestedAt: new Date(Date.now() - 11 * 60_000),
    stripeReconciledAt: null,
    schedulesRemovedAt: null,
    attempts: 1,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripeCheckoutSessionId: null,
    providerRevocationInventory: input.inventory ?? [],
    leaseToken: "lease-before-claim",
  };

  // Model the database row changing when claimDeletion assigns its fresh lease.
  const updateMany = vi.fn(async (args: { data?: Record<string, unknown> }) => {
    if (args.data) Object.assign(deletion, args.data);
    return { count: 1 };
  });
  const findUnique = vi.fn(async () => ({ ...deletion }));
  const transaction = {
    $queryRaw: vi.fn().mockResolvedValue([{ organizationId: "workspace-1" }]),
    workspaceDeletion: { updateMany, findUnique },
    workflowRun: {
      count: vi.fn().mockResolvedValue(input.activeRuns ?? 0),
      deleteMany: vi.fn().mockResolvedValue({ count: input.runs?.length ?? 0 }),
    },
    workflow: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    webhookDelivery: { count: vi.fn().mockResolvedValue(0) },
    aiUsageEvent: { count: vi.fn().mockResolvedValue(input.activeAIReservations ?? 0) },
    organization: {
      findUnique: vi.fn().mockResolvedValue({ status: "DELETING" }),
      delete: vi.fn().mockResolvedValue({ id: "workspace-1" }),
    },
  };
  const database = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    workspaceDeletion: { updateMany },
    billingCustomer: { findFirst: vi.fn().mockResolvedValue(input.pendingCheckout ? { id: "billing-customer-1" } : null) },
    workflowRun: {
      count: vi.fn().mockResolvedValue(input.activeRuns ?? 0),
      findMany: vi.fn().mockResolvedValue(input.runs ?? []),
    },
    workflow: { findMany: vi.fn().mockResolvedValue([]) },
    webhookDelivery: { findMany: vi.fn().mockResolvedValue([]) },
    aiUsageEvent: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(input.activeAIReservations ?? 0),
    },
  };
  return { database, transaction };
}

describe("workspace deletion worker", () => {
  it("deletes the organization only after the durable tombstone is claimed and reconciled", async () => {
    const { database, transaction } = createDatabase();

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: true, blocked: false, deferred: false });
    expect(transaction.organization.delete).toHaveBeenCalledWith({ where: { id: "workspace-1" } });
    expect(transaction.workflow.count).toHaveBeenCalledWith({ where: { organizationId: "workspace-1" } });
    expect(transaction.workspaceDeletion.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "workspace-1", leaseToken: expect.any(String), status: "PROCESSING" },
      data: expect.objectContaining({ status: "COMPLETED", providerRevocationInventory: [] }),
    }));
  });

  it("defers deletion while workflow runs are still active", async () => {
    const { database } = createDatabase({ activeRuns: 1 });

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: false, blocked: false, deferred: true });
    expect(database.workspaceDeletion.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "workspace-1", leaseToken: expect.any(String), status: "PROCESSING" },
      data: expect.objectContaining({ status: "REQUESTED" }),
    }));
  });

  it("waits for recent in-flight Checkout reservations before purging the workspace", async () => {
    const { database, transaction } = createDatabase({ pendingCheckout: true });

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: false, blocked: false, deferred: true });
    expect(database.billingCustomer.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ checkoutRequestId: { not: null }, checkoutSessionId: null }),
    }));
    expect(transaction.organization.delete).not.toHaveBeenCalled();
  });

  it("deletes workflow run history in bounded batches before finalizing", async () => {
    const { database, transaction } = createDatabase({ runs: [{ id: "run-1" }, { id: "run-2" }] });

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: false, blocked: false, deferred: true });
    expect(transaction.workflowRun.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["run-1", "run-2"] }, workflow: { organizationId: "workspace-1" } },
    });
    expect(transaction.organization.delete).not.toHaveBeenCalled();
  });

  it("blocks deletion until user-owned credentials are manually revoked", async () => {
    const { database } = createDatabase({
      inventory: [{
        connectionId: "ai:credential-1",
        provider: "ai:openai",
        name: "gpt-test",
        credentialsCiphertext: "",
        encryptionContext: "",
        status: "MANUAL_REQUIRED",
      }],
    });

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: false, blocked: true, deferred: false });
    expect(database.workspaceDeletion.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "BLOCKED" }),
    }));
  });

  it("waits for reserved AI requests before deleting provider credentials", async () => {
    const { database } = createDatabase({ activeAIReservations: 1 });

    const result = await processWorkspaceDeletionBatch(database as never);

    expect(result).toEqual({ claimed: true, completed: false, blocked: false, deferred: true });
  });
});
