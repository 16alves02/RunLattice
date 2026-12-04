CREATE TYPE "AccountDeletionStatus" AS ENUM ('REQUESTED', 'PROCESSING', 'BLOCKED', 'COMPLETED');

-- No foreign key to User: the completion tombstone survives deletion of the account.
-- userId is nulled in the same transaction that deletes User.
CREATE TABLE "AccountDeletion" (
  "id" TEXT NOT NULL,
  "userId" TEXT,
  "status" "AccountDeletionStatus" NOT NULL DEFAULT 'REQUESTED',
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3),
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "lastError" TEXT,
  CONSTRAINT "AccountDeletion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AccountDeletion_userId_key" ON "AccountDeletion"("userId");
CREATE UNIQUE INDEX "AccountDeletion_leaseToken_key" ON "AccountDeletion"("leaseToken");
CREATE INDEX "AccountDeletion_status_nextAttemptAt_idx"
  ON "AccountDeletion"("status", "nextAttemptAt");

-- Account deletion contains internal lifecycle state and is only accessed by the server.
ALTER TABLE "AccountDeletion" ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "AccountDeletion" FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE "AccountDeletion" FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE "AccountDeletion" FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE POLICY deny_supabase_data_api_roles
      ON "AccountDeletion"
      FOR ALL TO anon, authenticated
      USING (false)
      WITH CHECK (false);
  END IF;
END
$$;
