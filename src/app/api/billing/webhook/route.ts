import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { getStripe } from "@/lib/stripe";
import { syncStripeSubscription } from "@/lib/billing";
import { readBoundedRequestBody } from "@/lib/read-bounded-body";

export const runtime = "nodejs";

function customerId(customer: string | Stripe.Customer | Stripe.DeletedCustomer | null) {
  return customer ? (typeof customer === "string" ? customer : customer.id) : null;
}

function invoiceSubscriptionId(invoice: Stripe.Invoice) {
  const current = invoice as unknown as {
    subscription?: string | { id: string } | null;
    parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null;
  };
  const value = current.parent?.subscription_details?.subscription ?? current.subscription;
  return typeof value === "string" ? value : value?.id ?? null;
}

async function findWorkspaceDeletion(input: { organizationId?: string | null; stripeCustomerId?: string | null; stripeSubscriptionId?: string | null }) {
  const OR = [
    ...(input.organizationId ? [{ organizationId: input.organizationId }] : []),
    ...(input.stripeCustomerId ? [{ stripeCustomerId: input.stripeCustomerId }] : []),
    ...(input.stripeSubscriptionId ? [{ stripeSubscriptionId: input.stripeSubscriptionId }] : []),
  ];
  if (OR.length === 0) return null;
  return prisma.workspaceDeletion.findFirst({ where: { OR }, select: { organizationId: true } });
}

async function organizationForCustomer(stripeCustomerId: string | null) {
  if (!stripeCustomerId) return null;
  const customer = await prisma.billingCustomer.findUnique({
    where: { stripeCustomerId },
    select: { organizationId: true },
  });
  return customer?.organizationId ?? null;
}

async function handleEvent(event: Stripe.Event): Promise<{
  organizationId?: string | null;
  objectId?: string | null;
  actionRequired?: boolean;
}> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object as Stripe.Checkout.Session;
      const organizationId = session.metadata?.organizationId || session.client_reference_id;
      const stripeCustomerId = customerId(session.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      if (!organizationId || !stripeCustomerId || !subscriptionId) return {};
      const deletion = await findWorkspaceDeletion({ organizationId, stripeCustomerId, stripeSubscriptionId: subscriptionId });
      if (deletion) return { organizationId: deletion.organizationId, objectId: subscriptionId, actionRequired: true };
      // Synchronization owns the immutable customer/workspace association and
      // validates subscription metadata under the workspace transaction lock.
      // Do not create or clear local billing state before that validation passes.
      const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
      const subscriptionCustomerId = customerId(subscription.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      if (subscriptionCustomerId !== stripeCustomerId) {
        throw new Error("Checkout customer does not match the referenced Stripe subscription customer.");
      }
      await syncStripeSubscription(subscription, organizationId, new Date(event.created * 1000));
      await prisma.billingCustomer.updateMany({
        where: {
          organizationId,
          stripeCustomerId,
          checkoutSessionId: session.id,
        },
        data: { checkoutSessionId: null, checkoutPriceId: null, checkoutExpiresAt: null },
      });
      return { organizationId, objectId: subscriptionId };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const eventSubscription = event.data.object as Stripe.Subscription;
      // Use Stripe's current resource state, not a possibly stale event snapshot.
      const subscription = await getStripe().subscriptions.retrieve(eventSubscription.id);
      const stripeCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
      const deletion = await findWorkspaceDeletion({ stripeCustomerId, stripeSubscriptionId: subscription.id });
      if (deletion) return { organizationId: deletion.organizationId, objectId: subscription.id, actionRequired: true };
      await syncStripeSubscription(subscription, undefined, new Date(event.created * 1000));
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: subscription.id,
      };
    }
    case "customer.subscription.trial_will_end": {
      const subscription = event.data.object as Stripe.Subscription;
      const stripeCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: subscription.id,
        actionRequired: true,
      };
    }
    case "invoice.paid": {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = invoiceSubscriptionId(invoice);
      const stripeCustomerId = customerId(invoice.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      if (subscriptionId) {
        const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
        const subscriptionCustomerId = customerId(subscription.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
        const deletion = await findWorkspaceDeletion({ stripeCustomerId, stripeSubscriptionId: subscriptionId });
        if (deletion) return { organizationId: deletion.organizationId, objectId: invoice.id, actionRequired: true };
        if (!stripeCustomerId || subscriptionCustomerId !== stripeCustomerId) {
          throw new Error("Invoice customer does not match the referenced Stripe subscription customer.");
        }
        await syncStripeSubscription(subscription, undefined, new Date(event.created * 1000));
      }
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: invoice.id,
      };
    }
    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const stripeCustomerId = customerId(invoice.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      const organizationId = await organizationForCustomer(stripeCustomerId);
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (subscriptionId) {
        // Reconcile against Stripe's current subscription snapshot. An old
        // failed-invoice event must not blindly downgrade a newer paid state.
        const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
        const subscriptionCustomerId = customerId(subscription.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
        const deletion = await findWorkspaceDeletion({ stripeCustomerId, stripeSubscriptionId: subscriptionId });
        if (deletion) return { organizationId: deletion.organizationId, objectId: invoice.id, actionRequired: true };
        if (!stripeCustomerId || subscriptionCustomerId !== stripeCustomerId) {
          throw new Error("Invoice customer does not match the referenced Stripe subscription customer.");
        }
        await syncStripeSubscription(subscription, undefined, new Date(event.created * 1000));
      }
      return { organizationId, objectId: invoice.id, actionRequired: true };
    }
    case "charge.dispute.created": {
      const dispute = event.data.object as Stripe.Dispute;
      const charge = await getStripe().charges.retrieve(dispute.charge as string);
      const stripeCustomerId = customerId(charge.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: dispute.id,
        actionRequired: true,
      };
    }
    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const stripeCustomerId = customerId(charge.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: charge.id,
        actionRequired: charge.amount_refunded > 0,
      };
    }
    case "radar.early_fraud_warning.created": {
      const warning = event.data.object as Stripe.Radar.EarlyFraudWarning;
      const charge = await getStripe().charges.retrieve(warning.charge as string);
      const stripeCustomerId = customerId(charge.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null);
      return {
        organizationId: await organizationForCustomer(stripeCustomerId),
        objectId: warning.id,
        actionRequired: true,
      };
    }
    default:
      return {};
  }
}

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signature || !webhookSecret) return NextResponse.json({ error: "Stripe webhook is not configured." }, { status: 400 });

  const bodyResult = await readBoundedRequestBody(request, 1_048_576);
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.reason === "too_large" ? "Stripe webhook payload is too large." : "Stripe webhook payload could not be read." },
      { status: bodyResult.reason === "too_large" ? 413 : 400 },
    );
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(bodyResult.body, signature, webhookSecret);
  } catch (error) {
    console.warn("[billing] Invalid Stripe webhook signature:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Invalid webhook signature." }, { status: 400 });
  }

  let claimToken: string | null = null;
  try {
    const now = new Date();
    claimToken = randomUUID();
    await prisma.stripeEvent.upsert({
      where: { id: event.id },
      create: {
        id: event.id,
        type: event.type,
        objectId: (event.data.object as { id?: string }).id ?? null,
        stripeCreatedAt: new Date(event.created * 1000),
      },
      update: {},
    });

    const claim = await prisma.stripeEvent.updateMany({
      where: {
        id: event.id,
        processedAt: null,
        OR: [{ processingUntil: null }, { processingUntil: { lt: now } }],
      },
      data: {
        processingToken: claimToken,
        processingUntil: new Date(now.getTime() + 120_000),
        stripeCreatedAt: new Date(event.created * 1000),
      },
    });
    if (claim.count !== 1) {
      const current = await prisma.stripeEvent.findUnique({ where: { id: event.id }, select: { processedAt: true } });
      if (current?.processedAt) return NextResponse.json({ received: true, duplicate: true });
      return NextResponse.json({ error: "This Stripe event is already being processed. Retry delivery." }, { status: 409 });
    }

    const context = await handleEvent(event);
    const completed = await prisma.stripeEvent.updateMany({
      where: { id: event.id, processingToken: claimToken, processedAt: null },
      data: {
        ...(context.organizationId ? { organizationId: context.organizationId } : {}),
        ...(context.objectId ? { objectId: context.objectId } : {}),
        actionRequired: context.actionRequired ?? false,
        processedAt: new Date(),
        processingToken: null,
        processingUntil: null,
      },
    });
    if (completed.count !== 1) throw new Error("Stripe event processing lease was lost before acknowledgement.");
    return NextResponse.json({ received: true });
  } catch (error) {
    if (claimToken) {
      await prisma.stripeEvent.updateMany({
        where: { id: event.id, processingToken: claimToken, processedAt: null },
        data: { processingToken: null, processingUntil: null },
      }).catch((releaseError) => {
        console.error("[billing] Could not release Stripe event claim:", releaseError instanceof Error ? releaseError.message : "Unknown error");
      });
    }
    console.error("[billing] Stripe event processing failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Webhook processing failed. Stripe may retry this event." }, { status: 500 });
  }
}
