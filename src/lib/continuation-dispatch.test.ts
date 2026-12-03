import { describe, expect, it, vi } from "vitest";
import { dispatchPendingWorkflowContinuations } from "@/lib/continuation-dispatch";

function createDatabase(pendingRows: unknown[], sendResults: unknown[] = [], updateResults: number[] = []) {
  const queryRaw = vi.fn();
  queryRaw.mockResolvedValueOnce(pendingRows);
  for (const result of sendResults) queryRaw.mockResolvedValueOnce(result);
  const executeRaw = vi.fn();
  for (const result of updateResults) executeRaw.mockResolvedValueOnce(result);
  const transaction = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    workflowRunOutbox: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const database = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
  };
  return { database, queryRaw, executeRaw, transaction };
}

describe("dispatchPendingWorkflowContinuations", () => {
  it("publishes each message and marks it dispatched in one transaction", async () => {
    const { database, queryRaw, executeRaw, transaction } = createDatabase([
      { id: "continuation-1", runId: "run-1", nodeId: "node-2" },
      { id: "continuation-2", runId: "run-2", nodeId: "node-4" },
    ], [[{ send: 101 }], [{ send: 102 }]], [1, 1]);
    const now = new Date("2026-12-03T11:00:00.000Z");

    await expect(dispatchPendingWorkflowContinuations(database as never, { batchSize: 10, now }))
      .resolves.toBe(2);

    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(queryRaw).toHaveBeenCalledTimes(3);
    expect(queryRaw.mock.calls[0][0].join("")).toContain("FOR UPDATE OF c SKIP LOCKED");
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(transaction.workflowRunOutbox.updateMany).toHaveBeenCalledTimes(2);
  });

  it("does not publish when there are no pending continuations", async () => {
    const { database, queryRaw, executeRaw } = createDatabase([]);

    await expect(dispatchPendingWorkflowContinuations(database as never)).resolves.toBe(0);

    expect(queryRaw).toHaveBeenCalledOnce();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("rejects an invalid batch size before opening a transaction", async () => {
    const { database } = createDatabase([]);

    await expect(dispatchPendingWorkflowContinuations(database as never, { batchSize: 101 }))
      .rejects.toThrow("from 1 to 100");
    expect(database.$transaction).not.toHaveBeenCalled();
  });

  it("rolls back when marking a published continuation fails", async () => {
    const { database } = createDatabase([
      { id: "continuation-1", runId: "run-1", nodeId: "node-2" },
    ], [[{ send: 101 }]], [0]);

    await expect(dispatchPendingWorkflowContinuations(database as never))
      .rejects.toThrow("state changed while publishing");
  });
});
