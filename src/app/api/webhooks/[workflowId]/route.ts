import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decryptSecret } from "@/lib/secrets";
import { verifyWebhookSignature } from "@/lib/webhook-signature";
import { workflowRunInputSchema } from "@/lib/validation";
import { createQuotaBoundWorkflowRun } from "@/lib/run-quota";
import { readBoundedRequestBody } from "@/lib/read-bounded-body";
import { consumeRateLimit, getClientIp, tooManyRequestsResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
type RouteContext = { params: Promise<{ workflowId: string }> };

// Every authentication failure returns the same response so callers cannot
// distinguish an unknown workflow from a bad signature. The distinct reason
// is recorded in server logs only.
function invalidWebhookRequest(reason: string, workflowId: string) {
  console.warn(`[webhook] Rejected delivery reason=${reason} workflowId=${workflowId}`);
  return NextResponse.json({ error: "Invalid webhook request." }, { status: 401 });
}

export async function POST(request: Request, context: RouteContext) {
  const { workflowId } = await context.params;

  const rateLimit = await consumeRateLimit(prisma, {
    key: `webhook:${getClientIp(request)}:${workflowId}`,
    limit: 60,
  });
  if (!rateLimit.allowed) return tooManyRequestsResponse(rateLimit.retryAfterSeconds);

  const bodyResult = await readBoundedRequestBody(request, 32_768);
  if (!bodyResult.ok) {
    return NextResponse.json(
      { error: bodyResult.reason === "too_large" ? "Webhook payload must be 32 KB or smaller." : "Webhook payload could not be read as valid UTF-8." },
      { status: bodyResult.reason === "too_large" ? 413 : 400 },
    );
  }
  const rawBody = bodyResult.body;

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Webhook payload must be valid JSON." }, { status: 400 });
  }
  const parsed = workflowRunInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Webhook payload must be a JSON object of 32 KB or smaller." }, { status: 400 });
  }

  try {
    const workflow = await prisma.workflow.findFirst({
      where: { id: workflowId, status: "ACTIVE", triggerType: "WEBHOOK" },
      select: { id: true, organizationId: true, webhookSecretCiphertext: true },
    });
    if (!workflow?.organizationId) {
      return invalidWebhookRequest("unknown_or_inactive_workflow", workflowId);
    }
    if (!workflow.webhookSecretCiphertext) {
      return invalidWebhookRequest("missing_webhook_secret", workflowId);
    }

    let secret: string;
    try {
      secret = decryptSecret(
        workflow.webhookSecretCiphertext,
        `${workflow.organizationId}:workflow-webhook:${workflow.id}`,
      );
    } catch {
      return invalidWebhookRequest("secret_decrypt_failed", workflowId);
    }

    const deliveryId = request.headers.get("x-runlattice-delivery-id");
    if (!deliveryId) return invalidWebhookRequest("missing_delivery_id", workflowId);

    const valid = verifyWebhookSignature({
      secret,
      timestamp: request.headers.get("x-runlattice-timestamp"),
      deliveryId,
      signature: request.headers.get("x-runlattice-signature"),
      rawBody,
    });
    if (!valid) return invalidWebhookRequest("invalid_signature", workflowId);

    const quota = await createQuotaBoundWorkflowRun({
      organizationId: workflow.organizationId,
      create: async (transaction) => {
        await transaction.webhookDelivery.create({ data: { workflowId: workflow.id, deliveryId } });
        return transaction.workflowRun.create({
          data: {
            workflowId: workflow.id,
            input: parsed.data as Prisma.InputJsonValue,
            outboxEvent: { create: {} },
          },
          select: { id: true, status: true, createdAt: true },
        });
      },
    });
    if (!quota.allowed) {
      return NextResponse.json({
        error: "This workspace has reached its monthly run limit.",
        usage: { used: quota.used, limit: quota.limit },
      }, { status: 402 });
    }
    return NextResponse.json({ data: quota.data }, { status: 202 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return NextResponse.json({ error: "This webhook delivery has already been processed." }, { status: 409 });
    }
    console.error("Unable to accept signed workflow webhook:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The webhook could not be queued." }, { status: 503 });
  }
}
