import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { isPublicPath, middleware } from "../../middleware";

describe("public authentication routes", () => {
  it.each([
    "/sign-in",
    "/sign-up",
    "/forgot-password",
    "/reset-password",
    "/two-factor",
    "/api/auth",
    "/api/auth/sign-in/email",
    "/api/health",
    "/api/billing/webhook",
    "/api/webhooks",
    "/api/webhooks/workflow-123",
  ])("allows %s without an established session", (pathname) => {
    expect(isPublicPath(pathname)).toBe(true);
  });

  it.each([
    "/",
    "/security",
    "/workflows",
    "/api/workflows",
    "/api/workflows/workflow-123/runs",
    "/api/billing",
  ])("keeps %s behind session authentication", (pathname) => {
    expect(isPublicPath(pathname)).toBe(false);
  });
});

describe("middleware function", () => {
  it("lets an unauthenticated Stripe webhook request through", () => {
    const response = middleware(new NextRequest("http://localhost/api/billing/webhook", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("lets an unauthenticated workflow webhook request through", () => {
    const response = middleware(new NextRequest("http://localhost/api/webhooks/workflow-123", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("still rejects an unauthenticated workflow API request with 401", async () => {
    const response = middleware(new NextRequest("http://localhost/api/workflows"));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
  });
});
