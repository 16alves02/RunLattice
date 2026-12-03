-- Keep the physical PostgreSQL schema aligned with prisma/schema.prisma.
CREATE TYPE "WorkflowRunContinuationStatus" AS ENUM (
  'PENDING',
  'DISPATCHED',
  'CLAIMED',
  'COMPLETED',
  'FAILED'
);

ALTER TABLE "WorkflowRunContinuation"
  ADD COLUMN "status" "WorkflowRunContinuationStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "claimToken" TEXT,
  ADD COLUMN "claimedAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "WorkflowRunContinuation_claimToken_key"
  ON "WorkflowRunContinuation"("claimToken");
CREATE INDEX "WorkflowRunContinuation_status_createdAt_idx"
  ON "WorkflowRunContinuation"("status", "createdAt");
