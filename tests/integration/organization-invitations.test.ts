import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test_workspace_invitations";
  process.env.EMAIL_FROM = "RunLattice Tests <tests@example.test>";
});

vi.mock("../../src/lib/email", () => ({
  sendTransactionalEmail: vi.fn().mockResolvedValue(undefined),
}));

import { sendTransactionalEmail } from "../../src/lib/email";
import { auth } from "../../src/lib/auth";
import { prisma } from "../../src/lib/prisma";

type TestIdentity = { id: string; email: string; cookie: string };

let testIpCounter = 1;
function nextTestIp() {
  const value = (parseInt(randomUUID().slice(0, 8), 16) + testIpCounter++) >>> 0;
  return `198.18.${(value >>> 8) & 255}.${value & 255}`;
}

async function createIdentity(email: string): Promise<TestIdentity> {
  const signup = await auth.handler(new Request("http://localhost:3000/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": nextTestIp() },
    body: JSON.stringify({ name: "Workspace Test", email, password: "RunLattice-Test-Password-2026!" }),
  }));
  expect(signup.status).toBe(200);
  const signupBody = await signup.json() as { user?: { id?: string } };
  const id = signupBody.user?.id;
  expect(id).toBeTruthy();
  await prisma.user.update({ where: { id: id! }, data: { emailVerified: true } });

  const signin = await auth.handler(new Request("http://localhost:3000/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": nextTestIp() },
    body: JSON.stringify({ email, password: "RunLattice-Test-Password-2026!" }),
  }));
  expect(signin.status).toBe(200);
  const cookie = (signin.headers.get("set-cookie") ?? "").match(/(?:__Secure-)?better-auth\.session_token=[^;]+/)?.[0];
  expect(cookie).toBeTruthy();
  return { id: id!, email, cookie: cookie! };
}

async function enableTeamPlan(organizationId: string) {
  const suffix = randomUUID();
  await prisma.billingSubscription.create({
    data: {
      organizationId,
      stripeSubscriptionId: `sub_test_${suffix}`,
      stripeCustomerId: `cus_test_${suffix}`,
      stripePriceId: `price_team_test_${suffix}`,
      plan: "team",
      status: "active",
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  });
}

async function post(path: string, cookie: string, body: Record<string, unknown>) {
  return auth.handler(new Request(`http://localhost:3000/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  }));
}

describe("Better Auth organization invitation lifecycle", () => {
  const userIds: string[] = [];

  afterEach(async () => {
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds.splice(0) } } });
    }
    vi.mocked(sendTransactionalEmail).mockClear();
  });

  it("delivers an invitation, requires the invited identity, and prevents reuse", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const recipient = await createIdentity(`recipient-${suffix}@example.test`);
    userIds.push(recipient.id);
    const outsider = await createIdentity(`outsider-${suffix}@example.test`);
    userIds.push(outsider.id);

    const created = await post("/organization/create", owner.cookie, {
      name: "Invitation Test Workspace",
      slug: `invitation-test-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    await enableTeamPlan(organization.id);

    const invited = await post("/organization/invite-member", owner.cookie, {
      email: recipient.email,
      role: "member",
      organizationId: organization.id,
    });
    expect(invited.status).toBe(200);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
    const email = vi.mocked(sendTransactionalEmail).mock.calls[0]?.[0];
    expect(email?.to).toBe(recipient.email);
    expect(email?.text).toContain("/accept-invitation?id=");

    const invitation = await prisma.invitation.findFirstOrThrow({
      where: { organizationId: organization.id, email: recipient.email, status: "pending" },
      orderBy: { createdAt: "desc" },
    });

    const recipientWorkspaceResponse = await post("/organization/create", recipient.cookie, {
      name: "Recipient Existing Workspace",
      slug: `recipient-existing-${suffix}`,
    });
    expect(recipientWorkspaceResponse.status).toBe(200);
    const recipientWorkspace = await recipientWorkspaceResponse.json() as { id: string };
    const selectedWorkspace = await post("/organization/set-active", recipient.cookie, {
      organizationId: recipientWorkspace.id,
    });
    expect(selectedWorkspace.status).toBe(200);

    const wrongIdentity = await post("/organization/accept-invitation", outsider.cookie, {
      invitationId: invitation.id,
    });
    expect(wrongIdentity.status).not.toBe(200);
    expect(await prisma.member.findUnique({
      where: { organizationId_userId: { organizationId: organization.id, userId: outsider.id } },
    })).toBeNull();

    const accepted = await post("/organization/accept-invitation", recipient.cookie, {
      invitationId: invitation.id,
    });
    expect(accepted.status).toBe(200);
    expect(await prisma.member.findUnique({
      where: { organizationId_userId: { organizationId: organization.id, userId: recipient.id } },
    })).not.toBeNull();
    expect(await prisma.member.findUnique({
      where: { organizationId_userId: { organizationId: recipientWorkspace.id, userId: recipient.id } },
    })).not.toBeNull();

    const reused = await post("/organization/accept-invitation", recipient.cookie, {
      invitationId: invitation.id,
    });
    expect(reused.status).not.toBe(200);
    expect(await prisma.member.count({ where: { organizationId: organization.id, userId: recipient.id } })).toBe(1);
  });

  it("rejects an expired invitation and leaves the recipient outside the workspace", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`expiry-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const recipient = await createIdentity(`expiry-recipient-${suffix}@example.test`);
    userIds.push(recipient.id);

    const created = await post("/organization/create", owner.cookie, {
      name: "Expired Invitation Workspace",
      slug: `expired-invitation-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    await enableTeamPlan(organization.id);

    const invited = await post("/organization/invite-member", owner.cookie, {
      email: recipient.email,
      role: "member",
      organizationId: organization.id,
    });
    expect(invited.status).toBe(200);
    const invitation = await prisma.invitation.findFirstOrThrow({
      where: { organizationId: organization.id, email: recipient.email },
    });
    await prisma.invitation.update({ where: { id: invitation.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });

    const accepted = await post("/organization/accept-invitation", recipient.cookie, {
      invitationId: invitation.id,
    });
    expect(accepted.status).not.toBe(200);
    expect(await prisma.member.findUnique({
      where: { organizationId_userId: { organizationId: organization.id, userId: recipient.id } },
    })).toBeNull();

    const replacement = await post("/organization/invite-member", owner.cookie, {
      email: `after-expiry-${suffix}@example.test`,
      role: "member",
      organizationId: organization.id,
    });
    expect(replacement.status).toBe(200);
  });
  it("reserves only the remaining member seats for pending invitations", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`capacity-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const created = await post("/organization/create", owner.cookie, {
      name: "Capacity Test Workspace",
      slug: `capacity-test-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    await enableTeamPlan(organization.id);

    for (let index = 0; index < 4; index += 1) {
      const invited = await post("/organization/invite-member", owner.cookie, {
        email: `seat-${index}-${suffix}@example.test`,
        role: "member",
        organizationId: organization.id,
      });
      expect(invited.status).toBe(200);
    }

    const overCapacity = await post("/organization/invite-member", owner.cookie, {
      email: `seat-overflow-${suffix}@example.test`,
      role: "member",
      organizationId: organization.id,
    });
    expect(overCapacity.status).not.toBe(200);
    expect(await prisma.invitation.count({
      where: { organizationId: organization.id, status: "pending" },
    })).toBe(4);
  });

  it("does not allow a Free workspace to reserve a second member seat", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`free-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const created = await post("/organization/create", owner.cookie, {
      name: "Free Capacity Workspace",
      slug: `free-capacity-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };

    const invited = await post("/organization/invite-member", owner.cookie, {
      email: `free-invitee-${suffix}@example.test`,
      role: "member",
      organizationId: organization.id,
    });
    expect(invited.status).not.toBe(200);
    expect(await prisma.invitation.count({
      where: { organizationId: organization.id, status: "pending" },
    })).toBe(0);
  });

  it("protects the only workspace owner from leaving, removal, or self-demotion", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`sole-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const created = await post("/organization/create", owner.cookie, {
      name: "Sole Owner Workspace",
      slug: `sole-owner-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    const membership = await prisma.member.findUniqueOrThrow({
      where: { organizationId_userId: { organizationId: organization.id, userId: owner.id } },
    });

    const leave = await post("/organization/leave", owner.cookie, { organizationId: organization.id });
    expect(leave.status).not.toBe(200);

    const removeSelf = await post("/organization/remove-member", owner.cookie, {
      organizationId: organization.id,
      memberIdOrEmail: owner.id,
    });
    expect(removeSelf.status).not.toBe(200);

    const demoteSelf = await post("/organization/update-member-role", owner.cookie, {
      organizationId: organization.id,
      memberId: membership.id,
      role: "member",
    });
    expect(demoteSelf.status).not.toBe(200);

    const unchanged = await prisma.member.findUniqueOrThrow({
      where: { organizationId_userId: { organizationId: organization.id, userId: owner.id } },
    });
    expect(unchanged.role).toBe("owner");
  });

  it("serializes concurrent membership inserts at the database plan limit", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`race-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const existing = await Promise.all([0, 1, 2].map(async (index) => {
      const identity = await createIdentity(`race-existing-${index}-${suffix}@example.test`);
      userIds.push(identity.id);
      return identity;
    }));
    const contenders = await Promise.all([0, 1].map(async (index) => {
      const identity = await createIdentity(`race-contender-${index}-${suffix}@example.test`);
      userIds.push(identity.id);
      return identity;
    }));

    const created = await post("/organization/create", owner.cookie, {
      name: "Concurrent Capacity Workspace",
      slug: `concurrent-capacity-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    await enableTeamPlan(organization.id);

    for (const identity of existing) {
      await prisma.member.create({
        data: { id: randomUUID(), organizationId: organization.id, userId: identity.id, role: "member" },
      });
    }
    expect(await prisma.member.count({ where: { organizationId: organization.id } })).toBe(4);

    const attempts = await Promise.allSettled(contenders.map((identity) => prisma.member.create({
      data: { id: randomUUID(), organizationId: organization.id, userId: identity.id, role: "member" },
    })));
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.member.count({ where: { organizationId: organization.id } })).toBe(5);
  });

  it("cancels superseded invitations and safely reuses an explicit resend", async () => {
    const suffix = randomUUID();
    const owner = await createIdentity(`resend-owner-${suffix}@example.test`);
    userIds.push(owner.id);
    const created = await post("/organization/create", owner.cookie, {
      name: "Invitation Resend Workspace",
      slug: `invitation-resend-${suffix}`,
    });
    expect(created.status).toBe(200);
    const organization = await created.json() as { id: string };
    await enableTeamPlan(organization.id);
    const inviteEmail = `resend-recipient-${suffix}@example.test`;

    const first = await post("/organization/invite-member", owner.cookie, {
      email: inviteEmail,
      role: "member",
      organizationId: organization.id,
    });
    expect(first.status).toBe(200);
    const firstInvitation = await prisma.invitation.findFirstOrThrow({
      where: { organizationId: organization.id, email: inviteEmail, status: "pending" },
    });

    const replacement = await post("/organization/invite-member", owner.cookie, {
      email: inviteEmail,
      role: "member",
      organizationId: organization.id,
    });
    expect(replacement.status).toBe(200);
    const replacementBody = await replacement.json() as { id: string };
    expect(replacementBody.id).not.toBe(firstInvitation.id);
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: firstInvitation.id } })).status).toBe("canceled");

    const resent = await post("/organization/invite-member", owner.cookie, {
      email: inviteEmail,
      role: "member",
      organizationId: organization.id,
      resend: true,
    });
    expect(resent.status).toBe(200);
    const resentBody = await resent.json() as { id: string };
    expect(resentBody.id).toBe(replacementBody.id);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(3);
  });

});
