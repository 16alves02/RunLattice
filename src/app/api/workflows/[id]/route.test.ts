import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findFirst, deleteMany, workflowUpdateMany, runCount, queryRaw, transaction,
  getRequestWorkspace, canManageWorkspace, syncWorkflowSchedule,
} = vi.hoisted(() => {
  const findFirst = vi.fn();
  const deleteMany = vi.fn();
  const workflowUpdateMany = vi.fn();
  const runCount = vi.fn();
  const queryRaw = vi.fn();
  const transaction = {
    $queryRaw: queryRaw,
    workflow: { updateMany: workflowUpdateMany, deleteMany },
    workflowRun: { count: runCount },
  };
  return {
    findFirst, deleteMany, workflowUpdateMany, runCount, queryRaw, transaction,
    getRequestWorkspace: vi.fn(),
    canManageWorkspace: vi.fn(),
    syncWorkflowSchedule: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: { workflow: { findFirst, deleteMany }, $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)) },
}));
vi.mock("@/lib/workspace", () => ({
  getRequestWorkspace,
  canManageWorkspace,
}));
vi.mock("@/lib/schedule", () => ({
  syncWorkflowSchedule,
}));

import { DELETE, GET } from "@/app/api/workflows/[id]/route";

describe("DELETE /api/workflows/[id]", () => {
  beforeEach(() => {
    findFirst.mockReset();
    deleteMany.mockReset().mockResolvedValue({ count: 1 });
    workflowUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    runCount.mockReset().mockResolvedValue(0);
    queryRaw.mockReset().mockResolvedValue([]);
    getRequestWorkspace.mockReset();
    canManageWorkspace.mockReset();
    syncWorkflowSchedule.mockReset();

    getRequestWorkspace.mockResolvedValue({
      context: { userId: "user-owner", organizationId: "workspace-owner", role: "owner" },
    });
    canManageWorkspace.mockReturnValue(true);
    syncWorkflowSchedule.mockResolvedValue(true);
  });

  it("does not touch the shared scheduler for a workflow outside the workspace", async () => {
    findFirst.mockResolvedValue(null);

    const response = await DELETE(
      new Request("http://localhost/api/workflows/workflow-from-another-workspace", { method: "DELETE" }),
      { params: Promise.resolve({ id: "workflow-from-another-workspace" }) },
    );

    expect(response.status).toBe(404);
    expect(syncWorkflowSchedule).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("pauses under the workspace lock, removes the scheduler, then deletes when no runs are active", async () => {
    findFirst.mockResolvedValue({ id: "workflow-owned" });

    const response = await DELETE(
      new Request("http://localhost/api/workflows/workflow-owned", { method: "DELETE" }),
      { params: Promise.resolve({ id: "workflow-owned" }) },
    );

    expect(response.status).toBe(200);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner" },
      select: { id: true },
    });
    expect(syncWorkflowSchedule).toHaveBeenCalledOnce();
    expect(workflowUpdateMany).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner" },
      data: { status: "PAUSED" },
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner", status: "PAUSED" },
    });
  });
  it("keeps the workflow paused and preserves run history while queued or running executions exist", async () => {
    findFirst.mockResolvedValue({ id: "workflow-owned" });
    runCount.mockResolvedValue(2);

    const response = await DELETE(
      new Request("http://localhost/api/workflows/workflow-owned", { method: "DELETE" }),
      { params: Promise.resolve({ id: "workflow-owned" }) },
    );

    expect(response.status).toBe(409);
    expect(workflowUpdateMany).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner" },
      data: { status: "PAUSED" },
    });
    expect(syncWorkflowSchedule).toHaveBeenCalledOnce();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ activeRuns: 2 });
  });

});


describe("GET /api/workflows/[id]", () => {
  beforeEach(() => {
    findFirst.mockReset();
    getRequestWorkspace.mockReset();
    getRequestWorkspace.mockResolvedValue({
      context: { userId: "user-owner", organizationId: "workspace-owner", role: "owner" },
    });
  });

  it("selects only builder fields and excludes webhook secrets and internal run state", async () => {
    findFirst.mockResolvedValue({
      id: "workflow-owned", name: "Safe workflow", description: "", status: "ACTIVE",
      triggerType: "MANUAL", definition: { nodes: [], edges: [] },
      createdAt: new Date("2026-01-01T00:00:00.000Z"), updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    const response = await GET(
      new Request("http://localhost/api/workflows/workflow-owned"),
      { params: Promise.resolve({ id: "workflow-owned" }) },
    );
    expect(response.status).toBe(200);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner" },
      select: {
        id: true, name: true, description: true, status: true, triggerType: true,
        definition: true, createdAt: true, updatedAt: true,
      },
    });
    const payload = await response.json();
    expect(payload.data).not.toHaveProperty("webhookSecretCiphertext");
    expect(payload.data).not.toHaveProperty("runs");
    expect(payload.data).not.toHaveProperty("executionContext");
    expect(payload.data).not.toHaveProperty("leaseToken");
  });
});
