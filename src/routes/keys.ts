import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, ApiKeyRow, SessionUser } from "../types";
import { ApiError, readJson, requireString } from "../lib/http";
import { KEY_PREFIX, hashApiKey, keyHint } from "../lib/keys";
import { randomId, randomToken } from "../lib/crypto";
import { requireUserMiddleware } from "./auth";
import { upstreamById } from "../gateway/upstream";

export const keys = new Hono<AppEnv>();

keys.use("*", requireUserMiddleware);

function userOf(c: Context<AppEnv>): SessionUser {
  const user = c.get("user");
  if (!user) throw new ApiError(401, "Sign in to continue", "authentication_error", "not_signed_in");
  return user;
}

function serializeKey(row: ApiKeyRow) {
  return {
    id: row.id,
    name: row.name,
    hint: row.key_hint,
    upstreamId: row.upstream_id,
    dailyLimit: row.daily_limit,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revoked: row.revoked_at !== null,
    revokedAt: row.revoked_at,
  };
}

keys.get("/", async (c) => {
  const user = userOf(c);
  const result = await c.env.DB.prepare(
    "SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC",
  )
    .bind(user.id)
    .all<ApiKeyRow>();
  return c.json({ keys: (result.results ?? []).map(serializeKey) });
});

/**
 * Mints a key. The plaintext is returned exactly once — only its SHA-256 hash
 * is stored — so it can never be recovered from the console afterwards.
 */
keys.post("/", async (c) => {
  const user = userOf(c);
  const body = await readJson<{ name?: unknown; upstreamId?: unknown; dailyLimit?: unknown }>(c);
  const name = requireString(body.name, "name", { max: 64 });

  let upstreamId: string | null = null;
  if (typeof body.upstreamId === "string" && body.upstreamId !== "") {
    const upstream = await upstreamById(c.env.DB, user.id, body.upstreamId);
    if (!upstream) throw new ApiError(404, "Upstream not found", "invalid_request_error", "upstream_not_found");
    upstreamId = upstream.id;
  }

  let dailyLimit: number | null = null;
  if (body.dailyLimit !== undefined && body.dailyLimit !== null && body.dailyLimit !== "") {
    const parsed = Number(body.dailyLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000_000) {
      throw new ApiError(400, "`dailyLimit` must be a positive integer", "invalid_request_error", "invalid_limit");
    }
    dailyLimit = parsed;
  }

  const rawKey = KEY_PREFIX + randomToken(32);
  const row: ApiKeyRow = {
    id: randomId(),
    user_id: user.id,
    name,
    key_hash: await hashApiKey(rawKey),
    key_hint: keyHint(rawKey),
    upstream_id: upstreamId,
    daily_limit: dailyLimit,
    created_at: new Date().toISOString(),
    last_used_at: null,
    revoked_at: null,
  };

  await c.env.DB.prepare(
    `INSERT INTO api_keys (id, user_id, name, key_hash, key_hint, upstream_id, daily_limit, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.id,
      row.user_id,
      row.name,
      row.key_hash,
      row.key_hint,
      row.upstream_id,
      row.daily_limit,
      row.created_at,
    )
    .run();

  return c.json({ key: rawKey, apiKey: serializeKey(row) }, 201);
});

/** Revoking keeps the record (and its usage history) but blocks all calls. */
keys.post("/:id/revoke", async (c) => {
  const user = userOf(c);
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM api_keys WHERE id = ? AND user_id = ?")
    .bind(id, user.id)
    .first<ApiKeyRow>();
  if (!existing) throw new ApiError(404, "API key not found", "invalid_request_error", "key_not_found");
  if (!existing.revoked_at) {
    await c.env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), id)
      .run();
  }
  return c.json({ ok: true });
});

/** Hard-deletes a revoked key; active keys must be revoked first. */
keys.delete("/:id", async (c) => {
  const user = userOf(c);
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM api_keys WHERE id = ? AND user_id = ?")
    .bind(id, user.id)
    .first<ApiKeyRow>();
  if (!existing) throw new ApiError(404, "API key not found", "invalid_request_error", "key_not_found");
  if (!existing.revoked_at) {
    throw new ApiError(
      409,
      "Revoke this key before deleting it",
      "conflict_error",
      "key_must_be_revoked_first",
    );
  }
  await c.env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

/** Lifetime counters for one key. */
keys.get("/:id/usage", async (c) => {
  const user = userOf(c);
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT id FROM api_keys WHERE id = ? AND user_id = ?")
    .bind(id, user.id)
    .first<{ id: string }>();
  if (!existing) throw new ApiError(404, "API key not found", "invalid_request_error", "key_not_found");
  const row = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(requests), 0) AS requests,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens
       FROM usage_counters WHERE api_key_id = ?`,
  )
    .bind(id)
    .first<{ requests: number; prompt_tokens: number; completion_tokens: number }>();
  return c.json({
    key: {
      requests: Number(row?.requests ?? 0),
      promptTokens: Number(row?.prompt_tokens ?? 0),
      completionTokens: Number(row?.completion_tokens ?? 0),
    },
  });
});
