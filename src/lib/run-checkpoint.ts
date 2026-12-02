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
}

/**
 * Persists a completed step and the next execution cursor atomically.
 * The run row lock fences this write against stale-run recovery and lease changes.
 */
export async function persistRunStepCheckpoint(
  database: PrismaClient,
  input: PersistRunStepCheckpointInput,
): Promise<boolean> {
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

    const runUpdate = await transaction.workflowRun.updateMany({
      where: { id: input.runId, status: "RUNNING", leaseToken: input.leaseToken },
      data: {
        currentNodeId: input.nextNodeId,
        executionContext: input.executionContext,
        output: input.output,
        heartbeatAt: finishedAt,
      },
    });
    if (runUpdate.count !== 1) {
      throw new Error("Execution lease changed while persisting a step checkpoint.");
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