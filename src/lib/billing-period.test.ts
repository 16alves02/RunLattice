import { describe, expect, it } from "vitest";
import { getBillingPeriodEnd, getBillingPeriodStart } from "@/lib/billing";

describe("UTC calendar-month billing period", () => {
  it("uses the first instant of the UTC month, regardless of local offset", () => {
    const now = new Date("2026-12-01T00:30:00+02:00");

    expect(getBillingPeriodStart(now).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(getBillingPeriodEnd(now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("uses a half-open interval at the month boundary", () => {
    const beforeBoundary = new Date("2027-01-01T00:00:00.000Z");
    const atBoundary = new Date("2027-02-01T00:00:00.000Z");

    expect(getBillingPeriodStart(beforeBoundary).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(getBillingPeriodEnd(beforeBoundary).toISOString()).toBe("2027-02-01T00:00:00.000Z");
    expect(getBillingPeriodStart(atBoundary).toISOString()).toBe("2027-02-01T00:00:00.000Z");
    expect(getBillingPeriodEnd(atBoundary).toISOString()).toBe("2027-03-01T00:00:00.000Z");
  });

  it("handles leap-year February", () => {
    const now = new Date("2028-02-29T23:59:59.999Z");

    expect(getBillingPeriodStart(now).toISOString()).toBe("2028-02-01T00:00:00.000Z");
    expect(getBillingPeriodEnd(now).toISOString()).toBe("2028-03-01T00:00:00.000Z");
  });
});
