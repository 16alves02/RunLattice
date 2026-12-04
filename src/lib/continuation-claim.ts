import type { PrismaClient } from "@prisma/client";
import { PLAN_LIMITS, resolveEntitledPlan } from "@/lib/billing-core";

type ContinuationClaimDatabase = Pick<PrismaClient, "$transaction">;

interface ClaimWorkflowContinuationInput {
  continuationId: string;
  leaseToken: string;
  now?: Date;
}

type ContinuationClaimResult =
  | { claimed: true; runId: string; workflowId: string; nodeId: string; organizationId: string }
  | { claimed: false; reason: "not_found" | "not_ready" | "capacity" };

/**
 * Claims a dispatched continuation and its queued run in one transaction.
 *
 * Lock order deliberately matches the legacy worker: workspace advisory lock,
 * then run row, then continuation row. This avoids inversion with the existing
 * admission path while fencing duplicate queue messages at the database layer.
 */
export async function claimWorkflowContinuation(
  database: ContinuationClaimDatabase,
  input: ClaimWorkflowContinuationInput,
): Promise<ContinuationClaimResult> {
  const now = input.now ?? new Date();

  return database.$transaction(async (transaction) => {
    const references = await transaction.$queryRaw<Array<{
      runId: string;
      organizationId: string | null;
      organizationStatus: string | null;
    }>>`
      SELECT c."runId", w."organizationId", o."status"::text AS "organizationStatus"
      FROM "WorkflowRunContinuation" c
      LEFT JOIN "WorkflowRun" r ON r."id" = c."runId"
      LEFT JOIN "Workflow" w ON w."id" = r."workflowId"
      LEFT JOIN "Organization" o ON o."id" = w."organizationId"
      WHERE c."id" = ${input.continuationId}
    `;
    const reference = references[0];
    if (!reference) {
      return { claimed: false as const, reason: "not_found" as const };
    }

    // A detached workflow still has a real continuation that must be finalized.
    // Use a run-scoped lock key until its workspace association is checked below.
    const organizationLockKey = reference.organizationId ?? "orphan-run:" + reference.runId;
    await transaction.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${organizationLockKey}, 0))
    `;

    const runs = await transaction.$queryRaw<Array<{
      id: string;
      workflowId: string;
      currentNodeId: string | null;
      runStatus: string;
      organizationId: string | null;
      workflowStatus: string;
      organizationStatus: string | null;
    }>>`
      SELECT
        r."id",
        r."workflowId",
        r."currentNodeId",
        r."status"::text AS "runStatus",
        w."organizationId",
        w."status"::text AS "workflowStatus",
        o."status"::text AS "organizationStatus"
      FROM "WorkflowRun" r
      INNER JOIN "Workflow" w ON w."id" = r."workflowId"
      LEFT JOIN "Organization" o ON o."id" = w."organizationId"
      WHERE r."id" = ${reference.runId}
      FOR UPDATE OF r, w
    `;
    const run = runs[0];
    if (!run || run.organizationId !== reference.organizationId) {
      return { claimed: false as const, reason: "not_ready" as const };
    }

    const continuations = await transaction.$queryRaw<Array<{
      id: string;
      nodeId: string;
      status: string;
    }>>`
      SELECT "id", "nodeId", "status"::text AS "status"
      FROM "WorkflowRunContinuation"
      WHERE "id" = ${input.continuationId} AND "runId" = ${reference.runId}
      FOR UPDATE
    `;
    const continuation = continuations[0];
    if (!continuation || continuation.status !== "DISPATCHED") {
      return { claimed: false as const, reason: "not_ready" as const };
    }

    if (run.runStatus !== "QUEUED") {
      return { claimed: false as const, reason: "not_ready" as const };
    }

    if (run.workflowStatus !== "ACTIVE" || !run.organizationId || run.organizationStatus !== "ACTIVE") {
      const cancelledRun = await transaction.$executeRaw`
        UPDATE "WorkflowRun"
        SET "status" = 'CANCELLED',
            "finishedAt" = ${now},
            "heartbeatAt" = NULL,
            "leaseToken" = NULL,
            "error" = 'Workflow or workspace became inactive, deleting, or detached before this continuation was claimed.'
        WHERE "id" = ${reference.runId} AND "status" = 'QUEUED'
      `;
      const failedContinuation = await transaction.$executeRaw`
        UPDATE "WorkflowRunContinuation"
        SET "status" = 'FAILED',
            "completedAt" = ${now},
            "claimToken" = NULL,
            "lastError" = 'Workflow became inactive or was detached from its workspace before this continuation was claimed.'
        WHERE "id" = ${input.continuationId} AND "status" = 'DISPATCHED'
      `;
      if (cancelledRun !== 1 || failedContinuation !== 1) {
        throw new Error("The inactive or detached workflow cancellation could not be persisted atomically.");
      }
      return { claimed: false as const, reason: "not_ready" as const };
    }

    const organizationId = run.organizationId;
    const subscription = await transaction.billingSubscription.findUnique({
      where: { organizationId },
      select: { plan: true, status: true, currentPeriodEnd: true },
    });
    const plan = resolveEntitledPlan(subscription, now);
    const concurrencyLimit = PLAN_LIMITS[plan].concurrentRuns;

    if (!run.currentNodeId) {
      const failedRun = await transaction.$executeRaw`
        UPDATE "WorkflowRun"
        SET "status" = 'FAILED',
            "finishedAt" = ${now},
            "heartbeatAt" = NULL,
            "leaseToken" = NULL,
            "error" = 'Queued workflow run has no persisted execution cursor.'
        WHERE "id" = ${reference.runId} AND "status" = 'QUEUED'
      `;
      const failedContinuation = await transaction.$executeRaw`
        UPDATE "WorkflowRunContinuation"
        SET "status" = 'FAILED',
            "completedAt" = ${now},
            "claimToken" = NULL,
            "lastError" = 'Queued workflow run has no persisted execution cursor.'
        WHERE "id" = ${input.continuationId} AND "status" = 'DISPATCHED'
      `;
      if (failedRun !== 1 || failedContinuation !== 1) {
        throw new Error("The cursor-less workflow failure could not be persisted atomically.");
      }
      return { claimed: false as const, reason: "not_ready" as const };
    }

    if (continuation.nodeId !== run.currentNodeId) {
      const obsoleteContinuation = await transaction.$executeRaw`
        UPDATE "WorkflowRunContinuation"
        SET "status" = 'FAILED',
            "completedAt" = ${now},
            "claimToken" = NULL,
            "lastError" = 'Continuation cursor no longer matches the workflow run.'
        WHERE "id" = ${input.continuationId} AND "status" = 'DISPATCHED'
      `;
      if (obsoleteContinuation !== 1) {
        throw new Error("The obsolete continuation could not be finalized.");
      }
      const matching = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "WorkflowRunContinuation"
        WHERE "runId" = ${reference.runId}
          AND "nodeId" = ${run.currentNodeId}
          AND "status" IN ('PENDING', 'DISPATCHED')
        LIMIT 1
      `;
      if (matching.length === 0) {
        const strandedRun = await transaction.$executeRaw`
          UPDATE "WorkflowRun"
          SET "status" = 'FAILED',
              "finishedAt" = ${now},
              "heartbeatAt" = NULL,
              "leaseToken" = NULL,
              "error" = 'Queued workflow run has no continuation for its persisted cursor.'
          WHERE "id" = ${reference.runId} AND "status" = 'QUEUED'
        `;
        if (strandedRun !== 1) {
          throw new Error("The stranded queued workflow run could not be finalized.");
        }
      }
      return { claimed: false as const, reason: "not_ready" as const };
    }

    const runningRows = await transaction.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS "count"
      FROM "WorkflowRun" r
      INNER JOIN "Workflow" w ON w."id" = r."workflowId"
      WHERE r."status" = 'RUNNING' AND w."organizationId" = ${organizationId}
    `;
    if ((runningRows[0]?.count ?? 0) >= concurrencyLimit) {
      return { claimed: false as const, reason: "capacity" as const };
    }

    const runUpdated = await transaction.$executeRaw`
      UPDATE "WorkflowRun"
      SET "status" = 'RUNNING',
          "leaseToken" = ${input.leaseToken},
          "startedAt" = COALESCE("startedAt", ${now}),
          "heartbeatAt" = ${now},
          "error" = NULL
      WHERE "id" = ${reference.runId}
        AND "status" = 'QUEUED'
        AND "currentNodeId" = ${continuation.nodeId}
    `;
    if (runUpdated !== 1) return { claimed: false as const, reason: "not_ready" as const };

    const continuationUpdated = await transaction.$executeRaw`
      UPDATE "WorkflowRunContinuation"
      SET "status" = 'CLAIMED',
          "claimToken" = ${input.leaseToken},
          "claimedAt" = ${now},
          "attempts" = "attempts" + 1
      WHERE "id" = ${input.continuationId}
        AND "runId" = ${reference.runId}
        AND "status" = 'DISPATCHED'
        AND "nodeId" = ${continuation.nodeId}
    `;
    if (continuationUpdated !== 1) {
      throw new Error("Continuation state changed while acquiring the run lease.");
    }

    return {
      claimed: true,
      runId: reference.runId,
      workflowId: run.workflowId,
      nodeId: continuation.nodeId,
      organizationId,
    };
  });
}
