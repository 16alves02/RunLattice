import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({ authClient: {} }));

import { getSafeInternalPath } from "@/lib/auth-workspace-client";

describe("safe internal callback paths", () => {
  it("preserves internal paths, queries, and fragments", () => {
    expect(getSafeInternalPath("/accept-invitation?id=abc#confirm", "/")).toBe("/accept-invitation?id=abc#confirm");
  });

  it("rejects absolute and protocol-relative external destinations", () => {
    expect(getSafeInternalPath("https://attacker.example/path", "/")).toBe("/");
    expect(getSafeInternalPath("//attacker.example/path", "/")).toBe("/");
  });

  it("rejects backslash-based external URL normalization", () => {
    expect(getSafeInternalPath("/\\\\attacker.example/path", "/")).toBe("/");
  });

  it("uses the supplied fallback for missing or invalid values", () => {
    expect(getSafeInternalPath(null, "/onboarding")).toBe("/onboarding");
    expect(getSafeInternalPath("https://attacker.example", "/onboarding")).toBe("/onboarding");
  });
});
