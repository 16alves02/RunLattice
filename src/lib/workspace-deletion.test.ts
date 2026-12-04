import { describe, expect, it, vi } from "vitest";
import { attestManualCredentialRevocation, requestWorkspaceDeletion } from "@/lib/workspace-deletion";

function createDatabase(input: { role?: string; existing?: boolean } = {}) {
  const queryRaw = vi.fn().mockResolvedValue([]);
  const executeRaw = vi.fn().mockResolvedValue(1);
  const transaction = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    organization: {
      findUnique: vi.fn().mockResolvedValue({ id: "workspace-1", status: "ACTIVE" }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    member: { findFirst: vi.fn().mockResolvedValue({ role: input.role ?? "owner" }) },
    workspaceDeletion: {
      findUnique: vi.fn().mockResolvedValue(input.existing ? { status: "REQUESTED" } : null),
      create: vi.fn().mockResolvedValue({ organizationId: "workspace-1" }),
    },
    billingCustomer: {
      findUnique: vi.fn().mockResolvedValue({ stripeCustomerId: "cus_test", checkoutSessionId: "cs_test" }),
    },
    billingSubscription: {
      findUnique: vi.fn().mockResolvedValue({ stripeCustomerId: "cus_test", stripeSubscriptionId: "sub_test" }),
    },
    integrationConnection: {
      findMany: vi.fn().mockResolvedValue([{
        id: "connection-google",
        provider: "google",
        name: "owner@example.test",
        credentialsCiphertext: "encrypted-google-token",
      }]),
    },
    aIProviderCredential: {
      findMany: vi.fn().mockResolvedValue([{ id: "ai-key", provider: "openai", model: "test-model" }]),
    },
    workflow: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
    workflowRun: { updateMany: vi.fn().mockResolvedValue({ count: 3 }) },
  };
  const database = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
  };
  return { database, transaction };
}

describe("manual credential revocation attestation", () => {
  it("does not allow an owner to attest automatic provider credentials as revoked", () => {
    const inventory = [{ connectionId: "connection-google", provider: "google", name: "Google", status: "PENDING" }];
    const result = attestManualCredentialRevocation(inventory, "connection-google");
    expect(result.matched).toBe(false);
    expect(result.inventory).toEqual(inventory);
  });

  it("allows attestation only for credentials explicitly marked MANUAL_REQUIRED", () => {
    const inventory = [{ connectionId: "ai:key-1", provider: "ai:openai", name: "OpenAI key", status: "MANUAL_REQUIRED" }];
    const result = attestManualCredentialRevocation(inventory, "ai:key-1");
    expect(result.matched).toBe(true);
    expect(result.inventory).toEqual([{ ...inventory[0], status: "REVOKED" }]);
  });

  it("keeps repeated attestations idempotent for already-revoked entries", () => {
    const inventory = [{ connectionId: "ai:key-1", provider: "ai:openai", name: "OpenAI key", status: "REVOKED" }];
    const result = attestManualCredentialRevocation(inventory, "ai:key-1");
    expect(result.matched).toBe(true);
    expect(result.inventory).toEqual(inventory);
  });
});

describe("workspace deletion request", () => {
  it("atomically tombstones billing and encrypted provider credentials before pausing execution", async () => {
    const { database, transaction } = createDatabase();
    const result = await requestWorkspaceDeletion({
      organizationId: "workspace-1",
      userId: "owner-1",
      now: new Date("2026-12-04T12:00:00.000Z"),
    }, database as never);

    expect(result).toEqual({ accepted: true, alreadyRequested: false });
    expect(transaction.organization.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "workspace-1", status: "ACTIVE" },
      data: expect.objectContaining({ status: "DELETING" }),
    }));
    expect(transaction.workflow.updateMany).toHaveBeenCalled();
    expect(transaction.workflowRun.updateMany).toHaveBeenCalled();
    expect(transaction.workspaceDeletion.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        organizationId: "workspace-1",
        stripeCustomerId: "cus_test",
        stripeSubscriptionId: "sub_test",
        stripeCheckoutSessionId: "cs_test",
        status: "REQUESTED",
        providerRevocationInventory: expect.arrayContaining([
          expect.objectContaining({ connectionId: "connection-google", credentialsCiphertext: "encrypted-google-token", status: "PENDING" }),
          expect.objectContaining({ connectionId: "ai:ai-key", status: "MANUAL_REQUIRED" }),
        ]),
      }),
    }));
    expect(transaction.$executeRaw).toHaveBeenCalled();
  });

  it("rejects deletion requests from non-owners", async () => {
    const { database, transaction } = createDatabase({ role: "admin" });
    const result = await requestWorkspaceDeletion({ organizationId: "workspace-1", userId: "admin-1" }, database as never);

    expect(result).toEqual({ accepted: false, reason: "owner_required" });
    expect(transaction.organization.updateMany).not.toHaveBeenCalled();
    expect(transaction.workspaceDeletion.create).not.toHaveBeenCalled();
  });

  it("is idempotent when a tombstone already exists", async () => {
    const { database, transaction } = createDatabase({ existing: true });
    const result = await requestWorkspaceDeletion({ organizationId: "workspace-1", userId: "owner-1" }, database as never);

    expect(result).toEqual({ accepted: true, alreadyRequested: true });
    expect(transaction.organization.updateMany).not.toHaveBeenCalled();
    expect(transaction.workspaceDeletion.create).not.toHaveBeenCalled();
  });
});
