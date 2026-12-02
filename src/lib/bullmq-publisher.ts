import type { WorkflowRunMessage, WorkflowRunPublisher } from "@/lib/queue-contract";

interface BullMqQueue {
  add(
    name: string,
    data: WorkflowRunMessage,
    options: {
      jobId: string;
      attempts: number;
      removeOnComplete: number;
      removeOnFail: number;
    },
  ): Promise<unknown>;
}

/** Current BullMQ implementation of the provider-neutral workflow publisher. */
export function createBullMqWorkflowRunPublisher(queue: BullMqQueue): WorkflowRunPublisher {
  return {
    async publish(message) {
      await queue.add("execute-workflow", message, {
        jobId: message.runId,
        attempts: 1,
        removeOnComplete: 500,
        removeOnFail: 1000,
      });
    },
  };
}
