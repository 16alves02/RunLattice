import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, GitBranch, Plus, Workflow } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { prisma } from "@/lib/prisma";
import { canManageWorkspace, requireServerWorkspace } from "@/lib/workspace";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Workflows",
  description: "Review and manage workflow definitions in your RunLattice workspace.",
};

export default async function WorkflowsPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor: rawCursor } = await searchParams;
  const cursor = rawCursor && /^[a-zA-Z0-9_-]{1,64}$/.test(rawCursor) ? rawCursor : null;
  const workspace = await requireServerWorkspace();
  const canManage = canManageWorkspace(workspace.role);

  let workflows: Array<{
    id: string;
    name: string;
    description: string;
    status: string;
    triggerType: string;
    runs: number;
  }> = [];
  let serviceUnavailable = false;
  let nextCursor: string | null = null;

  try {
    const records = await prisma.workflow.findMany({
      where: { organizationId: workspace.organizationId },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 51,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        name: true,
        description: true,
        status: true,
        triggerType: true,
        updatedAt: true,
        _count: { select: { runs: true } },
      },
    });
    const pageRecords = records.slice(0, 50);
    nextCursor = records.length > 50 ? pageRecords[pageRecords.length - 1]?.id ?? null : null;
    workflows = pageRecords.map(({ _count, ...workflow }) => ({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      status: workflow.status,
      triggerType: workflow.triggerType,
      runs: _count.runs,
    }));
  } catch (error) {
    console.error("Unable to load workflows page:", error instanceof Error ? error.message : "Unknown error");
    serviceUnavailable = true;
  }

  return <AppShell active="Workflows"><div className="page">
    <div className="page-heading"><div><h1>Workflows</h1><p className="subtitle">Review the automations in your workspace and open one in the builder.</p></div>{canManage && <Link href="/workflows/new" className="btn btn-primary"><Plus size={14}/> New workflow</Link>}</div>
    {serviceUnavailable && <div className="toast" role="alert">The workflow database is unavailable. Check your database configuration and try again.</div>}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">All workflows</div><div className="panel-subtitle">Saved workflow definitions</div></div><span className="tag">{workflows.length} workflows on this page</span></div>
      <div style={{ overflowX: "auto" }}><table className="workflow-table"><thead><tr><th>Name</th><th>Status</th><th>Trigger</th><th>Runs</th><th>Open</th></tr></thead><tbody>
        {workflows.map((workflow) => <tr key={workflow.id}><td><div className="workflow-name"><span className="workflow-icon"><GitBranch size={16}/></span><span>{workflow.name}<span style={{ display: "block", color: "var(--muted)", fontWeight: 500, fontSize: 10, marginTop: 4 }}>{workflow.description}</span></span></div></td><td><span className={`status status-${workflow.status.toLowerCase()}`}>{workflow.status.toLowerCase()}</span></td><td>{workflow.triggerType.toLowerCase()}</td><td>{workflow.runs.toLocaleString("en-GB")}</td><td>{canManage ? <Link href={`/workflows/new?workflow=${encodeURIComponent(workflow.id)}`} className="btn" style={{ padding: 7 }}>Edit <ArrowRight size={12}/></Link> : <span className="tag">Read only</span>}</td></tr>)}
        {workflows.length === 0 && <tr><td colSpan={5}><div className="empty-state">{serviceUnavailable ? "Workflows could not be loaded." : "No workflows yet. Create your first workflow to get started."}</div></td></tr>}
      </tbody></table></div>
      <div style={{ display: "flex", justifyContent: "space-between", padding: 14 }}>
        {cursor ? <Link className="btn btn-quiet" href="/workflows">First page</Link> : <span/>}
        {nextCursor ? <Link className="btn btn-quiet" href={`/workflows?cursor=${encodeURIComponent(nextCursor)}`}>Next page <ArrowRight size={13}/></Link> : <span/>}
      </div>
    </section>
    <div className="panel" style={{ marginTop: 16, padding: 20, display: "flex", alignItems: "center", gap: 14 }}><span className="quick-icon"><Workflow size={18}/></span><div style={{ flex: 1 }}><div style={{ fontSize: 12, fontWeight: 800 }}>Ready to build something new?</div><div style={{ color: "var(--muted)", fontSize: 11, marginTop: 5 }}>Start with a trigger, add conditions and define your actions.</div></div><Link className="btn btn-primary" href="/workflows/new">Open builder <ArrowRight size={13}/></Link></div>
  </div></AppShell>;
}
