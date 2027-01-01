import type { D1Database } from "@cloudflare/workers-types";
import type { ApiKeyRow } from "../types";
import { randomToken, sha256Hex } from "./crypto";
import { ApiError } from "./http";

export interface CreatedApiKey {
  row: ApiKeyRow;
  plaintext: string;
}

export async function hashApiKey(rawKey: string): Promise<string> {
  return sha256Hex(rawKey);
}

export async function createApiKey(
  db: D1Database,
  input: { name: string; upstreamAlias?: string | null },
): Promise<CreatedApiKey> {
  const name = input.name.trim();
  if (!name) throw new ApiError(400, "API key name is required");
  const id = crypto.randomUUID();
  const plaintext = `sk-og-${randomToken(24)}`;
  const keyHash = await hashApiKey(plaintext);
  const keyHint = `${plaintext.slice(0, 10)}...${plaintext.slice(-4)}`;
  const upstreamAlias = input.upstreamAlias?.trim() || null;
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO api_keys (id, name, key_hash, key_hint, upstream_alias, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, name, keyHash, keyHint, upstreamAlias, createdAt)
    .run();

  return {
    plaintext,
    row: {
      id,
      name,
      key_hash: keyHash,
      key_hint: keyHint,
      upstream_alias: upstreamAlias,
      created_at: createdAt,
      last_used_at: null,
      revoked_at: null,
    },
  };
}

export async function authenticateApiKey(db: D1Database, rawKey: string | null): Promise<ApiKeyRow> {
  if (!rawKey) {
    throw new ApiError(
      401,
      "Missing API key. Send `Authorization: Bearer sk-og-...` or `x-api-key`.",
      "authentication_error",
      "missing_api_key",
    );
  }
  const row = await db
    .prepare("SELECT * FROM api_keys WHERE key_hash = ?")
    .bind(await hashApiKey(rawKey))
    .first<ApiKeyRow>();

  if (!row) {
    throw new ApiError(401, "Invalid API key", "authentication_error", "invalid_api_key");
  }
  if (row.revoked_at) {
    throw new ApiError(401, "API key has been revoked", "authentication_error", "api_key_revoked");
  }
  return row;
}

export async function markKeyUsed(db: D1Database, keyId: string): Promise<void> {
  await db
    .prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), keyId)
    .run();
}

export async function listApiKeys(db: D1Database): Promise<ApiKeyRow[]> {
  const result = await db
    .prepare("SELECT * FROM api_keys ORDER BY created_at DESC")
    .all<ApiKeyRow>();
  return result.results ?? [];
}

export async function revokeApiKey(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(new Date().toISOString(), id)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function deleteApiKey(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}
