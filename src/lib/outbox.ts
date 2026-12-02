import type { PrismaClient } from "@prisma/client";
import type { WorkflowRunPublisher } from "@/lib/queue-contract";

type OutboxDatabase = Pick<PrismaClient, "workflowRunOutbox">;

/**
 * Delivers committed run intents through a provider-neutral publisher.
 * The publisher must treat a repeated run ID as an idempotent enqueue.
 */
export async function dispatchPendingWorkflowRuns(
  database: OutboxDatabase,
  publisher: WorkflowRunPublisher,
  now = new Date(),
): Promise<number> {
  const pending = await database.workflowRunOutbox.findMany({
    where: { dispatchedAt: null },
    orderBy: { createdAt: "asc" },
    take: 25,
    select: { id: true, runId: true, run: { select: { workflowId: true } } },
  });

  let dispatched = 0;
  for (const event of pending) {
    try {
      await publisher.publish({ runId: event.runId, workflowId: event.run.workflowId });
      await database.workflowRunOutbox.updateMany({
        where: { id: event.id, dispatchedAt: null },
        data: { dispatchedAt: now, attempts: { increment: 1 }, lastError: null },
      });
      dispatched += 1;
    } catch (error) {
      await database.workflowRunOutbox.updateMany({
        where: { id: event.id, dispatchedAt: null },
        data: {
          attempts: { increment: 1 },
          lastError: error instanceof Error ? error.message.slice(0, 500) : "Queue dispatch failed.",
        },
      });
    }
  }

  return dispatched;
}
