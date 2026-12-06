import { describe, expect, it } from "vitest";
import { isBillingConsentValid, readBillingTermsConfig } from "./billing-consent";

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
