import { describe, expect, it, vi } from "vitest";
import {
  recoverStaleWorkflowRuns,
  STALE_RUN_ERROR,
  STALE_RUN_HEARTBEAT_TIMEOUT_MS,
} from "@/lib/run-recovery";

describe("stale workflow run recovery", () => {
  it("atomically fails stale runs and reconciles interrupted steps", async () => {
    const now = new Date("2026-11-05T16:00:00.000Z");
    const staleBefore = new Date(now.getTime() - STALE_RUN_HEARTBEAT_TIMEOUT_MS);
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-1" }, { id: "run-2" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const runFindMany = vi.fn()
      .mockResolvedValueOnce([{ id: "run-1", leaseToken: null, currentNodeId: null }, { id: "run-2", leaseToken: null, currentNodeId: null }])
      .mockResolvedValueOnce([{ id: "run-1" }, { id: "run-2" }]);
    const stepUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const continuationFindMany = vi.fn().mockResolvedValue([]);
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    const count = await recoverStaleWorkflowRuns(database as never, now);

    expect(count).toBe(2);
    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(queryRaw).toHaveBeenCalledOnce();
    expect(queryRaw.mock.calls[0][0].join("")).toContain("FOR UPDATE SKIP LOCKED");
    expect(runUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["run-1", "run-2"] },
        status: "RUNNING",
        OR: [
          { heartbeatAt: { lt: staleBefore } },
          {
            heartbeatAt: null,
            OR: [
              { startedAt: { lt: staleBefore } },
              { startedAt: null, createdAt: { lt: staleBefore } },
            ],
          },
        ],
      },
      data: {
        status: "FAILED",
        error: STALE_RUN_ERROR,
        finishedAt: now,
        heartbeatAt: null,
        leaseToken: null,
      },
    });
    expect(runFindMany).toHaveBeenNthCalledWith(2, {
      where: { id: { in: ["run-1", "run-2"] }, status: "FAILED", finishedAt: now },
      select: { id: true },
    });
    expect(stepUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { runId: { in: ["run-1", "run-2"] }, status: "RUNNING", kind: "action" },
      data: {
        status: "OUTCOME_UNKNOWN",
        finishedAt: now,
        error: "The worker stopped during an external action; delivery may have occurred.",
      },
    });
    expect(stepUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { runId: { in: ["run-1", "run-2"] }, status: "RUNNING", kind: { not: "action" } },
      data: {
        status: "FAILED",
        finishedAt: now,
        error: "The worker stopped before this step completed.",
      },
    });
    expect(continuationUpdateMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-1", "run-2"] }, status: "CLAIMED" },
      data: {
        status: "FAILED",
        completedAt: now,
        claimToken: null,
        lastError: "The worker lease expired before this continuation completed.",
      },
    });
  });


  it("uses startedAt or createdAt when a legacy running run has no heartbeat", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const queryRaw = vi.fn().mockResolvedValue([{ id: "legacy-run" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const runFindMany = vi.fn()
      .mockResolvedValueOnce([{ id: "legacy-run", leaseToken: null, currentNodeId: null }])
      .mockResolvedValueOnce([{ id: "legacy-run" }]);
    const stepUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const continuationFindMany = vi.fn().mockResolvedValue([]);
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never, now)).resolves.toBe(1);

    expect(queryRaw.mock.calls[0][0].join("")).toContain('COALESCE("heartbeatAt", "startedAt", "createdAt")');
    expect(runUpdateMany.mock.calls[0][0].where.OR).toEqual([
      { heartbeatAt: { lt: new Date(now.getTime() - STALE_RUN_HEARTBEAT_TIMEOUT_MS) } },
      {
        heartbeatAt: null,
        OR: [
          { startedAt: { lt: new Date(now.getTime() - STALE_RUN_HEARTBEAT_TIMEOUT_MS) } },
          { startedAt: null, createdAt: { lt: new Date(now.getTime() - STALE_RUN_HEARTBEAT_TIMEOUT_MS) } },
        ],
      },
    ]);
    expect(continuationUpdateMany).toHaveBeenCalledOnce();
  });

  it("releases a stale PGMQ claim when no step ledger was created", async () => {
    const now = new Date("2026-12-03T13:00:00.000Z");
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-pre-step" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const runFindMany = vi.fn().mockResolvedValue([{
      id: "run-pre-step",
      leaseToken: "lease-pre-step",
      currentNodeId: "node-pre-step",
    }]);
    const continuationFindMany = vi.fn().mockResolvedValue([{
      id: "continuation-pre-step",
      runId: "run-pre-step",
      nodeId: "node-pre-step",
      claimToken: "lease-pre-step",
    }]);
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const stepUpdateMany = vi.fn();
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never, now)).resolves.toBe(1);

    expect(runUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "run-pre-step",
        status: "RUNNING",
        leaseToken: "lease-pre-step",
        currentNodeId: "node-pre-step",
      },
      data: { status: "QUEUED", heartbeatAt: null, leaseToken: null },
    });
    expect(continuationUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "continuation-pre-step",
        runId: "run-pre-step",
        status: "CLAIMED",
        claimToken: "lease-pre-step",
      },
      data: {
        status: "DISPATCHED",
        claimToken: null,
        claimedAt: null,
        lastError: expect.stringContaining("before a workflow step was created"),
      },
    });
    expect(stepUpdateMany).not.toHaveBeenCalled();
    expect(queryRaw.mock.calls[0][0].join("")).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("releases the current pre-step claim when prior steps are already completed", async () => {
    const now = new Date("2026-12-03T14:00:00.000Z");
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-with-history" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const runFindMany = vi.fn().mockResolvedValue([{
      id: "run-with-history",
      leaseToken: "lease-current",
      currentNodeId: "node-current",
    }]);
    const continuationFindMany = vi.fn().mockResolvedValue([{
      id: "continuation-current",
      runId: "run-with-history",
      nodeId: "node-current",
      claimToken: "lease-current",
    }]);
    // The historical SUCCEEDED action step is intentionally not returned by
    // the RUNNING-only query; it must not block safe pre-step recovery.
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const stepUpdateMany = vi.fn();
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never, now)).resolves.toBe(1);

    expect(stepFindMany).toHaveBeenCalledWith({
      where: { runId: { in: ["run-with-history"] }, status: "RUNNING" },
      select: { runId: true },
    });
    expect(runUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: "RUNNING", leaseToken: "lease-current" }),
      data: expect.objectContaining({ status: "QUEUED" }),
    }));
    expect(stepUpdateMany).not.toHaveBeenCalled();
  });

  it("marks only the interrupted current action as outcome unknown when prior action steps succeeded", async () => {
    const now = new Date("2026-12-03T14:15:00.000Z");
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-mid-action" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const runFindMany = vi.fn()
      .mockResolvedValueOnce([{
        id: "run-mid-action",
        leaseToken: "lease-mid-action",
        currentNodeId: "node-current-action",
      }])
      .mockResolvedValueOnce([{ id: "run-mid-action" }]);
    const continuationFindMany = vi.fn().mockResolvedValue([{
      id: "continuation-mid-action",
      runId: "run-mid-action",
      nodeId: "node-current-action",
      claimToken: "lease-mid-action",
    }]);
    // The query returns only the current RUNNING step. Earlier SUCCEEDED
    // action steps are not candidates for recovery or outcome classification.
    const stepFindMany = vi.fn().mockResolvedValue([{ runId: "run-mid-action" }]);
    const stepUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never, now)).resolves.toBe(1);

    expect(runUpdateMany).toHaveBeenCalledTimes(1);
    expect(runUpdateMany.mock.calls[0][0].data).toMatchObject({ status: "FAILED" });
    expect(stepUpdateMany).toHaveBeenNthCalledWith(1, {
      where: { runId: { in: ["run-mid-action"] }, status: "RUNNING", kind: "action" },
      data: {
        status: "OUTCOME_UNKNOWN",
        finishedAt: now,
        error: "The worker stopped during an external action; delivery may have occurred.",
      },
    });
    expect(stepUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { runId: { in: ["run-mid-action"] }, status: "RUNNING", kind: { not: "action" } },
      data: {
        status: "FAILED",
        finishedAt: now,
        error: "The worker stopped before this step completed.",
      },
    });
    expect(continuationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: { in: ["run-mid-action"] }, status: "CLAIMED" },
      data: expect.objectContaining({ status: "FAILED", claimToken: null }),
    }));
  });

  it("does not update anything when no stale run is found", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const runUpdateMany = vi.fn();
    const runFindMany = vi.fn();
    const stepUpdateMany = vi.fn();
    const stepFindMany = vi.fn();
    const continuationFindMany = vi.fn();
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never)).resolves.toBe(0);

    expect(runUpdateMany).not.toHaveBeenCalled();
    expect(runFindMany).not.toHaveBeenCalled();
    expect(stepFindMany).not.toHaveBeenCalled();
    expect(continuationFindMany).not.toHaveBeenCalled();
    expect(stepUpdateMany).not.toHaveBeenCalled();
  });

  it("does not reconcile steps if no run was transitioned", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-1" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const runFindMany = vi.fn().mockResolvedValueOnce([{ id: "run-1", leaseToken: null, currentNodeId: null }]);
    const stepUpdateMany = vi.fn();
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const continuationFindMany = vi.fn().mockResolvedValue([]);
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { findMany: continuationFindMany },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(recoverStaleWorkflowRuns(database as never)).resolves.toBe(0);

    // Recovery inspects run/continuation/step state before the conditional transition.
    expect(runFindMany).toHaveBeenCalledOnce();
    expect(stepFindMany).toHaveBeenCalledOnce();
    expect(continuationFindMany).toHaveBeenCalledOnce();
    expect(stepUpdateMany).not.toHaveBeenCalled();
  });

  it("fails closed when a stale continuation claim no longer matches the run lease or cursor", async () => {
    const now = new Date("2026-12-03T15:00:00.000Z");
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-stale-claim" }]);
    const runUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const runFindMany = vi.fn()
      .mockResolvedValueOnce([{
        id: "run-stale-claim",
        leaseToken: "current-lease",
        currentNodeId: "current-node",
      }])
      .mockResolvedValueOnce([{ id: "run-stale-claim" }]);
    const continuationFindMany = vi.fn().mockResolvedValue([
      {
        id: "continuation-old-lease",
        runId: "run-stale-claim",
        nodeId: "current-node",
        claimToken: "old-lease",
      },
      {
        id: "continuation-old-node",
        runId: "run-stale-claim",
        nodeId: "old-node",
        claimToken: "current-lease",
      },
    ]);
    const stepFindMany = vi.fn().mockResolvedValue([]);
    const stepUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const continuationUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const transaction = {
      $queryRaw: queryRaw,
      workflowRun: { updateMany: runUpdateMany, findMany: runFindMany },
      workflowRunStep: { updateMany: stepUpdateMany, findMany: stepFindMany },
      workflowRunContinuation: { updateMany: continuationUpdateMany, findMany: continuationFindMany },
    };
    const database = {
      $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    };

    await expect(recoverStaleWorkflowRuns(database as never, now)).resolves.toBe(1);

    // Neither stale claim is eligible for requeue. The run is failed and all
    // claimed continuation records are terminalized by the fail-closed path.
    expect(runUpdateMany).toHaveBeenCalledOnce();
    expect(runUpdateMany.mock.calls[0][0].data).toMatchObject({ status: "FAILED" });
    expect(continuationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: { in: ["run-stale-claim"] }, status: "CLAIMED" },
      data: expect.objectContaining({ status: "FAILED", claimToken: null }),
    }));
  });

});