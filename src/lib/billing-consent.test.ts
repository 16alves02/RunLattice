import { describe, expect, it } from "vitest";
import { isBillingConsentValid, isStripePriceEligible, readBillingTermsConfig } from "./billing-consent";

describe("reviewed billing terms configuration", () => {
  it("requires a non-empty version and a public HTTPS URL", () => {
    expect(readBillingTermsConfig("", "https://example.com/terms")).toBeNull();
    expect(readBillingTermsConfig("v1", "")).toBeNull();
    expect(readBillingTermsConfig("v1", "http://example.com/terms")).toBeNull();
    expect(readBillingTermsConfig("v1", "not a URL")).toBeNull();
    expect(readBillingTermsConfig("v1", `https://example.com/${"a".repeat(500)}`)).toBeNull();
  });

  it("normalizes a valid terms configuration", () => {
    expect(readBillingTermsConfig(" v1 ", "https://example.com/terms ")).toEqual({
      version: "v1",
      url: "https://example.com/terms",
    });
  });

  it("accepts only an explicit checkbox and the exact configured version", () => {
    const config = readBillingTermsConfig("v1", "https://example.com/terms");
    expect(isBillingConsentValid(true, "v1", config)).toBe(true);
    expect(isBillingConsentValid(false, "v1", config)).toBe(false);
    expect(isBillingConsentValid(true, "v0", config)).toBe(false);
    expect(isBillingConsentValid(true, "v1", null)).toBe(false);
  });
});


describe("Stripe recurring price eligibility", () => {
  const valid = {
    active: true,
    recurring: { interval: "month", interval_count: 1 },
    currency: "eur",
    unit_amount: 1199,
  };

  it("accepts only active positive EUR prices with the exact monthly or annual interval", () => {
    expect(isStripePriceEligible(valid, "month")).toBe(true);
    expect(isStripePriceEligible({ ...valid, recurring: { interval: "year", interval_count: 1 } }, "year")).toBe(true);
    expect(isStripePriceEligible({ ...valid, recurring: { interval: "month", interval_count: 12 } }, "month")).toBe(false);
    expect(isStripePriceEligible({ ...valid, active: false }, "month")).toBe(false);
    expect(isStripePriceEligible({ ...valid, currency: "usd" }, "month")).toBe(false);
    expect(isStripePriceEligible({ ...valid, unit_amount: null }, "month")).toBe(false);
    expect(isStripePriceEligible({ ...valid, unit_amount: 0 }, "month")).toBe(false);
    expect(isStripePriceEligible({ ...valid, unit_amount: 1.5 }, "month")).toBe(false);
  });
});


describe("Stripe subscription recurrence mapping", () => {
  it("maps only supported single month and year intervals", async () => {
    const { readStripeBillingInterval } = await import("./billing-consent");
    expect(readStripeBillingInterval({ interval: "month", interval_count: 1 })).toBe("month");
    expect(readStripeBillingInterval({ interval: "year", interval_count: 1 })).toBe("year");
  });

  it("rejects unexpected intervals, missing recurrence and multi-interval prices", async () => {
    const { readStripeBillingInterval } = await import("./billing-consent");
    expect(readStripeBillingInterval({ interval: "week", interval_count: 1 })).toBeNull();
    expect(readStripeBillingInterval({ interval: "day", interval_count: 1 })).toBeNull();
    expect(readStripeBillingInterval({ interval: "month", interval_count: 3 })).toBeNull();
    expect(readStripeBillingInterval(null)).toBeNull();
    expect(readStripeBillingInterval(undefined)).toBeNull();
  });
});
