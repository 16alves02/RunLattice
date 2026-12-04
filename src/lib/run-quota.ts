import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { PLAN_LIMITS, resolveEntitledPlan } from "@/lib/billing-core";
import { getBillingPeriodEnd, getBillingPeriodStart } from "@/lib/billing";

type RunQuotaResult<T> =
  | { allowed: true; data: T; used: number; limit: number }
  | {
      allowed: false;
      used: number;
      limit: number;
      reason: "monthly_runs" | "active_workflow_limit" | "workspace_deleting";
      workflowUsed?: number;
      workflowLimit?: number;
    };

export function isWorkflowWithinActivePlanLimit(
  entitledWorkflowIds: readonly string[],
  workflowId: string,
) {
  return entitledWorkflowIds.includes(workflowId);
}

export async function admitRunUnderQuota<T>(
  used: number,
  limit: number,
  create: () => Promise<T>,
): Promise<RunQuotaResult<T>> {
  if (used >= limit) return { allowed: false, used, limit, reason: "monthly_runs" };
  const data = await create();
  return { allowed: true, data, used: used + 1, limit };
}

export async function createQuotaBoundWorkflowRun<T>(input: {
  organizationId: string;
  workflowId: string;
  create: (transaction: Prisma.TransactionClient) => Promise<T>;
  now?: Date;
}, database: PrismaClient = prisma): Promise<RunQuotaResult<T>> {
  return database.$transaction(async (transaction) => {
    // Serialize admissions per workspace to prevent simultaneous requests
    // from consuming the same final monthly execution slot or active workflow slot.
    await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.organizationId}, 0))::text AS lock_value`;

    const workspace = await transaction.organization.findUnique({
      where: { id: input.organizationId },
      select: { status: true },
    });
    if (!workspace || workspace.status !== "ACTIVE") {
      return { allowed: false as const, used: 0, limit: 0, reason: "workspace_deleting" as const };
    }

    // Resolve the clock only after acquiring the lock: a request waiting across
    // the UTC month boundary must be admitted against the new billing month.
    const now = input.now ?? new Date();
    const periodStart = getBillingPeriodStart(now);
    const periodEnd = getBillingPeriodEnd(now);

    const subscription = await transaction.billingSubscription.findUnique({
      where: { organizationId: input.organizationId },
      select: { plan: true, status: true, currentPeriodEnd: true },
    });
    const plan = resolveEntitledPlan(subscription, now);
    const limits = PLAN_LIMITS[plan];

    // On downgrade, existing active workflows are grandfathered but only the
    // oldest workflows within the new plan's cap may continue accepting runs.
    // This avoids silently deleting/pausing customer configuration while making
    // the execution entitlement effective for manual, webhook and scheduled runs.
    const entitledWorkflows = await transaction.workflow.findMany({
      where: { organizationId: input.organizationId, status: "ACTIVE" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limits.workflows,
      select: { id: true },
    });
    if (!isWorkflowWithinActivePlanLimit(entitledWorkflows.map((workflow) => workflow.id), input.workflowId)) {
      const workflowUsed = await transaction.workflow.count({
        where: { organizationId: input.organizationId, status: "ACTIVE" },
      });
      return {
        allowed: false as const,
        used: workflowUsed,
        limit: limits.workflows,
        reason: "active_workflow_limit" as const,
        workflowUsed,
        workflowLimit: limits.workflows,
      };
    }

    const used = await transaction.workflowRun.count({
      where: {
        workflow: { organizationId: input.organizationId },
        createdAt: { gte: periodStart, lt: periodEnd },
      },
    });

    return admitRunUnderQuota(used, limits.monthlyRuns, () => input.create(transaction));
  });
}
