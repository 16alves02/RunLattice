import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, getRequestWorkspace } from "@/lib/workspace";
import { decryptSecret, encryptSecret } from "@/lib/secrets";

type RouteContext = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, context: RouteContext) {
  const access = await getRequestWorkspace(request);
  if (access.response) return access.response;
  if (!canManageWorkspace(access.context.role)) {
    return NextResponse.json({ error: "Workspace administrator permission required." }, { status: 403 });
  }

  const { id } = await context.params;
  try {
    const connection = await prisma.integrationConnection.findFirst({
      where: { id, organizationId: access.context.organizationId },
      select: { id: true, provider: true, name: true, credentialsCiphertext: true },
    });
    if (!connection) return NextResponse.json({ error: "Integration connection not found." }, { status: 404 });

    if (connection.provider === "google") {
      const googleResult = await prisma.$transaction(async (transaction) => {
        // Serialize revocation with OAuth reconnects, which use the workspace lock.
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))`;
        const identityLockKey = `google-account:${connection.name}`;
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identityLockKey}, 0))`;
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
        const current = await transaction.integrationConnection.findFirst({
          where: { id, organizationId: access.context.organizationId, provider: "google" },
          select: { id: true, credentialsCiphertext: true },
        });
        if (!current) return { ok: false as const, status: 404, error: "Integration connection not found." };
        const sharedConnections = await transaction.integrationConnection.count({ where: { provider: "google", name: connection.name, id: { not: current.id } } });
        if (sharedConnections > 0) {
          const deleted = await transaction.integrationConnection.deleteMany({ where: { id: current.id, organizationId: access.context.organizationId, provider: "google" } });
          if (deleted.count !== 1) return { ok: false as const, status: 409, error: "The shared Google connection changed while it was being removed." };
          return { ok: true as const, shared: true as const };
        }

        let refreshToken: string;
        try {
          const credentials: unknown = JSON.parse(decryptSecret(current.credentialsCiphertext, `${access.context.organizationId}:google`));
          if (!credentials || typeof credentials !== "object" || !("refreshToken" in credentials)
            || typeof credentials.refreshToken !== "string" || !credentials.refreshToken) throw new Error("Invalid Google refresh token.");
          refreshToken = credentials.refreshToken;
        } catch {
          return { ok: false as const, status: 503, error: "The Google connection could not be decrypted. It was not removed." };
        }

        let revoked: Response;
        try {
          revoked = await fetch("https://oauth2.googleapis.com/revoke", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: refreshToken }),
            redirect: "error",
            signal: AbortSignal.timeout(5_000),
          });
        } catch {
          return { ok: false as const, status: 503, error: "Google token revocation could not be confirmed. The connection remains saved; try again or revoke RunLattice access from your Google Account." };
        }
        if (!revoked.ok) return { ok: false as const, status: 503, error: "Google rejected token revocation. The connection remains saved; revoke RunLattice access from your Google Account before retrying." };

        const deleted = await transaction.integrationConnection.deleteMany({
          where: { id: current.id, organizationId: access.context.organizationId, provider: "google", credentialsCiphertext: current.credentialsCiphertext },
        });
        if (deleted.count !== 1) return { ok: false as const, status: 409, error: "The Google connection changed while it was being removed. Reconnect or retry removal." };
        return { ok: true as const };
      }, { maxWait: 10_000, timeout: 15_000 });

      if (!googleResult.ok) return NextResponse.json({ error: googleResult.error }, { status: googleResult.status });
      return NextResponse.json({ success: true, remoteAuthorizationRetained: "shared" in googleResult && googleResult.shared, remoteAuthorizationRevoked: !("shared" in googleResult && googleResult.shared) });
    }

    if (connection.provider === "slack") {
      const teamId = /\((T[A-Z0-9]{8,})\)$/.exec(connection.name)?.[1];
      if (!teamId) return NextResponse.json({ error: "The Slack workspace identity is invalid. The connection was not removed." }, { status: 503 });
      const slackResult = await prisma.$transaction(async (transaction) => {
        // Match OAuth reconnect lock order: workspace, provider identity, then connection.
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${access.context.organizationId}, 0))`;
        const identityLockKey = `slack-team:${teamId}`;
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identityLockKey}, 0))`;
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
        const current = await transaction.integrationConnection.findFirst({
          where: { id, organizationId: access.context.organizationId, provider: "slack" },
          select: { id: true, credentialsCiphertext: true },
        });
        if (!current) return { ok: false as const, status: 404, error: "Integration connection not found." };
        const sharedConnections = await transaction.integrationConnection.count({ where: { provider: "slack", name: { endsWith: `(${teamId})` }, id: { not: current.id } } });
        if (sharedConnections > 0) {
          const deleted = await transaction.integrationConnection.deleteMany({ where: { id: current.id, organizationId: access.context.organizationId, provider: "slack" } });
          if (deleted.count !== 1) return { ok: false as const, status: 409, error: "The shared Slack connection changed while it was being removed." };
          return { ok: true as const, shared: true as const };
        }

        let credentials: unknown;
        try {
          credentials = JSON.parse(decryptSecret(current.credentialsCiphertext, `${access.context.organizationId}:slack`));
        } catch {
          return { ok: false as const, status: 503, error: "The Slack connection could not be decrypted. It was not removed." };
        }
        if (!credentials || typeof credentials !== "object"
          || !("accessToken" in credentials) || typeof credentials.accessToken !== "string" || !credentials.accessToken) {
          return { ok: false as const, status: 503, error: "The stored Slack credentials are invalid. The connection was not removed." };
        }
        const accessToken = credentials.accessToken;

        async function revokeSlackToken(token: string) {
          const response = await fetch("https://slack.com/api/auth.revoke", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) return false;
          const result: unknown = await response.json();
          if (result && typeof result === "object" && "ok" in result && result.ok === true
            && "revoked" in result && result.revoked === true) return true;
          return Boolean(result && typeof result === "object" && "error" in result && result.error === "invalid_auth");
        }

        if ("refreshToken" in credentials && typeof credentials.refreshToken === "string" && credentials.refreshToken) {
          let refreshRevoked = false;
          try { refreshRevoked = await revokeSlackToken(credentials.refreshToken); } catch { refreshRevoked = false; }
          if (!refreshRevoked) {
            return { ok: false as const, status: 503, error: "Slack refresh-token revocation could not be confirmed. The connection remains saved." };
          }
          const remainingCredentials = Object.fromEntries(
            Object.entries(credentials).filter(([key]) => key !== "refreshToken"),
          );
          await transaction.integrationConnection.updateMany({
            where: { id: current.id, organizationId: access.context.organizationId, provider: "slack" },
            data: { credentialsCiphertext: encryptSecret(JSON.stringify(remainingCredentials), `${access.context.organizationId}:slack`) },
          });
        }

        const accessTokenExpired = "expiresAt" in credentials && typeof credentials.expiresAt === "string"
          && Number.isFinite(Date.parse(credentials.expiresAt)) && Date.parse(credentials.expiresAt) <= Date.now();
        if (!accessTokenExpired) {
          let accessRevoked = false;
          try { accessRevoked = await revokeSlackToken(accessToken); } catch { accessRevoked = false; }
          if (!accessRevoked) {
            return { ok: false as const, status: 503, error: "Slack access-token revocation could not be confirmed. The connection remains saved." };
          }
        }

        await transaction.integrationConnection.deleteMany({
          where: { id: current.id, organizationId: access.context.organizationId, provider: "slack" },
        });
        return { ok: true as const };
      }, { maxWait: 10_000, timeout: 30_000 });

      if (!slackResult.ok) return NextResponse.json({ error: slackResult.error }, { status: slackResult.status });
      return NextResponse.json({ success: true, remoteAuthorizationRetained: "shared" in slackResult && slackResult.shared, remoteAuthorizationRevoked: !("shared" in slackResult && slackResult.shared) });
    }

    if (connection.provider === "discord") {
      let credentials: unknown;
      try {
        credentials = JSON.parse(decryptSecret(connection.credentialsCiphertext, `${access.context.organizationId}:discord`));
      } catch {
        return NextResponse.json({ error: "The Discord connection could not be decrypted. It was not removed." }, { status: 503 });
      }
      if (!credentials || typeof credentials !== "object" || !("webhookUrl" in credentials)
        || typeof credentials.webhookUrl !== "string") {
        return NextResponse.json({ error: "The stored Discord webhook URL is invalid. The connection was not removed." }, { status: 503 });
      }
      let webhookUrl: URL;
      try { webhookUrl = new URL(credentials.webhookUrl); }
      catch { return NextResponse.json({ error: "The stored Discord webhook URL is invalid. The connection was not removed." }, { status: 503 }); }
      if (webhookUrl.protocol !== "https:" || !["discord.com", "discordapp.com"].includes(webhookUrl.hostname)
        || !webhookUrl.pathname.startsWith("/api/webhooks/") || webhookUrl.username || webhookUrl.password
        || webhookUrl.search || webhookUrl.hash) {
        return NextResponse.json({ error: "The Discord webhook URL failed the provider safety check. The connection was not removed." }, { status: 503 });
      }
      let revoked: Response;
      try {
        revoked = await fetch(webhookUrl, { method: "DELETE", redirect: "error", signal: AbortSignal.timeout(10_000) });
      } catch {
        return NextResponse.json({ error: "Discord webhook revocation could not be confirmed. The connection remains saved." }, { status: 503 });
      }
      if (!revoked.ok && revoked.status !== 404) {
        return NextResponse.json({ error: "Discord rejected webhook revocation. The connection remains saved." }, { status: 503 });
      }
      const removed = await prisma.integrationConnection.deleteMany({
        where: { id, organizationId: access.context.organizationId, provider: "discord", credentialsCiphertext: connection.credentialsCiphertext },
      });
      if (removed.count !== 1) return NextResponse.json({ error: "The Discord connection changed while it was being removed." }, { status: 409 });
      return NextResponse.json({ success: true, remoteAuthorizationRevoked: true });
    }

    const result = await prisma.integrationConnection.deleteMany({
      where: { id, organizationId: access.context.organizationId },
    });
    if (result.count === 0) return NextResponse.json({ error: "Integration connection not found." }, { status: 404 });
    return NextResponse.json({ success: true, remoteAuthorizationRevoked: false });
  } catch (error) {
    console.error("Unable to remove integration connection:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "The integration connection could not be removed." }, { status: 503 });
  }
}
