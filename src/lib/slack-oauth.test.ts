import { describe, expect, it } from "vitest";
import { createSlackAuthorizationUrl, createSlackOAuthState, hashSlackOAuthState } from "@/lib/slack-oauth";

describe("Slack OAuth state", () => {
  it("creates unique high-entropy state values and stores only their hashes", () => {
    const first = createSlackOAuthState();
    const second = createSlackOAuthState();
    expect(first.state).not.toBe(second.state);
    expect(first.stateHash).toBe(hashSlackOAuthState(first.state));
    expect(first.stateHash).not.toBe(first.state);
    expect(first.stateHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("includes the exact callback URI in the authorization request", () => {
    const authorization = createSlackAuthorizationUrl(
      "slack-client-id",
      "https://runlattice.example/api/integrations/slack/callback",
      "opaque-state-value",
    );
    expect(authorization.origin).toBe("https://slack.com");
    expect(authorization.pathname).toBe("/oauth/v2/authorize");
    expect(authorization.searchParams.get("client_id")).toBe("slack-client-id");
    expect(authorization.searchParams.get("redirect_uri")).toBe("https://runlattice.example/api/integrations/slack/callback");
    expect(authorization.searchParams.get("scope")).toBe("chat:write");
    expect(authorization.searchParams.get("state")).toBe("opaque-state-value");
  });

});
