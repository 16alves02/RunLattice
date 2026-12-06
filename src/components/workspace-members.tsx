"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

type MemberRow = {
  id: string;
  userId: string;
  role: string;
  createdAt: string | Date;
  user?: { name?: string; email?: string };
};

type InvitationRow = {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string | Date;
};

type WorkspaceMemberData = {
  members: MemberRow[];
  invitations: InvitationRow[];
};

export function WorkspaceMembers({ organizationId, currentUserId }: { organizationId: string; currentUserId: string }) {
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invitations, setInvitations] = useState<InvitationRow[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState<number | null>(null);

  const loadWorkspaceData = useCallback(async (): Promise<WorkspaceMemberData> => {
    const [memberResult, invitationResult] = await Promise.all([
      authClient.organization.listMembers({ query: { organizationId, limit: 100 } }),
      authClient.organization.listInvitations({ query: { organizationId } }),
    ]);
    if (memberResult.error) throw new Error(memberResult.error.message || "Could not load workspace members.");
    if (invitationResult.error) throw new Error(invitationResult.error.message || "Could not load pending invitations.");
    return {
      members: (memberResult.data?.members ?? []) as MemberRow[],
      invitations: (invitationResult.data ?? []) as InvitationRow[],
    };
  }, [organizationId]);

  const refresh = useCallback(async () => {
    const data = await loadWorkspaceData();
    setMembers(data.members);
    setInvitations(data.invitations);
  }, [loadWorkspaceData]);

  useEffect(() => {
    let active = true;
    void loadWorkspaceData().then((data) => {
      if (!active) return;
      setMembers(data.members);
      setInvitations(data.invitations);
    }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "Could not load workspace members.");
    });
    return () => { active = false; };
  }, [loadWorkspaceData]);

  useEffect(() => {
    const updateClock = () => setNow(Date.now());
    const initialTimer = window.setTimeout(updateClock, 0);
    const interval = window.setInterval(updateClock, 60_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, []);

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await authClient.organization.inviteMember({ email: email.trim(), role, organizationId });
      if (result.error) throw new Error(result.error.message || "Could not send the invitation.");
      setEmail("");
      setNotice("Invitation sent. The recipient must verify the invited email address before accepting.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the invitation.");
    } finally {
      setBusy(false);
    }
  }

  async function cancelInvitation(invitationId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await authClient.organization.cancelInvitation({ invitationId });
      if (result.error) throw new Error(result.error.message || "Could not cancel the invitation.");
      setNotice("Invitation cancelled.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cancel the invitation.");
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(memberId: string, nextRole: "member" | "admin") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await authClient.organization.updateMemberRole({ memberId, role: nextRole, organizationId });
      if (result.error) throw new Error(result.error.message || "Could not update the member role.");
      setNotice("Member role updated.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the member role.");
    } finally {
      setBusy(false);
    }
  }

  async function removeMember(memberId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await authClient.organization.removeMember({ memberIdOrEmail: memberId, organizationId });
      if (result.error) throw new Error(result.error.message || "Could not remove the member.");
      setNotice("Member removed from this workspace.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove the member.");
    } finally {
      setBusy(false);
    }
  }

  const pendingInvitations = invitations.filter((invitation) => invitation.status === "pending"
    && (now === null || new Date(invitation.expiresAt).getTime() > now));
  const owners = members.filter((member) => member.role.split(",").map((item) => item.trim()).includes("owner"));

  return <div className="member-list">
    <section className="panel member-panel">
      <div className="page-heading"><div><h2>Invite a member</h2><p className="subtitle">Invite by email. Access is granted only after the recipient verifies the same email address.</p></div></div>
      <form className="auth-form" onSubmit={(event) => void invite(event)}>
        <label>Email address<input className="field-input" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        <label>Workspace role<select className="field-input" value={role} onChange={(event) => setRole(event.target.value as "member" | "admin")}><option value="member">Member</option><option value="admin">Admin</option></select></label>
        <button className="btn btn-primary" type="submit" disabled={busy || !email.trim()}>Send invitation</button>
      </form>
    </section>

    <section className="panel member-panel">
      <div className="page-heading"><div><h2>Members</h2><p className="subtitle">{members.length} active member{members.length === 1 ? "" : "s"} · {owners.length} owner{owners.length === 1 ? "" : "s"}</p></div></div>
      <div className="member-list">
        {members.map((member) => {
          const memberRoles = member.role.split(",").map((item) => item.trim());
          const isOwner = memberRoles.includes("owner");
          const isSelf = member.userId === currentUserId;
          const primaryRole = isOwner ? "owner" : memberRoles.includes("admin") ? "admin" : "member";
          return <div className="member-row" key={member.id}>
            <div><strong>{member.user?.name || "Workspace member"}</strong><p className="activity-meta">{member.user?.email || member.userId}{isSelf ? " · You" : ""}</p></div>
            <div className="inline-actions">
              <span className="tag">{primaryRole}</span>
              {!isSelf && !isOwner ? <select aria-label={`Role for ${member.user?.email || member.userId}`} className="field-input" value={primaryRole} disabled={busy} onChange={(event) => void changeRole(member.id, event.target.value as "member" | "admin")}><option value="member">Member</option><option value="admin">Admin</option></select> : null}
              {!isSelf ? <button className="btn" type="button" disabled={busy} onClick={() => void removeMember(member.id)}>Remove</button> : null}
            </div>
          </div>;
        })}
        {members.length === 0 ? <p className="subtitle">No members found.</p> : null}
      </div>
    </section>

    <section className="panel member-panel">
      <div className="page-heading"><div><h2>Pending invitations</h2><p className="subtitle">Invitations expire after seven days. Re-inviting cancels the previous pending link.</p></div></div>
      <div className="member-list">
        {pendingInvitations.map((invitation) => <div className="member-row" key={invitation.id}>
          <div><strong>{invitation.email}</strong><p className="activity-meta">{invitation.role} · Expires {new Date(invitation.expiresAt).toLocaleString()}</p></div>
          <button className="btn" type="button" disabled={busy} onClick={() => void cancelInvitation(invitation.id)}>Cancel</button>
        </div>)}
        {pendingInvitations.length === 0 ? <p className="subtitle">No pending invitations.</p> : null}
      </div>
    </section>
    {error ? <p className="auth-error" role="alert">{error}</p> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
  </div>;
}
