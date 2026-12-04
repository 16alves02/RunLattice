import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { POST } from "../../src/app/api/billing/route";
import { prisma } from "../../src/lib/prisma";

const mocks = vi.hoisted(() => ({
  getRequestWorkspace: vi.fn(),
  canManageWorkspace: vi.fn(),
  stripe: {
    customers: { create: vi.fn() },
    checkout: {
      sessions: { create: vi.fn(), retrieve: vi.fn() },
    },
    billingPortal: { sessions: { create: vi.fn() } },
  },
}));

vi.mock("../../src/lib/workspace", () => ({
  getRequestWorkspace: mocks.getRequestWorkspace,
  canManageWorkspace: mocks.canManageWorkspace,
}));

vi.mock("../../src/lib/stripe", () => ({
  getStripe: () => mocks.stripe,
  getAppOrigin: () => "http://localhost",
}));

describe("Stripe checkout reservation and idempotency", () => {
  let organizationId: string;
  let userId: string;
  let stripeCustomerId: string;
  let checkoutSequence: number;

  const makeRequest = (plan: "pro" | "team" | "business" = "pro") =>
    new Request("http://localhost/api/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "checkout", plan, interval: "month" }),
    });

  beforeEach(async () => {
    organizationId = randomUUID();
    userId = randomUUID();
    stripeCustomerId = `cus_test_${randomUUID()}`;
    checkoutSequence = 0;

    process.env.STRIPE_SECRET_KEY = "sk_test_runlattice_checkout_integration";
    process.env.STRIPE_PRICE_PRO_MONTHLY = "price_test_pro_month";
    process.env.STRIPE_PRICE_TEAM_MONTHLY = "price_test_team_month";
    process.env.STRIPE_PRICE_BUSINESS_MONTHLY = "price_test_business_month";
    process.env.BETTER_AUTH_URL = "http://localhost";

    await prisma.organization.create({
      data: { id: organizationId, name: "Checkout integration test", slug: `checkout-${organizationId}` },
    });
    await prisma.user.create({
      data: { id: userId, name: "Checkout Test", email: `checkout-${userId}@example.test` },
    });

    mocks.getRequestWorkspace.mockResolvedValue({
      context: { userId, organizationId, role: "owner" },
    });
    mocks.canManageWorkspace.mockReturnValue(true);
    mocks.stripe.customers.create.mockReset().mockResolvedValue({ id: stripeCustomerId });
    mocks.stripe.checkout.sessions.create.mockReset().mockImplementation(async () => {
      checkoutSequence += 1;
      return {
        id: `cs_test_${checkoutSequence}`,
        url: `https://checkout.stripe.test/session/${checkoutSequence}`,
        expires_at: Math.floor(Date.now() / 1000) + 1_800,
      };
    });
    mocks.stripe.checkout.sessions.retrieve.mockReset().mockImplementation(async (id: string) => ({
      id,
      status: "open",
      url: `https://checkout.stripe.test/session/reused/${id}`,
    }));
  });

  afterEach(async () => {
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    vi.clearAllMocks();
  });

  it("allows only one concurrent checkout reservation for a workspace", async () => {
    const responses = await Promise.all([POST(makeRequest()), POST(makeRequest())]);
    const statuses = responses.map((response) => response.status).sort();

    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    expect(statuses).toContain(200);
    expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledOnce();
    expect(mocks.stripe.customers.create).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { organizationId } }),
      { idempotencyKey: `runlattice-customer-${organizationId}` },
    );

    const customer = await prisma.billingCustomer.findUnique({ where: { organizationId } });
    expect(customer?.checkoutSessionId).toBe("cs_test_1");
    expect(customer?.checkoutRequestId).toBeTruthy();
  });

  it("reuses an existing open checkout session for the same price", async () => {
    const first = await POST(makeRequest("pro"));
    expect(first.status).toBe(200);

    const second = await POST(makeRequest("pro"));
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      url: `https://checkout.stripe.test/session/reused/cs_test_1`,
    });
    expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledOnce();
    expect(mocks.stripe.checkout.sessions.retrieve).toHaveBeenCalledWith("cs_test_1");
  });

  it("rejects a second plan while a different checkout is still open", async () => {
    const first = await POST(makeRequest("pro"));
    expect(first.status).toBe(200);

    const second = await POST(makeRequest("team"));
    expect(second.status).toBe(409);
    expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledOnce();
  });

  it("reuses the same Stripe idempotency key after a timed-out creation attempt", async () => {
    mocks.stripe.checkout.sessions.create
      .mockRejectedValueOnce(new Error("simulated Stripe timeout"))
      .mockResolvedValueOnce({
        id: "cs_test_retry",
        url: "https://checkout.stripe.test/session/retry",
        expires_at: Math.floor(Date.now() / 1000) + 1_800,
      });

    const failed = await POST(makeRequest("pro"));
    expect(failed.status).toBe(503);
    const reserved = await prisma.billingCustomer.findUniqueOrThrow({ where: { organizationId } });
    expect(reserved.checkoutRequestId).toBeTruthy();
    expect(reserved.checkoutSessionId).toBeNull();

    await prisma.billingCustomer.update({
      where: { organizationId },
      data: { checkoutRequestedAt: new Date(Date.now() - 180_000) },
    });

    const retried = await POST(makeRequest("pro"));
    expect(retried.status).toBe(200);
    const firstKey = mocks.stripe.checkout.sessions.create.mock.calls[0]?.[1]?.idempotencyKey;
    const retryKey = mocks.stripe.checkout.sessions.create.mock.calls[1]?.[1]?.idempotencyKey;
    expect(retryKey).toBe(firstKey);
  });

  it("does not grant a second trial when the workspace has already used one", async () => {
    await prisma.billingCustomer.create({
      data: {
        organizationId,
        stripeCustomerId,
        trialUsedAt: new Date(Date.now() - 86_400_000),
      },
    });

    const response = await POST(makeRequest("pro"));
    expect(response.status).toBe(200);
    const payload = mocks.stripe.checkout.sessions.create.mock.calls[0]?.[0];
    expect(payload?.subscription_data).not.toHaveProperty("trial_period_days");
  });

  it("rotates the idempotency request after an expired checkout session", async () => {
    const first = await POST(makeRequest("pro"));
    expect(first.status).toBe(200);
    const before = await prisma.billingCustomer.findUniqueOrThrow({ where: { organizationId } });

    await prisma.billingCustomer.update({
      where: { organizationId },
      data: {
        checkoutExpiresAt: new Date(Date.now() - 1_000),
        checkoutRequestedAt: new Date(Date.now() - 180_000),
      },
    });

    const second = await POST(makeRequest("pro"));
    expect(second.status).toBe(200);
    expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledTimes(2);

    const after = await prisma.billingCustomer.findUniqueOrThrow({ where: { organizationId } });
    expect(after.checkoutRequestId).not.toBe(before.checkoutRequestId);
    const firstKey = mocks.stripe.checkout.sessions.create.mock.calls[0]?.[1]?.idempotencyKey;
    const secondKey = mocks.stripe.checkout.sessions.create.mock.calls[1]?.[1]?.idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
  });
  it("rejects checkout and portal when workspace deletion has started", async () => {
    await prisma.organization.update({ where: { id: organizationId }, data: { status: "DELETING", deletionRequestedAt: new Date() } });

    const checkout = await POST(makeRequest("pro"));
    const portal = await POST(new Request("http://localhost/api/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "portal" }),
    }));

    expect(checkout.status).toBe(409);
    expect(portal.status).toBe(409);
    expect(mocks.stripe.customers.create).not.toHaveBeenCalled();
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(mocks.stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("rejects billing requests when the workspace session is missing", async () => {
    mocks.getRequestWorkspace.mockResolvedValue({
      response: new Response(JSON.stringify({ error: "Authentication required." }), { status: 401 }),
    });

    const response = await POST(makeRequest("pro"));
    expect(response.status).toBe(401);
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(mocks.stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("rejects checkout and portal access for ordinary workspace members", async () => {
    mocks.getRequestWorkspace.mockResolvedValue({
      context: { userId, organizationId, role: "member" },
    });
    mocks.canManageWorkspace.mockReturnValue(false);

    const checkout = await POST(makeRequest("pro"));
    const portal = await POST(new Request("http://localhost/api/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "portal" }),
    }));

    expect(checkout.status).toBe(403);
    expect(portal.status).toBe(403);
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(mocks.stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("does not expose a different workspace's Stripe customer through the portal", async () => {
    const foreignOrganizationId = randomUUID();
    await prisma.organization.create({
      data: {
        id: foreignOrganizationId,
        name: "Foreign billing workspace",
        slug: `foreign-billing-${foreignOrganizationId}`,
      },
    });
    await prisma.billingCustomer.create({
      data: {
        organizationId: foreignOrganizationId,
        stripeCustomerId: `cus_foreign_${randomUUID()}`,
      },
    });

    const response = await POST(new Request("http://localhost/api/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "portal" }),
    }));

    expect(response.status).toBe(404);
    expect(mocks.stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    await prisma.organization.delete({ where: { id: foreignOrganizationId } });
  });

  it("creates a portal session only for the authenticated workspace's Stripe customer", async () => {
    await prisma.billingCustomer.create({
      data: { organizationId, stripeCustomerId },
    });
    mocks.stripe.billingPortal.sessions.create.mockResolvedValue({
      url: "https://billing.stripe.test/portal",
    });

    const response = await POST(new Request("http://localhost/api/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "portal" }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: "https://billing.stripe.test/portal" });
    expect(mocks.stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
      customer: stripeCustomerId,
      return_url: "http://localhost/billing",
    });
  });

});
