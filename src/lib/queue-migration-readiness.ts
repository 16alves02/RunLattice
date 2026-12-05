const PENDING_BULLMQ_STATES = [
  "wait",
  "active",
  "delayed",
  "paused",
  "waiting-children",
  "prioritized",
] as const;

interface BullMqQueueCounts {
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
}

/**
 * Refuses the PGMQ cutover while BullMQ still owns workflow-run work.
 * Completed and failed history is deliberately ignored; only work that could
 * still be executed or resumed must be drained or reconciled first.
 */
export async function assertBullMqWorkflowQueueDrained(queue: BullMqQueueCounts): Promise<void> {
  const counts = await queue.getJobCounts(...PENDING_BULLMQ_STATES);
  const pending = PENDING_BULLMQ_STATES
    .map((state) => [state, counts[state] ?? 0] as const)
    .filter(([, count]) => count > 0);
  if (pending.length > 0) {
    const summary = pending.map(([state, count]) => `${state}=${count}`).join(", ");
    throw new Error(
      `PGMQ execution cannot start while BullMQ still has pending workflow jobs (${summary}). Drain or reconcile them before cutover.`,
    );
  }
}
