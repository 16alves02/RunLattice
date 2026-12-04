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
  "portalSessionRequestedAt" TIMESTAMP(3),
  "schedulesRemovedAt" TIMESTAMP(3),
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

-- The tombstone contains encrypted provider credentials and Stripe identifiers.
-- It is server-only and must not become reachable through the Supabase Data API.
ALTER TABLE "WorkspaceDeletion" ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "WorkspaceDeletion" FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE "WorkspaceDeletion" FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE "WorkspaceDeletion" FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE POLICY deny_supabase_data_api_roles
      ON "WorkspaceDeletion"
      FOR ALL TO anon, authenticated
      USING (false)
      WITH CHECK (false);
  END IF;
END
$$;
