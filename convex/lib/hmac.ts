/**
 * HMAC-SHA256 request signing shared by both directions of the n8n integration.
 * Uses Web Crypto only, so it runs in the Convex runtime and in tests.
 *
 * Headers:
 *   X-LendLoop-Timestamp: unix seconds
 *   X-LendLoop-Signature: sha256=<hex HMAC of the string-to-sign>
 *
 * String-to-sign:
 *   Convex -> n8n (single webhook):     `${timestamp}.${rawBody}`
 *   n8n -> Convex (several endpoints):  `${timestamp}.${METHOD}.${pathAndQuery}.${rawBody}`
 *   Binding method, path and query string stops a signed request for one
 *   endpoint (or one page) from being replayed against another. The timestamp window limits replays in time, and
 *   idempotency keys make a replay inside the window harmless.
 */

export const SIGNATURE_HEADER = "x-lendloop-signature";
export const TIMESTAMP_HEADER = "x-lendloop-timestamp";
export const EVENT_ID_HEADER = "x-lendloop-event-id";
export const MAX_CLOCK_SKEW_SECONDS = 300;

const encoder = new TextEncoder();

async function importKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await importKey(secret);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** `pathAndQuery` is the request path plus its query string, e.g. "/n8n/overdue-loans?cursor=abc". */
export function inboundStringToSign(timestamp: string, method: string, pathAndQuery: string, body: string) {
  return `${timestamp}.${method.toUpperCase()}.${pathAndQuery}.${body}`;
}

export function outboundStringToSign(timestamp: string, body: string) {
  return `${timestamp}.${body}`;
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Verifies timestamp freshness and the signature. `crypto.subtle.verify`
 * compares in constant time, so the check does not leak how many bytes matched.
 */
export async function verifySignature(opts: {
  secret: string;
  timestamp: string | null;
  signature: string | null;
  stringToSign: (timestamp: string) => string;
  nowMs: number;
}): Promise<VerifyResult> {
  const { secret, timestamp, signature, nowMs } = opts;
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "missing or malformed timestamp" };
  const skew = Math.abs(nowMs / 1000 - Number(timestamp));
  if (skew > MAX_CLOCK_SKEW_SECONDS) return { ok: false, reason: "timestamp outside allowed window" };

  const match = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "");
  if (!match) return { ok: false, reason: "missing or malformed signature" };

  const key = await importKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    fromHex(match[1]),
    encoder.encode(opts.stringToSign(timestamp)),
  );
  return valid ? { ok: true } : { ok: false, reason: "signature mismatch" };
}
