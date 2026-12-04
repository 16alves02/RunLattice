import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createWorkflowSchema } from "@/lib/validation";
import { inferTriggerType } from "@/lib/trigger-type";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function GET(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;

  try {
    const workflows = await prisma.workflow.findMany({
      where: { organizationId: access.context.organizationId },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        triggerType: true,
        updatedAt: true,
        _count: { select: { runs: true } },
      },
    });
    return NextResponse.json({
      data: workflows.map(({ _count, ...workflow }) => ({ ...workflow, runs: _count.runs })),
    });
  } catch (error) {
    console.error("Unable to list workflows:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow service is unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const bodyResult = await readBoundedJsonRequest(request, 262_144);
  if (!bodyResult.ok) return NextResponse.json({ error: "Invalid or oversized workflow request." }, { status: bodyResult.reason === "too_large" ? 413 : 400 });
  const parsed = createWorkflowSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json({
      error: "Invalid workflow data.",
      issues: parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    }, { status: 400 });
  }

  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))`;
      const workspace = await transaction.organization.findUnique({ where: { id: access.context.organizationId }, select: { status: true } });
      if (!workspace || workspace.status !== "ACTIVE") return { unavailable: true as const };
      const workflow = await transaction.workflow.create({
      data: {
        userId: access.context.userId,
        organizationId: access.context.organizationId,
        name: parsed.data.name,
        description: parsed.data.description,
        definition: parsed.data.definition,
        triggerType: inferTriggerType(parsed.data.definition),
      },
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
      return { unavailable: false as const, workflow };
    });
    if (result.unavailable) return NextResponse.json({ error: "This workspace is being deleted and cannot accept changes.", code: "WORKSPACE_DELETING" }, { status: 409 });
    return NextResponse.json({ data: result.workflow }, { status: 201 });
  } catch (error) {
    console.error("Unable to create workflow:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow could not be saved." }, { status: 503 });
  }
}
