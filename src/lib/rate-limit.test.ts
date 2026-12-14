import { describe, expect, it, vi } from "vitest";
import { consumeRateLimit, getClientIp, tooManyRequestsResponse } from "@/lib/rate-limit";

describe("generic fixed-window rate limiting", () => {
  it("allows requests at or below the limit and hashes the stored key", async () => {
    const query = vi.fn().mockResolvedValue([{ count: 3, lastRequest: BigInt(1_800_000_000_000) }]);
    const result = await consumeRateLimit(
      { $queryRawUnsafe: query },
      { key: "webhook:203.0.113.7:workflow-secret-id", limit: 60, now: 1_800_000_000_000 },
    );

    expect(result).toEqual({ allowed: true, limit: 60, count: 3 });
    const storedKey = query.mock.calls[0][2] as string;
    expect(storedKey).toMatch(/^runlattice:rl:[a-f0-9]{64}$/);
    expect(storedKey).not.toContain("203.0.113.7");
    expect(storedKey).not.toContain("workflow-secret-id");
  });

  it("blocks above the threshold with a Retry-After derived from the window start", async () => {
    const query = vi.fn().mockResolvedValue([{ count: 61, lastRequest: BigInt(1_799_999_970_000) }]);
    const result = await consumeRateLimit(
      { $queryRawUnsafe: query },
      { key: "webhook:203.0.113.7:workflow-1", limit: 60, now: 1_800_000_000_000 },
    );

    expect(result).toEqual({ allowed: false, limit: 60, count: 61, retryAfterSeconds: 30 });
  });

  it("resets an expired window atomically in PostgreSQL", async () => {
    const query = vi.fn().mockResolvedValue([{ count: 1, lastRequest: BigInt(1_800_000_000_000) }]);
    await consumeRateLimit(
      { $queryRawUnsafe: query },
      { key: "health:203.0.113.7", limit: 60, now: 1_800_000_000_000 },
    );

    expect(query.mock.calls[0][0]).toContain('WHEN "RateLimit"."lastRequest" <= $4 THEN 1');
    expect(query.mock.calls[0][3]).toBe(BigInt(1_800_000_000_000));
    expect(query.mock.calls[0][4]).toBe(BigInt(1_799_999_940_000));
  });

  it("supports a custom window length", async () => {
    const query = vi.fn().mockResolvedValue([{ count: 1, lastRequest: BigInt(1_800_000_000_000) }]);
    await consumeRateLimit(
      { $queryRawUnsafe: query },
      { key: "health:203.0.113.7", limit: 5, windowMs: 10_000, now: 1_800_000_000_000 },
    );

    expect(query.mock.calls[0][4]).toBe(BigInt(1_799_999_990_000));
  });

  it("fails closed when the limiter query errors", async () => {
    const query = vi.fn().mockRejectedValue(new Error("database unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await consumeRateLimit(
      { $queryRawUnsafe: query },
      { key: "health:203.0.113.7", limit: 60, now: 1_800_000_000_000 },
    );

    expect(result).toEqual({ allowed: false, limit: 60, count: 61, retryAfterSeconds: 60 });
    log.mockRestore();
  });

  it("builds a 429 response with a Retry-After header", async () => {
    const response = tooManyRequestsResponse(42);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    await expect(response.json()).resolves.toEqual({ error: "Too many requests. Please retry later." });
  });
});

describe("getClientIp", () => {
  it("reads the first x-real-ip value", () => {
    const request = new Request("http://localhost/api/health", {
      headers: { "x-real-ip": "203.0.113.7, 10.0.0.1" },
    });
    expect(getClientIp(request)).toBe("203.0.113.7");
  });

  it("falls back to a shared bucket without the header", () => {
    expect(getClientIp(new Request("http://localhost/api/health"))).toBe("unknown");
  });
});
