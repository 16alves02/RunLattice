import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function POST(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  if (!session.user.twoFactorEnabled) {
    return NextResponse.json({ error: "Two-factor authentication setup is required.", code: "MFA_REQUIRED" }, { status: 403 });
  }

  const body = await readBoundedJsonRequest(request, 4_096);
  if (!body.ok || !body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
    return NextResponse.json({ error: "A valid confirmation payload is required." }, { status: 400 });
  }
  const input = body.value as Record<string, unknown>;
  if (typeof input.organizationId !== "string" || !input.organizationId
    || typeof input.connectionId !== "string" || !input.connectionId
    || input.confirmation !== "I_HAVE_REVOKED_THIS_CREDENTIAL") {
    return NextResponse.json({ error: "Workspace, credential and explicit revocation confirmation are required." }, { status: 400 });
  }

  const membership = await prisma.member.findFirst({
    where: { organizationId: input.organizationId, userId: session.user.id },
    select: { role: true },
  });
  if (!membership || !membership.role.split(",").some((role) => role.trim() === "owner")) {
    return NextResponse.json({ error: "Only a workspace owner can confirm credential revocation." }, { status: 403 });
  }

  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.organizationId as string}, 0))`;
      const currentMembership = await transaction.member.findFirst({
        where: { organizationId: input.organizationId as string, userId: session.user.id },
        select: { role: true },
      });
      if (!currentMembership || !currentMembership.role.split(",").some((role) => role.trim() === "owner")) {
        return { accepted: false as const, reason: "owner_required" as const };
      }
      const deletion = await transaction.workspaceDeletion.findUnique({
        where: { organizationId: input.organizationId as string },
        select: { status: true, providerRevocationInventory: true },
      });
      if (!deletion || deletion.status !== "BLOCKED" || !Array.isArray(deletion.providerRevocationInventory)) {
        return { accepted: false as const, reason: "not_blocked" as const };
      }
      const inventory = deletion.providerRevocationInventory.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const record = item as unknown as Record<string, Prisma.JsonValue>;
        if (record.connectionId !== input.connectionId || record.status !== "MANUAL_REQUIRED" && record.status !== "PENDING") return item;
        return { ...record, status: "REVOKED" };
      });
      const matched = inventory.some((item) => item && typeof item === "object" && !Array.isArray(item)
        && "connectionId" in item && item.connectionId === input.connectionId && "status" in item && item.status === "REVOKED");
      if (!matched) return { accepted: false as const, reason: "credential_not_found" as const };

      await transaction.workspaceDeletion.update({
        where: { organizationId: input.organizationId as string },
        data: {
          status: "REQUESTED",
          providerRevocationInventory: inventory as unknown as Prisma.InputJsonValue,
          attempts: 0,
          stripeReconciledAt: null,
          nextAttemptAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: null,
        },
      });
      return { accepted: true as const };
    });
    if (!result.accepted) {
      return NextResponse.json({ error: result.reason === "owner_required" ? "Only a workspace owner can confirm credential revocation." : result.reason === "not_blocked" ? "Workspace deletion is not awaiting manual confirmation." : "Credential was not found or was already confirmed." }, { status: result.reason === "owner_required" ? 403 : 409 });
    }
    return NextResponse.json({ accepted: true, message: "Credential revocation was recorded. Workspace deletion will resume automatically." });
  } catch (error) {
    console.error("[workspace-deletion] Manual revocation confirmation failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Credential revocation confirmation could not be saved." }, { status: 503 });
  }
}
