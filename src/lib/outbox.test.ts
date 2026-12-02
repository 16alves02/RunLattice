import { describe, expect, it, vi } from "vitest";
import { dispatchPendingWorkflowRuns } from "@/lib/outbox";

describe("workflow run outbox", () => {
  it("publishes pending runs with a provider-neutral message and marks them delivered", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findMany = vi.fn().mockResolvedValue([
      { id: "event-1", runId: "run-1", run: { workflowId: "workflow-1" } },
    ]);
    const publish = vi.fn().mockResolvedValue(undefined);
    const database = { workflowRunOutbox: { findMany, updateMany } };
    const now = new Date("2026-11-05T17:00:00.000Z");

    const count = await dispatchPendingWorkflowRuns(database as never, { publish }, now);

    expect(count).toBe(1);
    expect(publish).toHaveBeenCalledWith({ runId: "run-1", workflowId: "workflow-1" });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "event-1", dispatchedAt: null },
      data: { dispatchedAt: now, attempts: { increment: 1 }, lastError: null },
    });
  });

  it("records a bounded error and leaves failed events pending for another dispatch", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findMany = vi.fn().mockResolvedValue([
      { id: "event-2", runId: "run-2", run: { workflowId: "workflow-2" } },
    ]);
    const publish = vi.fn().mockRejectedValue(new Error("Queue unavailable"));
    const database = { workflowRunOutbox: { findMany, updateMany } };

    const count = await dispatchPendingWorkflowRuns(database as never, { publish });

    expect(count).toBe(0);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "event-2", dispatchedAt: null },
      data: { attempts: { increment: 1 }, lastError: "Queue unavailable" },
    });
  });
});
