import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { POST } from "../../src/app/api/billing/webhook/route";
import { prisma } from "../../src/lib/prisma";
import { getStripe } from "../../src/lib/stripe";
import { resolveEntitledPlan } from "../../src/lib/billing-core";
import { syncStripeSubscription } from "../../src/lib/billing";

const stripe = new Stripe("sk_test_runlattice_integration_key");
const webhookSecret = "whsec_runlattice_subscription_sync_test";

function subscriptionEvent(input: {
  eventId: string;
  subscriptionId: string;
  customerId: string;
  organizationId: string;
  priceId: string;
  interval: "month" | "year";
  createdAt?: number;
  status?: "active" | "trialing" | "past_due" | "canceled";
  eventType?: "customer.subscription.created" | "customer.subscription.updated" | "customer.subscription.deleted";
}) {
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    id: input.eventId,
    object: "event",
    api_version: "2026-10-29",
    created: input.createdAt ?? now,
    data: {
      object: {
        id: input.subscriptionId,
        object: "subscription",
        customer: input.customerId,
        status: input.status ?? "active",
        metadata: { organizationId: input.organizationId, plan: "pro" },
        cancel_at_period_end: false,
        trial_end: null,
        items: {
          object: "list",
          data: [{
            id: `si_${input.subscriptionId}`,
            object: "subscription_item",
            price: {
              id: input.priceId,
              object: "price",
              recurring: { interval: input.interval, interval_count: 1 },
            },
            current_period_start: now,
            current_period_end: now + (input.interval === "year" ? 31_536_000 : 2_592_000),
          }],
        },
      },
    },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: input.eventType ?? "customer.subscription.created",
  });
}

let currentSubscriptionSnapshot: Stripe.Subscription | undefined;

async function deliver(payload: string) {
  const parsed = JSON.parse(payload) as { data: { object: Stripe.Subscription } };
  currentSubscriptionSnapshot = parsed.data.object;
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  return POST(new Request("http://localhost/api/billing/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body: payload,
  }));
}

async function deliverInvoice(input: {
  eventId: string;
  invoiceCustomerId: string;
  subscriptionId: string;
  subscriptionCustomerId: string;
  organizationId: string;
  eventType: "invoice.paid" | "invoice.payment_failed";
}) {
  const now = Math.floor(Date.now() / 1000);
  const subscriptionPayload = JSON.parse(subscriptionEvent({
    eventId: input.eventId,
    subscriptionId: input.subscriptionId,
    customerId: input.subscriptionCustomerId,
    organizationId: input.organizationId,
    priceId: "price_test_pro_month",
    interval: "month",
  })) as { data: { object: Stripe.Subscription } };
  currentSubscriptionSnapshot = subscriptionPayload.data.object;
  const payload = JSON.stringify({
    id: input.eventId,
    object: "event",
    api_version: "2026-10-29",
    created: now,
    data: {
      object: {
        id: `in_${input.eventId}`,
        object: "invoice",
        customer: input.invoiceCustomerId,
        parent: { subscription_details: { subscription: input.subscriptionId } },
      },
    },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: input.eventType,
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  return POST(new Request("http://localhost/api/billing/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body: payload,
  }));
}

describe("Stripe subscription synchronization", () => {
  let organizationId: string | undefined;
  let unconfiguredPriceEventId: string | undefined;
  let failedInvoiceEventId: string | undefined;

  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = "sk_test_runlattice_integration_key";
    process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;
    process.env.STRIPE_PRICE_PRO_MONTHLY = "price_test_pro_month";
    process.env.STRIPE_PRICE_PRO_ANNUAL = "price_test_pro_year";
    vi.spyOn(getStripe().subscriptions, "retrieve").mockImplementation(async (id) => {
      if (!currentSubscriptionSnapshot || currentSubscriptionSnapshot.id !== id) {
        throw new Error("No matching mocked current Stripe subscription snapshot.");
      }
      return currentSubscriptionSnapshot as never;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (unconfiguredPriceEventId) {
      await prisma.stripeEvent.deleteMany({ where: { id: unconfiguredPriceEventId } });
      unconfiguredPriceEventId = undefined;
    }
    if (failedInvoiceEventId) {
      await prisma.stripeEvent.deleteMany({ where: { id: failedInvoiceEventId } });
      failedInvoiceEventId = undefined;
    }
    if (organizationId) {
      await prisma.stripeEvent.deleteMany({ where: { organizationId } });
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      organizationId = undefined;
    }
  });

  it("rejects a paid invoice whose customer differs from its subscription customer", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Invoice customer mismatch", slug: `billing-invoice-${organizationId}` },
    });
    failedInvoiceEventId = `evt_invoice_mismatch_${randomUUID()}`;
    const response = await deliverInvoice({
      eventId: failedInvoiceEventId,
      invoiceCustomerId: `cus_wrong_${randomUUID()}`,
      subscriptionId: `sub_invoice_${randomUUID()}`,
      subscriptionCustomerId: `cus_right_${randomUUID()}`,
      organizationId,
      eventType: "invoice.paid",
    });
    expect(response.status).toBe(500);
    expect(await prisma.billingSubscription.findUnique({ where: { organizationId } })).toBeNull();
    expect(await prisma.billingCustomer.findUnique({ where: { organizationId } })).toBeNull();
  });

  it("rejects a failed invoice whose customer differs from its subscription customer", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Failed invoice customer mismatch", slug: `billing-failed-invoice-${organizationId}` },
    });
    failedInvoiceEventId = `evt_failed_invoice_mismatch_${randomUUID()}`;
    const response = await deliverInvoice({
      eventId: failedInvoiceEventId,
      invoiceCustomerId: `cus_wrong_${randomUUID()}`,
      subscriptionId: `sub_failed_invoice_${randomUUID()}`,
      subscriptionCustomerId: `cus_right_${randomUUID()}`,
      organizationId,
      eventType: "invoice.payment_failed",
    });
    expect(response.status).toBe(500);
    expect(await prisma.billingSubscription.findUnique({ where: { organizationId } })).toBeNull();
    expect(await prisma.billingCustomer.findUnique({ where: { organizationId } })).toBeNull();
  });

  it("maps signed monthly and annual Stripe subscription events to the selected Pro plan", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Billing integration test", slug: `billing-${organizationId}` },
    });

    const customerId = `cus_${randomUUID()}`;
    const subscriptionId = `sub_plan_change_${randomUUID()}`;
    const monthlyEventId = `evt_monthly_${randomUUID()}`;
    const monthlyResponse = await deliver(subscriptionEvent({
      eventId: monthlyEventId,
      subscriptionId,
      customerId,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
    }));
    expect(monthlyResponse.status).toBe(200);

    let subscription = await prisma.billingSubscription.findUnique({ where: { organizationId } });
    expect(subscription).toMatchObject({ plan: "pro", billingInterval: "month", status: "active" });

    const annualEventId = `evt_annual_${randomUUID()}`;
    const annualResponse = await deliver(subscriptionEvent({
      eventId: annualEventId,
      subscriptionId,
      customerId,
      organizationId,
      priceId: "price_test_pro_year",
      interval: "year",
    }));
    expect(annualResponse.status).toBe(200);

    subscription = await prisma.billingSubscription.findUnique({ where: { organizationId } });
    expect(subscription).toMatchObject({ plan: "pro", billingInterval: "year", status: "active" });
    expect(subscription?.stripePriceId).toBe("price_test_pro_year");
  });


  it("records the first workspace trial so later checkouts cannot offer another", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Trial usage test", slug: `billing-trial-${organizationId}` },
    });

    const response = await deliver(subscriptionEvent({
      eventId: `evt_trial_${randomUUID()}`,
      subscriptionId: `sub_trial_${randomUUID()}`,
      customerId: `cus_trial_${randomUUID()}`,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
      status: "trialing",
    }));
    expect(response.status).toBe(200);

    const customer = await prisma.billingCustomer.findUnique({ where: { organizationId } });
    expect(customer?.trialUsedAt).toBeInstanceOf(Date);
  });

  it("does not let an older subscription event overwrite a newer snapshot", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Out-of-order billing test", slug: `billing-order-${organizationId}` },
    });
    const subscriptionId = `sub_order_${randomUUID()}`;
    const customerId = `cus_order_${randomUUID()}`;
    const newerCreatedAt = Math.floor(Date.now() / 1000);

    const newerResponse = await deliver(subscriptionEvent({
      eventId: `evt_newer_${randomUUID()}`,
      subscriptionId,
      customerId,
      organizationId,
      priceId: "price_test_pro_year",
      interval: "year",
      createdAt: newerCreatedAt,
    }));
    expect(newerResponse.status).toBe(200);

    const olderResponse = await deliver(subscriptionEvent({
      eventId: `evt_older_${randomUUID()}`,
      subscriptionId,
      customerId,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
      createdAt: newerCreatedAt - 60,
    }));
    expect(olderResponse.status).toBe(200);

    const stored = await prisma.billingSubscription.findUnique({ where: { organizationId } });
    expect(stored?.stripePriceId).toBe("price_test_pro_year");
    expect(stored?.billingInterval).toBe("year");
    expect(stored?.stripeEventCreatedAt?.getTime()).toBe(newerCreatedAt * 1000);
  });

  it("removes paid entitlement after Stripe confirms a final cancellation", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Canceled subscription test", slug: `billing-canceled-${organizationId}` },
    });

    const response = await deliver(subscriptionEvent({
      eventId: `evt_canceled_${randomUUID()}`,
      subscriptionId: `sub_canceled_${randomUUID()}`,
      customerId: `cus_canceled_${randomUUID()}`,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
      status: "canceled",
      eventType: "customer.subscription.deleted",
    }));
    expect(response.status).toBe(200);

    const stored = await prisma.billingSubscription.findUniqueOrThrow({ where: { organizationId } });
    expect(stored.status).toBe("canceled");
    expect(resolveEntitledPlan(stored, new Date())).toBe("free");
  });

  it("preserves paid entitlement during an unexpired past-due grace period", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Past due subscription test", slug: `billing-past-due-${organizationId}` },
    });

    const response = await deliver(subscriptionEvent({
      eventId: `evt_past_due_${randomUUID()}`,
      subscriptionId: `sub_past_due_${randomUUID()}`,
      customerId: `cus_past_due_${randomUUID()}`,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
      status: "past_due",
      eventType: "customer.subscription.updated",
    }));
    expect(response.status).toBe(200);

    const stored = await prisma.billingSubscription.findUniqueOrThrow({ where: { organizationId } });
    expect(stored.status).toBe("past_due");
    expect(resolveEntitledPlan(stored, new Date())).toBe("pro");
  });

  it("does not let a second active Stripe subscription replace the workspace subscription", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Subscription identity test", slug: `billing-identity-${organizationId}` },
    });
    const customerId = `cus_identity_${randomUUID()}`;
    const originalSubscriptionId = `sub_original_${randomUUID()}`;

    const first = await deliver(subscriptionEvent({
      eventId: `evt_original_${randomUUID()}`,
      subscriptionId: originalSubscriptionId,
      customerId,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
    }));
    expect(first.status).toBe(200);

    const conflicting = await deliver(subscriptionEvent({
      eventId: `evt_conflicting_${randomUUID()}`,
      subscriptionId: `sub_conflicting_${randomUUID()}`,
      customerId,
      organizationId,
      priceId: "price_test_pro_year",
      interval: "year",
      status: "trialing",
    }));
    expect(conflicting.status).toBe(500);

    const stored = await prisma.billingSubscription.findUniqueOrThrow({ where: { organizationId } });
    expect(stored.stripeSubscriptionId).toBe(originalSubscriptionId);
    expect(stored.stripePriceId).toBe("price_test_pro_month");
    const customer = await prisma.billingCustomer.findUniqueOrThrow({ where: { organizationId } });
    expect(customer.trialUsedAt).toBeNull();
  });

  it("rejects a verified workspace that conflicts with subscription metadata", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Metadata association test", slug: `billing-metadata-${organizationId}` },
    });
    const payload = JSON.parse(subscriptionEvent({
      eventId: `evt_metadata_${randomUUID()}`,
      subscriptionId: `sub_metadata_${randomUUID()}`,
      customerId: `cus_metadata_${randomUUID()}`,
      organizationId,
      priceId: "price_test_pro_month",
      interval: "month",
    })) as { data: { object: Stripe.Subscription } };
    payload.data.object.metadata.organizationId = `other-${randomUUID()}`;

    await expect(syncStripeSubscription(
      payload.data.object,
      organizationId,
      new Date(),
    )).rejects.toThrow("Stripe subscription metadata does not match the verified workspace association.");
    expect(await prisma.billingCustomer.findUnique({ where: { organizationId } })).toBeNull();
    expect(await prisma.billingSubscription.findUnique({ where: { organizationId } })).toBeNull();
  });

  it("does not grant a paid plan from metadata when the Stripe Price ID is unconfigured", async () => {
    organizationId = randomUUID();
    await prisma.organization.create({
      data: { id: organizationId, name: "Unconfigured price test", slug: `unconfigured-${organizationId}` },
    });
    unconfiguredPriceEventId = `evt_unknown_price_${randomUUID()}`;

    const response = await deliver(subscriptionEvent({
      eventId: unconfiguredPriceEventId,
      subscriptionId: `sub_unknown_price_${randomUUID()}`,
      customerId: `cus_unknown_price_${randomUUID()}`,
      organizationId,
      priceId: "price_not_configured",
      interval: "month",
    }));

    expect(response.status).toBe(500);
    expect(await prisma.billingSubscription.findUnique({ where: { organizationId } })).toBeNull();
    const storedEvent = await prisma.stripeEvent.findUnique({ where: { id: unconfiguredPriceEventId } });
    expect(storedEvent?.processedAt).toBeNull();
    expect(storedEvent?.processingToken).toBeNull();
    expect(storedEvent?.processingUntil).toBeNull();
  });

});