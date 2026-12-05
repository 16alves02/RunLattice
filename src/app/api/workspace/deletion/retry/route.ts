import { NextResponse } from "next/server";
import { getRequestWorkspace } from "@/lib/workspace";
import { prisma } from "@/lib/prisma";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;

  const body = await readBoundedJsonRequest(request, 4_096);
  if (!body.ok || !body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return NextResponse.json({ error: "A valid retry payload is required." }, { status: 400 });
  }
  const organizationId = (body.value as Record<string, unknown>).organizationId;
  if (typeof organizationId !== "string" || !organizationId) {
    return NextResponse.json({ error: "Workspace identifier is required." }, { status: 400 });
  }
  if (organizationId !== access.context.organizationId) {
    return NextResponse.json({ error: "The active workspace changed. Reload settings before retrying deletion." }, { status: 409 });
  }
  if (!access.context.role.split(",").some((role) => role.trim() === "owner")) {
    return NextResponse.json({ error: "Only a workspace owner can retry deletion." }, { status: 403 });
  }

  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId}, 0))`;
      const currentMembership = await transaction.member.findFirst({
        where: { organizationId, userId: access.context.userId },
        select: { role: true },
      });
      if (!currentMembership || !currentMembership.role.split(",").some((role) => role.trim() === "owner")) return false;
      const updated = await transaction.workspaceDeletion.updateMany({
        where: { organizationId, status: "BLOCKED" },
        data: {
          status: "REQUESTED",
          attempts: 0,
          stripeReconciledAt: null,
          nextAttemptAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });
      return updated.count === 1;
    });
    if (!result) return NextResponse.json({ error: "Workspace deletion is not currently blocked." }, { status: 409 });
    return NextResponse.json({ accepted: true, message: "Workspace deletion has been queued for another attempt." });
  } catch (error) {
    console.error("[workspace-deletion] Retry failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Workspace deletion could not be retried." }, { status: 503 });
  }
}
