import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { workflowDefinitionSchema } from "@/lib/validation";
import type { WorkflowDefinition } from "@/lib/types";

/**
 * Seeds a newly created run with its trigger cursor, persisted input context,
 * and first durable continuation. Call inside the same transaction that
 * creates the WorkflowRun and its outbox event.
 */
export function createInitialWorkflowExecutionState(
  rawDefinition: unknown,
  runInput: Prisma.InputJsonValue,
) {
  if (process.env.RUNLATTICE_EXECUTION_PROVIDER !== "pgmq") return {};

  const parsed = workflowDefinitionSchema.safeParse(rawDefinition);
  if (!parsed.success) throw new Error("The saved workflow definition is invalid.");

  const definition = parsed.data as WorkflowDefinition;
  const trigger = definition.nodes.find((node) => node.kind === "trigger");
  if (!trigger) throw new Error("The workflow has no trigger node for its initial continuation.");

  const executionContext = runInput && typeof runInput === "object" && !Array.isArray(runInput)
    ? { ...(runInput as Record<string, Prisma.InputJsonValue | null>), steps: {} }
    : { value: runInput, steps: {} };

  return {
    currentNodeId: trigger.id,
    executionContext: executionContext as Prisma.InputJsonValue,
    continuations: {
      create: {
        nodeId: trigger.id,
        dedupeKey: `initial:${randomUUID()}`,
      },
    },
  };
}
