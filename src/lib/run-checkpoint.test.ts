import { describe, expect, it, vi } from "vitest";
import { persistRunStepCheckpoint } from "@/lib/run-checkpoint";

describe("persistRunStepCheckpoint", () => {
  it("writes the completed step and next cursor in one transaction", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ id: "run-1" }]);
    const stepUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const runUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const transaction = {
      $queryRaw: queryRaw,
      workflowRunStep: { updateMany: stepUpdate },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: vi.fn().mockResolvedValue({}) },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };
    const finishedAt = new Date("2026-12-02T19:00:00.000Z");

    const result = await persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-1",
      nextNodeId: "node-2",
      executionContext: { steps: { "node-1": { ok: true } } },
      stepResult: { ok: true },
      output: { executionMode: "LIVE", steps: [] },
      finishedAt,
      enqueueContinuation: true,
    });

    expect(result).toBe(true);
    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(queryRaw).toHaveBeenCalledOnce();
    expect(stepUpdate).toHaveBeenCalledWith({
      where: { id: "step-1", runId: "run-1", status: "RUNNING" },
      data: { status: "SUCCEEDED", finishedAt, result: { ok: true } },
    });
    expect(transaction.workflowRunContinuation.create).toHaveBeenCalledWith({
      data: {
        runId: "run-1",
        nodeId: "node-2",
        dedupeKey: "run-1:step-1:node-2",
      },
    });
    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1", status: "RUNNING", leaseToken: "lease-1" },
      data: {
        currentNodeId: "node-2",
        executionContext: { steps: { "node-1": { ok: true } } },
        output: { executionMode: "LIVE", steps: [] },
        heartbeatAt: finishedAt,
      },
    });
  });

  it("does not write a step when the lease is no longer owned", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const stepUpdate = vi.fn();
    const runUpdate = vi.fn();
    const transaction = {
      $queryRaw: queryRaw,
      workflowRunStep: { updateMany: stepUpdate },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: vi.fn() },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    const result = await persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "expired-lease",
      stepId: "step-1",
      nextNodeId: null,
      executionContext: { steps: {} },
      stepResult: {},
      output: { executionMode: "LIVE", steps: [] },
    });

    expect(result).toBe(false);
    expect(stepUpdate).not.toHaveBeenCalled();
    expect(runUpdate).not.toHaveBeenCalled();
    expect(transaction.workflowRunContinuation.create).not.toHaveBeenCalled();
  });

  it("does not create a continuation when the completed node is terminal", async () => {
    const continuationCreate = vi.fn();
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRunContinuation: { create: continuationCreate },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-terminal",
      nextNodeId: null,
      executionContext: { steps: { "step-terminal": { ok: true } } },
      stepResult: { ok: true },
      output: { executionMode: "LIVE", steps: [] },
      enqueueContinuation: true,
    })).resolves.toBe(true);

    expect(transaction.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ currentNodeId: null }),
    }));
    expect(continuationCreate).not.toHaveBeenCalled();
  });

  it("rolls back the step update when the run lease update affects no row", async () => {
    const stepUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const runUpdate = vi.fn().mockResolvedValue({ count: 0 });
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: stepUpdate },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: vi.fn() },
    };
    const database = {
      $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    };

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "stale-lease",
      stepId: "step-1",
      nextNodeId: "node-2",
      executionContext: { steps: {} },
      stepResult: {},
      output: {},
    })).rejects.toThrow("Execution lease changed");

    expect(stepUpdate).toHaveBeenCalledOnce();
    expect(runUpdate).toHaveBeenCalledOnce();
    expect(transaction.workflowRunContinuation.create).not.toHaveBeenCalled();
  });

  it("does not advance the run when the step ledger row is no longer RUNNING", async () => {
    const runUpdate = vi.fn();
    const continuationCreate = vi.fn();
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: continuationCreate },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-already-finished",
      nextNodeId: "node-2",
      executionContext: { steps: {} },
      stepResult: {},
      output: { executionMode: "LIVE", steps: [] },
      enqueueContinuation: true,
    })).resolves.toBe(false);

    expect(runUpdate).not.toHaveBeenCalled();
    expect(continuationCreate).not.toHaveBeenCalled();
  });

  it("atomically yields the run and releases its lease with the continuation intent", async () => {
    const runUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const continuationCreate = vi.fn().mockResolvedValue({});
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: continuationCreate },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };
    const finishedAt = new Date("2026-12-03T10:00:00.000Z");

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-1",
      nextNodeId: "node-2",
      executionContext: { steps: { "node-1": { ok: true } } },
      stepResult: { ok: true },
      output: { executionMode: "LIVE", steps: [] },
      finishedAt,
      enqueueContinuation: true,
      yieldRunToQueue: true,
    })).resolves.toBe(true);

    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1", status: "RUNNING", leaseToken: "lease-1" },
      data: {
        currentNodeId: "node-2",
        executionContext: { steps: { "node-1": { ok: true } } },
        output: { executionMode: "LIVE", steps: [] },
        heartbeatAt: null,
        status: "QUEUED",
        leaseToken: null,
      },
    });
    expect(continuationCreate).toHaveBeenCalledOnce();
  });

  it("atomically marks the run successful at a terminal checkpoint", async () => {
    const runUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const continuationCreate = vi.fn();
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRun: { updateMany: runUpdate },
      workflowRunContinuation: { create: continuationCreate },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };
    const finishedAt = new Date("2026-12-03T10:05:00.000Z");

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-final",
      nextNodeId: null,
      executionContext: { steps: { "node-final": { ok: true } } },
      stepResult: { ok: true },
      output: { executionMode: "LIVE", steps: [], message: "Workflow actions completed successfully." },
      finishedAt,
      completeRun: true,
    })).resolves.toBe(true);

    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1", status: "RUNNING", leaseToken: "lease-1" },
      data: {
        currentNodeId: null,
        executionContext: { steps: { "node-final": { ok: true } } },
        output: { executionMode: "LIVE", steps: [], message: "Workflow actions completed successfully." },
        heartbeatAt: null,
        status: "SUCCEEDED",
        finishedAt,
        error: null,
        leaseToken: null,
      },
    });
    expect(continuationCreate).not.toHaveBeenCalled();
  });

  it("rejects yielding a run without a non-terminal continuation", async () => {
    const transaction = {
      $queryRaw: vi.fn(),
      workflowRunStep: { updateMany: vi.fn() },
      workflowRun: { updateMany: vi.fn() },
      workflowRunContinuation: { create: vi.fn() },
    };
    const database = { $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) };

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-1",
      nextNodeId: null,
      executionContext: { steps: {} },
      stepResult: {},
      output: {},
      enqueueContinuation: true,
      yieldRunToQueue: true,
    })).rejects.toThrow("A yielded run requires a persisted continuation for a non-terminal next node.");

    expect(database.$transaction).not.toHaveBeenCalled();
  });


  it("completes the claimed continuation in the same checkpoint transaction", async () => {
    const continuationUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "run-1" }]),
      workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowRunContinuation: {
        create: vi.fn().mockResolvedValue({}),
        updateMany: continuationUpdate,
      },
    };
    const database = {
      $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    };
    const finishedAt = new Date("2026-12-03T10:00:00.000Z");

    await expect(persistRunStepCheckpoint(database as never, {
      runId: "run-1",
      leaseToken: "lease-1",
      stepId: "step-2",
      continuationId: "continuation-1",
      nextNodeId: "node-3",
      executionContext: { steps: { "node-2": { ok: true } } },
      stepResult: { ok: true },
      output: { executionMode: "LIVE", steps: [] },
      finishedAt,
    })).resolves.toBe(true);

    expect(continuationUpdate).toHaveBeenCalledWith({
      where: {
        id: "continuation-1",
        runId: "run-1",
        status: "CLAIMED",
        claimToken: "lease-1",
      },
      data: { status: "COMPLETED", completedAt: finishedAt, claimToken: null },
    });
  });

});
