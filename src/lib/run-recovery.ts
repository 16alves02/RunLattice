import type { PrismaClient } from "@prisma/client";

type RunRecoveryDatabase = Pick<PrismaClient, "$transaction">;

export const STALE_RUN_HEARTBEAT_TIMEOUT_MS = 5 * 60_000;

export const STALE_RUN_ERROR =
  "Execution was interrupted after its worker heartbeat expired. The outcome of an external action may be unknown; the run was not retried automatically.";

/**
 * Recovers abandoned runs and reconciles their running steps in one transaction.
 * Row locks serialize this operation with lease acquisition, step creation and checkpoints.
 * External actions are never replayed: interrupted action steps become OUTCOME_UNKNOWN.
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
    const recovered = await transaction.workflowRun.updateMany({
      where: {
        id: { in: runIds },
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
    if (recovered.count === 0) return 0;

    const recoveredRuns = await transaction.workflowRun.findMany({
      where: { id: { in: runIds }, status: "FAILED", finishedAt: now },
      select: { id: true },
    });
    const recoveredIds = recoveredRuns.map((run) => run.id);
    if (recoveredIds.length === 0) return 0;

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

    return recovered.count;
  });
}