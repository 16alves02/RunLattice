"use client";

import Link from "next/link";
import { Suspense } from "react";
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { authClient } from "@/lib/auth-client";
import { BrandLogo } from "@/components/brand-logo";

type InvitationDetails = {
  id: string;
  email: string;
  status: string;
  expiresAt: string | Date;
  organizationId: string;
  organizationName: string;
};

type InvitationState = {
  id: string;
  invitation: InvitationDetails | null;
  error: string;
};

function AcceptInvitationContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const invitationId = searchParams.get("id")?.trim() ?? "";
  const { data: session, isPending: sessionPending } = authClient.useSession();
  const sessionUserId = session?.user?.id;
  const [invitationState, setInvitationState] = useState<InvitationState | null>(null);
  const [actionError, setActionError] = useState("");
  const [loading, setLoading] = useState(false);
  const [acceptedInvitationId, setAcceptedInvitationId] = useState<string | null>(null);
  const [clock, setClock] = useState<number | null>(null);

  useEffect(() => {
    if (!invitationId || sessionPending || !sessionUserId) return;
    let active = true;
    void authClient.organization.getInvitation({ query: { id: invitationId } }).then((result) => {
      if (!active) return;
      if (result.error || !result.data) {
        setInvitationState({
          id: invitationId,
          invitation: null,
          error: result.error?.message || "This invitation is invalid or no longer available.",
        });
        return;
      }
      setInvitationState({
        id: invitationId,
        invitation: result.data as InvitationDetails,
        error: "",
      });
    }).catch(() => {
      if (active) {
        setInvitationState({
          id: invitationId,
          invitation: null,
          error: "Could not verify this invitation. Please try again.",
        });
      }
    });
    return () => { active = false; };
  }, [invitationId, sessionPending, sessionUserId]);

  useEffect(() => {
    const updateClock = () => setClock(Date.now());
    const initialTimer = window.setTimeout(updateClock, 0);
    const interval = window.setInterval(updateClock, 60_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, []);

  const invitation = invitationState?.id === invitationId ? invitationState.invitation : null;
  const error = !invitationId
    ? "This invitation link is incomplete."
    : actionError || (invitationState?.id === invitationId ? invitationState.error : "");
  const accepted = acceptedInvitationId === invitationId;
  const callbackURL = `/accept-invitation?id=${encodeURIComponent(invitationId)}`;
  const signInUrl = `/sign-in?callbackURL=${encodeURIComponent(callbackURL)}`;
  const signUpUrl = `/sign-up?callbackURL=${encodeURIComponent(callbackURL)}`;
  const expired = invitation && clock !== null
    ? new Date(invitation.expiresAt).getTime() <= clock
    : false;

  async function accept() {
    if (!invitation || !session?.user) return;
    setActionError("");
    setLoading(true);
    try {
      if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        throw new Error(`Sign in with ${invitation.email} to accept this invitation.`);
      }
      if (!session.user.emailVerified) {
        throw new Error("Verify your email address before accepting this invitation.");
      }
      const result = await authClient.organization.acceptInvitation({ invitationId });
      if (result.error) throw new Error(result.error.message || "Could not accept this invitation.");
      setAcceptedInvitationId(invitationId);
      const active = await authClient.organization.setActive({ organizationId: invitation.organizationId });
      if (active.error) throw new Error(active.error.message || "Invitation accepted, but the workspace could not be selected.");
      router.replace("/");
      router.refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not accept this invitation.");
      setLoading(false);
    }
  }

  return <main className="auth-page"><section className="panel auth-card">
    <BrandLogo variant="auth" />
    <h1>Workspace invitation</h1>
    {sessionPending || (session?.user && !invitation && !error) ? <p className="subtitle" role="status">Checking your invitation…</p> : null}
    {!sessionPending && !session?.user && !error ? <p className="subtitle">Sign in with the email address that received this invitation. You can also create an account using that same address.</p> : null}
    {invitation ? <p className="subtitle">You have been invited to join <strong>{invitation.organizationName || "a RunLattice workspace"}</strong> as <strong>{invitation.email}</strong>.</p> : null}
    {expired ? <p className="auth-error" role="alert">This invitation has expired. Ask the workspace owner or an administrator to send a new one.</p> : null}
    {error ? <p className="auth-error" role="alert">{error}</p> : null}
    {error && session?.user ? <p className="auth-footer"><Link href={signInUrl}>Sign in with the invited account</Link></p> : null}
    {!sessionPending && !session?.user && !error ? <div className="auth-form">
      <Link className="btn btn-primary" href={signInUrl}>Sign in to accept</Link>
      <Link className="btn" href={signUpUrl}>Create an account</Link>
    </div> : null}
    {accepted ? <p className="subtitle" role="status">Invitation accepted. If the workspace did not open automatically, select it from the workspace switcher.</p> : null}
    {!sessionPending && invitation && !expired && session?.user && !accepted ? <div className="auth-form">
      <p className="activity-meta">Signed in as {session.user.email}</p>
      <button className="btn btn-primary" type="button" onClick={() => void accept()} disabled={loading}>{loading ? "Accepting invitation…" : "Accept invitation"}</button>
    </div> : null}
    <p className="auth-footer"><Link href="/">Return to RunLattice</Link></p>
  </section></main>;
}


export default function AcceptInvitationPage() {
  return <Suspense fallback={<main className="auth-page"><section className="panel auth-card"><BrandLogo variant="auth" /><p className="subtitle" role="status">Loading invitation…</p></section></main>}>
    <AcceptInvitationContent />
  </Suspense>;
}
