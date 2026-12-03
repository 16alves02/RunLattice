import { beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst, deleteMany, getRequestWorkspace, canManageWorkspace, syncWorkflowSchedule } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  deleteMany: vi.fn(),
  getRequestWorkspace: vi.fn(),
  canManageWorkspace: vi.fn(),
  syncWorkflowSchedule: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { workflow: { findFirst, deleteMany } },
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
    deleteMany.mockReset();
    getRequestWorkspace.mockReset();
    canManageWorkspace.mockReset();
    syncWorkflowSchedule.mockReset();

    getRequestWorkspace.mockResolvedValue({
      context: { userId: "user-owner", organizationId: "workspace-owner", role: "owner" },
    });
    canManageWorkspace.mockReturnValue(true);
    syncWorkflowSchedule.mockResolvedValue(true);
    deleteMany.mockResolvedValue({ count: 1 });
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

  it("removes a scheduler only after verifying workspace ownership", async () => {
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
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: "workflow-owned", organizationId: "workspace-owner" },
    });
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
