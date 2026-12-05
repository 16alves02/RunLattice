import type { Prisma, PrismaClient } from "@prisma/client";

export const WORKFLOW_CONTINUATION_QUEUE = "workflow_continuations";
export const DEFAULT_CONTINUATION_VISIBILITY_SECONDS = 120;
export const CONTINUATION_REDELIVERY_WARNING_COUNT = 5;

type ContinuationQueueDatabase = Pick<PrismaClient, "$queryRaw" | "workflowRunContinuation" | "workflowRun">;

interface ConsumeContinuationBatchInput {
  batchSize?: number;
  visibilityTimeoutSeconds?: number;
}

type ContinuationResult =
  | { status: "completed" | "failed"; runId: string }
  | { status: "deferred"; reason: "capacity" }
  | { status: "skipped"; reason: "not_found" | "not_ready" };

interface ConsumeContinuationDependencies {
  execute(continuationId: string): Promise<ContinuationResult>;
}

interface PgmqMessage {
  msg_id: bigint;
  read_ct: number;
  message: Prisma.JsonValue;
}

function readContinuationId(message: Prisma.JsonValue): string | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const continuationId = message.continuationId;
  return typeof continuationId === "string" && continuationId.length > 0 && continuationId.length <= 128
    ? continuationId
    : null;
}

async function archiveMessage(database: ContinuationQueueDatabase, messageId: bigint) {
  const result = await database.$queryRaw<Array<{ archived: boolean }>>`
    SELECT pgmq.archive('workflow_continuations', ${messageId}) AS archived
  `;
  if (result[0]?.archived !== true) {
    throw new Error("PGMQ did not archive the malformed workflow continuation message.");
  }
}

async function acknowledgeMessage(database: ContinuationQueueDatabase, messageId: bigint) {
  const result = await database.$queryRaw<Array<{ deleted: boolean }>>`
    SELECT pgmq.delete('workflow_continuations', ${messageId}) AS deleted
  `;
  if (result[0]?.deleted !== true) {
    throw new Error("PGMQ did not acknowledge the completed workflow continuation message.");
  }
}

/**
 * Reads a bounded PGMQ batch and acknowledges only messages whose durable
 * continuation state is terminal. Capacity and in-flight claims remain
 * unacknowledged so PGMQ can make them visible again after the visibility
 * timeout. Duplicate delivery is fenced by the PostgreSQL continuation claim.
 */
export async function consumeWorkflowContinuationBatch(
  database: ContinuationQueueDatabase,
  dependencies: ConsumeContinuationDependencies,
  input: ConsumeContinuationBatchInput = {},
): Promise<{ read: number; acknowledged: number; deferred: number }> {
  const batchSize = input.batchSize ?? 5;
  const visibilityTimeoutSeconds = input.visibilityTimeoutSeconds ?? DEFAULT_CONTINUATION_VISIBILITY_SECONDS;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 25) {
    throw new Error("The continuation consumer batch size must be an integer from 1 to 25.");
  }
  if (!Number.isInteger(visibilityTimeoutSeconds) || visibilityTimeoutSeconds < 30 || visibilityTimeoutSeconds > 600) {
    throw new Error("The continuation visibility timeout must be between 30 and 600 seconds.");
  }

  const messages = await database.$queryRaw<PgmqMessage[]>`
    SELECT msg_id, read_ct, message
    FROM pgmq.read(
      'workflow_continuations',
      ${visibilityTimeoutSeconds},
      ${batchSize}
    )
  `;

  let acknowledged = 0;
  let deferred = 0;

  for (const message of messages) {
    const continuationId = readContinuationId(message.message);
    if (!continuationId) {
      // Preserve malformed payloads for inspection instead of permanently deleting them.
      await archiveMessage(database, message.msg_id);
      acknowledged += 1;
      continue;
    }

    if (message.read_ct >= CONTINUATION_REDELIVERY_WARNING_COUNT) {
      console.warn("[worker] PGMQ continuation has been delivered repeatedly; leaving it available for durable-state reconciliation:", {
        continuationId,
        readCount: message.read_ct,
      });
    }

    let result: ContinuationResult;
    try {
      result = await dependencies.execute(continuationId);
    } catch (error) {
      // Leave the message unacknowledged. Stale-run recovery and the database
      // claim fence determine whether it can be safely processed again.
      console.error("[worker] Continuation execution failed before a durable result:", {
        continuationId,
        error: error instanceof Error ? error.message : "Unknown error",
      });
      continue;
    }

    if (result.status === "completed" || result.status === "failed"
      || (result.status === "skipped" && result.reason === "not_found")) {
      await acknowledgeMessage(database, message.msg_id);
      acknowledged += 1;
      continue;
    }

    if (result.status === "deferred") {
      deferred += 1;
      continue;
    }

    // A duplicate message can arrive while another worker owns the claim.
    // Acknowledge only if the database already records a terminal outcome.
    const current = await database.workflowRunContinuation.findUnique({
      where: { id: continuationId },
      select: { status: true, run: { select: { status: true } } },
    });
    if (!current || current.status === "COMPLETED" || current.status === "FAILED"
      || current.run.status === "SUCCEEDED" || current.run.status === "FAILED" || current.run.status === "CANCELLED") {
      await acknowledgeMessage(database, message.msg_id);
      acknowledged += 1;
    }
  }

  return { read: messages.length, acknowledged, deferred };
}
