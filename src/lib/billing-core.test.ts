import { describe, expect, it } from "vitest";
import { PLAN_LIMITS, resolveEntitledPlan } from "./billing-core";

const now = new Date("2026-11-07T12:00:00.000Z");

describe("resolveEntitledPlan", () => {
  it("defaults to free without a subscription", () => {
    expect(resolveEntitledPlan(null, now)).toBe("free");
  });

  it("grants an active paid plan", () => {
    expect(resolveEntitledPlan({
      plan: "pro",
      status: "active",
      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),
    }, now)).toBe("pro");
  });

  it("grants trial access only while the paid period is still valid", () => {
    expect(resolveEntitledPlan({
      plan: "pro",
      status: "trialing",
      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),
    }, now)).toBe("pro");

    expect(resolveEntitledPlan({
      plan: "pro",
      status: "trialing",
      currentPeriodEnd: new Date("2026-11-06T12:00:00.000Z"),
    }, now)).toBe("free");
  });

  it("keeps paid access during a scheduled cancellation until the paid period ends", () => {\n    expect(resolveEntitledPlan({\n      plan: "pro",\n      status: "active",\n      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),\n    }, now)).toBe("pro");\n  });\n\n  it("removes paid access after cancellation is finalized", () => {
    expect(resolveEntitledPlan({
      plan: "team",
      status: "canceled",
      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),
    }, now)).toBe("free");
  });

  it("keeps access during a past-due grace period", () => {
    expect(resolveEntitledPlan({
      plan: "team",
      status: "past_due",
      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),
    }, now)).toBe("team");
  });

  it("removes past-due access after the grace period expires", () => {\n    expect(resolveEntitledPlan({\n      plan: "team",\n      status: "past_due",\n      currentPeriodEnd: new Date("2026-11-06T12:00:00.000Z"),\n    }, now)).toBe("free");\n  });\n\n  it("recognizes Business subscriptions", () => {
    expect(resolveEntitledPlan({
      plan: "business",
      status: "active",
      currentPeriodEnd: new Date("2026-12-07T12:00:00.000Z"),
    }, now)).toBe("business");
  });

  it("removes access when a paid period expires", () => {
    expect(resolveEntitledPlan({
      plan: "pro",
      status: "active",
      currentPeriodEnd: new Date("2026-11-06T12:00:00.000Z"),
    }, now)).toBe("free");
  });

  it("does not trust unknown plan names", () => {
    expect(resolveEntitledPlan({
      plan: "enterprise",
      status: "active",
      currentPeriodEnd: null,
    }, now)).toBe("free");
  });
});

describe("plan limits", () => {
  it("defines the full resource and usage matrix for every plan", () => {
    expect(PLAN_LIMITS).toEqual({
      free: {
        workflows: 3, monthlyRuns: 100, members: 1, integrations: 1,
        aiRequests: 10, aiTokens: 20_000, historyDays: 7, concurrentRuns: 1,
      },
      pro: {
        workflows: 20, monthlyRuns: 1_000, members: 1, integrations: 5,
        aiRequests: 100, aiTokens: 200_000, historyDays: 30, concurrentRuns: 2,
      },
      team: {
        workflows: 100, monthlyRuns: 5_000, members: 5, integrations: 15,
        aiRequests: 400, aiTokens: 800_000, historyDays: 90, concurrentRuns: 5,
      },
      business: {
        workflows: 500, monthlyRuns: 20_000, members: 15, integrations: 50,
        aiRequests: 1_200, aiTokens: 2_400_000, historyDays: 180, concurrentRuns: 10,
      },
    });
  });

  it("keeps direct resource limits bounded on every plan", () => {
    for (const limits of Object.values(PLAN_LIMITS)) {
      expect(limits.workflows).toBeGreaterThan(0);
      expect(limits.monthlyRuns).toBeGreaterThan(0);
      expect(limits.members).toBeGreaterThan(0);
      expect(limits.integrations).toBeGreaterThan(0);
      expect(limits.aiTokens).toBeGreaterThan(0);
      expect(limits.historyDays).toBeGreaterThan(0);
      expect(limits.concurrentRuns).toBeGreaterThan(0);
    }
  });
});
