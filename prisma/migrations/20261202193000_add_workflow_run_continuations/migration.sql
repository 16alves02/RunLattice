CREATE TABLE "WorkflowRunContinuation" (
  "id" TEXT NOT NULL,
  "runId" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "dedupeKey" TEXT NOT NULL,
  "dispatchedAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WorkflowRunContinuation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WorkflowRunContinuation_dedupeKey_key"
  ON "WorkflowRunContinuation"("dedupeKey");
CREATE INDEX "WorkflowRunContinuation_dispatchedAt_createdAt_idx"
  ON "WorkflowRunContinuation"("dispatchedAt", "createdAt");
CREATE INDEX "WorkflowRunContinuation_runId_createdAt_idx"
  ON "WorkflowRunContinuation"("runId", "createdAt");
ALTER TABLE "WorkflowRunContinuation"
  ADD CONSTRAINT "WorkflowRunContinuation_runId_fkey"
  FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
