import type { Prisma, PrismaClient } from "@prisma/client";
import { claimWorkflowContinuation } from "@/lib/continuation-claim";
import { refreshWorkflowContinuationHeartbeat } from "@/lib/continuation-heartbeat";
import { createRunStepIfLeaseOwned } from "@/lib/run-lease";
import { persistRunStepCheckpoint } from "@/lib/run-checkpoint";
import { evaluateCondition } from "@/lib/condition";
import { resolveNextExecutionNode, validateExecutableWorkflow } from "@/lib/execution";
import { workflowDefinitionSchema } from "@/lib/validation";
import type { WorkflowDefinition } from "@/lib/types";
import { PLAN_LIMITS, resolveEntitledPlan } from "@/lib/billing-core";

interface ExecuteWorkflowContinuationInput {
  continuationId: string;
  leaseToken: string;
  now?: Date;
}

interface ContinuationExecutionDependencies {
  executeAction(
    node: WorkflowDefinition["nodes"][number],
    organizationId: string,
    input: unknown,
  ): Promise<unknown>;
  isOutcomeUnknown(error: unknown): boolean;
  serializeResult?(result: unknown): Prisma.InputJsonValue;
}

type ContinuationExecutionResult =
  | { status: "completed"; runId: string; nextNodeId: string | null }
  | { status: "deferred"; reason: "capacity" }
  | { status: "skipped"; reason: "not_found" | "not_ready" }
  | { status: "failed"; runId: string; outcomeUnknown: boolean };

/**
 * Executes exactly one persisted workflow node.
 *
 * The queue adapter owns message acknowledgement. It must acknowledge only
 * after this function returns a durable result; a capacity result must remain
 * eligible for redelivery. This function never retries an external action.
 */
export async function executeWorkflowContinuation(
  database: PrismaClient,
  input: ExecuteWorkflowContinuationInput,
  dependencies: ContinuationExecutionDependencies,
): Promise<ContinuationExecutionResult> {
  const now = input.now ?? new Date();

  const pending = await database.workflowRunContinuation.findUnique({
    where: { id: input.continuationId },
    select: {
      id: true,
      runId: true,
      nodeId: true,
      status: true,
      run: {
        select: {
          workflowId: true,
          workflow: {
            select: { organizationId: true, status: true },
          },
        },
      },
    },
  });
  if (!pending) return { status: "skipped", reason: "not_found" };
  if (pending.status !== "DISPATCHED") return { status: "skipped", reason: "not_ready" };

  if (!pending.run.workflow.organizationId || pending.run.workflow.status !== "ACTIVE") {
    const cancelledAt = new Date();
    const reason = "Workflow is unavailable, inactive or no longer assigned to a workspace.";
    await database.$transaction(async (transaction) => {
      const runUpdate = await transaction.workflowRun.updateMany({
        where: { id: pending.runId, status: "QUEUED" },
        data: {
          status: "CANCELLED",
          finishedAt: cancelledAt,
          heartbeatAt: null,
          leaseToken: null,
          error: reason,
        },
      });
      const continuationUpdate = await transaction.workflowRunContinuation.updateMany({
        where: { id: pending.id, runId: pending.runId, status: "DISPATCHED" },
        data: { status: "FAILED", completedAt: cancelledAt, claimToken: null, lastError: reason },
      });
      if (runUpdate.count !== 1 || continuationUpdate.count !== 1) {
        throw new Error("The detached workflow cancellation could not be persisted atomically.");
      }
    });
    return { status: "skipped", reason: "not_ready" };
  }

  const organizationId = pending.run.workflow.organizationId;
  const subscription = await database.billingSubscription.findUnique({
    where: { organizationId },
    select: { plan: true, status: true, currentPeriodEnd: true },
  });
  const plan = resolveEntitledPlan(subscription);
  const claim = await claimWorkflowContinuation(database, {
    continuationId: input.continuationId,
    leaseToken: input.leaseToken,
    concurrencyLimit: PLAN_LIMITS[plan].concurrentRuns,
    now,
  });
  if (!claim.claimed) {
    if (claim.reason === "capacity") return { status: "deferred", reason: "capacity" };
    return { status: "skipped", reason: claim.reason };
  }

  const run = await database.workflowRun.findUnique({
    where: { id: claim.runId },
    include: { workflow: true },
  });
  if (!run || run.workflowId !== claim.workflowId || !run.workflow.organizationId
    || run.workflow.organizationId !== claim.organizationId) {
    throw new Error("The claimed workflow run could not be loaded consistently.");
  }

  let heartbeatInFlight = false;
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    void refreshWorkflowContinuationHeartbeat(database, {
      runId: run.id,
      continuationId: input.continuationId,
      leaseToken: input.leaseToken,
    }).then((refreshed) => {
      if (!refreshed) {
        console.warn("[worker] PGMQ continuation heartbeat skipped because the run lease is no longer owned:", {
          continuationId: input.continuationId,
        });
      }
    }).catch((error: unknown) => {
      console.error("[worker] Unable to refresh PGMQ continuation heartbeat:", {
        continuationId: input.continuationId,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }).finally(() => {
      heartbeatInFlight = false;
    });
  }, 20_000);
  heartbeatTimer.unref();

  const priorOutput = run.output && typeof run.output === "object" && !Array.isArray(run.output)
    ? run.output
    : null;
  const previousSteps = priorOutput && Array.isArray(priorOutput.steps) ? priorOutput.steps : [];

  let activeStep: { nodeId: string; title: string; startedAt: Date } | null = null;
  const failClaimedStep = async (
    stepId: string,
    message: string,
    outcomeUnknown: boolean,
  ) => {
    const finishedAt = new Date();
    const status = outcomeUnknown ? "OUTCOME_UNKNOWN" : "FAILED";
    const output = {
      executionMode: "LIVE",
      steps: [
        ...previousSteps,
        ...(activeStep ? [{
          nodeId: activeStep.nodeId,
          title: activeStep.title,
          status,
          startedAt: activeStep.startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          error: message,
        }] : []),
      ],
      message: "Workflow execution stopped after a failed step.",
    } as Prisma.InputJsonValue;

    await database.$transaction(async (transaction) => {
      const stepUpdate = await transaction.workflowRunStep.updateMany({
        where: { id: stepId, runId: run.id, status: "RUNNING" },
        data: { status, finishedAt, error: message },
      });
      if (stepUpdate.count !== 1) {
        throw new Error("The claimed workflow step changed before failure could be recorded.");
      }

      const runUpdate = await transaction.workflowRun.updateMany({
        where: { id: run.id, status: "RUNNING", leaseToken: input.leaseToken },
        data: {
          status: "FAILED",
          output,
          error: message,
          finishedAt,
          heartbeatAt: null,
          leaseToken: null,
        },
      });
      if (runUpdate.count !== 1) {
        throw new Error("The workflow lease changed before failure could be recorded.");
      }

      const continuationUpdate = await transaction.workflowRunContinuation.updateMany({
        where: {
          id: input.continuationId,
          runId: run.id,
          status: "CLAIMED",
          claimToken: input.leaseToken,
        },
        data: { status: "FAILED", lastError: message, completedAt: finishedAt, claimToken: null },
      });
      if (continuationUpdate.count !== 1) {
        throw new Error("The continuation claim changed before failure could be recorded.");
      }
    });
  };

  let stepId: string | null = null;
  let externalActionInvoked = false;
  let externalActionSucceeded = false;
  try {
    if (run.status !== "RUNNING" || run.leaseToken !== input.leaseToken
      || run.currentNodeId !== claim.nodeId || !run.workflow.organizationId
      || run.workflow.status !== "ACTIVE") {
      throw new Error("The workflow lease, cursor or active state changed after the continuation was claimed.");
    }

    const parsedDefinition = workflowDefinitionSchema.safeParse(run.workflow.definition);
    if (!parsedDefinition.success) throw new Error("The saved workflow definition is invalid.");
    const definition = parsedDefinition.data as WorkflowDefinition;
    validateExecutableWorkflow(definition);

    const node = definition.nodes.find((candidate) => candidate.id === claim.nodeId);
    if (!node) throw new Error("The persisted continuation references a missing workflow node.");

    if (!run.executionContext || typeof run.executionContext !== "object"
      || Array.isArray(run.executionContext)) {
      throw new Error("The workflow has no valid persisted execution context; refusing to restart from an empty context.");
    }
    const executionContext = JSON.parse(JSON.stringify(run.executionContext)) as Record<string, unknown>;
    if (!executionContext.steps || typeof executionContext.steps !== "object" || Array.isArray(executionContext.steps)) {
      throw new Error("The persisted execution context has no valid step result map.");
    }

    const ledgerStep = await createRunStepIfLeaseOwned(database, {
      runId: run.id,
      leaseToken: input.leaseToken,
      nodeId: node.id,
      title: node.title,
      kind: node.kind,
    });
    if (!ledgerStep) throw new Error("The execution lease was lost before the step record could be created.");
    stepId = ledgerStep.id;
    activeStep = { nodeId: node.id, title: node.title, startedAt: ledgerStep.startedAt };

    let result: unknown;
    if (node.kind === "trigger") {
      result = {};
    } else if (node.kind === "condition") {
      if (!node.config || !("operator" in node.config)) {
        throw new Error(`Condition "${node.title}" has no valid rule.`);
      }
      result = { condition: evaluateCondition(node.config, executionContext) };
    } else {
      const currentLease = await database.workflowRun.findFirst({
        where: { id: run.id, status: "RUNNING", leaseToken: input.leaseToken },
        select: { id: true },
      });
      if (!currentLease) throw new Error("The execution lease was lost before the external action.");
      externalActionInvoked = true;
      result = await dependencies.executeAction(node, claim.organizationId, executionContext);
      externalActionSucceeded = true;
    }

    if (result && typeof result === "object" && !Array.isArray(result)) {
      (executionContext.steps as Record<string, unknown>)[node.id] = result;
    }

    const persistedResult = dependencies.serializeResult
      ? dependencies.serializeResult(result)
      : (result && typeof result === "object" && !Array.isArray(result)
        ? result as Prisma.InputJsonValue
        : (result ?? {}) as Prisma.InputJsonValue);

    const nextNode = resolveNextExecutionNode(definition, node, executionContext);
    const finishedAt = new Date();
    const output = {
      executionMode: "LIVE",
      steps: [
        ...previousSteps,
        {
          nodeId: node.id,
          title: node.title,
          status: "SUCCEEDED",
          startedAt: ledgerStep.startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          ...(persistedResult && typeof persistedResult === "object" && !Array.isArray(persistedResult)
            && Object.keys(persistedResult).length > 0 ? { result: persistedResult } : {}),
        },
      ],
      ...(nextNode ? {} : { message: "Workflow actions completed successfully." }),
    } as Prisma.InputJsonValue;

    const checkpointed = await persistRunStepCheckpoint(database, {
      runId: run.id,
      leaseToken: input.leaseToken,
      stepId: ledgerStep.id,
      continuationId: input.continuationId,
      nextNodeId: nextNode?.id ?? null,
      executionContext: executionContext as Prisma.InputJsonValue,
      stepResult: persistedResult,
      output,
      finishedAt,
      enqueueContinuation: Boolean(nextNode),
      yieldRunToQueue: Boolean(nextNode),
      completeRun: !nextNode,
    });
    if (!checkpointed) throw new Error("The execution lease was lost while saving the completed step.");

    return { status: "completed", runId: run.id, nextNodeId: nextNode?.id ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The workflow step failed.";
    if (stepId) {
      const outcomeUnknown = dependencies.isOutcomeUnknown(error) || (externalActionInvoked && externalActionSucceeded);
      await failClaimedStep(stepId, message, outcomeUnknown);
      return { status: "failed", runId: run.id, outcomeUnknown };
    }

    // No external action was started before the ledger step was created.
    await database.$transaction(async (transaction) => {
      const failedAt = new Date();
      const runUpdate = await transaction.workflowRun.updateMany({
        where: { id: run.id, status: "RUNNING", leaseToken: input.leaseToken },
        data: {
          status: "FAILED",
          error: message,
          finishedAt: failedAt,
          heartbeatAt: null,
          leaseToken: null,
        },
      });
      if (runUpdate.count !== 1) {
        throw new Error("The workflow lease changed before the pre-step failure could be recorded.");
      }

      const continuationUpdate = await transaction.workflowRunContinuation.updateMany({
        where: {
          id: input.continuationId,
          runId: run.id,
          status: "CLAIMED",
          claimToken: input.leaseToken,
        },
        data: { status: "FAILED", lastError: message, completedAt: failedAt, claimToken: null },
      });
      if (continuationUpdate.count !== 1) {
        throw new Error("The continuation claim changed before the pre-step failure could be recorded.");
      }
    });
    return { status: "failed", runId: run.id, outcomeUnknown: false };
  } finally {
    clearInterval(heartbeatTimer);
  }
}