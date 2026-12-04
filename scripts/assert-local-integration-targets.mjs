import process from "node:process";

try {
  process.loadEnvFile(".env");
} catch (error) {
  if (error && typeof error === "object" && "code" in error && error.code !== "ENOENT") throw error;
}

function readLocalUrl(name, protocols) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for integration tests.`);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL.`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!protocols.includes(parsed.protocol) || !["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error(`${name} must point to a local test service (localhost, 127.0.0.1 or ::1). Remote databases and Redis instances are blocked because integration tests create and delete records.`);
  }
  return parsed;
}

const database = readLocalUrl("DATABASE_URL", ["postgres:", "postgresql:"]);
const direct = readLocalUrl("DIRECT_URL", ["postgres:", "postgresql:"]);
readLocalUrl("REDIS_URL", ["redis:", "rediss:"]);

const databasePort = database.port || "5432";
const directPort = direct.port || "5432";
if (database.pathname !== direct.pathname || databasePort !== directPort
  || (database.searchParams.get("schema") ?? "public") !== (direct.searchParams.get("schema") ?? "public")) {
  throw new Error("DATABASE_URL and DIRECT_URL must target the same local PostgreSQL database, port and schema for integration tests.");
}

const key = process.env.INTEGRATION_ENCRYPTION_KEY;
if (!key || Buffer.from(key, "base64").length !== 32) {
  throw new Error("INTEGRATION_ENCRYPTION_KEY must be configured as a base64-encoded 32-byte test key.");
}

console.info(`Integration-test target accepted: local PostgreSQL database ${database.pathname.slice(1)} and local Redis.`);
