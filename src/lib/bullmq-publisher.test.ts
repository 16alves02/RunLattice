import { describe, expect, it, vi } from "vitest";
import { createBullMqWorkflowRunPublisher } from "@/lib/bullmq-publisher";

describe("BullMQ workflow publisher adapter", () => {
  it("uses the run ID as a deterministic BullMQ job ID", async () => {
    const add = vi.fn().mockResolvedValue({});
    const publisher = createBullMqWorkflowRunPublisher({ add });

    await publisher.publish({ runId: "run-123", workflowId: "workflow-456" });

    expect(add).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith(
      "execute-workflow",
      { runId: "run-123", workflowId: "workflow-456" },
      {
        jobId: "run-123",
        attempts: 1,
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    );
  });

  it("propagates queue errors so the outbox can keep the message pending", async () => {
    const add = vi.fn().mockRejectedValue(new Error("Redis unavailable"));
    const publisher = createBullMqWorkflowRunPublisher({ add });

    await expect(publisher.publish({ runId: "run-123", workflowId: "workflow-456" }))
      .rejects.toThrow("Redis unavailable");
  });
});
