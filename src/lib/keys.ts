import { sha256Hex } from "./crypto";

/**
 * API keys look like `sk-og-<32 base64url chars>`. Only the SHA-256 hash is
 * persisted, so a leaked database dump does not leak working credentials.
 */
export const KEY_PREFIX = "sk-og-";

const KEY_BODY_LENGTH = 43; // 32 random bytes, base64url, no padding

export function looksLikeApiKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX) && value.length === KEY_PREFIX.length + KEY_BODY_LENGTH;
}

export async function hashApiKey(rawKey: string): Promise<string> {
  return sha256Hex(rawKey);
}

/** A non-secret fragment shown in the console so users can tell keys apart. */
export function keyHint(rawKey: string): string {
  return `${KEY_PREFIX}${rawKey.slice(KEY_PREFIX.length, KEY_PREFIX.length + 4)}…${rawKey.slice(-4)}`;
}

export function extractBearer(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
  if (!match) return null;
  return (match[1] as string).trim();
}
