import { describe, expect, it, vi } from "vitest";
import { assertBullMqWorkflowQueueDrained } from "@/lib/queue-migration-readiness";

describe("assertBullMqWorkflowQueueDrained", () => {
  it("allows cutover when no BullMQ workflow jobs are pending", async () => {
    const queue = { getJobCounts: vi.fn().mockResolvedValue({
      wait: 0,
      active: 0,
      delayed: 0,
      paused: 0,
      "waiting-children": 0,
      prioritized: 0,
    }) };

    await expect(assertBullMqWorkflowQueueDrained(queue)).resolves.toBeUndefined();
    expect(queue.getJobCounts).toHaveBeenCalledWith(
      "wait", "active", "delayed", "paused", "waiting-children", "prioritized",
    );
  });

  it("blocks cutover and reports pending and active BullMQ jobs", async () => {
    const queue = { getJobCounts: vi.fn().mockResolvedValue({
      wait: 3,
      active: 1,
      delayed: 0,
      paused: 0,
      "waiting-children": 0,
      prioritized: 2,
    }) };

    await expect(assertBullMqWorkflowQueueDrained(queue))
      .rejects.toThrow("wait=3, active=1, prioritized=2");
  });

  it("does not mistake completed or failed history for pending work", async () => {
    const queue = { getJobCounts: vi.fn().mockResolvedValue({
      wait: 0,
      active: 0,
      delayed: 0,
      paused: 0,
      "waiting-children": 0,
      prioritized: 0,
      completed: 500,
      failed: 1000,
    }) };

    await expect(assertBullMqWorkflowQueueDrained(queue)).resolves.toBeUndefined();
  });
});
