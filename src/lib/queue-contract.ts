export interface WorkflowRunMessage {
  runId: string;
  workflowId: string;
}

/**
 * Queue-provider boundary for committed workflow-run intents.
 * Implementations must make publishing the same run ID safe to repeat.
 */
export interface WorkflowRunPublisher {
  publish(message: WorkflowRunMessage): Promise<void>;
}
