import { NextResponse } from "next/server";
import { WorkflowStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { workflowDefinitionSchema } from "@/lib/validation";
import { validateExecutableWorkflow } from "@/lib/execution";
import { getRequiredIntegrationConnections } from "@/lib/integrations";
import { inferTriggerType, getTriggerConfig } from "@/lib/trigger-type";
import { syncWorkflowSchedule } from "@/lib/schedule";
import type { WorkflowDefinition } from "@/lib/types";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { PLAN_LIMITS, resolveEntitledPlan } from "@/lib/billing-core";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;

  const { id } = await context.params;
  try {
    const workflow = await prisma.workflow.findFirst({
      where: { id, organizationId: access.context.organizationId },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        triggerType: true,
        definition: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });
    return NextResponse.json({ data: workflow });
  } catch (error) {
    console.error("Unable to retrieve workflow:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow service is unavailable." }, { status: 503 });
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const { id } = await context.params;
  const bodyResult = await readBoundedJsonRequest(request, 262_144);
  if (!bodyResult.ok) return NextResponse.json({ error: "Invalid or oversized workflow request." }, { status: bodyResult.reason === "too_large" ? 413 : 400 });
  const body = bodyResult.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "A JSON object is required." }, { status: 400 });
  }

  const input = body as Record<string, unknown>;
  const data: Prisma.WorkflowUpdateManyMutationInput = {};

  if ("name" in input) {
    if (typeof input.name !== "string" || input.name.trim().length < 2 || input.name.trim().length > 80) {
      return NextResponse.json({ error: "Name must contain between 2 and 80 characters." }, { status: 400 });
    }
    data.name = input.name.trim();
  }
  if ("description" in input) {
    if (typeof input.description !== "string" || input.description.length > 300) {
      return NextResponse.json({ error: "Description must be 300 characters or fewer." }, { status: 400 });
    }
    data.description = input.description.trim();
  }
  if ("status" in input) {
    if (typeof input.status !== "string" || !Object.values(WorkflowStatus).includes(input.status as WorkflowStatus)) {
      return NextResponse.json({ error: "Invalid workflow status." }, { status: 400 });
    }
    data.status = input.status as WorkflowStatus;
  }
  if ("definition" in input) {
    const definition = workflowDefinitionSchema.safeParse(input.definition);
    if (!definition.success) {
      return NextResponse.json({ error: "Invalid workflow definition.", issues: definition.error.issues }, { status: 400 });
    }
    data.definition = definition.data as Prisma.InputJsonValue;
    data.triggerType = inferTriggerType(definition.data as WorkflowDefinition);
  }
  if (!Object.keys(data).length) {
    return NextResponse.json({ error: "No supported fields were provided." }, { status: 400 });
  }

  try {
    const existing = await prisma.workflow.findFirst({
      where: { id, organizationId: access.context.organizationId },
      select: { status: true, definition: true, triggerType: true, webhookSecretCiphertext: true },
    });
    if (!existing) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });

    const nextStatus = typeof input.status === "string" ? input.status : existing.status;
    const candidateDefinition = "definition" in input ? input.definition : existing.definition;
    const parsedForTrigger = workflowDefinitionSchema.safeParse(candidateDefinition);
    const nextTriggerType = "definition" in input && parsedForTrigger.success
      ? inferTriggerType(parsedForTrigger.data as WorkflowDefinition)
      : existing.triggerType;
    if (nextTriggerType !== "WEBHOOK" && existing.triggerType === "WEBHOOK") data.webhookSecretCiphertext = null;
    if (nextStatus === "ACTIVE") {
      const candidateDefinition = "definition" in input ? input.definition : existing.definition;
      const parsedDefinition = workflowDefinitionSchema.safeParse(candidateDefinition);
      if (!parsedDefinition.success) {
        return NextResponse.json({ error: "The workflow definition is invalid.", issues: parsedDefinition.error.issues }, { status: 400 });
      }
      const triggerConfig = getTriggerConfig(parsedDefinition.data as WorkflowDefinition);
      if (triggerConfig.triggerType === "WEBHOOK" && !existing.webhookSecretCiphertext) {
        return NextResponse.json({ error: "Generate a webhook signing secret before activating this workflow." }, { status: 409 });
      }
      if (triggerConfig.triggerType === "SCHEDULE" && !triggerConfig.cronExpression) {
        return NextResponse.json({ error: "A valid cron expression is required before activating this schedule." }, { status: 400 });
      }
      let executablePath: WorkflowDefinition["nodes"];
      try {
        executablePath = validateExecutableWorkflow(parsedDefinition.data as WorkflowDefinition);
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "The workflow cannot be activated." }, { status: 400 });
      }

      let connectionRequirements: ReturnType<typeof getRequiredIntegrationConnections>;
      try {
        connectionRequirements = getRequiredIntegrationConnections(executablePath);
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "Workflow integration connections are invalid." }, { status: 400 });
      }
      if (connectionRequirements.length > 0) {
        let availableConnections: Array<{ id: string; provider: string }>;
        try {
          availableConnections = await prisma.integrationConnection.findMany({
            where: {
              id: { in: connectionRequirements.map((connection) => connection.id) },
              organizationId: access.context.organizationId,
            },
            select: { id: true, provider: true },
          });
        } catch {
          return NextResponse.json({ error: "Integration connections could not be verified." }, { status: 503 });
        }
        const availableById = new Map(availableConnections.map((connection) => [connection.id, connection.provider]));
        const allConnectionsMatch = connectionRequirements.every(
          (required) => availableById.get(required.id) === required.provider,
        );
        if (!allConnectionsMatch) {
          return NextResponse.json({ error: "One or more workflow actions reference a connection outside this workspace, a connection that no longer exists, or a connection for a different provider." }, { status: 400 });
        }
      }
    }

    const updateResult = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))::text AS lock_value`;
      const workspace = await transaction.organization.findUnique({ where: { id: access.context.organizationId }, select: { status: true } });
      if (!workspace || workspace.status !== "ACTIVE") return { workspaceUnavailable: true as const };
      if (nextStatus === "ACTIVE" && existing.status !== "ACTIVE") {
        const subscription = await transaction.billingSubscription.findUnique({
          where: { organizationId: access.context.organizationId },
          select: { plan: true, status: true, currentPeriodEnd: true },
        });
        const plan = resolveEntitledPlan(subscription);
        const limit = PLAN_LIMITS[plan].workflows;
        const used = await transaction.workflow.count({
          where: { organizationId: access.context.organizationId, status: "ACTIVE" },
        });
        if (used >= limit) return { quotaExceeded: true as const, used, limit, workspaceUnavailable: false as const };
      }
      const result = await transaction.workflow.updateMany({
        where: { id, organizationId: access.context.organizationId },
        data,
      });
      return { quotaExceeded: false as const, result, workspaceUnavailable: false as const };
    });
    if ("workspaceUnavailable" in updateResult && updateResult.workspaceUnavailable) {
      return NextResponse.json({ error: "This workspace is being deleted and cannot accept changes.", code: "WORKSPACE_DELETING" }, { status: 409 });
    }
    if (updateResult.quotaExceeded) {
      return NextResponse.json({
        error: "Your workspace has reached its active workflow limit. Upgrade your plan to activate more.",
        usage: { used: updateResult.used, limit: updateResult.limit },
      }, { status: 402 });
    }
    if (updateResult.result.count === 0) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });

    const workflow = await prisma.workflow.findFirst({
      where: { id, organizationId: access.context.organizationId },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        triggerType: true,
        definition: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });
    try {
      await syncWorkflowSchedule({
        workflowId: workflow.id,
        status: workflow.status,
        triggerType: workflow.triggerType,
        definition: workflow.definition as unknown as WorkflowDefinition,
      });
    } catch (scheduleError) {
      if (workflow.status === "ACTIVE" && workflow.triggerType === "SCHEDULE") {
        await prisma.workflow.updateMany({
          where: { id, organizationId: access.context.organizationId },
          data: { status: "PAUSED" },
        });
        return NextResponse.json({ error: "The schedule service is unavailable. The workflow was paused to prevent an unscheduled activation." }, { status: 503 });
      }
      console.error("Unable to synchronize workflow schedule:", scheduleError instanceof Error ? scheduleError.message : "Unknown error");
    }
    return NextResponse.json({ data: workflow });
  } catch (error) {
    console.error("Unable to update workflow:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow could not be updated." }, { status: 503 });
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const { id } = await context.params;
  const organizationId = access.context.organizationId;
  try {
    const existing = await prisma.workflow.findFirst({
      where: { id, organizationId },
      select: { id: true },
    });
    if (!existing) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });

    // First make the workflow ineligible for new scheduled/webhook/manual claims.
    // The workspace lock is shared with run admission, so deletion cannot race a
    // run that has already entered its quota-bound creation transaction.
    await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
      await transaction.workflow.updateMany({
        where: { id, organizationId },
        data: { status: "PAUSED" },
      });
    });

    // Removing the scheduler after the durable pause is safe: a tick already in
    // flight rechecks workflow state before it can claim or create a run.
    await syncWorkflowSchedule({
      workflowId: id,
      status: "PAUSED",
      triggerType: "MANUAL",
      definition: { nodes: [], edges: [] },
    });

    const deletion = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
      const activeRuns = await transaction.workflowRun.count({
        where: {
          workflowId: id,
          status: { in: ["QUEUED", "RUNNING"] },
        },
      });
      if (activeRuns > 0) return { deleted: false as const, activeRuns };

      const result = await transaction.workflow.deleteMany({
        where: { id, organizationId, status: "PAUSED" },
      });
      return { deleted: result.count === 1, activeRuns: 0 };
    });

    if (deletion.activeRuns > 0) {
      return NextResponse.json({
        error: "The workflow was paused, but it still has queued or running executions. Let them finish or reconcile them before deleting the workflow.",
        activeRuns: deletion.activeRuns,
      }, { status: 409 });
    }
    if (!deletion.deleted) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Unable to delete workflow:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow could not be deleted. It may have been paused for safety." }, { status: 503 });
  }
}
