import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  createStep: vi.fn(),
  checkpoint: vi.fn(),
  safeParse: vi.fn(),
  validate: vi.fn(),
  resolveNext: vi.fn(),
  evaluate: vi.fn(),
}));

vi.mock("@/lib/continuation-claim", () => ({ claimWorkflowContinuation: mocks.claim }));
vi.mock("@/lib/run-lease", () => ({ createRunStepIfLeaseOwned: mocks.createStep }));
vi.mock("@/lib/run-checkpoint", () => ({ persistRunStepCheckpoint: mocks.checkpoint }));
vi.mock("@/lib/validation", () => ({ workflowDefinitionSchema: { safeParse: mocks.safeParse } }));
vi.mock("@/lib/execution", () => ({
  validateExecutableWorkflow: mocks.validate,
  resolveNextExecutionNode: mocks.resolveNext,
}));
vi.mock("@/lib/condition", () => ({ evaluateCondition: mocks.evaluate }));

import { executeWorkflowContinuation } from "@/lib/continuation-executor";

const trigger = { id: "trigger-1", kind: "trigger", title: "Manual trigger" };
const action = {
  id: "action-1",
  kind: "action",
  title: "Send message",
  config: { integrationId: "discord", actionId: "send_message", connectionId: "connection-1", message: "Hello" },
};
const definition = { nodes: [trigger, action], edges: [{ from: "trigger-1", to: "action-1" }] };

function createDatabase(overrides: Record<string, unknown> = {}) {
  const run = {
    id: "run-1",
    workflowId: "workflow-1",
    status: "RUNNING",
    leaseToken: "lease-1",
    currentNodeId: "trigger-1",
    input: { source: "test" },
    executionContext: { source: "test", steps: {} },
    output: { executionMode: "LIVE", steps: [] },
    workflow: {
      id: "workflow-1",
      status: "ACTIVE",
      organizationId: "org-1",
      definition,
    },
  };
  const transaction = {
    workflowRunStep: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    workflowRun: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    workflowRunContinuation: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const database = {
    workflowRunContinuation: {
      findUnique: vi.fn().mockResolvedValue({
        id: "continuation-1",
        runId: "run-1",
        nodeId: "trigger-1",
        status: "DISPATCHED",
        run: { workflowId: "workflow-1", workflow: { organizationId: "org-1", status: "ACTIVE" } },
      }),
    },
    billingSubscription: { findUnique: vi.fn().mockResolvedValue(null) },
    workflowRun: {
      findUnique: vi.fn().mockResolvedValue(run),
      findFirst: vi.fn().mockResolvedValue({ id: "run-1" }),
    },
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    ...overrides,
  };
  return { database, run, transaction };
}

describe("executeWorkflowContinuation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.claim.mockResolvedValue({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "trigger-1",
      organizationId: "org-1",
    });
    mocks.safeParse.mockReturnValue({ success: true, data: definition });
    mocks.validate.mockReturnValue(definition.nodes);
    mocks.createStep.mockResolvedValue({
      id: "step-1",
      startedAt: new Date("2026-12-03T10:00:00.000Z"),
    });
    mocks.checkpoint.mockResolvedValue(true);
    mocks.resolveNext.mockReturnValue(action);
  });


  it("cancels a queued continuation when its workflow is inactive", async () => {
    const { database, transaction } = createDatabase();
    database.workflowRunContinuation.findUnique.mockResolvedValue({
      id: "continuation-1",
      runId: "run-1",
      nodeId: "trigger-1",
      status: "DISPATCHED",
      run: { workflowId: "workflow-1", workflow: { organizationId: "org-1", status: "PAUSED" } },
    });
    const executeAction = vi.fn();

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "skipped", reason: "not_ready" });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(transaction.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: "QUEUED" },
      data: expect.objectContaining({ status: "CANCELLED" }),
    }));
    expect(transaction.workflowRunContinuation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "continuation-1", runId: "run-1", status: "DISPATCHED" },
      data: expect.objectContaining({ status: "FAILED" }),
    }));
  });


  it("cancels a queued continuation when its workflow has lost its workspace", async () => {
    const { database, transaction } = createDatabase();
    database.workflowRunContinuation.findUnique.mockResolvedValue({
      id: "continuation-1",
      runId: "run-1",
      nodeId: "trigger-1",
      status: "DISPATCHED",
      run: { workflowId: "workflow-1", workflow: { organizationId: null, status: "ACTIVE" } },
    });
    const executeAction = vi.fn();

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "skipped", reason: "not_ready" });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(transaction.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "CANCELLED", heartbeatAt: null, leaseToken: null }),
    }));
    expect(transaction.workflowRunContinuation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", completedAt: expect.any(Date), claimToken: null }),
    }));
  });

  it("does not report a detached workflow as finalized when its run update misses", async () => {
    const { database, transaction } = createDatabase();
    database.workflowRunContinuation.findUnique.mockResolvedValue({
      id: "continuation-1",
      runId: "run-1",
      nodeId: "trigger-1",
      status: "DISPATCHED",
      run: { workflowId: "workflow-1", workflow: { organizationId: null, status: "ACTIVE" } },
    });
    transaction.workflowRun.updateMany.mockResolvedValue({ count: 0 });
    const executeAction = vi.fn();

    await expect(executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false })).rejects.toThrow(
      "detached workflow cancellation could not be persisted atomically",
    );
    expect(transaction.workflowRunContinuation.updateMany).toHaveBeenCalledOnce();
  });

  it("executes only the claimed node and atomically yields to the next node", async () => {
    const { database } = createDatabase();
    const executeAction = vi.fn().mockResolvedValue({ httpStatus: 204 });

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "completed", runId: "run-1", nextNodeId: "action-1" });
    expect(executeAction).not.toHaveBeenCalled();
    expect(mocks.createStep).toHaveBeenCalledOnce();
    expect(mocks.checkpoint).toHaveBeenCalledWith(database, expect.objectContaining({
      continuationId: "continuation-1",
      nextNodeId: "action-1",
      enqueueContinuation: true,
      yieldRunToQueue: true,
      completeRun: false,
    }));
  });

  it("keeps mapped HTTP response values in private execution context but out of persisted run history", async () => {
    const { database, run } = createDatabase();
    run.currentNodeId = "action-1";
    mocks.claim.mockResolvedValue({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "action-1",
      organizationId: "org-1",
    });
    mocks.resolveNext.mockReturnValue(undefined);
    const privateResponseValue = "private-invoice-reference";
    const executeAction = vi.fn().mockResolvedValue({
      httpStatus: 200,
      responseValue: privateResponseValue,
    });
    const serializeResult = vi.fn().mockReturnValue({ httpStatus: 200 });

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, {
      executeAction,
      isOutcomeUnknown: () => false,
      serializeResult,
    });

    expect(result).toEqual({ status: "completed", runId: "run-1", nextNodeId: null });
    expect(serializeResult).toHaveBeenCalledWith({
      httpStatus: 200,
      responseValue: privateResponseValue,
    });
    expect(mocks.checkpoint).toHaveBeenCalledWith(database, expect.objectContaining({
      executionContext: {
        source: "test",
        steps: {
          "action-1": {
            httpStatus: 200,
            responseValue: privateResponseValue,
          },
        },
      },
      stepResult: { httpStatus: 200 },
      output: expect.objectContaining({
        steps: [expect.objectContaining({
          nodeId: "action-1",
          result: { httpStatus: 200 },
        })],
      }),
      completeRun: true,
    }));
  });

  it("marks the last node terminal without creating another continuation", async () => {
    const { database, run } = createDatabase();
    run.currentNodeId = "action-1";
    mocks.claim.mockResolvedValue({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "action-1",
      organizationId: "org-1",
    });
    mocks.resolveNext.mockReturnValue(undefined);
    const executeAction = vi.fn().mockResolvedValue({ httpStatus: 204 });

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "completed", runId: "run-1", nextNodeId: null });
    expect(executeAction).toHaveBeenCalledOnce();
    expect(mocks.checkpoint).toHaveBeenCalledWith(database, expect.objectContaining({
      nextNodeId: null,
      enqueueContinuation: false,
      yieldRunToQueue: false,
      completeRun: true,
    }));
  });

  it("does not execute from an empty context when persisted state is missing", async () => {
    const { database, run } = createDatabase();
    (run as { executionContext: unknown }).executionContext = null;
    const executeAction = vi.fn();

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "failed", runId: "run-1", outcomeUnknown: false });
    expect(executeAction).not.toHaveBeenCalled();
    expect(database.$transaction).toHaveBeenCalledOnce();
  });

  it("does not report a pre-step failure as durable when the run transition affects no row", async () => {
    const { database, run, transaction } = createDatabase();
    (run as { executionContext: unknown }).executionContext = null;
    transaction.workflowRun.updateMany.mockResolvedValue({ count: 0 });
    const executeAction = vi.fn();

    await expect(executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false }))
      .rejects.toThrow("lease changed before the pre-step failure could be recorded");

    expect(executeAction).not.toHaveBeenCalled();
    expect(transaction.workflowRunContinuation.updateMany).not.toHaveBeenCalled();
  });

  it("leaves a continuation unclaimed when workspace capacity is full", async () => {
    const { database } = createDatabase();
    mocks.claim.mockResolvedValue({ claimed: false, reason: "capacity" });
    const executeAction = vi.fn();

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "deferred", reason: "capacity" });
    expect(database.workflowRun.findUnique).not.toHaveBeenCalled();
    expect(executeAction).not.toHaveBeenCalled();
  });

  it("preserves unknown external action outcomes without retrying", async () => {
    const { database, run } = createDatabase();
    run.currentNodeId = "action-1";
    mocks.claim.mockResolvedValue({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "action-1",
      organizationId: "org-1",
    });
    mocks.resolveNext.mockReturnValue(undefined);
    const unknownError = new Error("provider timeout");
    const executeAction = vi.fn().mockRejectedValue(unknownError);

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: (error) => error === unknownError });

    expect(result).toEqual({ status: "failed", runId: "run-1", outcomeUnknown: true });
    expect(database.$transaction).toHaveBeenCalledOnce();
    expect(executeAction).toHaveBeenCalledOnce();
  });

  it("marks a successful external action outcome unknown if its checkpoint cannot commit", async () => {
    const { database, run } = createDatabase();
    run.currentNodeId = "action-1";
    mocks.claim.mockResolvedValue({
      claimed: true,
      runId: "run-1",
      workflowId: "workflow-1",
      nodeId: "action-1",
      organizationId: "org-1",
    });
    mocks.resolveNext.mockReturnValue(undefined);
    mocks.checkpoint.mockRejectedValue(new Error("database connection lost"));
    const executeAction = vi.fn().mockResolvedValue({ httpStatus: 204 });

    const result = await executeWorkflowContinuation(database as never, {
      continuationId: "continuation-1",
      leaseToken: "lease-1",
    }, { executeAction, isOutcomeUnknown: () => false });

    expect(result).toEqual({ status: "failed", runId: "run-1", outcomeUnknown: true });
    expect(executeAction).toHaveBeenCalledOnce();
    expect(database.$transaction).toHaveBeenCalledOnce();
  });

});
