"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

type DeletionCredential = {
  connectionId: string;
  provider: string;
  name: string;
  status: "PENDING" | "REVOKED" | "MANUAL_REQUIRED";
};

type DeletionStatus = {
  status: "REQUESTED" | "PROCESSING" | "BLOCKED" | "COMPLETED";
  requestedAt: string;
  completedAt: string | null;
  lastError: string | null;
  progress: {
    remainingRuns: number;
    remainingWorkflows: number;
    remainingWebhookDeliveries: number;
    remainingAIReservations: number;
  };
  credentials: DeletionCredential[];
};

export function WorkspaceDeletionPanel({
  organizationId,
  isOwner,
  canRequestDeletion,
  organizationStatus,
}: {
  organizationId: string;
  isOwner: boolean;
  canRequestDeletion: boolean;
  organizationStatus: "ACTIVE" | "DELETING" | null;
}) {
  const [deletion, setDeletion] = useState<DeletionStatus | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const router = useRouter();

  const refresh = useCallback(async () => {
    const response = await fetch(`/api/workspace/deletion?organizationId=${encodeURIComponent(organizationId)}`, {
      cache: "no-store",
    });
    if (response.status === 404) {
      setDeletion(null);
      return;
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Could not load workspace deletion status.");
    setDeletion(body as DeletionStatus);
  }, [organizationId]);

  useEffect(() => {
    if (deletion?.status === "COMPLETED") return;
    let active = true;
    const poll = async () => {
      try {
        await refresh();
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : "Could not load workspace deletion status.");
      }
    };
    void poll();
    const interval = window.setInterval(() => { void poll(); }, 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [refresh, deletion?.status]);

  async function post(path: string, payload: Record<string, string>) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "The request could not be completed.");
    return body;
  }

  async function requestDeletion() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await post("/api/workspace/deletion", { organizationId, confirmation: "DELETE" });
      router.replace("/settings/workspace?organizationId=" + encodeURIComponent(organizationId));
      setConfirmation("");
      setNotice("Deletion requested. New workspace activity is now blocked.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not request workspace deletion.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmCredential(connectionId: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await post("/api/workspace/deletion/confirm", {
        organizationId,
        connectionId,
        confirmation: "I_HAVE_REVOKED_THIS_CREDENTIAL",
      });
      setNotice("Revocation confirmation recorded. The deletion worker will continue.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not confirm credential revocation.");
    } finally {
      setBusy(false);
    }
  }

  async function retryDeletion() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await post("/api/workspace/deletion/retry", { organizationId });
      setNotice("Deletion retry queued.");
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not retry workspace deletion.");
    } finally {
      setBusy(false);
    }
  }

  const remainingItems = deletion
    ? deletion.progress.remainingRuns + deletion.progress.remainingWorkflows
      + deletion.progress.remainingWebhookDeliveries + deletion.progress.remainingAIReservations
    : 0;

  return <div className="member-list">
    <section className="panel member-panel">
      <div className="page-heading">
        <div>
          <h2>Workspace lifecycle</h2>
          <p className="subtitle">Review workspace status and access controls.</p>
        </div>
        <span className="tag">{deletion?.status ?? organizationStatus ?? "UNKNOWN"}</span>
      </div>
      {deletion ? <>
        <p className="activity-meta">Deletion requested {new Date(deletion.requestedAt).toLocaleString()}.</p>
        <div className="member-row">
          <div><strong>Remaining workspace records</strong><p className="activity-meta">Runs, workflows, webhook deliveries and AI reservations.</p></div>
          <strong>{remainingItems.toLocaleString()}</strong>
        </div>
        <div className="member-list">
          <div className="member-row"><span>Workflow runs</span><strong>{deletion.progress.remainingRuns}</strong></div>
          <div className="member-row"><span>Workflow definitions</span><strong>{deletion.progress.remainingWorkflows}</strong></div>
          <div className="member-row"><span>Webhook deliveries</span><strong>{deletion.progress.remainingWebhookDeliveries}</strong></div>
          <div className="member-row"><span>AI reservations</span><strong>{deletion.progress.remainingAIReservations}</strong></div>
        </div>
        {deletion.status === "COMPLETED" ? <p className="notice" role="status">Workspace deletion completed. The minimal billing tombstone remains for delayed Stripe events.</p> : null}
        {deletion.lastError ? <p className="auth-error" role="alert">{deletion.lastError}</p> : null}
        {deletion.credentials.length > 0 ? <div className="member-list">
          <h3>Provider credentials</h3>
          {deletion.credentials.map((credential) => <div className="member-row" key={credential.connectionId}>
            <div>
              <strong>{credential.name}</strong>
              <p className="activity-meta">{credential.provider} · {credential.status}</p>
            </div>
            {isOwner && deletion.status === "BLOCKED" && credential.status === "MANUAL_REQUIRED"
              ? <button className="btn" type="button" disabled={busy} onClick={() => void confirmCredential(credential.connectionId)}>I revoked this credential</button>
              : null}
          </div>)}
        </div> : null}
        {isOwner && deletion.status === "BLOCKED" ? <button className="btn" type="button" disabled={busy} onClick={() => void retryDeletion()}>Retry deletion</button> : null}
      </> : organizationStatus === "ACTIVE" && canRequestDeletion ? <>
        <p className="subtitle">Deleting this workspace permanently removes its workflows, run history, webhook deliveries, integrations and workspace data after provider and billing reconciliation. User-owned API keys may require manual revocation. Stripe Customer records and financial records are not erased from Stripe by this process; separate retention rules apply.</p>
        <div className="auth-form">
          <label htmlFor="workspace-delete-confirmation">Type DELETE to confirm</label>
          <input id="workspace-delete-confirmation" className="field-input" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" />
          <button className="btn btn-primary" type="button" disabled={busy || confirmation !== "DELETE"} onClick={() => void requestDeletion()}>Request permanent workspace deletion</button>
        </div>
      </> : organizationStatus === "DELETING" ? <p className="subtitle">The workspace is marked for deletion, but no progress record is available. Contact an owner or support.</p>
        : <p className="subtitle">Only a workspace owner with this workspace selected can request permanent deletion.</p>}
    </section>
    {error ? <p className="auth-error" role="alert">{error}</p> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}
  </div>;
}
