CREATE TYPE "OrganizationLifecycleStatus" AS ENUM ('ACTIVE', 'DELETING');
CREATE TYPE "WorkspaceDeletionStatus" AS ENUM ('REQUESTED', 'PROCESSING', 'BLOCKED', 'COMPLETED');

ALTER TABLE "Organization"
  ADD COLUMN "status" "OrganizationLifecycleStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "deletionRequestedAt" TIMESTAMP(3);

CREATE INDEX "Organization_status_createdAt_idx"
  ON "Organization"("status", "createdAt");

-- No foreign key to Organization: this tombstone must survive organization cascades.
CREATE TABLE "WorkspaceDeletion" (
  "organizationId" TEXT NOT NULL,
  "requestedByUserId" TEXT,
  "status" "WorkspaceDeletionStatus" NOT NULL DEFAULT 'REQUESTED',
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3),
  "stripeCustomerId" TEXT,
  "stripeSubscriptionId" TEXT,
  "stripeCheckoutSessionId" TEXT,
  "stripeReconciledAt" TIMESTAMP(3),
  "providerRevocationInventory" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3),
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "lastError" TEXT,
  CONSTRAINT "WorkspaceDeletion_pkey" PRIMARY KEY ("organizationId")
);

CREATE UNIQUE INDEX "WorkspaceDeletion_stripeCustomerId_key"
  ON "WorkspaceDeletion"("stripeCustomerId");
CREATE UNIQUE INDEX "WorkspaceDeletion_stripeSubscriptionId_key"
  ON "WorkspaceDeletion"("stripeSubscriptionId");
CREATE UNIQUE INDEX "WorkspaceDeletion_stripeCheckoutSessionId_key" ON "WorkspaceDeletion"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "WorkspaceDeletion_leaseToken_key"
  ON "WorkspaceDeletion"("leaseToken");
CREATE INDEX "WorkspaceDeletion_status_nextAttemptAt_idx"
  ON "WorkspaceDeletion"("status", "nextAttemptAt");
