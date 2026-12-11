import { timingSafeEqual } from "node:crypto";

const BEARER_PATTERN = /^Bearer +(\S+)$/iu;
const encoder = new TextEncoder();

/** Returns the token from an `Authorization: Bearer <token>` header, or null for any other shape. */
export function readBearerToken(authorization: string | null | undefined): string | null {
  return authorization == null ? null : (BEARER_PATTERN.exec(authorization)?.[1] ?? null);
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/**
 * Checks a presented bearer token against the configured TASKER_API_KEY.
 * Both sides are hashed first so the comparison is constant-time regardless of
 * length. An unset or empty configured key never matches (fail closed).
 */
export async function isValidApiKey(
  presented: string | null,
  expected: string | undefined
): Promise<boolean> {
  if (presented == null || expected == null || expected.length === 0) {
    return false;
  }
  return timingSafeEqual(await sha256(presented), await sha256(expected));
}

/** True when the request carries `Authorization: Bearer <expected key>`. */
export function hasValidApiKey(
  request: Pick<Request, "headers">,
  expected: string | undefined
): Promise<boolean> {
  return isValidApiKey(readBearerToken(request.headers.get("authorization")), expected);
}

/** Generic, detail-free 401 for failed key authentication. */
export function unauthorized(): Response {
  return new Response(null, {
    status: 401,
    headers: { "cache-control": "no-store", "www-authenticate": "Bearer" }
  });
}
