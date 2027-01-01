import type { D1Database } from "@cloudflare/workers-types";
import type { ApiKeyRow } from "../types";
import { randomToken, sha256Hex } from "./crypto";
import { ApiError } from "./http";

export interface CreatedApiKey {
  row: ApiKeyRow;
  plaintext: string;
}

export interface ApiKeyLimitsPatch {
  upstreamAlias?: string | null;
  maxConcurrency?: number | null;
  tokenLimit?: number | null;
  dailyTokenLimit?: number | null;
  creditLimit?: number | null;
  creditPerMillionTokens?: number;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function normalizeOptionalPositiveInt(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1) {
    throw new ApiError(400, "Limit must be a positive integer or null");
  }
  return Math.floor(n);
}

function normalizeOptionalNonNegFloat(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new ApiError(400, "Credit limit must be a non-negative number or null");
  }
  return Math.round(n * 1_000_000) / 1_000_000;
}

function normalizeBaseRate(val: unknown, fallback = 1.0): number {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new ApiError(400, "credit_per_million_tokens must be a non-negative number");
  }
  return Math.round(n * 1_000_000) / 1_000_000;
}

export async function hashApiKey(rawKey: string): Promise<string> {
  return sha256Hex(rawKey);
}

export async function createApiKey(
  db: D1Database,
  input: {
    name: string;
    upstreamAlias?: string | null;
    maxConcurrency?: number | null;
    tokenLimit?: number | null;
    dailyTokenLimit?: number | null;
    creditLimit?: number | null;
    creditPerMillionTokens?: number;
  },
): Promise<CreatedApiKey> {
  const name = input.name.trim();
  if (!name) throw new ApiError(400, "API key name is required");
  const id = crypto.randomUUID();
  const plaintext = `sk-og-${randomToken(24)}`;
  const keyHash = await hashApiKey(plaintext);
  const keyHint = `${plaintext.slice(0, 10)}...${plaintext.slice(-4)}`;
  const upstreamAlias = input.upstreamAlias?.trim() || null;
  const maxConcurrency = normalizeOptionalPositiveInt(input.maxConcurrency);
  const tokenLimit = normalizeOptionalPositiveInt(input.tokenLimit);
  const dailyTokenLimit = normalizeOptionalPositiveInt(input.dailyTokenLimit);
  const creditLimit = normalizeOptionalNonNegFloat(input.creditLimit);
  const creditPerMillionTokens = normalizeBaseRate(input.creditPerMillionTokens, 1.0);
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO api_keys (
        id, name, key_hash, key_hint, upstream_alias,
        max_concurrency, token_limit, daily_token_limit,
        tokens_used, daily_tokens_used, daily_reset_day,
        credit_limit, credits_used, credit_per_million_tokens, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?)`,
    )
    .bind(
      id,
      name,
      keyHash,
      keyHint,
      upstreamAlias,
      maxConcurrency,
      tokenLimit,
      dailyTokenLimit,
      todayUtc(),
      creditLimit,
      creditPerMillionTokens,
      createdAt,
    )
    .run();

  return {
    plaintext,
    row: {
      id,
      name,
      key_hash: keyHash,
      key_hint: keyHint,
      upstream_alias: upstreamAlias,
      max_concurrency: maxConcurrency,
      token_limit: tokenLimit,
      daily_token_limit: dailyTokenLimit,
      tokens_used: 0,
      daily_tokens_used: 0,
      daily_reset_day: todayUtc(),
      credit_limit: creditLimit,
      credits_used: 0,
      credit_per_million_tokens: creditPerMillionTokens,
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

export function effectiveDailyTokensUsed(key: Pick<ApiKeyRow, "daily_tokens_used" | "daily_reset_day">): number {
  return key.daily_reset_day === todayUtc() ? key.daily_tokens_used : 0;
}

/**
 * Checks total token limit, daily token limit, and credit/balance limit before dispatching a request.
 */
export function assertKeyQuota(key: ApiKeyRow): void {
  if (key.token_limit !== null && key.tokens_used >= key.token_limit) {
    throw new ApiError(
      429,
      `Total token limit (${key.token_limit}) exceeded for API key '${key.name}'`,
      "rate_limit_error",
      "token_limit_exceeded",
    );
  }
  const dailyUsed = effectiveDailyTokensUsed(key);
  if (key.daily_token_limit !== null && dailyUsed >= key.daily_token_limit) {
    throw new ApiError(
      429,
      `Daily token limit (${key.daily_token_limit}) exceeded for API key '${key.name}'`,
      "rate_limit_error",
      "daily_token_limit_exceeded",
    );
  }
  if (key.credit_limit !== null && key.credits_used >= key.credit_limit) {
    throw new ApiError(
      402,
      `Credit/balance limit (${key.credit_limit}) exhausted for API key '${key.name}'`,
      "insufficient_quota",
      "credit_limit_exceeded",
    );
  }
}

/** Parses WorkBuddy credit multiplier string (e.g. "x0.79", "2", "0") into a numeric multiplier. */
export function parseModelCreditMultiplier(raw: string | undefined, free = false): number {
  if (free) return 0;
  if (!raw) return 1;
  const cleaned = raw.trim().replace(/^x/iu, "").trim();
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

/**
 * Computes credit consumption for a completed request.
 * Cached prompt tokens are billed at 0.1x; free models cost 0.
 */
export function computeCreditCost(input: {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  modelMultiplier: number;
  basePerMillion: number;
}): number {
  if (input.modelMultiplier <= 0 || input.basePerMillion <= 0) return 0;
  const prompt = Math.max(0, input.promptTokens);
  const cached = Math.min(prompt, Math.max(0, input.cachedTokens));
  const uncached = prompt - cached;
  const completion = Math.max(0, input.completionTokens);
  const effectiveTokens = uncached + cached * 0.1 + completion;
  if (effectiveTokens <= 0) return 0;
  const raw = (effectiveTokens / 1_000_000) * input.basePerMillion * input.modelMultiplier;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export async function markKeyUsed(db: D1Database, keyId: string): Promise<void> {
  await db
    .prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), keyId)
    .run();
}

export async function recordKeyUsage(
  db: D1Database,
  keyId: string,
  delta: { tokens: number; credits: number },
): Promise<void> {
  const now = new Date().toISOString();
  const today = todayUtc();
  const tokens = Math.max(0, Math.floor(delta.tokens));
  const credits = Math.max(0, delta.credits);

  await db
    .prepare(
      `UPDATE api_keys
       SET last_used_at = ?,
           tokens_used = tokens_used + ?,
           daily_tokens_used = CASE WHEN daily_reset_day = ? THEN daily_tokens_used + ? ELSE ? END,
           daily_reset_day = ?,
           credits_used = ROUND(credits_used + ?, 6)
       WHERE id = ?`,
    )
    .bind(now, tokens, today, tokens, tokens, today, credits, keyId)
    .run();
}

export async function updateApiKeyLimits(
  db: D1Database,
  id: string,
  patch: ApiKeyLimitsPatch,
): Promise<ApiKeyRow | null> {
  const existing = await db.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!existing) return null;

  const upstreamAlias =
    patch.upstreamAlias !== undefined ? patch.upstreamAlias?.trim() || null : existing.upstream_alias;
  const maxConcurrency =
    patch.maxConcurrency !== undefined
      ? normalizeOptionalPositiveInt(patch.maxConcurrency)
      : existing.max_concurrency;
  const tokenLimit =
    patch.tokenLimit !== undefined
      ? normalizeOptionalPositiveInt(patch.tokenLimit)
      : existing.token_limit;
  const dailyTokenLimit =
    patch.dailyTokenLimit !== undefined
      ? normalizeOptionalPositiveInt(patch.dailyTokenLimit)
      : existing.daily_token_limit;
  const creditLimit =
    patch.creditLimit !== undefined
      ? normalizeOptionalNonNegFloat(patch.creditLimit)
      : existing.credit_limit;
  const creditPerMillionTokens =
    patch.creditPerMillionTokens !== undefined
      ? normalizeBaseRate(patch.creditPerMillionTokens, existing.credit_per_million_tokens)
      : existing.credit_per_million_tokens;

  await db
    .prepare(
      `UPDATE api_keys
       SET upstream_alias = ?, max_concurrency = ?, token_limit = ?,
           daily_token_limit = ?, credit_limit = ?, credit_per_million_tokens = ?
       WHERE id = ?`,
    )
    .bind(
      upstreamAlias,
      maxConcurrency,
      tokenLimit,
      dailyTokenLimit,
      creditLimit,
      creditPerMillionTokens,
      id,
    )
    .run();

  return db.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
}

export async function adjustApiKeyUsage(
  db: D1Database,
  id: string,
  action: {
    resetTokens?: boolean;
    resetDaily?: boolean;
    resetCredits?: boolean;
    addCredits?: number;
  },
): Promise<ApiKeyRow | null> {
  const existing = await db.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
  if (!existing) return null;

  const tokensUsed = action.resetTokens ? 0 : existing.tokens_used;
  const dailyTokensUsed = action.resetDaily ? 0 : effectiveDailyTokensUsed(existing);
  const creditsUsed = action.resetCredits ? 0 : existing.credits_used;
  let creditLimit = existing.credit_limit;

  if (typeof action.addCredits === "number" && Number.isFinite(action.addCredits) && action.addCredits !== 0) {
    const base = creditLimit ?? 0;
    creditLimit = Math.max(0, Math.round((base + action.addCredits) * 1_000_000) / 1_000_000);
  }

  await db
    .prepare(
      `UPDATE api_keys
       SET tokens_used = ?, daily_tokens_used = ?, daily_reset_day = ?,
           credits_used = ?, credit_limit = ?
       WHERE id = ?`,
    )
    .bind(tokensUsed, dailyTokensUsed, todayUtc(), creditsUsed, creditLimit, id)
    .run();

  return db.prepare("SELECT * FROM api_keys WHERE id = ?").bind(id).first<ApiKeyRow>();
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
