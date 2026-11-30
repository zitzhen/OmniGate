import type { D1Database } from "@cloudflare/workers-types";
import type { UpstreamRow } from "../types";
import { decryptSecret } from "../lib/crypto";
import { resolveEncryptionSecret } from "../lib/settings";
import { ApiError } from "../lib/http";

/** Aliases that would shadow a real route and are therefore rejected. */
const RESERVED_ALIASES = new Set([
  "api",
  "audio",
  "batches",
  "chat",
  "completions",
  "embeddings",
  "files",
  "health",
  "healthz",
  "images",
  "models",
  "moderations",
  "responses",
  "v1",
]);

export function isValidAlias(alias: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,31}$/u.test(alias) && !RESERVED_ALIASES.has(alias);
}

/**
 * Resolves the upstream a request should use, scoped to the key's owner.
 *
 * A default upstream wins; otherwise the oldest enabled upstream is used so a
 * single-upstream setup needs no extra configuration.
 */
export async function defaultUpstream(db: D1Database, userId: string): Promise<UpstreamRow | null> {
  return db
    .prepare(
      `SELECT * FROM upstreams
        WHERE user_id = ? AND enabled = 1
        ORDER BY is_default DESC, created_at ASC LIMIT 1`,
    )
    .bind(userId)
    .first<UpstreamRow>();
}

export async function upstreamByAlias(db: D1Database, userId: string, alias: string): Promise<UpstreamRow | null> {
  return db
    .prepare("SELECT * FROM upstreams WHERE user_id = ? AND alias = ? AND enabled = 1")
    .bind(userId, alias)
    .first<UpstreamRow>();
}

export async function upstreamById(db: D1Database, userId: string, id: string): Promise<UpstreamRow | null> {
  return db
    .prepare("SELECT * FROM upstreams WHERE user_id = ? AND id = ?")
    .bind(userId, id)
    .first<UpstreamRow>();
}

export async function listUpstreams(db: D1Database, userId: string): Promise<UpstreamRow[]> {
  const result = await db
    .prepare("SELECT * FROM upstreams WHERE user_id = ? ORDER BY is_default DESC, created_at ASC")
    .bind(userId)
    .all<UpstreamRow>();
  return result.results ?? [];
}

export async function countUpstreams(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS total FROM upstreams WHERE user_id = ? AND enabled = 1")
    .bind(userId)
    .first<{ total: number }>();
  return Number(row?.total ?? 0);
}

/** Decrypts the credential stored for an upstream, if any. */
export async function upstreamCredential(
  db: D1Database,
  upstream: UpstreamRow,
  configuredSecret: string | undefined,
): Promise<string | null> {
  if (!upstream.api_key_enc) return null;
  const secret = await resolveEncryptionSecret(db, configuredSecret);
  try {
    return await decryptSecret(upstream.api_key_enc, secret);
  } catch {
    throw new ApiError(
      500,
      `The stored credential for upstream "${upstream.alias}" cannot be decrypted. Re-save it in the console.`,
      "configuration_error",
      "upstream_credential_unreadable",
    );
  }
}

/** Comma or newline separated model list stored on an upstream. */
export function parseModels(models: string | null): string[] {
  if (!models) return [];
  return models
    .split(/[,\n]/u)
    .map((model) => model.trim())
    .filter((model) => model !== "");
}

/** The two aliases the WorkBuddy adapter reserves per region. */
export const WORKBUDDY_CN_ALIAS = "workbuddy";
export const WORKBUDDY_GLOBAL_ALIAS = "workbuddy-ai";

export function isWorkBuddyAlias(alias: string): boolean {
  return alias === WORKBUDDY_CN_ALIAS || alias === WORKBUDDY_GLOBAL_ALIAS;
}
