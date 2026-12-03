import { createHash, randomBytes } from "node:crypto";

export function createSlackOAuthState() {
  const state = randomBytes(32).toString("base64url");
  return { state, stateHash: createHash("sha256").update(state).digest("hex") };
}

export function hashSlackOAuthState(state: string) {
  return createHash("sha256").update(state).digest("hex");
}

export function createSlackAuthorizationUrl(clientId: string, redirectUri: string, state: string) {
  const authorization = new URL("https://slack.com/oauth/v2/authorize");
  authorization.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "chat:write",
    state,
  }).toString();
  return authorization;
}
