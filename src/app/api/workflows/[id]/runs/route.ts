import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { workflowRunInputSchema } from "@/lib/validation";
import { createQuotaBoundWorkflowRun } from "@/lib/run-quota";
import { createInitialWorkflowExecutionState } from "@/lib/initial-continuation";
import { readBoundedRequestBody } from "@/lib/read-bounded-body";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const { id } = await context.params;
  let input: Record<string, unknown> = {};
  try {
    const bodyResult = await readBoundedRequestBody(request, 32_768);
    if (!bodyResult.ok) {
      return NextResponse.json(
        { error: bodyResult.reason === "too_large" ? "Workflow input must be 32 KB or smaller." : "Workflow input could not be read as valid UTF-8." },
        { status: bodyResult.reason === "too_large" ? 413 : 400 },
      );
    }
    const rawBody = bodyResult.body;
    if (rawBody.trim()) {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return NextResponse.json({ error: "Request body must contain valid JSON." }, { status: 400 });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return NextResponse.json({ error: "Workflow input must be a JSON object." }, { status: 400 });
      }
      const parsedInput = workflowRunInputSchema.safeParse(body);
      if (!parsedInput.success) {
        return NextResponse.json({ error: "Invalid workflow input.", issues: parsedInput.error.issues }, { status: 400 });
      }
      input = parsedInput.data;
    }
  } catch {
    return NextResponse.json({ error: "The workflow input could not be read." }, { status: 400 });
  }

  try {
    const workflow = await prisma.workflow.findFirst({
      where: { id, organizationId: access.context.organizationId },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found." }, { status: 404 });
    if (workflow.status !== "ACTIVE") {
      return NextResponse.json({ error: "Only active workflows can be run." }, { status: 409 });
    }

    const quota = await createQuotaBoundWorkflowRun({
      organizationId: access.context.organizationId,
      workflowId: workflow.id,
      create: (transaction) => transaction.workflowRun.create({
        data: {
          workflowId: workflow.id,
          input: input as Prisma.InputJsonValue,
          ...createInitialWorkflowExecutionState(workflow.definition, input as Prisma.InputJsonValue),
          outboxEvent: { create: {} },
        },
        select: { id: true, status: true, createdAt: true },
      }),
    });
    if (!quota.allowed) {
      if (quota.reason === "workspace_deleting") {
        return NextResponse.json({ error: "This workspace is being deleted and cannot accept new runs.", code: "WORKSPACE_DELETING" }, { status: 409 });
      }
      return NextResponse.json({
        error: quota.reason === "active_workflow_limit"
          ? "This workflow is outside the active workflow allowance for the current plan. Pause another workflow or upgrade the plan."
          : "Your workspace has reached its monthly run limit. Upgrade your plan to continue.",
        quota: quota.reason,
        usage: { used: quota.used, limit: quota.limit },
      }, { status: 402 });
    }

    return NextResponse.json({ data: quota.data }, { status: 202 });
  } catch (error) {
    console.error("Unable to create workflow run:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow run could not be created. Check database configuration." }, { status: 503 });
  }
}
