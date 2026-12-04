import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { requestWorkspaceDeletion } from "@/lib/workspace-deletion";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function GET(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  if (!session.user.twoFactorEnabled) return NextResponse.json({ error: "Two-factor authentication setup is required." }, { status: 403 });
  const organizationId = new URL(request.url).searchParams.get("organizationId") ?? session.session.activeOrganizationId;
  if (!organizationId) return NextResponse.json({ error: "Select the workspace whose deletion status you want to inspect." }, { status: 400 });

  try {
    const [membership, deletion] = await Promise.all([
      prisma.member.findFirst({ where: { organizationId, userId: session.user.id }, select: { role: true } }),
      prisma.workspaceDeletion.findUnique({
        where: { organizationId },
        select: { requestedByUserId: true, status: true, requestedAt: true, completedAt: true, lastError: true, providerRevocationInventory: true },
      }),
    ]);
    const owner = Boolean(membership?.role.split(",").some((role) => role.trim() === "owner"));
    if (!deletion || (!owner && deletion.requestedByUserId !== session.user.id)) {
      return NextResponse.json({ error: "Workspace deletion status not found." }, { status: 404 });
    }
    const [remainingRuns, remainingWorkflows, remainingWebhookDeliveries, remainingAIReservations] = await Promise.all([
      prisma.workflowRun.count({ where: { workflow: { organizationId } } }),
      prisma.workflow.count({ where: { organizationId } }),
      prisma.webhookDelivery.count({ where: { workflow: { organizationId } } }),
      prisma.aiUsageEvent.count({ where: { organizationId, status: "RESERVED" } }),
    ]);
    const inventory = Array.isArray(deletion.providerRevocationInventory)
      ? deletion.providerRevocationInventory.flatMap((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) return [];
          const entry = item as unknown as Record<string, unknown>;
          if (typeof entry.connectionId !== "string" || typeof entry.provider !== "string"
            || typeof entry.name !== "string" || typeof entry.status !== "string") return [];
          return [{ connectionId: entry.connectionId, provider: entry.provider, name: entry.name, status: entry.status }];
        })
      : [];
    return NextResponse.json({
      status: deletion.status,
      requestedAt: deletion.requestedAt,
      completedAt: deletion.completedAt,
      lastError: deletion.lastError ? "Deletion requires attention. Review credential status or retry after correcting the underlying issue." : null,
      progress: { remainingRuns, remainingWorkflows, remainingWebhookDeliveries, remainingAIReservations },
      credentials: inventory,
    });
  } catch (error) {
    console.error("[workspace-deletion] Status lookup failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Workspace deletion status is temporarily unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role) || !access.context.role.split(",").some((role) => role.trim() === "owner")) {
    return NextResponse.json({ error: "Only a workspace owner can request workspace deletion." }, { status: 403 });
  }

  const body = await readBoundedJsonRequest(request, 4_096);
  if (!body.ok) return NextResponse.json({ error: "A valid confirmation payload is required." }, { status: 400 });
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)
    || (body.value as Record<string, unknown>).confirmation !== "DELETE"
    || typeof (body.value as Record<string, unknown>).organizationId !== "string"
    || !(body.value as Record<string, unknown>).organizationId) {
    return NextResponse.json({ error: "Workspace identifier and explicit deletion confirmation are required." }, { status: 400 });
  }
  const requestedOrganizationId = (body.value as Record<string, unknown>).organizationId as string;
  if (requestedOrganizationId !== access.context.organizationId) {
    return NextResponse.json({ error: "The active workspace changed. Reload settings before confirming deletion." }, { status: 409 });
  }

  try {
    const result = await requestWorkspaceDeletion({
      organizationId: requestedOrganizationId,
      userId: access.context.userId,
    });
    if (!result.accepted) {
      return NextResponse.json({ error: result.reason === "owner_required" ? "Only a workspace owner can request deletion." : "Workspace not found." }, {
        status: result.reason === "owner_required" ? 403 : 404,
      });
    }
    return NextResponse.json({
      accepted: true,
      alreadyRequested: result.alreadyRequested,
      status: "REQUESTED",
      message: "Workspace deletion has been queued. External credentials will be revoked or flagged for manual revocation before local data is removed.",
    }, { status: 202 });
  } catch (error) {
    console.error("[workspace-deletion] Request failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Workspace deletion could not be safely requested." }, { status: 503 });
  }
}
