ALTER TABLE "WorkflowRun"
ADD COLUMN "currentNodeId" TEXT,
ADD COLUMN "executionContext" JSONB;
