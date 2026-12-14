import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeAIRequestRateLimit } from "@/lib/ai-rate-limit";

const input = {
  organizationId: "workspace-secret",
  userId: "user-secret",
  ip: "203.0.113.10",
  now: 1_800_000_000_000,
};

describe("AI request rate limiting", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("applies per-IP, per-user and workspace fixed-window limits", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }]);
    const result = await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);

    expect(result).toEqual({ allowed: true });
    expect(query).toHaveBeenCalledTimes(3);
    const ipKey = query.mock.calls[0][2] as string;
    const userKey = query.mock.calls[1][2] as string;
    const workspaceKey = query.mock.calls[2][2] as string;
    expect(ipKey).toMatch(/^runlattice:ai:ip:/);
    expect(userKey).toMatch(/^runlattice:ai:user:/);
    expect(workspaceKey).toMatch(/^runlattice:ai:workspace:/);
    expect(ipKey).not.toContain(input.ip);
    expect(userKey).not.toContain(input.organizationId);
    expect(userKey).not.toContain(input.userId);
  });

  it("blocks an IP after the configured per-minute limit", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_IP", "2");
    const query = vi.fn().mockResolvedValue([{ count: 3 }]);
    const result = await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);

    expect(result).toEqual({ allowed: false, scope: "ip", limit: 2 });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("blocks a user after the configured per-minute limit", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_USER", "2");
    const query = vi.fn()
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 3 }]);
    const result = await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);

    expect(result).toEqual({ allowed: false, scope: "user", limit: 2 });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("blocks a workspace after the configured shared limit", async () => {
    vi.stubEnv("AI_RATE_LIMIT_PER_WORKSPACE", "4");
    const query = vi.fn()
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 5 }]);
    const result = await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);

    expect(result).toEqual({ allowed: false, scope: "workspace", limit: 4 });
    expect(query).toHaveBeenCalledTimes(3);
  });


  it("uses the 10 requests/minute defaults for IP, user and workspace", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ count: 10 }])
      .mockResolvedValueOnce([{ count: 10 }])
      .mockResolvedValueOnce([{ count: 10 }]);
    const result = await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);
    expect(result).toEqual({ allowed: true });
    expect(query).toHaveBeenCalledTimes(3);

    const blockedIp = vi.fn().mockResolvedValue([{ count: 11 }]);
    await expect(consumeAIRequestRateLimit({ $queryRawUnsafe: blockedIp }, input))
      .resolves.toEqual({ allowed: false, scope: "ip", limit: 10 });

    const blockedWorkspace = vi.fn()
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 11 }]);
    await expect(consumeAIRequestRateLimit({ $queryRawUnsafe: blockedWorkspace }, input))
      .resolves.toEqual({ allowed: false, scope: "workspace", limit: 10 });
  });

  it("fails closed when PostgreSQL cannot verify the AI limit", async () => {
    const query = vi.fn().mockRejectedValue(new Error("database unavailable"));
    await expect(consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input))
      .rejects.toThrow("database unavailable");
  });

  it("resets an expired window atomically in PostgreSQL", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 1 }]);
    await consumeAIRequestRateLimit({ $queryRawUnsafe: query }, input);

    expect(query.mock.calls[0][0]).toContain('WHEN "RateLimit"."lastRequest" <= $4 THEN 1');
    expect(query.mock.calls[0][3]).toBe(BigInt(input.now));
    expect(query.mock.calls[0][4]).toBe(BigInt(input.now - 60_000));
  });
});
