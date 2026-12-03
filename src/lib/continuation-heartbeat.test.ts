import { describe, expect, it, vi } from "vitest";
import { refreshWorkflowContinuationHeartbeat } from "@/lib/continuation-heartbeat";

function createDatabase(overrides: {
  runCount?: number;
  continuation?: { id: string } | null;
} = {}) {
  const transaction = {
    workflowRun: {
      updateMany: vi.fn().mockResolvedValue({ count: overrides.runCount ?? 1 }),
    },
    workflowRunContinuation: {
      findFirst: vi.fn().mockResolvedValue(
        overrides.continuation === undefined ? { id: "continuation-1" } : overrides.continuation,
      ),
    },
  };
  const database = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
  };
  return { database, transaction };
}

describe("refreshWorkflowContinuationHeartbeat", () => {
  it("refreshes only a run still owned by the matching lease and continuation claim", async () => {
    const { database, transaction } = createDatabase();
    const now = new Date("2026-12-03T12:00:00.000Z");

    await expect(refreshWorkflowContinuationHeartbeat(database as never, {
      runId: "run-1",
      continuationId: "continuation-1",
      leaseToken: "lease-1",
      now,
    })).resolves.toBe(true);

    expect(transaction.workflowRun.updateMany).toHaveBeenCalledWith({
      where: { id: "run-1", status: "RUNNING", leaseToken: "lease-1" },
      data: { heartbeatAt: now },
    });
    expect(transaction.workflowRunContinuation.findFirst).toHaveBeenCalledWith({
      where: {
        id: "continuation-1",
        runId: "run-1",
        status: "CLAIMED",
        claimToken: "lease-1",
      },
      select: { id: true },
    });
  });

  it("does not refresh when the run lease has already been lost", async () => {
    const { database, transaction } = createDatabase({ runCount: 0 });

    await expect(refreshWorkflowContinuationHeartbeat(database as never, {
      runId: "run-1",
      continuationId: "continuation-1",
      leaseToken: "stale-lease",
    })).resolves.toBe(false);

    expect(transaction.workflowRunContinuation.findFirst).not.toHaveBeenCalled();
  });

  it("rolls back the heartbeat when the continuation claim no longer matches", async () => {
    const { database } = createDatabase({ continuation: null });

    await expect(refreshWorkflowContinuationHeartbeat(database as never, {
      runId: "run-1",
      continuationId: "continuation-1",
      leaseToken: "stale-lease",
    })).rejects.toThrow("continuation claim changed");
  });
});
