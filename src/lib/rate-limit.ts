import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

type RateLimitDatabase = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

export type RateLimitResult =
  | { allowed: true; limit: number; count: number }
  | { allowed: false; limit: number; count: number; retryAfterSeconds: number };

function opaqueKey(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Client IP used for rate-limit keys. Matches the header Better Auth is
 * configured to trust (x-real-ip, set by the hosting proxy). Falls back to a
 * shared bucket when the header is absent.
 */
export function getClientIp(request: Request) {
  const value = request.headers.get("x-real-ip")?.split(",")[0]?.trim();
  return value || "unknown";
}

/**
 * Atomic fixed-window rate limit backed by the existing PostgreSQL RateLimit
 * table, following the proven pattern in ai-rate-limit.ts. Keys are hashed so
 * raw identifiers (IPs, user ids, workflow ids) are not stored.
 *
 * Fails open: if the limiter query itself errors, the request is allowed and
 * the failure is logged. Every limited route already depends on the database,
 * so a database outage surfaces through the route itself rather than through
 * the limiter.
 */
export async function consumeRateLimit(
  database: RateLimitDatabase,
  input: { key: string; limit: number; windowMs?: number; now?: number },
): Promise<RateLimitResult> {
  const now = input.now ?? Date.now();
  const windowMs = input.windowMs ?? 60_000;
  const key = `runlattice:rl:${opaqueKey(input.key)}`;

  let rows: Array<{ count: number; lastRequest: bigint }>;
  try {
    rows = await database.$queryRawUnsafe<Array<{ count: number; lastRequest: bigint }>>(
      `INSERT INTO "RateLimit" ("id", "key", "count", "lastRequest")
       VALUES ($1, $2, 1, $3)
       ON CONFLICT ("key") DO UPDATE SET
         "count" = CASE
           WHEN "RateLimit"."lastRequest" <= $4 THEN 1
           ELSE "RateLimit"."count" + 1
         END,
         "lastRequest" = CASE
           WHEN "RateLimit"."lastRequest" <= $4 THEN $3
           ELSE "RateLimit"."lastRequest"
         END
       RETURNING "count", "lastRequest"`,
      randomUUID(),
      key,
      BigInt(now),
      BigInt(now - windowMs),
    );
  } catch (error) {
    console.error("Rate limit check failed; rejecting request:", error instanceof Error ? error.message : "Unknown error");
    return {
      allowed: false,
      limit: input.limit,
      count: input.limit + 1,
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
    };
  }

  const count = rows[0]?.count ?? 0;
  if (count > input.limit) {
    const windowStartedAt = Number(rows[0]?.lastRequest ?? BigInt(now));
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStartedAt + windowMs - now) / 1000));
    return { allowed: false, limit: input.limit, count, retryAfterSeconds };
  }
  return { allowed: true, limit: input.limit, count };
}

export function tooManyRequestsResponse(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "Too many requests. Please retry later." },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}
