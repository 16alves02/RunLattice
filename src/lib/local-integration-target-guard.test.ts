import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(process.cwd(), "scripts/assert-local-integration-targets.mjs");
const key = Buffer.alloc(32, 7).toString("base64");

function run(overrides: Record<string, string>) {
  return spawnSync(process.execPath, [script], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/runlattice?schema=public",
      DIRECT_URL: "postgresql://postgres:postgres@127.0.0.1:5432/runlattice?schema=public",
      REDIS_URL: "redis://localhost:6379",
      INTEGRATION_ENCRYPTION_KEY: key,
      ...overrides,
    },
  });
}

describe("local integration target guard", () => {
  it("accepts loopback PostgreSQL and Redis with a valid test encryption key", () => {
    const result = run({});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("local PostgreSQL database runlattice");
  });

  it("rejects remote database targets before integration tests can mutate data", () => {
    const result = run({
      DATABASE_URL: "postgresql://user:pass@db.example.test:5432/production?schema=public",
      DIRECT_URL: "postgresql://user:pass@db.example.test:5432/production?schema=public",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must point to a local test service");
  });

  it("rejects mismatched direct and pooled database targets", () => {
    const result = run({
      DIRECT_URL: "postgresql://postgres:postgres@localhost:5433/runlattice?schema=public",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("same local PostgreSQL database, port and schema");
  });

  it("rejects an invalid encryption key", () => {
    const result = run({ INTEGRATION_ENCRYPTION_KEY: "not-a-32-byte-key" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("base64-encoded 32-byte test key");
  });
});
