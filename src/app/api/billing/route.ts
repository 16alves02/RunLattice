import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { getAppOrigin, getStripe } from "@/lib/stripe";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export const runtime = "nodejs";
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("checkout"), plan: z.enum(["pro", "team", "business"]), interval: z.enum(["month", "year"]).default("month") }),
  z.object({ action: z.literal("portal") }),
]);

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace owner or administrator permission required." }, { status: 403 });
  }

  const bodyResult = await readBoundedJsonRequest(request, 8_192);
  if (!bodyResult.ok) return NextResponse.json({ error: "Invalid or oversized billing request." }, { status: bodyResult.reason === "too_large" ? 413 : 400 });
  const parsed = requestSchema.safeParse(bodyResult.value);
  if (!parsed.success) return NextResponse.json({ error: "Invalid billing action." }, { status: 400 });

  try {
    const stripe = getStripe();
    const origin = getAppOrigin(request.url);

    if (parsed.data.action === "portal") {
      const customer = await prisma.billingCustomer.findUnique({
        where: { organizationId: access.context.organizationId },
      });
      if (!customer) return NextResponse.json({ error: "No Stripe customer exists for this workspace yet." }, { status: 404 });
      const session = await stripe.billingPortal.sessions.create({
        customer: customer.stripeCustomerId,
        return_url: `${origin}/billing`,
      });
      return NextResponse.json({ url: session.url });
    }

    const prices = {
      pro: { month: process.env.STRIPE_PRICE_PRO_MONTHLY, year: process.env.STRIPE_PRICE_PRO_ANNUAL },
      team: { month: process.env.STRIPE_PRICE_TEAM_MONTHLY, year: process.env.STRIPE_PRICE_TEAM_ANNUAL },
      business: { month: process.env.STRIPE_PRICE_BUSINESS_MONTHLY, year: process.env.STRIPE_PRICE_BUSINESS_ANNUAL },
    } as const;
    const priceId = prices[parsed.data.plan][parsed.data.interval];
    if (!priceId?.startsWith("price_")) {
      return NextResponse.json({ error: "The selected plan is not configured in Stripe yet." }, { status: 503 });
    }

    const [user, organization] = await Promise.all([
      prisma.user.findUnique({ where: { id: access.context.userId }, select: { email: true } }),
      prisma.organization.findUnique({ where: { id: access.context.organizationId }, select: { name: true } }),
    ]);
    if (!organization) throw new Error("WORKSPACE_NOT_FOUND");

    // Customer creation is idempotent and outside the database transaction.
    let customer = await prisma.billingCustomer.findUnique({ where: { organizationId: access.context.organizationId } });
    if (!customer) {
      const stripeCustomer = await stripe.customers.create({
        ...(user?.email ? { email: user.email } : {}),
        name: organization.name,
        metadata: { organizationId: access.context.organizationId },
      }, { idempotencyKey: `runlattice-customer-${access.context.organizationId}` });
      customer = await prisma.billingCustomer.upsert({
        where: { organizationId: access.context.organizationId },
        create: { organizationId: access.context.organizationId, stripeCustomerId: stripeCustomer.id },
        update: {},
      });
    }

    const intent = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))`;
      const existingSubscription = await transaction.billingSubscription.findUnique({
        where: { organizationId: access.context.organizationId },
      });
      if (existingSubscription && ["active", "trialing", "past_due"].includes(existingSubscription.status)) {
        throw new Error("SUBSCRIPTION_EXISTS");
      }
      const currentCustomer = await transaction.billingCustomer.findUnique({
        where: { organizationId: access.context.organizationId },
      });
      if (!currentCustomer || currentCustomer.stripeCustomerId !== customer!.stripeCustomerId) {
        throw new Error("BILLING_CUSTOMER_CHANGED");
      }

      const now = new Date();
      let rotateRequestId = false;
      if (currentCustomer.checkoutSessionId) {
        if (currentCustomer.checkoutExpiresAt && currentCustomer.checkoutExpiresAt > now) {
          const pending = await stripe.checkout.sessions.retrieve(currentCustomer.checkoutSessionId);
          if (pending.status === "open" && currentCustomer.checkoutPriceId === priceId) {
            return { kind: "existing" as const, sessionId: pending.id };
          }
          if (pending.status === "open") throw new Error("PENDING_CHECKOUT_DIFFERENT_PLAN");
          if (pending.status === "complete") throw new Error("CHECKOUT_ALREADY_COMPLETED");
        }
        rotateRequestId = true;
      }

      const requestIsFresh = !rotateRequestId
        && currentCustomer.checkoutRequestId
        && currentCustomer.checkoutRequestedAt
        && currentCustomer.checkoutRequestedAt.getTime() > now.getTime() - 120_000;
      if (requestIsFresh) throw new Error("CHECKOUT_CREATION_IN_PROGRESS");

      const requestId = rotateRequestId ? randomUUID() : currentCustomer.checkoutRequestId ?? randomUUID();
      await transaction.billingCustomer.update({
        where: { organizationId: access.context.organizationId },
        data: {
          checkoutRequestId: requestId,
          checkoutRequestedAt: now,
          checkoutPriceId: priceId,
          checkoutSessionId: null,
          checkoutExpiresAt: null,
        },
      });
      return {
        kind: "create" as const,
        requestId,
        stripeCustomerId: currentCustomer.stripeCustomerId,
        includeTrial: currentCustomer.trialUsedAt === null,
      };
    });

    if (intent.kind === "existing") {
      const pending = await stripe.checkout.sessions.retrieve(intent.sessionId);
      if (pending.status !== "open" || !pending.url) throw new Error("CHECKOUT_ALREADY_COMPLETED");
      return NextResponse.json({ url: pending.url });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_collection: "always",
      customer: intent.stripeCustomerId,
      client_reference_id: access.context.organizationId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${origin}/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/billing?checkout=cancelled`,
      allow_promotion_codes: true,
      billing_address_collection: "required",
      tax_id_collection: { enabled: true },
      ...(process.env.STRIPE_AUTOMATIC_TAX_ENABLED === "true" ? { automatic_tax: { enabled: true } } : {}),
      customer_update: { address: "auto", name: "auto" },
      metadata: { organizationId: access.context.organizationId, plan: parsed.data.plan, billingInterval: parsed.data.interval },
      subscription_data: {
        ...(intent.includeTrial ? {
          trial_period_days: 14,
          trial_settings: { end_behavior: { missing_payment_method: "cancel" as const } },
        } : {}),
        metadata: { organizationId: access.context.organizationId, plan: parsed.data.plan, billingInterval: parsed.data.interval },
      },
    }, { idempotencyKey: `runlattice-checkout-${intent.requestId}` });
    if (!session.url || !session.expires_at) throw new Error("STRIPE_CHECKOUT_URL_MISSING");

    const persisted = await prisma.billingCustomer.updateMany({
      where: {
        organizationId: access.context.organizationId,
        checkoutRequestId: intent.requestId,
      },
      data: {
        checkoutSessionId: session.id,
        checkoutExpiresAt: new Date(session.expires_at * 1000),
      },
    });
    if (persisted.count !== 1) throw new Error("CHECKOUT_RESERVATION_LOST");
    return NextResponse.json({ url: session.url });

  } catch (error) {
    const code = error instanceof Error ? error.message : "Unknown error";
    if (code === "WORKSPACE_NOT_FOUND") return NextResponse.json({ error: "Workspace not found." }, { status: 404 });
    if (code === "SUBSCRIPTION_EXISTS" || code === "CHECKOUT_ALREADY_COMPLETED") {
      return NextResponse.json({ error: "This workspace already has a subscription or a completed checkout. Use the billing portal or wait for Stripe confirmation." }, { status: 409 });
    }
    if (code === "PENDING_CHECKOUT_DIFFERENT_PLAN") {
      return NextResponse.json({ error: "A checkout for a different plan is already open. Complete or cancel it before selecting another plan." }, { status: 409 });
    }
    if (code === "CHECKOUT_CREATION_IN_PROGRESS") {
      return NextResponse.json({ error: "A checkout session is already being created. Retry shortly." }, { status: 409 });
    }
    console.error("[billing] Request failed:", code);
    return NextResponse.json({ error: "Billing is temporarily unavailable. Check the Stripe configuration." }, { status: 503 });
  }
}
