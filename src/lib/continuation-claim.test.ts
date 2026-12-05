import { describe, expect, it, vi } from "vitest";
import { claimWorkflowContinuation } from "@/lib/continuation-claim";

function createDatabase(queryResults: unknown[], executeResults: number[] = [1, 1]) {
  const queryRaw = vi.fn();
  for (const result of queryResults) queryRaw.mockResolvedValueOnce(result);
  const executeRaw = vi.fn();
  for (const result of executeResults) executeRaw.mockResolvedValueOnce(result);
  const transaction = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    billingSubscription: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  const database = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
  };
  return { database, queryRaw, executeRaw, transaction };
}

const now = new Date("2026-12-03T10:00:00.000Z");

describe("claimWorkflowContinuation", () => {
  it("refuses a stale workspace reference if the workflow moved before row locking", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([
      [{ runId: "run-moved", organizationId: "org-old" }],
      [],
      [{
        id: "run-moved",
        workflowId: "workflow-moved",
        currentNodeId: "node-1",
        runStatus: "QUEUED",
        organizationId: "org-new",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
    ]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-moved",
      leaseToken: "lease-moved",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(queryRaw.mock.calls[1][1]).toBe("org-old");
    expect(queryRaw.mock.calls[2][0].join("")).toContain("FOR UPDATE OF r, w");
    expect(queryRaw).toHaveBeenCalledTimes(3);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("rolls back the run lease if the continuation claim update misses its row", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
      [{ count: 0 }],
    ], [1, 0]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).rejects.toThrow("Continuation state changed while acquiring the run lease.");

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[0][0].join("")).toContain("SET \"status\" = 'RUNNING'");
    expect(executeRaw.mock.calls[1][0].join("")).toContain("SET \"status\" = 'CLAIMED'");
    // PostgreSQL rolls back the run lease update when the transaction callback throws.
    expect(database.$transaction).toHaveBeenCalledOnce();
  });

  it("claims a dispatched continuation and queued run atomically", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
      [{ count: 0 }],
    ]);

    const result = await claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    });

    expect(result).toEqual({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "node-2",
      organizationId: "org-1",
    });
    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(queryRaw).toHaveBeenCalledTimes(5);
    expect(queryRaw.mock.calls[1][0].join("")).toContain("pg_advisory_xact_lock(hashtextextended(");
    expect(queryRaw.mock.calls[1][1]).toBe("org-1");
    expect(queryRaw.mock.calls[2][0].join("")).toContain("FOR UPDATE OF r, w");
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  it("does not claim a duplicate or stale message", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "CLAIMED" }],
    ]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-duplicate",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("leaves the continuation pending when workspace concurrency is full", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
      [{ count: 3 }],
    ]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).resolves.toEqual({ claimed: false, reason: "capacity" });
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("cancels a queued run and fails its continuation if the workflow is inactive", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "PAUSED",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
    ], [1, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[0][0].join("")).toContain("CANCELLED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain("FAILED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain('"completedAt"');
    expect(executeRaw.mock.calls[1][0].join("")).toContain('"claimToken" = NULL');
  });


  it("rolls back inactive-workflow cleanup if either terminal update misses its row", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "PAUSED",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
    ], [0, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).rejects.toThrow("inactive or detached workflow cancellation could not be persisted atomically");

    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  it("cancels a queued run when its workspace is deleting", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-deleting", organizationId: "org-deleting" }],
      [],
      [{
        id: "run-deleting",
        workflowId: "workflow-deleting",
        currentNodeId: "node-1",
        runStatus: "QUEUED",
        organizationId: "org-deleting",
        workflowStatus: "ACTIVE",
        organizationStatus: "DELETING",
      }],
      [{ id: "continuation-deleting", nodeId: "node-1", status: "DISPATCHED" }],
    ], [1, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-deleting",
      leaseToken: "lease-deleting",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[0][0].join("")).toContain("CANCELLED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain("FAILED");
  });

  it("fails and finalizes a dispatched continuation when the queued run has no cursor", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: null,
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
    ], [1, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[1][0].join("")).toContain("FAILED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain('"completedAt"');
    expect(executeRaw.mock.calls[1][0].join("")).toContain('"claimToken" = NULL');
  });

  it("fails an obsolete continuation but preserves a queued run with a valid cursor continuation", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-current",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-old", nodeId: "node-old", status: "DISPATCHED" }],
      [{ id: "continuation-current" }],
    ], [1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-old",
      leaseToken: "lease-1",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(queryRaw).toHaveBeenCalledTimes(5);
    expect(executeRaw).toHaveBeenCalledOnce();
    expect(executeRaw.mock.calls[0][0].join("")).toContain("FAILED");
    expect(executeRaw.mock.calls[0][0].join("")).toContain('"completedAt"');
    expect(executeRaw.mock.calls[0][0].join("")).toContain('"claimToken" = NULL');
  });

  it("fails a queued run that has no continuation for its persisted cursor", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-current",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-old", nodeId: "node-old", status: "DISPATCHED" }],
      [],
    ], [1, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-old",
      leaseToken: "lease-1",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(queryRaw).toHaveBeenCalledTimes(5);
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[1][0].join("")).toContain("FAILED");
  });


  it("cancels and finalizes an existing continuation when its workflow has no workspace", async () => {
    const { database, executeRaw } = createDatabase([
      [{ runId: "run-detached", organizationId: null }],
      [],
      [{
        id: "run-detached",
        workflowId: "workflow-detached",
        currentNodeId: "node-1",
        runStatus: "QUEUED",
        organizationId: null,
        workflowStatus: "ACTIVE",
        organizationStatus: null,
      }],
      [{ id: "continuation-detached", nodeId: "node-1", status: "DISPATCHED" }],
    ], [1, 1]);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-detached",
      leaseToken: "lease-detached",
      now,
    })).resolves.toEqual({ claimed: false, reason: "not_ready" });

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw.mock.calls[0][0].join("")).toContain("CANCELLED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain("FAILED");
    expect(executeRaw.mock.calls[1][0].join("")).toContain('"completedAt"');
  });

  it("applies the downgraded free-plan concurrency limit inside the workspace lock", async () => {
    const { database, queryRaw, executeRaw, transaction } = createDatabase([
      [{ runId: "run-1", organizationId: "org-1" }],
      [],
      [{
        id: "run-1",
        workflowId: "workflow-1",
        currentNodeId: "node-2",
        runStatus: "QUEUED",
        organizationId: "org-1",
        workflowStatus: "ACTIVE",
        organizationStatus: "ACTIVE",
      }],
      [{ id: "continuation-1", nodeId: "node-2", status: "DISPATCHED" }],
      [{ count: 1 }],
    ]);
    transaction.billingSubscription.findUnique.mockResolvedValue(null);

    await expect(claimWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-after-downgrade",
      now,
    })).resolves.toEqual({ claimed: false, reason: "capacity" });

    expect(queryRaw.mock.calls[1][0].join("")).toContain("pg_advisory_xact_lock");
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
