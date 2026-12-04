import { NextResponse } from "next/server";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { requestWorkspaceDeletion } from "@/lib/workspace-deletion";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role) || !access.context.role.split(",").some((role) => role.trim() === "owner")) {
    return NextResponse.json({ error: "Only a workspace owner can request workspace deletion." }, { status: 403 });
  }

  const body = await readBoundedJsonRequest(request, 4_096);
  if (!body.ok) return NextResponse.json({ error: "A valid confirmation payload is required." }, { status: 400 });
  if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)
    || (body.value as Record<string, unknown>).confirmation !== "DELETE") {
    return NextResponse.json({ error: "Explicit deletion confirmation is required." }, { status: 400 });
  }

  try {
    const result = await requestWorkspaceDeletion({
      organizationId: access.context.organizationId,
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
