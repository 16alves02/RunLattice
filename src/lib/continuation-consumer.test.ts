import { describe, expect, it, vi } from "vitest";
import { CONTINUATION_REDELIVERY_WARNING_COUNT, consumeWorkflowContinuationBatch } from "@/lib/continuation-consumer";

function createDatabase(messages: unknown[], acknowledgements: unknown[] = [], continuationState?: unknown) {
  const queryRaw = vi.fn();
  queryRaw.mockResolvedValueOnce(messages);
  for (const result of acknowledgements) queryRaw.mockResolvedValueOnce(result);
  const database = {
    $queryRaw: queryRaw,
    workflowRunContinuation: {
      findUnique: vi.fn().mockResolvedValue(continuationState ?? {
        status: "CLAIMED",
        run: { status: "RUNNING" },
      }),
    },
    workflowRun: {},
  };
  return { database, queryRaw };
}

describe("consumeWorkflowContinuationBatch", () => {
  it("acknowledges a message only after its continuation has a durable result", async () => {
    const { database, queryRaw } = createDatabase(
      [{ msg_id: 11 as unknown as bigint, message: { continuationId: "continuation-1" } }],
      [[{ deleted: true }]],
    );
    const execute = vi.fn().mockResolvedValue({ status: "completed", runId: "run-1" });

    const result = await consumeWorkflowContinuationBatch(database as never, { execute });

    expect(result).toEqual({ read: 1, acknowledged: 1, deferred: 0 });
    expect(execute).toHaveBeenCalledWith("continuation-1");
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("leaves capacity-deferred messages for PGMQ redelivery", async () => {
    const { database, queryRaw } = createDatabase([
      { msg_id: 12 as unknown as bigint, message: { continuationId: "continuation-2" } },
    ]);
    const execute = vi.fn().mockResolvedValue({ status: "deferred", reason: "capacity" });

    const result = await consumeWorkflowContinuationBatch(database as never, { execute });

    expect(result).toEqual({ read: 1, acknowledged: 0, deferred: 1 });
    expect(queryRaw).toHaveBeenCalledOnce();
  });

  it("warns about repeated delivery without abandoning a non-terminal continuation", async () => {
    const { database, queryRaw } = createDatabase([
      { msg_id: 15 as unknown as bigint, read_ct: CONTINUATION_REDELIVERY_WARNING_COUNT, message: { continuationId: "continuation-repeated" } },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const execute = vi.fn().mockRejectedValue(new Error("temporary persistence failure"));

    const result = await consumeWorkflowContinuationBatch(database as never, { execute });

    expect(result).toEqual({ read: 1, acknowledged: 0, deferred: 0 });
    expect(queryRaw.mock.calls[0][0].join("")).toContain("SELECT msg_id, read_ct, message");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("delivered repeatedly"), {
      continuationId: "continuation-repeated",
      readCount: CONTINUATION_REDELIVERY_WARNING_COUNT,
    });
    expect(queryRaw).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("keeps a duplicate message while another worker still owns the claim", async () => {
    const { database, queryRaw } = createDatabase([
      { msg_id: 13 as unknown as bigint, message: { continuationId: "continuation-3" } },
    ]);
    const execute = vi.fn().mockResolvedValue({ status: "skipped", reason: "not_ready" });

    const result = await consumeWorkflowContinuationBatch(database as never, { execute });

    expect(result).toEqual({ read: 1, acknowledged: 0, deferred: 0 });
    expect(database.workflowRunContinuation.findUnique).toHaveBeenCalledOnce();
    expect(queryRaw).toHaveBeenCalledOnce();
  });

  it("archives malformed messages for inspection instead of deleting them", async () => {
    const { database, queryRaw } = createDatabase(
      [{ msg_id: 14 as unknown as bigint, message: { continuationId: 7 } }],
      [[{ archived: true }]],
    );
    const execute = vi.fn();

    const result = await consumeWorkflowContinuationBatch(database as never, { execute });

    expect(result).toEqual({ read: 1, acknowledged: 1, deferred: 0 });
    expect(queryRaw.mock.calls[1][0].join("")).toContain("pgmq.archive");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not count a message as acknowledged when PGMQ refuses deletion", async () => {
    const { database } = createDatabase(
      [{ msg_id: 16 as unknown as bigint, message: { continuationId: "continuation-ack-failure" } }],
      [[{ deleted: false }]],
    );
    const execute = vi.fn().mockResolvedValue({ status: "completed", runId: "run-ack-failure" });

    await expect(consumeWorkflowContinuationBatch(database as never, { execute }))
      .rejects.toThrow("PGMQ did not acknowledge the completed workflow continuation message.");
  });

  it("does not count a malformed message as archived when PGMQ refuses archival", async () => {
    const { database } = createDatabase(
      [{ msg_id: 17 as unknown as bigint, message: { continuationId: 7 } }],
      [[{ archived: false }]],
    );

    await expect(consumeWorkflowContinuationBatch(database as never, { execute: vi.fn() }))
      .rejects.toThrow("PGMQ did not archive the malformed workflow continuation message.");
  });

  it("rejects unsafe batch and visibility settings before reading", async () => {
    const { database, queryRaw } = createDatabase([]);

    await expect(consumeWorkflowContinuationBatch(database as never, { execute: vi.fn(), }, { batchSize: 26 }))
      .rejects.toThrow("from 1 to 25");
    await expect(consumeWorkflowContinuationBatch(database as never, { execute: vi.fn() }, { visibilityTimeoutSeconds: 10 }))
      .rejects.toThrow("between 30 and 600");
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
