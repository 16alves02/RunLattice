import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { encryptSecret } from "@/lib/secrets";
import { createIntegrationConnectionSchema } from "@/lib/validation";
import { integrationCatalog } from "@/lib/integrations";
import { PLAN_LIMITS, resolveEntitledPlan } from "@/lib/billing-core";
import { readBoundedJsonRequest } from "@/lib/read-bounded-body";

export async function GET(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;

  try {
    const connections = await prisma.integrationConnection.findMany({
      where: { organizationId: access.context.organizationId },
      orderBy: { createdAt: "desc" },
      select: { id: true, provider: true, name: true, createdAt: true },
    });

    return NextResponse.json({
      data: integrationCatalog,
      connections,
      connectedCount: connections.length,
      canManage: canManageWorkspace(access.context.role),
    });
  } catch (error) {
    console.error("Unable to list integration connections:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The integration service is unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const bodyResult = await readBoundedJsonRequest(request, 8_192);
  if (!bodyResult.ok) return NextResponse.json({ error: "Invalid or oversized integration request." }, { status: bodyResult.reason === "too_large" ? 413 : 400 });
  const parsed = createIntegrationConnectionSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json({
      error: "Invalid integration connection.",
      issues: parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    }, { status: 400 });
  }

  try {
    const result = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))`;
      const workspace = await transaction.organization.findUnique({ where: { id: access.context.organizationId }, select: { status: true } });
      if (!workspace || workspace.status !== "ACTIVE") return { allowed: false as const, used: 0, limit: 0, reason: "workspace_deleting" as const };
      const subscription = await transaction.billingSubscription.findUnique({
        where: { organizationId: access.context.organizationId },
        select: { plan: true, status: true, currentPeriodEnd: true },
      });
      const plan = resolveEntitledPlan(subscription);
      const limit = PLAN_LIMITS[plan].integrations;
      const used = await transaction.integrationConnection.count({
        where: { organizationId: access.context.organizationId },
      });
      if (used >= limit) return { allowed: false as const, used, limit };

      const connection = await transaction.integrationConnection.create({
        data: {
          organizationId: access.context.organizationId,
          provider: parsed.data.provider,
          name: parsed.data.name,
          credentialsCiphertext: encryptSecret(JSON.stringify(
            parsed.data.provider === "discord"
              ? { webhookUrl: parsed.data.webhookUrl }
              : { baseUrl: parsed.data.baseUrl, apiKey: parsed.data.apiKey, apiKeyHeader: parsed.data.apiKeyHeader },
          ), `${access.context.organizationId}:${parsed.data.provider}`),
        },
        select: { id: true, provider: true, name: true, createdAt: true },
      });
      return { allowed: true as const, connection };
    });

    if (!result.allowed) {
      if ("reason" in result && result.reason === "workspace_deleting") {
        return NextResponse.json({ error: "This workspace is being deleted and cannot accept changes.", code: "WORKSPACE_DELETING" }, { status: 409 });
      }
      return NextResponse.json({
        error: "Your workspace has reached its integration connection limit. Upgrade your plan to connect more services.",
        usage: { used: result.used, limit: result.limit },
      }, { status: 402 });
    }
    return NextResponse.json({ data: result.connection }, { status: 201 });
  } catch {
    console.error("Unable to save integration connection.");
    return NextResponse.json({ error: "The integration connection could not be saved. Check the encryption key configuration." }, { status: 503 });
  }
}
