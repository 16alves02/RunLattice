import { beforeEach, describe, expect, it, vi } from "vitest";

const { findMany, create, getRequestWorkspace, canManageWorkspace } = vi.hoisted(() => ({
  findMany: vi.fn(),
  create: vi.fn(),
  getRequestWorkspace: vi.fn(),
  canManageWorkspace: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { workflow: { findMany, create } },
}));
vi.mock("@/lib/workspace", () => ({
  getRequestWorkspace,
  canManageWorkspace,
}));
vi.mock("@/lib/validation", () => ({
  createWorkflowSchema: {
    safeParse: (value: { name: string; description?: string; definition: unknown }) => ({
      success: true,
      data: { name: value.name, description: value.description ?? "", definition: value.definition },
    }),
  },
}));
vi.mock("@/lib/trigger-type", () => ({
  inferTriggerType: () => "MANUAL",
}));

import { GET, POST } from "@/app/api/workflows/route";

const safeRow = {
  id: "workflow-1",
  name: "Daily report",
  description: "",
  status: "ACTIVE",
  triggerType: "WEBHOOK",
  organizationId: "workspace-1",
  userId: "user-1",
  definition: { nodes: [], edges: [] },
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-02T00:00:00.000Z"),
};

describe("/api/workflows", () => {
  beforeEach(() => {
    findMany.mockReset();
    create.mockReset();
    getRequestWorkspace.mockReset();
    canManageWorkspace.mockReset();

    getRequestWorkspace.mockResolvedValue({
      context: { userId: "user-1", organizationId: "workspace-1", role: "owner" },
    });
    canManageWorkspace.mockReturnValue(true);
  });

  it("lists workflows without exposing webhook secret ciphertext", async () => {
    findMany.mockResolvedValue([{ ...safeRow, _count: { runs: 7 } }]);

    const response = await GET(new Request("http://localhost/api/workflows"));
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].runs).toBe(7);
    expect(body.data[0]).not.toHaveProperty("webhookSecretCiphertext");
    expect(body.data[0]).not.toHaveProperty("_count");

    const query = findMany.mock.calls[0][0];
    expect(query.select).toBeDefined();
    expect(query.select).not.toHaveProperty("webhookSecretCiphertext");
    expect(query.include).toBeUndefined();
    expect(query.take).toBe(51);
    expect(query.orderBy).toEqual([{ updatedAt: "desc" }, { id: "desc" }]);
  });

  it("paginates workflow results with a bounded cursor query", async () => {
    findMany.mockResolvedValue(Array.from({ length: 51 }, (_, index) => ({
      ...safeRow,
      id: `workflow-${index + 1}`,
      _count: { runs: index },
    })));

    const response = await GET(new Request("http://localhost/api/workflows?cursor=workflow-previous"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toHaveLength(50);
    expect(body.nextCursor).toBe("workflow-50");
    const query = findMany.mock.calls[0][0];
    expect(query.cursor).toEqual({ id: "workflow-previous" });
    expect(query.skip).toBe(1);
    expect(query.take).toBe(51);
  });

  it("rejects malformed pagination cursors", async () => {
    const response = await GET(new Request("http://localhost/api/workflows?cursor=%3Cscript%3E"));
    expect(response.status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("creates a workflow without exposing webhook secret ciphertext", async () => {
    create.mockResolvedValue({ ...safeRow });

    const response = await POST(new Request("http://localhost/api/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Daily report", definition: { nodes: [], edges: [] } }),
    }));
    expect(response.status).toBe(201);

    const body = await response.json();
    expect(body.data.id).toBe("workflow-1");
    expect(body.data).not.toHaveProperty("webhookSecretCiphertext");

    const query = create.mock.calls[0][0];
    expect(query.select).toBeDefined();
    expect(query.select).not.toHaveProperty("webhookSecretCiphertext");
  });
});
