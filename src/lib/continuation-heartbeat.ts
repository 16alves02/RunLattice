import type { PrismaClient } from "@prisma/client";

type ContinuationHeartbeatDatabase = Pick<PrismaClient, "$transaction">;

/**
 * Refreshes the run heartbeat only while the same worker still owns both
 * the run lease and the continuation claim.
 */
export async function refreshWorkflowContinuationHeartbeat(
  database: ContinuationHeartbeatDatabase,
  input: { runId: string; continuationId: string; leaseToken: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();

  return database.$transaction(async (transaction) => {
    const run = await transaction.workflowRun.updateMany({
      where: { id: input.runId, status: "RUNNING", leaseToken: input.leaseToken },
      data: { heartbeatAt: now },
    });
    if (run.count !== 1) return false;

    const continuation = await transaction.workflowRunContinuation.updateMany({
      where: {
        id: input.continuationId,
        runId: input.runId,
        status: "CLAIMED",
        claimToken: input.leaseToken,
      },
      data: { claimedAt: { not: null } },
    });
    if (continuation.count !== 1) {
      throw new Error("The continuation claim changed while refreshing its run heartbeat.");
    }

    return true;
  });
}
