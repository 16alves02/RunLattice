import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createWorkflowSchema } from "@/lib/validation";
import { inferTriggerType } from "@/lib/trigger-type";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

// Explicit allowlist for workflow responses. webhookSecretCiphertext must
// never leave the server, so list and create responses select only the
// fields the UI consumes.
const workflowSelect = {
  id: true,
  name: true,
  description: true,
  status: true,
  triggerType: true,
  organizationId: true,
  userId: true,
  definition: true,
  createdAt: true,
  updatedAt: true,
} as const;

export async function GET(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;

  try {
    const cursor = new URL(request.url).searchParams.get("cursor");
    if (cursor && !/^[a-zA-Z0-9_-]{1,64}$/.test(cursor)) {
      return NextResponse.json({ error: "Invalid workflow cursor." }, { status: 400 });
    }
    const workflows = await prisma.workflow.findMany({
      where: { organizationId: access.context.organizationId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 51,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { ...workflowSelect, _count: { select: { runs: true } } },
    });
    const page = workflows.slice(0, 50);
    return NextResponse.json({
      data: page.map(({ _count, ...workflow }) => ({ ...workflow, runs: _count.runs })),
      nextCursor: workflows.length > 50 ? page[page.length - 1]?.id ?? null : null,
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
    const workflow = await prisma.workflow.create({
      data: {
        userId: access.context.userId,
        organizationId: access.context.organizationId,
        name: parsed.data.name,
        description: parsed.data.description,
        definition: parsed.data.definition,
        triggerType: inferTriggerType(parsed.data.definition),
      },
      select: workflowSelect,
    });
    return NextResponse.json({ data: workflow }, { status: 201 });
  } catch (error) {
    console.error("Unable to create workflow:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The workflow could not be saved." }, { status: 503 });
  }
}
