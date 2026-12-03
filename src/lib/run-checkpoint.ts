import type { Prisma, PrismaClient } from "@prisma/client";

interface PersistRunStepCheckpointInput {
  runId: string;
  leaseToken: string;
  stepId: string;
  nextNodeId: string | null;
  executionContext: Prisma.InputJsonValue;
  stepResult: Prisma.InputJsonValue;
  output: Prisma.InputJsonValue;
  finishedAt?: Date;
  enqueueContinuation?: boolean;
  yieldRunToQueue?: boolean;
  completeRun?: boolean;
  continuationId?: string;
}

/**
 * Persists a completed step and the next execution cursor atomically.
 * The run row lock fences this write against stale-run recovery and lease changes.
 */
export async function persistRunStepCheckpoint(
  database: PrismaClient,
  input: PersistRunStepCheckpointInput,
): Promise<boolean> {
  if (input.yieldRunToQueue && (!input.enqueueContinuation || input.nextNodeId === null)) {
    throw new Error("A yielded run requires a persisted continuation for a non-terminal next node.");
  }
  if (input.completeRun && input.nextNodeId !== null) {
    throw new Error("A run can only be completed when the execution cursor is terminal.");
  }
  if (input.yieldRunToQueue && input.completeRun) {
    throw new Error("A run cannot be yielded and completed in the same checkpoint.");
  }

  const finishedAt = input.finishedAt ?? new Date();

  return database.$transaction(async (transaction) => {
    const leaseRows = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "WorkflowRun"
      WHERE "id" = ${input.runId}
        AND "status" = 'RUNNING'
        AND "leaseToken" = ${input.leaseToken}
      FOR UPDATE
    `;
    if (leaseRows.length === 0) return false;

    const stepUpdate = await transaction.workflowRunStep.updateMany({
      where: { id: input.stepId, runId: input.runId, status: "RUNNING" },
      data: { status: "SUCCEEDED", finishedAt, result: input.stepResult },
    });
    if (stepUpdate.count !== 1) return false;

    const runData: Prisma.WorkflowRunUpdateManyMutationInput = {
      currentNodeId: input.nextNodeId,
      executionContext: input.executionContext,
      output: input.output,
      heartbeatAt: input.yieldRunToQueue || input.completeRun ? null : finishedAt,
      ...(input.yieldRunToQueue ? { status: "QUEUED", leaseToken: null } : {}),
      ...(input.completeRun ? {
        status: "SUCCEEDED",
        finishedAt,
        error: null,
        leaseToken: null,
      } : {}),
    };
    const runUpdate = await transaction.workflowRun.updateMany({
      where: { id: input.runId, status: "RUNNING", leaseToken: input.leaseToken },
      data: runData,
    });
    if (runUpdate.count !== 1) {
      // Throw instead of returning false: the step update above must roll back
      // with the failed run-cursor transition.
      throw new Error("Execution lease changed while persisting a step checkpoint.");
    }

    if (input.continuationId) {
      const continuationUpdate = await transaction.workflowRunContinuation.updateMany({
        where: {
          id: input.continuationId,
          runId: input.runId,
          status: "CLAIMED",
          claimToken: input.leaseToken,
        },
        data: { status: "COMPLETED", completedAt: finishedAt, claimToken: null },
      });
      if (continuationUpdate.count !== 1) {
        throw new Error("The claimed continuation changed before its checkpoint completed.");
      }
    }

    // The continuation intent is committed atomically with the checkpoint.
    // A deterministic unique key prevents duplicate continuation rows.
    if (input.enqueueContinuation === true && input.nextNodeId !== null) {
      await transaction.workflowRunContinuation.create({
        data: {
          runId: input.runId,
          nodeId: input.nextNodeId,
          dedupeKey: `${input.runId}:${input.stepId}:${input.nextNodeId}`,
        },
      });
    }

    return true;
  });
}
