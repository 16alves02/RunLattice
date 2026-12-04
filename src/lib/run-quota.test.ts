import { describe, expect, it, vi } from "vitest";
import { admitRunUnderQuota, createQuotaBoundWorkflowRun, isWorkflowWithinActivePlanLimit } from "@/lib/run-quota";

describe("workspace execution entitlements", () => {
  it("allows only the oldest active workflows retained within the downgraded plan limit", () => {
    const entitled = ["workflow-oldest", "workflow-second", "workflow-third"];
    expect(isWorkflowWithinActivePlanLimit(entitled, "workflow-oldest")).toBe(true);
    expect(isWorkflowWithinActivePlanLimit(entitled, "workflow-third")).toBe(true);
    expect(isWorkflowWithinActivePlanLimit(entitled, "workflow-newest")).toBe(false);
  });

  it("does not allow a workflow omitted from the entitlement snapshot", () => {
    expect(isWorkflowWithinActivePlanLimit([], "workflow-any")).toBe(false);
  });
});

describe("workspace lifecycle run admission", () => {
  it("rejects new runs after workspace deletion starts", async () => {
    const create = vi.fn().mockResolvedValue({ id: "must-not-be-created" });
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      organization: { findUnique: vi.fn().mockResolvedValue({ status: "DELETING" }) },
    };
    const database = {
      $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => callback(transaction)),
    };

    const result = await createQuotaBoundWorkflowRun({
      organizationId: "workspace-deleting",
      workflowId: "workflow-1",
      create,
    }, database as never);

    expect(result).toEqual({ allowed: false, used: 0, limit: 0, reason: "workspace_deleting" });
    expect(create).not.toHaveBeenCalled();
    expect(transaction.organization.findUnique).toHaveBeenCalledOnce();
  });
});

describe("workspace monthly execution quota", () => {
  it("admits the final available execution", async () => {
    const create = vi.fn().mockResolvedValue({ id: "run-100" });
    const result = await admitRunUnderQuota(99, 100, create);

    expect(result).toEqual({ allowed: true, data: { id: "run-100" }, used: 100, limit: 100 });
    expect(create).toHaveBeenCalledOnce();
  });

  it("rejects an execution once the monthly limit is reached", async () => {
    const create = vi.fn().mockResolvedValue({ id: "must-not-be-created" });
    const result = await admitRunUnderQuota(100, 100, create);

    expect(result).toEqual({ allowed: false, used: 100, limit: 100, reason: "monthly_runs" });
    expect(create).not.toHaveBeenCalled();
  });

  it("does not increment usage when run creation fails", async () => {
    const create = vi.fn().mockRejectedValue(new Error("database unavailable"));
    await expect(admitRunUnderQuota(99, 100, create)).rejects.toThrow("database unavailable");
    expect(create).toHaveBeenCalledOnce();
  });
});
