import type { PrismaClient } from "@prisma/client";

type RunRecoveryDatabase = Pick<PrismaClient, "$transaction">;

export const STALE_RUN_HEARTBEAT_TIMEOUT_MS = 5 * 60_000;

export const STALE_RUN_ERROR =
  "Execution was interrupted after its worker heartbeat expired. The outcome of an external action may be unknown; the run was not retried automatically.";

const PRE_STEP_RECOVERY_NOTE =
  "The worker lease expired before a workflow step was created; the continuation was released for safe redelivery.";

/**
 * Recovers abandoned runs and reconciles their running steps in one transaction.
 * A PGMQ claim with no RUNNING ledger step is safe to release: external execution
 * cannot have started because the executor creates the ledger before invoking actions.
 * All other stale runs fail closed; interrupted external actions are never replayed.
 */
export async function recoverStaleWorkflowRuns(
  database: RunRecoveryDatabase,
  now = new Date(),
): Promise<number> {
  const staleBefore = new Date(now.getTime() - STALE_RUN_HEARTBEAT_TIMEOUT_MS);

  return database.$transaction(async (transaction) => {
    const candidates = await transaction.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "WorkflowRun"
      WHERE "status" = 'RUNNING'
        AND COALESCE("heartbeatAt", "startedAt", "createdAt") < ${staleBefore}
      ORDER BY COALESCE("heartbeatAt", "startedAt", "createdAt") ASC
      FOR UPDATE SKIP LOCKED
    `;
    if (candidates.length === 0) return 0;

    const runIds = candidates.map((run) => run.id);
    const [runs, claimedContinuations, runningSteps] = await Promise.all([
      transaction.workflowRun.findMany({
        where: { id: { in: runIds }, status: "RUNNING" },
        select: { id: true, leaseToken: true, currentNodeId: true },
      }),
      transaction.workflowRunContinuation.findMany({
        where: { runId: { in: runIds }, status: "CLAIMED" },
        select: { id: true, runId: true, nodeId: true, claimToken: true },
      }),
      transaction.workflowRunStep.findMany({
        where: { runId: { in: runIds }, status: "RUNNING" },
        select: { runId: true },
      }),
    ]);

    const runById = new Map(runs.map((run) => [run.id, run]));
    const runningStepRunIds = new Set(runningSteps.map((step) => step.runId));
    const safelyReleasable = claimedContinuations.filter((continuation) => {
      const run = runById.get(continuation.runId);
      return Boolean(
        run
        && continuation.claimToken
        && run.leaseToken === continuation.claimToken
        && run.currentNodeId === continuation.nodeId
        && !runningStepRunIds.has(continuation.runId),
      );
    });

    const releasedRunIds: string[] = [];
    for (const continuation of safelyReleasable) {
      const releasedAt = now;
      const runUpdate = await transaction.workflowRun.updateMany({
        where: {
          id: continuation.runId,
          status: "RUNNING",
          leaseToken: continuation.claimToken,
          currentNodeId: continuation.nodeId,
        },
        data: { status: "QUEUED", heartbeatAt: null, leaseToken: null },
      });
      const continuationUpdate = await transaction.workflowRunContinuation.updateMany({
        where: {
          id: continuation.id,
          runId: continuation.runId,
          status: "CLAIMED",
          claimToken: continuation.claimToken,
        },
        data: {
          status: "DISPATCHED",
          claimToken: null,
          claimedAt: null,
          lastError: PRE_STEP_RECOVERY_NOTE,
        },
      });
      if (runUpdate.count !== 1 || continuationUpdate.count !== 1) {
        throw new Error("The unstarted workflow continuation could not be released atomically.");
      }
      releasedRunIds.push(continuation.runId);
    }

    const failedRunIds = runIds.filter((id) => !releasedRunIds.includes(id));
    let failedCount = 0;
    if (failedRunIds.length > 0) {
      const recovered = await transaction.workflowRun.updateMany({
        where: {
          id: { in: failedRunIds },
          status: "RUNNING",
          OR: [
            { heartbeatAt: { lt: staleBefore } },
            {
              heartbeatAt: null,
              OR: [
                { startedAt: { lt: staleBefore } },
                { startedAt: null, createdAt: { lt: staleBefore } },
              ],
            },
          ],
        },
        data: {
          status: "FAILED",
          error: STALE_RUN_ERROR,
          finishedAt: now,
          heartbeatAt: null,
          leaseToken: null,
        },
      });
      failedCount = recovered.count;
      if (failedCount === 0) return releasedRunIds.length;

      const recoveredRuns = await transaction.workflowRun.findMany({
        where: { id: { in: failedRunIds }, status: "FAILED", finishedAt: now },
        select: { id: true },
      });
      const recoveredIds = recoveredRuns.map((run) => run.id);
      if (recoveredIds.length > 0) {
        await transaction.workflowRunStep.updateMany({
          where: { runId: { in: recoveredIds }, status: "RUNNING", kind: "action" },
          data: {
            status: "OUTCOME_UNKNOWN",
            finishedAt: now,
            error: "The worker stopped during an external action; delivery may have occurred.",
          },
        });
        await transaction.workflowRunStep.updateMany({
          where: { runId: { in: recoveredIds }, status: "RUNNING", kind: { not: "action" } },
          data: {
            status: "FAILED",
            finishedAt: now,
            error: "The worker stopped before this step completed.",
          },
        });
        await transaction.workflowRunContinuation.updateMany({
          where: { runId: { in: recoveredIds }, status: "CLAIMED" },
          data: {
            status: "FAILED",
            completedAt: now,
            claimToken: null,
            lastError: "The worker lease expired before this continuation completed.",
          },
        });
      }
    }

    return releasedRunIds.length + failedCount;
  });
}
