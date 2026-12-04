import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";

describe("internal execution and deletion table RLS", () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("enables row-level security on continuation and workspace deletion records", async () => {
    const rows = await prisma.$queryRaw<Array<{ tableName: string; rowLevelSecurity: boolean }>>`
      SELECT c.relname AS "tableName", c.relrowsecurity AS "rowLevelSecurity"
      FROM pg_class c
      INNER JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname IN ('WorkflowRunContinuation', 'WorkspaceDeletion')
    `;

    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.rowLevelSecurity)).toBe(true);
  });

  it("does not grant Supabase Data API roles direct access when those roles exist", async () => {
    const rows = await prisma.$queryRaw<Array<{
      anonExists: boolean;
      authenticatedExists: boolean;
      anonCanRead: boolean | null;
      authenticatedCanRead: boolean | null;
      anonCanReadContinuation: boolean | null;
      authenticatedCanReadContinuation: boolean | null;
    }>>`
      SELECT
        EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AS "anonExists",
        EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AS "authenticatedExists",
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
          THEN has_table_privilege('anon', 'public.WorkspaceDeletion', 'SELECT') ELSE NULL END AS "anonCanRead",
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
          THEN has_table_privilege('authenticated', 'public.WorkspaceDeletion', 'SELECT') ELSE NULL END AS "authenticatedCanRead",
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
          THEN has_table_privilege('anon', 'public.WorkflowRunContinuation', 'SELECT') ELSE NULL END AS "anonCanReadContinuation",
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
          THEN has_table_privilege('authenticated', 'public.WorkflowRunContinuation', 'SELECT') ELSE NULL END AS "authenticatedCanReadContinuation"
    `;

    expect(rows).toHaveLength(1);
    if (rows[0].anonExists) expect(rows[0].anonCanRead).toBe(false);
    if (rows[0].authenticatedExists) expect(rows[0].authenticatedCanRead).toBe(false);
    if (rows[0].anonExists) expect(rows[0].anonCanReadContinuation).toBe(false);
    if (rows[0].authenticatedExists) expect(rows[0].authenticatedCanReadContinuation).toBe(false);
  });
});
