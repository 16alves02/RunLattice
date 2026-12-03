import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import https from "node:https";
import type { LookupFunction } from "node:net";

export const MAX_HTTP_REQUEST_BYTES = 64 * 1024;
export const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024;
export const HTTP_ACTION_TIMEOUT_MS = 10_000;

export class ActionOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionOutcomeUnknownError";
  }
}

/** A timed-out or server-error write may have completed remotely despite its response. */
export function isAmbiguousSideEffectStatus(status: number): boolean {
  return status === 408 || status >= 500;
}

export type ResolvedPublicAddress = { address: string; family: 4 | 6 };

function ipv4ToNumber(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}

function inIpv4Range(address: number, base: string, prefix: number) {
  const network = ipv4ToNumber(base);
  if (network === null) return true;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) === (network & mask);
}

function ipv6ToGroups(address: string): number[] | null {
  if (address.includes(".")) return null;
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  return groups.map((part) => parseInt(part, 16));
}

function inIpv6Range(address: number[], base: string, prefix: number) {
  const network = ipv6ToGroups(base);
  if (network === null || address.length !== 8) return false;
  const fullGroups = Math.floor(prefix / 16);
  for (let index = 0; index < fullGroups; index += 1) {
    if (address[index] !== network[index]) return false;
  }
  const remainingBits = prefix % 16;
  if (remainingBits === 0) return true;
  const mask = (0xffff << (16 - remainingBits)) & 0xffff;
  return ((address[fullGroups] ?? 0) & mask) === ((network[fullGroups] ?? 0) & mask);
}

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4ToNumber(address);
    if (value === null) return false;
    const denied: Array<[string, number]> = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
      ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
      ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.31.196.0", 24],
      ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
      ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24],
      ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
    ];
    return !denied.some(([base, prefix]) => inIpv4Range(value, base, prefix));
  }
  if (family === 6) {
    const value = ipv6ToGroups(address);
    if (value === null) return false;
    // Only global-unicast 2000::/3 is accepted. Special-use and transition
    // ranges are excluded even when an OS resolver reports them as global.
    return inIpv6Range(value, "2000::", 3)
      && !inIpv6Range(value, "2001::", 23)
      && !inIpv6Range(value, "2001:db8::", 32)
      && !inIpv6Range(value, "2002::", 16)
      && !inIpv6Range(value, "3fff::", 20);
  }
  return false;
}

function normalizedHostname(url: URL) {
  return url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;
}

export function validateOutboundHttpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("HTTP actions require a valid HTTPS URL.");
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password
    || (url.port && url.port !== "443") || url.hash) {
    throw new Error("Only HTTPS destinations on the standard port are allowed.");
  }
  const hostname = normalizedHostname(url);
  if (hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Local and internal network destinations are blocked.");
  }
  if (isIP(hostname) && !isPublicIpAddress(hostname)) {
    throw new Error("Private, reserved and non-public IP destinations are blocked.");
  }
  return url;
}

export function isWithinAllowedHttpsBase(baseUrl: string, requestUrl: string): boolean {
  try {
    const base = new URL(baseUrl);
    const requested = new URL(requestUrl);
    if (base.protocol !== "https:" || requested.protocol !== "https:"
      || base.origin !== requested.origin || base.username || base.password
      || requested.username || requested.password) return false;
    // Encoded path separators and dot segments can be interpreted differently
    // by upstream servers and must not bypass the configured API path boundary.
    const unsafePathEncoding = /%(?:2e|2f|5c|25)/i;
    if (unsafePathEncoding.test(base.pathname) || unsafePathEncoding.test(requested.pathname)
      || base.pathname.includes("\\\\") || requested.pathname.includes("\\\\")) return false;
    const allowedPath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
    const basePathWithoutSlash = allowedPath.slice(0, -1) || "/";
    return requested.pathname === basePathWithoutSlash || requested.pathname.startsWith(allowedPath);
  } catch {
    return false;
  }
}

export async function resolvePublicHttpsTarget(
  url: URL,
  resolver: typeof lookup = lookup,
  timeoutMs = HTTP_ACTION_TIMEOUT_MS,
): Promise<ResolvedPublicAddress> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("DNS resolution requires a positive timeout.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await Promise.race([
      resolver(normalizedHostname(url), { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("HTTPS destination DNS resolution timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (records.length === 0 || records.some((record) => !isPublicIpAddress(record.address))) {
    throw new Error("The destination resolves to a private, reserved or non-public IP address.");
  }
  const selected = records[0];
  if (!selected || (selected.family !== 4 && selected.family !== 6)) {
    throw new Error("The destination did not resolve to a supported IP address.");
  }
  return { address: selected.address, family: selected.family };
}

export interface SafeHttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
}

export interface SafeHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const allowedHeaders = new Set(["accept", "content-type", "authorization", "x-api-key"]);

function validateHeaders(headers: Record<string, string> = {}) {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (!allowedHeaders.has(normalized) || /[\u0000-\u001f\u007f]/.test(value) || value.length > 4_096) {
      throw new Error(`HTTP header "${name}" is not allowed or is invalid.`);
    }
    result[normalized] = value;
  }
  return result;
}

/**
 * Performs a single HTTPS request. DNS answers are checked in full and the
 * selected public IP is pinned into the TLS request's lookup callback.
 * Redirects are never followed. Response and request bodies are bounded.
 */
export async function requestPublicHttps(input: SafeHttpRequest): Promise<SafeHttpResponse> {
  const url = validateOutboundHttpsUrl(input.url);
  const body = input.body ?? "";
  if (Buffer.byteLength(body, "utf8") > MAX_HTTP_REQUEST_BYTES) {
    throw new Error("HTTP action request body exceeds the 64 KB limit.");
  }
  const headers = validateHeaders(input.headers);
  if (body && !headers["content-type"]) headers["content-type"] = "application/json";

  const deadline = Date.now() + HTTP_ACTION_TIMEOUT_MS;
  const target = await resolvePublicHttpsTarget(url, lookup, Math.max(1, deadline - Date.now()));
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error("HTTP action timed out before the connection was established.");
  const hostname = normalizedHostname(url);
  const pinnedLookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) {
      callback(null, [{ address: target.address, family: target.family }]);
    } else {
      callback(null, target.address, target.family);
    }
  }) as unknown as LookupFunction;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = https.request(url, {
      method: input.method,
      headers: { ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body, "utf8")) } : {}) },
      lookup: pinnedLookup,
      ...(isIP(hostname) ? {} : { servername: hostname }),
      timeout: remainingMs,
      signal: AbortSignal.timeout(remainingMs),
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        finishReject(input.method === "GET"
          ? new Error("HTTP action redirects are blocked for security.")
          : new ActionOutcomeUnknownError("The external API redirected a write request; the operation may already have completed."));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.byteLength;
        if (bytes > MAX_HTTP_RESPONSE_BYTES) {
          response.destroy(new Error("HTTP action response exceeds the 1 MB limit."));
          return;
        }
        chunks.push(buffer);
      });
      response.on("error", () => finishReject(new ActionOutcomeUnknownError("The HTTP response was interrupted; the external action outcome may be unknown.")));
      response.on("end", () => {
        if (settled) return;
        settled = true;
        const responseHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === "string") responseHeaders[name] = value;
          else if (Array.isArray(value)) responseHeaders[name] = value.join(", ");
        }
        resolve({ status, headers: responseHeaders, body: Buffer.concat(chunks).toString("utf8") });
      });
    });

    request.on("error", () => finishReject(new ActionOutcomeUnknownError("The HTTPS request was interrupted; the external action outcome may be unknown.")));
    request.setTimeout(remainingMs, () => request.destroy(new Error("HTTP action timed out after 10 seconds.")));
    if (body) request.write(body);
    request.end();
  });
}
