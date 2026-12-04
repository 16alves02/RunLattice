import type { PrismaClient } from "@prisma/client";

type ContinuationDispatchDatabase = Pick<PrismaClient, "$transaction">;

interface DispatchPendingContinuationsInput {
  batchSize?: number;
  now?: Date;
}

/**
 * Publishes pending continuation intents to PGMQ and marks them DISPATCHED
 * in the same PostgreSQL transaction. If pgmq.send or the state update fails,
 * both operations roll back together.
 *
 * The queue must already exist as "workflow_continuations". This function does
 * not install extensions or create queues.
 */
export async function dispatchPendingWorkflowContinuations(
  database: ContinuationDispatchDatabase,
  input: DispatchPendingContinuationsInput = {},
): Promise<number> {
  const batchSize = input.batchSize ?? 25;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("The continuation dispatch batch size must be an integer from 1 to 100.");
  }

  const now = input.now ?? new Date();

  return database.$transaction(async (transaction) => {
    const pending = await transaction.$queryRaw<Array<{
      id: string;
      runId: string;
      nodeId: string;
    }>>`
      SELECT c."id", c."runId", c."nodeId"
      FROM "WorkflowRunContinuation" c
      INNER JOIN "WorkflowRun" r ON r."id" = c."runId"
      INNER JOIN "Workflow" w ON w."id" = r."workflowId"
      INNER JOIN "Organization" o ON o."id" = w."organizationId"
      WHERE c."status" = 'PENDING'
        AND r."status" = 'QUEUED'
        AND r."currentNodeId" = c."nodeId"
        AND w."status" = 'ACTIVE'
        AND o."status" = 'ACTIVE'
      ORDER BY c."createdAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE OF c SKIP LOCKED
    `;

    for (const continuation of pending) {
      await transaction.$queryRaw`
        SELECT * FROM pgmq.send(
          'workflow_continuations',
          jsonb_build_object('continuationId', ${continuation.id})
        )
      `;

      const updated = await transaction.$executeRaw`
        UPDATE "WorkflowRunContinuation"
        SET "status" = 'DISPATCHED',
            "dispatchedAt" = ${now},
            "lastError" = NULL
        WHERE "id" = ${continuation.id}
          AND "status" = 'PENDING'
      `;
      if (updated !== 1) {
        throw new Error("Continuation state changed while publishing its PGMQ message.");
      }

      // The initial continuation is now the durable queue hand-off for this run.
      // Mark the legacy run outbox as delivered in the same transaction so a later
      // BullMQ-mode restart cannot enqueue the same run through the old path.
      await transaction.workflowRunOutbox.updateMany({
        where: { runId: continuation.runId, dispatchedAt: null },
        data: { dispatchedAt: now, attempts: { increment: 1 }, lastError: null },
      });
    }

    return pending.length;
  });
}
