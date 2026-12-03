import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/validation", () => ({
  workflowDefinitionSchema: {
    safeParse: vi.fn((value: unknown) => ({ success: true, data: value })),
  },
}));

import { createInitialWorkflowExecutionState } from "@/lib/initial-continuation";

const definition = {
  nodes: [{ id: "trigger-1", kind: "trigger", title: "Manual trigger" }],
  edges: [],
};

describe("createInitialWorkflowExecutionState", () => {
  beforeEach(() => vi.stubEnv("RUNLATTICE_EXECUTION_PROVIDER", "pgmq"));
  afterEach(() => vi.unstubAllEnvs());

  it("does not create continuation rows while the legacy BullMQ provider is active", () => {
    vi.stubEnv("RUNLATTICE_EXECUTION_PROVIDER", "bullmq");
    expect(createInitialWorkflowExecutionState(definition, {})).toEqual({});
  });

  it("does not create continuation rows while the legacy BullMQ provider is active", () => {
    vi.stubEnv("RUNLATTICE_EXECUTION_PROVIDER", "bullmq");
    expect(createInitialWorkflowExecutionState(definition, {})).toEqual({});
  });

  it("persists the trigger cursor, input context and first continuation", () => {
    const input = { customerId: "customer-1", source: "manual" };
    const state = createInitialWorkflowExecutionState(definition, input);

    expect(state.currentNodeId).toBe("trigger-1");
    expect(state.executionContext).toEqual({ customerId: "customer-1", source: "manual", steps: {} });
    expect(state.continuations.create.nodeId).toBe("trigger-1");
    expect(state.continuations.create.dedupeKey).toMatch(/^initial:/);
  });

  it("wraps non-object JSON inputs without losing the original value", () => {
    const state = createInitialWorkflowExecutionState(definition, "hello");
    expect(state.executionContext).toEqual({ value: "hello", steps: {} });
  });

  it("rejects definitions without a trigger", () => {
    expect(() => createInitialWorkflowExecutionState({ nodes: [], edges: [] }, {}))
      .toThrow("no trigger node");
  });
});
