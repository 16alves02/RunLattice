import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { PLAN_LIMITS, resolveEntitledPlan, type BillingPlan } from "@/lib/billing-core";

function fromUnixTimestamp(value: number | null | undefined) {
  return typeof value === "number" ? new Date(value * 1000) : null;
}

export function getBillingPeriodStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export function getBillingPeriodEnd(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export async function getWorkspaceEntitlements(organizationId: string, now = new Date()) {
  const periodStart = getBillingPeriodStart(now);
  const periodEnd = getBillingPeriodEnd(now);
  const [subscription, activeWorkflows, monthlyRuns, members, integrations, aiUsage] = await Promise.all([
    prisma.billingSubscription.findUnique({ where: { organizationId } }),
    prisma.workflow.count({ where: { organizationId, status: "ACTIVE" } }),
    prisma.workflowRun.count({ where: { workflow: { organizationId }, createdAt: { gte: periodStart, lt: periodEnd } } }),
    prisma.member.count({ where: { organizationId } }),
    prisma.integrationConnection.count({ where: { organizationId } }),
    prisma.aiWorkspaceUsage.findUnique({
      where: { organizationId_periodStart: { organizationId, periodStart } },
      select: { requestsUsed: true, creditsUsed: true, tokensUsed: true },
    }),
  ]);
  const plan = resolveEntitledPlan(subscription, now);
  const limits = PLAN_LIMITS[plan];
  const usage = {
    activeWorkflows,
    monthlyRuns,
    members,
    integrations,
    aiRequests: aiUsage?.requestsUsed ?? 0,
    aiCredits: aiUsage?.creditsUsed ?? 0,
    aiTokens: aiUsage?.tokensUsed ?? 0,
  };
  return {
    plan,
    limits,
    usage,
    subscription,
    canActivateWorkflow: activeWorkflows < limits.workflows,
    canRunWorkflow: monthlyRuns < limits.monthlyRuns,
    canInviteMember: members < limits.members,
    canConnectIntegration: integrations < limits.integrations,
  };
}

export async function syncStripeSubscription(
  subscription: Stripe.Subscription,
  knownOrganizationId: string | undefined,
  eventCreatedAt: Date,
) {
  const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  const existingCustomer = await prisma.billingCustomer.findUnique({ where: { stripeCustomerId: customerId } });
  const metadataOrganizationId = subscription.metadata.organizationId;
  if (knownOrganizationId && metadataOrganizationId && knownOrganizationId !== metadataOrganizationId) {
    throw new Error("Stripe subscription metadata does not match the verified workspace association.");
  }
  const assertedOrganizationId = knownOrganizationId || metadataOrganizationId;
  if (existingCustomer && assertedOrganizationId && existingCustomer.organizationId !== assertedOrganizationId) {
    throw new Error("Stripe customer is already assigned to a different RunLattice workspace.");
  }
  const organizationId = existingCustomer?.organizationId || assertedOrganizationId;
  if (!organizationId) throw new Error("Stripe subscription is not associated with a RunLattice workspace.");

  const billingItem = subscription.items.data[0];
  const priceId = billingItem?.price.id;
  if (!priceId) throw new Error("Stripe subscription has no recurring price.");
  const pricePlan: Record<string, BillingPlan> = {
    [process.env.STRIPE_PRICE_PRO_MONTHLY ?? ""]: "pro",
    [process.env.STRIPE_PRICE_PRO_ANNUAL ?? ""]: "pro",
    [process.env.STRIPE_PRICE_TEAM_MONTHLY ?? ""]: "team",
    [process.env.STRIPE_PRICE_TEAM_ANNUAL ?? ""]: "team",
    [process.env.STRIPE_PRICE_BUSINESS_MONTHLY ?? ""]: "business",
    [process.env.STRIPE_PRICE_BUSINESS_ANNUAL ?? ""]: "business",
  };
  const mappedPlan = pricePlan[priceId];
  const metadataPlan = subscription.metadata.plan;
  // Never grant paid entitlements from metadata alone. A signed event must
  // reference an explicitly configured Price ID for this exact RunLattice plan.
  if (!mappedPlan || (metadataPlan && mappedPlan !== metadataPlan)) {
    throw new Error("Stripe subscription uses a price that is not mapped to its RunLattice plan.");
  }
  const plan: BillingPlan = mappedPlan;
  const billingInterval = billingItem?.price.recurring?.interval === "year" ? "year" : "month";

  await prisma.$transaction(async (transaction) => {
    // Serialize subscription snapshots per workspace so an older Stripe event
    // cannot overwrite a newer event that was committed concurrently.
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
    const workspace = await transaction.organization.findUnique({ where: { id: organizationId }, select: { status: true } });
    if (!workspace || workspace.status !== "ACTIVE") throw new Error("Workspace is being deleted; subscription synchronization is blocked.");
    const customerForWorkspace = await transaction.billingCustomer.findUnique({ where: { organizationId } });
    if (customerForWorkspace && customerForWorkspace.stripeCustomerId !== customerId) {
      throw new Error("RunLattice workspace is already assigned to a different Stripe customer.");
    }
    if (!customerForWorkspace) {
      await transaction.billingCustomer.create({ data: { organizationId, stripeCustomerId: customerId } });
    }
    const current = await transaction.billingSubscription.findUnique({ where: { organizationId } });
    if (current && current.stripeSubscriptionId !== subscription.id
      && ["active", "trialing", "past_due", "paused"].includes(current.status)) {
      throw new Error("Workspace already has a different non-terminal Stripe subscription.");
    }
    if (current?.stripeEventCreatedAt && current.stripeEventCreatedAt.getTime() > eventCreatedAt.getTime()) {
      return;
    }

    if (subscription.status === "trialing") {
      await transaction.billingCustomer.updateMany({
        where: { organizationId, trialUsedAt: null },
        data: { trialUsedAt: new Date() },
      });
    }

    await transaction.billingSubscription.upsert({
      where: { organizationId },
      create: {
        organizationId,
        stripeSubscriptionId: subscription.id,
        stripeCustomerId: customerId,
        stripePriceId: priceId,
        billingInterval,
        plan,
        status: subscription.status,
        currentPeriodStart: fromUnixTimestamp(billingItem?.current_period_start),
        currentPeriodEnd: fromUnixTimestamp(billingItem?.current_period_end),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        trialEndsAt: fromUnixTimestamp(subscription.trial_end),
        stripeEventCreatedAt: eventCreatedAt,
      },
      update: {
        stripeSubscriptionId: subscription.id,
        stripeCustomerId: customerId,
        stripePriceId: priceId,
        billingInterval,
        plan,
        status: subscription.status,
        currentPeriodStart: fromUnixTimestamp(billingItem?.current_period_start),
        currentPeriodEnd: fromUnixTimestamp(billingItem?.current_period_end),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        trialEndsAt: fromUnixTimestamp(subscription.trial_end),
        stripeEventCreatedAt: eventCreatedAt,
      },
    });
  });
}
