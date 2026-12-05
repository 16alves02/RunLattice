import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { POST } from "../../src/app/api/workspace/deletion/route";
import { POST as confirmCredentialRevocation } from "../../src/app/api/workspace/deletion/confirm/route";
import { POST as retryDeletion } from "../../src/app/api/workspace/deletion/retry/route";
import { prisma } from "../../src/lib/prisma";

const mocks = vi.hoisted(() => ({
  getRequestWorkspace: vi.fn(),
  canManageWorkspace: vi.fn(),
}));

vi.mock("../../src/lib/workspace", () => ({
  getRequestWorkspace: mocks.getRequestWorkspace,
  canManageWorkspace: mocks.canManageWorkspace,
}));

describe("workspace deletion request API", () => {
  let organizationId: string;
  let userId: string;

  const makeRequest = (requestedOrganizationId: string) => new Request("http://localhost/api/workspace/deletion", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organizationId: requestedOrganizationId, confirmation: "DELETE" }),
  });

  beforeEach(async () => {
    organizationId = randomUUID();
    userId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Deletion API test", slug: `deletion-${organizationId}` },
    });
    await prisma.user.create({
      data: { id: userId, name: "Deletion API test", email: `deletion-${userId}@example.test` },
    });
    await prisma.member.create({
      data: { id: randomUUID(), organizationId, userId, role: "owner" },
    });
    mocks.getRequestWorkspace.mockResolvedValue({
      context: { userId, organizationId, role: "owner" },
    });
    mocks.canManageWorkspace.mockReturnValue(true);
  });

  afterEach(async () => {
    await prisma.workspaceDeletion.deleteMany({ where: { organizationId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    vi.clearAllMocks();
  });

  it("rejects a stale settings page if the active workspace changed in another tab", async () => {
    const otherOrganizationId = randomUUID();
    const response = await POST(makeRequest(otherOrganizationId));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "The active workspace changed. Reload settings before confirming deletion." });
    expect(await prisma.workspaceDeletion.findUnique({ where: { organizationId } })).toBeNull();
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } })).status).toBe("ACTIVE");
  });

  it("rejects stale manual credential confirmation when the active workspace changed", async () => {
    const response = await confirmCredentialRevocation(new Request("http://localhost/api/workspace/deletion/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        organizationId: randomUUID(),
        connectionId: "http-connection-1",
        confirmation: "I_HAVE_REVOKED_THIS_CREDENTIAL",
      }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "The active workspace changed. Reload settings before confirming credential revocation.",
    });
  });

  it("rejects stale deletion retry when the active workspace changed", async () => {
    const response = await retryDeletion(new Request("http://localhost/api/workspace/deletion/retry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ organizationId: randomUUID() }),
    }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "The active workspace changed. Reload settings before retrying deletion.",
    });
  });

  it("requests deletion only for the workspace identifier confirmed in the page", async () => {
    const response = await POST(makeRequest(organizationId));

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ accepted: true, alreadyRequested: false, status: "REQUESTED" });
    expect((await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } })).status).toBe("DELETING");
    expect(await prisma.workspaceDeletion.findUnique({ where: { organizationId } })).toMatchObject({
      organizationId,
      requestedByUserId: userId,
      status: "REQUESTED",
    });
  });
});
