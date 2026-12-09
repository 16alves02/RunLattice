import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getWorkflowQueue } from "@/lib/queue";
import { consumeRateLimit, getClientIp, tooManyRequestsResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type HealthResult = {
  body: {
    status: string;
    service: string;
    checks: { database: string; redis: string; worker: string };
    timestamp: string;
  };
  status: number;
};

// Short in-process cache so health polling cannot hammer the database and
// Redis with a full check on every request.
const CACHE_TTL_MS = 5_000;
let cachedResult: { result: HealthResult; expiresAt: number } | undefined;

async function runHealthChecks(): Promise<HealthResult> {
  const checks = { database: "error", redis: "error", worker: "error" };

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.database = "ok";
  } catch {
    // Keep the public health response free of connection details.
  }

  try {
    // Reuse the shared queue connection instead of opening a new BullMQ
    // queue (and Redis connection) for every health request. The timeout
    // keeps a hung Redis connection from hanging the health endpoint.
    const client = await Promise.race([
      getWorkflowQueue().client,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Redis health check timed out.")), 3_000)),
    ]) as unknown as {
      ping: () => Promise<string>;
      get: (key: string) => Promise<string | null>;
    };
    await Promise.race([
      client.ping(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Redis health check timed out.")), 3_000)),
    ]);
    checks.redis = "ok";
    const heartbeat = await client.get("runlattice:worker:heartbeat");
    const heartbeatAt = heartbeat ? Number(heartbeat) : 0;
    if (Number.isFinite(heartbeatAt) && heartbeatAt > 0 && Date.now() - heartbeatAt < 90_000) {
      checks.worker = "ok";
    }
  } catch {
    // Keep the public health response free of connection details.
  }

  const healthy = checks.database === "ok" && checks.redis === "ok" && checks.worker === "ok";
  return {
    body: {
      status: healthy ? "ok" : "degraded",
      service: "runlattice-web",
      checks,
      timestamp: new Date().toISOString(),
    },
    status: healthy ? 200 : 503,
  };
}

export async function GET(request: Request) {
  const rateLimit = await consumeRateLimit(prisma, {
    key: `health:${getClientIp(request)}`,
    limit: 60,
  });
  if (!rateLimit.allowed) return tooManyRequestsResponse(rateLimit.retryAfterSeconds);

  const now = Date.now();
  if (cachedResult && cachedResult.expiresAt > now) {
    return NextResponse.json(cachedResult.result.body, { status: cachedResult.result.status });
  }

  const result = await runHealthChecks();
  cachedResult = { result, expiresAt: now + CACHE_TTL_MS };
  return NextResponse.json(result.body, { status: result.status });
}
