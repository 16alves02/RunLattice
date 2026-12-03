import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const mocks = vi.hoisted(() => ({
  getRequestWorkspace: vi.fn(),
  canManageWorkspace: vi.fn(),
}));
vi.mock("@/lib/workspace", () => ({
  getRequestWorkspace: mocks.getRequestWorkspace,
  canManageWorkspace: mocks.canManageWorkspace,
}));

import { GET as startGoogleOAuth } from "@/app/api/integrations/google/connect/route";
import { GET as finishGoogleOAuth } from "@/app/api/integrations/google/callback/route";
import { GET as startSlackOAuth } from "@/app/api/integrations/slack/connect/route";
import { GET as finishSlackOAuth } from "@/app/api/integrations/slack/callback/route";
import { DELETE as removeIntegration } from "@/app/api/integrations/[id]/route";
import { encryptSecret, decryptSecret } from "@/lib/secrets";
import { prisma } from "@/lib/prisma";

const envKeys = [
  "INTEGRATION_ENCRYPTION_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI",
  "SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET", "SLACK_REDIRECT_URI", "NEXT_PUBLIC_APP_URL", "BETTER_AUTH_URL",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

async function createWorkspace(label: string) {
  const suffix = randomUUID();
  const organization = await prisma.organization.create({
    data: { id: suffix, name: label, slug: `oauth-${suffix}` },
  });
  const user = await prisma.user.create({
    data: { id: randomUUID(), name: "OAuth Integration Test", email: `oauth-${suffix}@example.test` },
  });
  await prisma.member.create({
    data: { id: randomUUID(), organizationId: organization.id, userId: user.id, role: "owner" },
  });
  return { organizationId: organization.id, userId: user.id };
}

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("Google and Slack OAuth connection security", () => {
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;
  const createdOrganizations: string[] = [];
  const createdUsers: string[] = [];

  beforeEach(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 19).toString("base64");
    process.env.GOOGLE_CLIENT_ID = "google-client-test";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret-test";
    process.env.GOOGLE_REDIRECT_URI = "https://runlattice.test/api/integrations/google/callback";
    process.env.SLACK_CLIENT_ID = "slack-client-test";
    process.env.SLACK_CLIENT_SECRET = "slack-secret-test";
    process.env.SLACK_REDIRECT_URI = "https://runlattice.test/api/integrations/slack/callback";
    process.env.NEXT_PUBLIC_APP_URL = "https://runlattice.test";
    process.env.BETTER_AUTH_URL = "https://runlattice.test";
    workspace = await createWorkspace("OAuth integration test");
    createdOrganizations.push(workspace.organizationId);
    createdUsers.push(workspace.userId);
    mocks.getRequestWorkspace.mockResolvedValue({
      context: { ...workspace, role: "owner" },
    });
    mocks.canManageWorkspace.mockReturnValue(true);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    if (createdOrganizations.length) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrganizations.splice(0) } } });
    }
    if (createdUsers.length) {
      await prisma.user.deleteMany({ where: { id: { in: createdUsers.splice(0) } } });
    }
    for (const key of envKeys) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("requires the initiating user session and revalidates the Google grant before saving", async () => {
    const started = await startGoogleOAuth(new Request("https://runlattice.test/api/integrations/google/connect", {
      headers: { cookie: "test-session" },
    }));
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    expect(state).toBeTruthy();

    mocks.getRequestWorkspace.mockResolvedValue({
      context: { userId: "different-user", organizationId: workspace.organizationId, role: "owner" },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const denied = await finishGoogleOAuth(new Request(
      `https://runlattice.test/api/integrations/google/callback?state=${state}&code=one-time-code`,
      { headers: { cookie: "different-session" } },
    ));
    expect(denied.status).toBe(303);
    expect(new URL(denied.headers.get("location")!).searchParams.get("reason")).toBe("session_expired");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.integrationConnection.count({ where: { organizationId: workspace.organizationId, provider: "google" } })).toBe(0);
  });

  it("verifies the Slack team identity after acquiring the cross-workspace identity lock", async () => {
    const started = await startSlackOAuth(new Request("https://runlattice.test/api/integrations/slack/connect", {
      headers: { cookie: "test-session" },
    }));
    expect(started.status).toBe(302);
    const authorization = new URL(started.headers.get("location")!);
    const state = authorization.searchParams.get("state");
    expect(authorization.searchParams.get("redirect_uri")).toBe(process.env.SLACK_REDIRECT_URI);

    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        ok: true, access_token: "xoxb-test-token", token_type: "bot", scope: "chat:write",
        team: { id: "T12345678", name: "Test Workspace" },
      }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, team_id: "T12345678" })));
    const finished = await finishSlackOAuth(new Request(
      `https://runlattice.test/api/integrations/slack/callback?state=${state}&code=one-time-code`,
      { headers: { cookie: "test-session" } },
    ));
    expect(finished.status).toBe(303);
    expect(new URL(finished.headers.get("location")!).searchParams.get("slack")).toBe("connected");
    const saved = await prisma.integrationConnection.findFirstOrThrow({
      where: { organizationId: workspace.organizationId, provider: "slack" },
    });
    const credentials = JSON.parse(decryptSecret(saved.credentialsCiphertext, `${workspace.organizationId}:slack`));
    expect(credentials).toMatchObject({ accessToken: "xoxb-test-token", teamId: "T12345678", scope: "chat:write" });
  });

  it("removes one Google workspace link without revoking an account still used by another workspace", async () => {
    const other = await createWorkspace("Second Google workspace");
    createdOrganizations.push(other.organizationId);
    createdUsers.push(other.userId);
    const account = "shared-google@example.test";
    const first = await prisma.integrationConnection.create({
      data: {
        organizationId: workspace.organizationId, provider: "google", name: account,
        credentialsCiphertext: encryptSecret(JSON.stringify({ refreshToken: "google-refresh-one" }), `${workspace.organizationId}:google`),
      },
    });
    await prisma.integrationConnection.create({
      data: {
        organizationId: other.organizationId, provider: "google", name: account,
        credentialsCiphertext: encryptSecret(JSON.stringify({ refreshToken: "google-refresh-two" }), `${other.organizationId}:google`),
      },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await removeIntegration(
      new Request("https://runlattice.test/api/integrations/google", { method: "DELETE" }),
      { params: Promise.resolve({ id: first.id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, remoteAuthorizationRetained: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.integrationConnection.findUnique({ where: { id: first.id } })).toBeNull();
    expect(await prisma.integrationConnection.count({ where: { organizationId: other.organizationId, provider: "google" } })).toBe(1);
  });

  it("removes one Slack workspace link without revoking an installation still used by another workspace", async () => {
    const other = await createWorkspace("Second Slack workspace");
    createdOrganizations.push(other.organizationId);
    createdUsers.push(other.userId);
    const teamName = "Shared Team (T12345678)";
    const first = await prisma.integrationConnection.create({
      data: {
        organizationId: workspace.organizationId, provider: "slack", name: teamName,
        credentialsCiphertext: encryptSecret(JSON.stringify({ accessToken: "slack-token-one", teamId: "T12345678" }), `${workspace.organizationId}:slack`),
      },
    });
    await prisma.integrationConnection.create({
      data: {
        organizationId: other.organizationId, provider: "slack", name: teamName,
        credentialsCiphertext: encryptSecret(JSON.stringify({ accessToken: "slack-token-two", teamId: "T12345678" }), `${other.organizationId}:slack`),
      },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await removeIntegration(
      new Request("https://runlattice.test/api/integrations/slack", { method: "DELETE" }),
      { params: Promise.resolve({ id: first.id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, remoteAuthorizationRetained: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.integrationConnection.findUnique({ where: { id: first.id } })).toBeNull();
    expect(await prisma.integrationConnection.count({ where: { organizationId: other.organizationId, provider: "slack" } })).toBe(1);
  });
  it("revokes the final Google account grant before deleting its local connection", async () => {
    const account = "last-google@example.test";
    const connection = await prisma.integrationConnection.create({
      data: {
        organizationId: workspace.organizationId, provider: "google", name: account,
        credentialsCiphertext: encryptSecret(JSON.stringify({ refreshToken: "google-final-refresh" }), `${workspace.organizationId}:google`),
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await removeIntegration(
      new Request("https://runlattice.test/api/integrations/google", { method: "DELETE" }),
      { params: Promise.resolve({ id: connection.id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, remoteAuthorizationRetained: false, remoteAuthorizationRevoked: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: new URLSearchParams({ token: "google-final-refresh" }),
    });
    expect(await prisma.integrationConnection.findUnique({ where: { id: connection.id } })).toBeNull();
  });

  it("revokes both Slack refresh and access tokens before deleting the final installation link", async () => {
    const connection = await prisma.integrationConnection.create({
      data: {
        organizationId: workspace.organizationId, provider: "slack", name: "Final Team (T12345678)",
        credentialsCiphertext: encryptSecret(JSON.stringify({
          accessToken: "slack-final-access",
          refreshToken: "slack-final-refresh",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          teamId: "T12345678",
        }), `${workspace.organizationId}:slack`),
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, revoked: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, revoked: true }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await removeIntegration(
      new Request("https://runlattice.test/api/integrations/slack", { method: "DELETE" }),
      { params: Promise.resolve({ id: connection.id }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, remoteAuthorizationRetained: false, remoteAuthorizationRevoked: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer slack-final-refresh" });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization: "Bearer slack-final-access" });
    expect(await prisma.integrationConnection.findUnique({ where: { id: connection.id } })).toBeNull();
  });

  it("saves a Google account only after the same verified account survives the identity lock", async () => {
    const started = await startGoogleOAuth(new Request("https://runlattice.test/api/integrations/google/connect", {
      headers: { cookie: "test-session" },
    }));
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    expect(state).toBeTruthy();
    const email = "verified-google@example.test";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        access_token: "google-access-test",
        refresh_token: "google-refresh-test",
        expires_in: 3600,
        scope: "openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/spreadsheets",
        token_type: "Bearer",
      }))
      .mockResolvedValueOnce(jsonResponse({ email, email_verified: true }))
      .mockResolvedValueOnce(jsonResponse({ email, email_verified: true })));
    const finished = await finishGoogleOAuth(new Request(
      `https://runlattice.test/api/integrations/google/callback?state=${state}&code=one-time-code`,
      { headers: { cookie: "test-session" } },
    ));
    expect(finished.status).toBe(303);
    expect(new URL(finished.headers.get("location")!).searchParams.get("google")).toBe("connected");
    const saved = await prisma.integrationConnection.findFirstOrThrow({
      where: { organizationId: workspace.organizationId, provider: "google", name: email },
    });
    const credentials = JSON.parse(decryptSecret(saved.credentialsCiphertext, `${workspace.organizationId}:google`));
    expect(credentials).toMatchObject({
      accessToken: "google-access-test",
      refreshToken: "google-refresh-test",
      email,
    });
  });

});
