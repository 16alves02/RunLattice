import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { BrandLogo } from "@/components/brand-logo";
import { SignOutButton } from "@/components/sign-out-button";
import { WorkspaceDeletionPanel } from "@/components/workspace-deletion-panel";
import { WorkspaceSwitcher } from "@/components/workspace-switcher";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const metadata = {
  title: "Workspace settings",
  description: "Review workspace lifecycle and deletion status.",
};

export default async function WorkspaceSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ organizationId?: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");
  if (!session.user.twoFactorEnabled) redirect("/two-factor");
  const params = await searchParams;
  const organizationId = params.organizationId || session.session.activeOrganizationId;
  if (!organizationId) redirect("/");

  const [organization, membership, deletion] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true, name: true, status: true } }),
    prisma.member.findFirst({ where: { organizationId, userId: session.user.id }, select: { role: true } }),
    prisma.workspaceDeletion.findUnique({ where: { organizationId }, select: { requestedByUserId: true } }),
  ]);
  const isOwner = Boolean(membership?.role.split(",").some((role) => role.trim() === "owner"));
  const canView = isOwner || deletion?.requestedByUserId === session.user.id;
  if (!canView) redirect("/");

  const panel = <WorkspaceDeletionPanel
    organizationId={organizationId}
    isOwner={isOwner}
    canRequestDeletion={isOwner && organizationId === session.session.activeOrganizationId}
    organizationStatus={organization?.status ?? null}
  />;

  if (membership && organizationId === session.session.activeOrganizationId) {
    return <AppShell active="Workspace settings">
      <div className="page">
        <div className="page-heading">
          <div>
            <h1>Workspace settings</h1>
            <p className="subtitle">{organization?.name ?? "Workspace"} · Lifecycle and permanent deletion</p>
          </div>
        </div>
        {panel}
      </div>
    </AppShell>;
  }

  return <main className="main">
    <header className="topbar">
      <BrandLogo variant="sidebar" />
      <div className="top-actions">
        <WorkspaceSwitcher />
        <SignOutButton />
      </div>
    </header>
    <div className="page">
      <div className="page-heading">
        <div>
          <h1>Workspace deletion status</h1>
          <p className="subtitle">This workspace is no longer active. You can review the deletion progress below.</p>
        </div>
      </div>
      {panel}
    </div>
  </main>;
}
