import { beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst, queryRawUnsafe, decryptSecret, createQuotaBoundWorkflowRun } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  queryRawUnsafe: vi.fn(),
  decryptSecret: vi.fn(),
  createQuotaBoundWorkflowRun: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { workflow: { findFirst }, $queryRawUnsafe: queryRawUnsafe },
}));
vi.mock("@/lib/secrets", () => ({ decryptSecret }));
vi.mock("@/lib/run-quota", () => ({ createQuotaBoundWorkflowRun }));

import { POST } from "@/app/api/webhooks/[workflowId]/route";
import { signWebhookPayload } from "@/lib/webhook-signature";

const SECRET = "test-signing-secret";
const UNIFORM_ERROR = { error: "Invalid webhook request." };

function webhookRequest(headers: Record<string, string> = {}, body = JSON.stringify({ hello: "world" })) {
  return new Request("http://localhost/api/webhooks/workflow-1", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function signedHeaders(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const deliveryId = "delivery-123456";
  return {
    "x-runlattice-delivery-id": deliveryId,
    "x-runlattice-timestamp": timestamp,
    "x-runlattice-signature": `v1=${signWebhookPayload(SECRET, timestamp, deliveryId, body)}`,
  };
}

const context = { params: Promise.resolve({ workflowId: "workflow-1" }) };

describe("POST /api/webhooks/[workflowId]", () => {
  beforeEach(() => {
    findFirst.mockReset();
    queryRawUnsafe.mockReset();
    decryptSecret.mockReset();
    createQuotaBoundWorkflowRun.mockReset();

    queryRawUnsafe.mockResolvedValue([{ count: 1, lastRequest: BigInt(Date.now()) }]);
    findFirst.mockResolvedValue({
      id: "workflow-1",
      organizationId: "workspace-1",
      webhookSecretCiphertext: "ciphertext",
    });
    decryptSecret.mockReturnValue(SECRET);
    createQuotaBoundWorkflowRun.mockResolvedValue({
      allowed: true,
      data: { id: "run-1", status: "QUEUED", createdAt: new Date() },
    });
  });

  it("accepts a correctly signed delivery", async () => {
    const body = JSON.stringify({ hello: "world" });
    const response = await POST(webhookRequest(signedHeaders(body), body), context);
    expect(response.status).toBe(202);
  });

  it("returns the uniform 401 for an unknown or inactive workflow", async () => {
    findFirst.mockResolvedValue(null);
    const response = await POST(webhookRequest(), context);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNIFORM_ERROR);
  });

  it("returns the uniform 401 when the workflow has no webhook secret", async () => {
    findFirst.mockResolvedValue({ id: "workflow-1", organizationId: "workspace-1", webhookSecretCiphertext: null });
    const response = await POST(webhookRequest(), context);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNIFORM_ERROR);
  });

  it("returns the uniform 401 when the stored secret cannot be decrypted", async () => {
    decryptSecret.mockImplementation(() => {
      throw new Error("decrypt failed");
    });
    const response = await POST(webhookRequest(), context);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNIFORM_ERROR);
  });

  it("returns the uniform 401 when the delivery id header is missing", async () => {
    const response = await POST(webhookRequest(), context);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNIFORM_ERROR);
  });

  it("returns the uniform 401 for an invalid signature", async () => {
    const body = JSON.stringify({ hello: "world" });
    const headers = signedHeaders(body);
    headers["x-runlattice-signature"] = `v1=${"0".repeat(64)}`;
    const response = await POST(webhookRequest(headers, body), context);
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNIFORM_ERROR);
  });

  it("still returns 400 for a malformed JSON payload", async () => {
    const response = await POST(webhookRequest({}, "not-json"), context);
    expect(response.status).toBe(400);
  });

  it("rate limits repeated deliveries from the same IP and workflow", async () => {
    queryRawUnsafe.mockResolvedValue([{ count: 61, lastRequest: BigInt(Date.now() - 30_000) }]);
    const response = await POST(webhookRequest(), context);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(findFirst).not.toHaveBeenCalled();
  });
});
