import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  getRequestWorkspace: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { workflow: { findMany: mocks.findMany } } }));
vi.mock("@/lib/workspace", () => ({ getRequestWorkspace: mocks.getRequestWorkspace }));

import { GET } from "@/app/api/workflows/route";

describe("GET /api/workflows", () => {
  beforeEach(() => {
    mocks.findMany.mockReset();
    mocks.getRequestWorkspace.mockReset().mockResolvedValue({
      context: { userId: "user-1", organizationId: "workspace-1", role: "member" },
    });
  });

  it("returns only workflow list fields and never exposes webhook ciphertext", async () => {
    mocks.findMany.mockResolvedValue([{
      id: "workflow-1",
      name: "Safe workflow",
      description: "Description",
      status: "ACTIVE",
      triggerType: "MANUAL",
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
      _count: { runs: 3 },
    }]);

    const response = await GET(new Request("http://localhost/api/workflows"));
    expect(response.status).toBe(200);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { organizationId: "workspace-1" },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        triggerType: true,
        updatedAt: true,
        _count: { select: { runs: true } },
      },
    });
    const payload = await response.json();
    expect(payload.data[0]).toMatchObject({ id: "workflow-1", runs: 3 });
    expect(payload.data[0]).not.toHaveProperty("webhookSecretCiphertext");
    expect(payload.data[0]).not.toHaveProperty("definition");
    expect(payload.data[0]).not.toHaveProperty("organizationId");
  });
});
