import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { getAppOrigin, getStripe } from "@/lib/stripe";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";
import { isBillingConsentValid, readBillingTermsConfig } from "@/lib/billing-consent";

export const runtime = "nodejs";
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("checkout"), plan: z.enum(["pro", "team", "business"]), interval: z.enum(["month", "year"]).default("month"), acceptedRecurringBilling: z.literal(true), termsVersion: z.string().min(1).max(80) }),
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

  if (parsed.data.action === "checkout") {
    const configuredTerms = readBillingTermsConfig();
    if (!isBillingConsentValid(parsed.data.acceptedRecurringBilling, parsed.data.termsVersion, configuredTerms)) {
      return NextResponse.json({ error: "Checkout is unavailable until the reviewed billing terms version is configured." }, { status: 503 });
    }
  }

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
    const selectedPrice = await stripe.prices.retrieve(priceId);
    if (
      !selectedPrice.active ||
      !selectedPrice.recurring ||
      selectedPrice.recurring.interval !== parsed.data.interval ||
      selectedPrice.recurring.interval_count !== 1 ||
      selectedPrice.currency !== "eur" ||
      selectedPrice.unit_amount === null
    ) {
      return NextResponse.json({ error: "The selected Stripe price is inactive or does not match the disclosed EUR billing interval." }, { status: 503 });
    }

    const [user, organization, existingSubscription] = await Promise.all([
      prisma.user.findUnique({ where: { id: access.context.userId }, select: { email: true } }),
      prisma.organization.findUnique({ where: { id: access.context.organizationId }, select: { name: true } }),
      prisma.billingSubscription.findUnique({ where: { organizationId: access.context.organizationId } }),
    ]);
    if (!organization) return NextResponse.json({ error: "Workspace not found." }, { status: 404 });
    if (existingSubscription && ["active", "trialing", "past_due"].includes(existingSubscription.status)) {
      return NextResponse.json({ error: "This workspace already has a subscription. Use the billing portal." }, { status: 409 });
    }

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
        update: { stripeCustomerId: stripeCustomer.id },
      });
    }

    const acceptedAt = new Date().toISOString();
    const consentMetadata = {
      billingTermsVersion: readBillingTermsConfig()!.version,
      billingTermsUrl: readBillingTermsConfig()!.url,
      billingPriceId: selectedPrice.id,
      billingUnitAmount: String(selectedPrice.unit_amount),
      billingCurrency: selectedPrice.currency,
      recurringBillingAccepted: "true",
      recurringBillingAcceptedAt: acceptedAt,
      recurringBillingAcceptedBy: access.context.userId,
    };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_collection: "always",
      customer: customer.stripeCustomerId,
      client_reference_id: access.context.organizationId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${origin}/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/billing?checkout=cancelled`,
      allow_promotion_codes: true,
      billing_address_collection: "required",
      tax_id_collection: { enabled: true },
      ...(process.env.STRIPE_AUTOMATIC_TAX_ENABLED === "true" ? { automatic_tax: { enabled: true } } : {}),
      customer_update: { address: "auto", name: "auto" },
      metadata: { organizationId: access.context.organizationId, plan: parsed.data.plan, billingInterval: parsed.data.interval, ...consentMetadata },
      subscription_data: {
        trial_period_days: 14,
        trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
        metadata: { organizationId: access.context.organizationId, plan: parsed.data.plan, billingInterval: parsed.data.interval, ...consentMetadata },
      },
    });
    if (!session.url) return NextResponse.json({ error: "Stripe did not return a checkout URL." }, { status: 502 });
    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error("[billing] Request failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Billing is temporarily unavailable. Check the Stripe configuration." }, { status: 503 });
  }
}
