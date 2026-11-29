/**
 * WebCrypto helpers shared by auth, API keys and stored upstream credentials.
 *
 * Only primitives available in the Workers runtime are used, so the same code
 * runs in `wrangler dev`, production and the vitest worker pool.
 */

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

export function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomToken(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

export function randomId(): string {
  return crypto.randomUUID();
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toHex(new Uint8Array(digest));
}

/** Cloudflare Workers caps PBKDF2 at 100k iterations for WebCrypto. */
const PBKDF2_ITERATIONS = 100_000;
const PASSWORD_PREFIX = "pbkdf2-sha256";

async function importPasswordKey(password: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await importPasswordKey(password);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return [PASSWORD_PREFIX, PBKDF2_ITERATIONS, base64UrlEncode(salt), base64UrlEncode(new Uint8Array(bits))].join(
    "$",
  );
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== PASSWORD_PREFIX) return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations <= 0) return false;
  const salt = base64UrlDecode(parts[2] as string);
  const expected = base64UrlDecode(parts[3] as string);
  const key = await importPasswordKey(password);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    expected.length * 8,
  );
  return timingSafeEqual(new Uint8Array(bits), expected);
}

const SECRET_PREFIX = "v1";

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${secret}:ominigate:aes-gcm`));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Encrypts a stored upstream credential. Format: `v1.<iv>.<ciphertext>`. */
export async function encryptSecret(plaintext: string, secret: string): Promise<string> {
  const iv = randomBytes(12);
  const key = await deriveAesKey(secret);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext),
  );
  return [SECRET_PREFIX, base64UrlEncode(iv), base64UrlEncode(new Uint8Array(ciphertext))].join(".");
}

export async function decryptSecret(payload: string, secret: string): Promise<string> {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts[0] !== SECRET_PREFIX) {
    throw new Error("Unsupported secret format");
  }
  const key = await deriveAesKey(secret);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64UrlDecode(parts[1] as string) },
    key,
    base64UrlDecode(parts[2] as string),
  );
  return new TextDecoder().decode(plaintext);
}
