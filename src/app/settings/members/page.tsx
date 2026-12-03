import { AppShell } from "@/components/app-shell";
import { WorkspaceMembers } from "@/components/workspace-members";
import { requireServerWorkspace, canManageWorkspace } from "@/lib/workspace";
import { redirect } from "next/navigation";

export const metadata = {
  title: "Workspace members",
  description: "Invite, manage, and remove members from the active workspace.",
};

export default async function WorkspaceMembersPage() {
  const workspace = await requireServerWorkspace();
  if (!canManageWorkspace(workspace.role)) redirect("/");
  return <AppShell active="Members"><div className="page">
    <div className="page-heading"><div><h1>Workspace members</h1><p className="subtitle">Manage access, roles, and pending invitations for this workspace.</p></div></div>
    <WorkspaceMembers organizationId={workspace.organizationId} currentUserId={workspace.userId} />
  </div></AppShell>;
}
