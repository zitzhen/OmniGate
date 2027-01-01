/**
 * Trae "tc" storage credential decryption (WebCrypto) and credential import parser.
 * Adapted from dsh-trae-api (MIT).
 *
 * Ciphertext layout: [6B Header][32B RandomBytes][N AES-128-CBC Ciphertext]
 * Plaintext layout:  [64B SHA-512 Hash][N UTF-8 JSON]
 * Key derivation:    SHA-512(RandomBytes) || XOR(Salt1, Salt2) -> SHA-512 -> Key(16B) + IV(16B)
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// 4 hardcoded 64-byte salt arrays from Trae CN frontend JS (via dsh-trae-api, MIT).
const SALT_A = Uint8Array.from([
  82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251,
  124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203,
  84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78,
  8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37,
]);

const SALT_B = Uint8Array.from([
  31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95,
  96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239,
  160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97,
  23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125,
]);

const SALT_C = Uint8Array.from([
  191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176,
  135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156,
  51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6,
  18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209,
]);

const SALT_D = Uint8Array.from([
  246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145,
  50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106,
  175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154,
  86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170,
]);

const HEADER_AES = Uint8Array.from([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]);
const HEADER_AES_PRIVATE = Uint8Array.from([18, 57, 32, 32, 2, 3]);

export type TcEncType = "AES" | "AES_PRIVATE";

export interface ParsedTraeCredential {
  token: string;
  refreshToken: string;
  userId: string;
  nickname: string;
  host: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
}

function xorSalts(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i]! ^ b[i]!;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const cleaned = b64.replace(/\s+/gu, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function detectEncType(header: Uint8Array): TcEncType | "UNKNOWN" {
  if (bytesEqual(header, HEADER_AES)) return "AES";
  if (bytesEqual(header, HEADER_AES_PRIVATE)) return "AES_PRIVATE";
  return "UNKNOWN";
}

async function deriveKeyAndIv(
  randomBytes: Uint8Array,
  encType: TcEncType,
): Promise<{ key: CryptoKey; iv: Uint8Array<ArrayBuffer> }> {
  const salt = encType === "AES_PRIVATE" ? xorSalts(SALT_C, SALT_D) : xorSalts(SALT_A, SALT_B);
  const randomCopy = new Uint8Array(new ArrayBuffer(randomBytes.length));
  randomCopy.set(randomBytes);
  const hashOfRandom = new Uint8Array(await crypto.subtle.digest("SHA-512", randomCopy));

  const combined = new Uint8Array(new ArrayBuffer(hashOfRandom.length + salt.length));
  combined.set(hashOfRandom, 0);
  combined.set(salt, hashOfRandom.length);

  const finalHash = new Uint8Array(await crypto.subtle.digest("SHA-512", combined));
  const rawKey = new Uint8Array(new ArrayBuffer(16));
  rawKey.set(finalHash.subarray(0, 16));
  const iv = new Uint8Array(new ArrayBuffer(16));
  iv.set(finalHash.subarray(16, 32));

  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, [
    "encrypt",
    "decrypt",
  ]);
  return { key, iv };
}

/**
 * Decrypts a base64-encoded Trae `tc` value from `storage.json`.
 */
export async function decryptStorageValue(base64Value: string): Promise<string> {
  let buf: Uint8Array<ArrayBuffer>;
  try {
    buf = base64ToBytes(base64Value);
  } catch {
    throw new Error("Invalid base64 ciphertext");
  }
  if (buf.length <= 38) {
    throw new Error("Encrypted value is too short");
  }

  const header = buf.subarray(0, 6);
  const randomBytes = buf.subarray(6, 38);
  const encryptedData = new Uint8Array(new ArrayBuffer(buf.length - 38));
  encryptedData.set(buf.subarray(38));

  const encType = detectEncType(header);
  if (encType === "UNKNOWN") {
    throw new Error("Unknown Trae encryption header");
  }

  const { key, iv } = await deriveKeyAndIv(randomBytes, encType);
  let decryptedBuf: ArrayBuffer;
  try {
    decryptedBuf = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, encryptedData);
  } catch {
    throw new Error("AES-128-CBC decryption failed");
  }

  const decrypted = new Uint8Array(decryptedBuf);
  if (decrypted.length < 64) {
    throw new Error("Decrypted payload missing SHA-512 checksum");
  }
  const storedHash = decrypted.subarray(0, 64);
  const plaintext = new Uint8Array(new ArrayBuffer(decrypted.length - 64));
  plaintext.set(decrypted.subarray(64));

  const computedHash = new Uint8Array(await crypto.subtle.digest("SHA-512", plaintext));
  if (!bytesEqual(storedHash, computedHash)) {
    throw new Error("Hash verification failed - decryption may be incorrect");
  }

  return textDecoder.decode(plaintext);
}

/**
 * Encrypts plaintext into Trae `tc` format (used for unit test fixtures).
 * @internal
 */
export async function encryptStorageValue(
  plaintext: string,
  encType: TcEncType = "AES",
): Promise<string> {
  const header = encType === "AES_PRIVATE" ? HEADER_AES_PRIVATE : HEADER_AES;
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const { key, iv } = await deriveKeyAndIv(randomBytes, encType);

  const plainBytes = textEncoder.encode(plaintext);
  const plainCopy = new Uint8Array(new ArrayBuffer(plainBytes.length));
  plainCopy.set(plainBytes);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-512", plainCopy));

  const payload = new Uint8Array(new ArrayBuffer(hash.length + plainCopy.length));
  payload.set(hash, 0);
  payload.set(plainCopy, hash.length);

  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, payload);
  const cipher = new Uint8Array(cipherBuf);

  const out = new Uint8Array(header.length + randomBytes.length + cipher.length);
  out.set(header, 0);
  out.set(randomBytes, header.length);
  out.set(cipher, header.length + randomBytes.length);
  return bytesToBase64(out);
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value <= 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum <= 1e12 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const parsed: unknown = JSON.parse(atob(padded));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractJwtUserId(token: string): string {
  const payload = decodeJwtPayload(token);
  if (!payload) return "";
  for (const key of ["userId", "user_id", "uid", "sub"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  const data = payload["data"];
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const inner = data as Record<string, unknown>;
    for (const key of ["userId", "user_id", "uid", "id"]) {
      const val = inner[key];
      if (typeof val === "string" && val.trim() !== "") return val.trim();
      if (typeof val === "number" && Number.isFinite(val)) return String(val);
    }
  }
  return "";
}

function extractJwtExpiryMs(token: string): number {
  const payload = decodeJwtPayload(token);
  if (!payload) return 0;
  return parseTimestampMs(payload["exp"]);
}

function extractFromAuthObject(doc: Record<string, unknown>): ParsedTraeCredential {
  const token =
    typeof doc["token"] === "string"
      ? doc["token"].trim()
      : typeof doc["accessToken"] === "string"
        ? doc["accessToken"].trim()
        : "";
  if (!token) {
    throw new Error("Credential JSON is missing `token`");
  }

  const refreshToken =
    typeof doc["refreshToken"] === "string"
      ? doc["refreshToken"].trim()
      : typeof doc["refresh_token"] === "string"
        ? doc["refresh_token"].trim()
        : "";

  const userIdRaw = doc["userId"] ?? doc["user_id"] ?? doc["uid"];
  const userId =
    (typeof userIdRaw === "string" && userIdRaw.trim() !== ""
      ? userIdRaw.trim()
      : typeof userIdRaw === "number" && Number.isFinite(userIdRaw)
        ? String(userIdRaw)
        : "") || extractJwtUserId(token);

  const accountObj =
    typeof doc["account"] === "object" && doc["account"] !== null && !Array.isArray(doc["account"])
      ? (doc["account"] as Record<string, unknown>)
      : null;
  const nickname =
    typeof doc["nickname"] === "string" && doc["nickname"].trim() !== ""
      ? doc["nickname"].trim()
      : typeof accountObj?.["username"] === "string" && accountObj["username"].trim() !== ""
        ? accountObj["username"].trim()
        : typeof accountObj?.["nickname"] === "string" && accountObj["nickname"].trim() !== ""
          ? accountObj["nickname"].trim()
          : "";

  const host = typeof doc["host"] === "string" ? doc["host"].trim().replace(/\/+$/u, "") : "";
  const expiresAtMs =
    parseTimestampMs(doc["expiredAt"] ?? doc["expiresAt"] ?? doc["tokenExpireAt"]) ||
    extractJwtExpiryMs(token);
  const refreshExpiresAtMs = parseTimestampMs(
    doc["refreshExpiredAt"] ?? doc["refreshExpiresAt"] ?? doc["refreshExpireAt"],
  );

  return {
    token,
    refreshToken,
    userId,
    nickname,
    host,
    expiresAtMs,
    refreshExpiresAtMs,
  };
}

/**
 * Automatically detects and parses a pasted Trae credential:
 * 1. Full `storage.json` containing `iCubeAuthInfo://icube.cloudide`
 * 2. Decrypted JSON object (`{ token, refreshToken, userId, ... }`)
 * 3. `tc`-encrypted base64 string (with or without surrounding quotes)
 * 4. Raw JWT (`header.payload.signature`)
 */
export async function parseImportedCredential(rawInput: string): Promise<ParsedTraeCredential> {
  let trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Credential input is empty");
  }

  // Handle accidentally quoted string copied directly from storage.json
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      const unquoted: unknown = JSON.parse(trimmed);
      if (typeof unquoted === "string") trimmed = unquoted.trim();
    } catch {
      trimmed = trimmed.slice(1, -1).trim();
    }
  }

  // Case 1 & 2: JSON object (either auth JSON or full storage.json)
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON credential");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Credential JSON must be an object");
    }
    const obj = parsed as Record<string, unknown>;
    const storageEntry = obj["iCubeAuthInfo://icube.cloudide"];
    if (typeof storageEntry === "string" && storageEntry.trim() !== "") {
      return parseImportedCredential(storageEntry);
    }
    return extractFromAuthObject(obj);
  }

  // Case 3: Raw JWT (`x.y.z`)
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(trimmed)) {
    return {
      token: trimmed,
      refreshToken: "",
      userId: extractJwtUserId(trimmed),
      nickname: "",
      host: "",
      expiresAtMs: extractJwtExpiryMs(trimmed),
      refreshExpiresAtMs: 0,
    };
  }

  // Case 4: Trae `tc`-encrypted base64 value
  const decryptedJson = await decryptStorageValue(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptedJson);
  } catch {
    throw new Error("Decrypted Trae credential is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Decrypted Trae credential must be a JSON object");
  }
  return extractFromAuthObject(parsed as Record<string, unknown>);
}
