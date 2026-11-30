import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, SessionUser, UpstreamRow } from "../types";
import { ApiError, readJson, requireString } from "../lib/http";
import { encryptSecret, hashPassword, randomId } from "../lib/crypto";
import { resolveEncryptionSecret } from "../lib/settings";
import {
  isValidAlias,
  listUpstreams,
  parseModels,
  upstreamById,
  upstreamCredential,
} from "../gateway/upstream";
import { buildUpstreamUrl } from "../gateway/proxy";
import { recordUsage, recentUsage, usageSummary } from "../lib/usage";
import { requireAdminMiddleware, requireUserMiddleware } from "./auth";
import { createUser, normalizeEmail } from "../lib/auth";
import { isEmail } from "../lib/http";

export const api = new Hono<AppEnv>();

api.use("*", requireUserMiddleware);

function sessionUser(c: Context<AppEnv>): SessionUser {
  const user = c.get("user");
  if (!user) throw new ApiError(401, "Sign in to continue", "authentication_error", "not_signed_in");
  return user;
}

// ---------------------------------------------------------------- upstreams

interface UpstreamPayload {
  name?: unknown;
  alias?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  models?: unknown;
  isDefault?: unknown;
  streamUsage?: unknown;
  enabled?: unknown;
  kind?: unknown;
}

function serializeUpstream(row: UpstreamRow) {
  return {
    id: row.id,
    name: row.name,
    alias: row.alias,
    baseUrl: row.base_url,
    models: parseModels(row.models),
    isDefault: row.is_default === 1,
    streamUsage: row.stream_usage === 1,
    enabled: row.enabled === 1,
    kind: row.kind,
    hasCredential: (row.api_key_enc ?? "") !== "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeBaseUrl(value: unknown): string {
  const raw = requireString(value, "baseUrl", { max: 500 });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiError(400, "`baseUrl` must be an absolute http(s) URL", "invalid_request_error", "invalid_url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ApiError(400, "`baseUrl` must use http or https", "invalid_request_error", "invalid_url");
  }
  return raw.replace(/\/+$/u, "");
}

function normalizeAlias(value: unknown): string {
  const alias = requireString(value, "alias", { max: 32 }).toLowerCase();
  if (!isValidAlias(alias)) {
    throw new ApiError(
      400,
      "`alias` must be 1-32 characters of a-z, 0-9, `_` or `-` and must not shadow a route name",
      "invalid_request_error",
      "invalid_alias",
    );
  }
  return alias;
}

async function encryptWithEnv(c: Context<AppEnv>, apiKey: string): Promise<string> {
  return encryptSecret(apiKey, await resolveEncryptionSecret(c.env.DB, c.env.SECRET));
}

async function assertAliasFree(c: Context<AppEnv>, userId: string, alias: string, exceptId?: string): Promise<void> {
  const duplicate = await c.env.DB.prepare(
    "SELECT id FROM upstreams WHERE user_id = ? AND alias = ? AND id != ?",
  )
    .bind(userId, alias, exceptId ?? "")
    .first<{ id: string }>();
  if (duplicate) {
    throw new ApiError(409, `Alias "${alias}" is already in use`, "conflict_error", "alias_taken");
  }
}

api.get("/upstreams", async (c) => {
  const user = sessionUser(c);
  const rows = await listUpstreams(c.env.DB, user.id);
  return c.json({ upstreams: rows.map(serializeUpstream) });
});

api.post("/upstreams", async (c) => {
  const user = sessionUser(c);
  const body = await readJson<UpstreamPayload>(c);
  const name = requireString(body.name, "name", { max: 64 });
  const alias = normalizeAlias(body.alias);
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  await assertAliasFree(c, user.id, alias);

  const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const models = typeof body.models === "string" ? body.models.trim() || null : null;
  const isDefault = body.isDefault === true;
  const kind = body.kind === "workbuddy" ? "workbuddy" : "openai";
  const now = new Date().toISOString();
  const id = randomId();

  if (isDefault) {
    await c.env.DB.prepare("UPDATE upstreams SET is_default = 0 WHERE user_id = ?").bind(user.id).run();
  }
  await c.env.DB.prepare(
    `INSERT INTO upstreams
       (id, user_id, name, alias, base_url, api_key_enc, models, is_default, stream_usage, enabled, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      name,
      alias,
      baseUrl,
      rawKey === "" ? null : await encryptWithEnv(c, rawKey),
      models,
      isDefault ? 1 : 0,
      body.streamUsage === false ? 0 : 1,
      body.enabled === false ? 0 : 1,
      kind,
      now,
      now,
    )
    .run();

  const created = await upstreamById(c.env.DB, user.id, id);
  return c.json({ upstream: created ? serializeUpstream(created) : null }, 201);
});

api.patch("/upstreams/:id", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const existing = await upstreamById(c.env.DB, user.id, id);
  if (!existing) throw new ApiError(404, "Upstream not found", "invalid_request_error", "upstream_not_found");

  const body = await readJson<UpstreamPayload>(c);
  const sets: string[] = [];
  const values: unknown[] = [];

  if (body.name !== undefined) {
    sets.push("name = ?");
    values.push(requireString(body.name, "name", { max: 64 }));
  }
  if (body.alias !== undefined) {
    const alias = normalizeAlias(body.alias);
    await assertAliasFree(c, user.id, alias, id);
    sets.push("alias = ?");
    values.push(alias);
  }
  if (body.baseUrl !== undefined) {
    sets.push("base_url = ?");
    values.push(normalizeBaseUrl(body.baseUrl));
  }
  if (body.apiKey !== undefined) {
    const raw = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    sets.push("api_key_enc = ?");
    values.push(raw === "" ? null : await encryptWithEnv(c, raw));
  }
  if (body.models !== undefined) {
    sets.push("models = ?");
    values.push(typeof body.models === "string" ? body.models.trim() || null : null);
  }
  if (body.streamUsage !== undefined) {
    sets.push("stream_usage = ?");
    values.push(body.streamUsage === false ? 0 : 1);
  }
  if (body.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(body.enabled === false ? 0 : 1);
  }
  if (body.kind !== undefined) {
    if (body.kind !== "openai" && body.kind !== "workbuddy") {
      throw new ApiError(400, "`kind` must be `openai` or `workbuddy`", "invalid_request_error", "invalid_kind");
    }
    sets.push("kind = ?");
    values.push(body.kind);
  }
  if (body.isDefault === true) {
    await c.env.DB.prepare("UPDATE upstreams SET is_default = 0 WHERE user_id = ?").bind(user.id).run();
    sets.push("is_default = 1");
  } else if (body.isDefault === false) {
    sets.push("is_default = 0");
  }

  if (sets.length > 0) {
    sets.push("updated_at = ?");
    values.push(new Date().toISOString(), id, user.id);
    await c.env.DB.prepare(`UPDATE upstreams SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`)
      .bind(...values)
      .run();
  }

  const updated = await upstreamById(c.env.DB, user.id, id);
  return c.json({ upstream: updated ? serializeUpstream(updated) : null });
});

api.delete("/upstreams/:id", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const existing = await upstreamById(c.env.DB, user.id, id);
  if (!existing) throw new ApiError(404, "Upstream not found", "invalid_request_error", "upstream_not_found");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM upstreams WHERE id = ? AND user_id = ?").bind(id, user.id),
    c.env.DB.prepare("UPDATE api_keys SET upstream_id = NULL WHERE user_id = ? AND upstream_id = ?").bind(user.id, id),
  ]);
  return c.json({ ok: true });
});

/** Probes an upstream with a one-token chat completion to validate credentials. */
api.post("/upstreams/:id/test", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const upstream = await upstreamById(c.env.DB, user.id, id);
  if (!upstream) throw new ApiError(404, "Upstream not found", "invalid_request_error", "upstream_not_found");

  const model = parseModels(upstream.models)[0];
  if (!model) {
    throw new ApiError(
      400,
      "Add at least one model to this upstream before testing it",
      "invalid_request_error",
      "no_models",
    );
  }

  const credential = await upstreamCredential(c.env.DB, upstream, c.env.SECRET);
  const headers = new Headers({ "content-type": "application/json" });
  if (credential) headers.set("authorization", `Bearer ${credential}`);

  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(buildUpstreamUrl(upstream.base_url, "chat/completions"), {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
    });
  } catch (error) {
    return c.json({
      ok: false,
      status: 0,
      durationMs: Date.now() - started,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const text = await response.text();
  await recordUsage(c.env.DB, {
    userId: user.id,
    apiKeyId: null,
    upstreamId: upstream.id,
    model,
    status: response.status,
    durationMs: Date.now() - started,
    promptTokens: 0,
    completionTokens: 0,
    stream: false,
    error: response.ok ? null : text.slice(0, 300),
  });
  return c.json({
    ok: response.ok,
    status: response.status,
    durationMs: Date.now() - started,
    message: response.ok ? "Upstream reachable" : text.slice(0, 400),
  });
});

// ------------------------------------------------------------------ account

api.get("/account", async (c) => {
  const user = sessionUser(c);
  const [summary, upstreams, activeKeys] = await Promise.all([
    usageSummary(c.env.DB, user.id, 30),
    listUpstreams(c.env.DB, user.id),
    c.env.DB.prepare("SELECT COUNT(*) AS total FROM api_keys WHERE user_id = ? AND revoked_at IS NULL")
      .bind(user.id)
      .first<{ total: number }>(),
  ]);
  return c.json({
    user,
    usage: summary,
    upstreamCount: upstreams.length,
    activeKeys: Number(activeKeys?.total ?? 0),
    endpoint: new URL("/v1", c.req.url).toString(),
  });
});

api.get("/usage/recent", async (c) => {
  const user = sessionUser(c);
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 20) || 20));
  return c.json({ entries: await recentUsage(c.env.DB, user.id, limit) });
});

api.get("/usage/daily", async (c) => {
  const user = sessionUser(c);
  const days = Math.min(90, Math.max(1, Number(c.req.query("days") ?? 14) || 14));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const result = await c.env.DB.prepare(
    `SELECT substr(created_at, 1, 10) AS day,
            COUNT(*) AS requests,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens
       FROM usage_logs WHERE user_id = ? AND created_at >= ?
      GROUP BY day ORDER BY day ASC`,
  )
    .bind(user.id, since)
    .all<{ day: string; requests: number; prompt_tokens: number; completion_tokens: number }>();
  return c.json({ days: result.results ?? [] });
});

// -------------------------------------------------------------------- admin

export const admin = new Hono<AppEnv>();

admin.use("*", requireAdminMiddleware);

/** Creates an account without touching the caller's session cookie. */
admin.post("/users", async (c) => {
  const body = await readJson<{ email?: unknown; password?: unknown; role?: unknown }>(c);
  const email = requireString(body.email, "email", { max: 254 });
  if (!isEmail(email)) {
    throw new ApiError(400, "Enter a valid email address", "invalid_request_error", "invalid_email");
  }
  const password = requireString(body.password, "password", { min: 8, max: 200 });
  const role = body.role === "admin" ? "admin" : "user";
  const created = await createUser(c.env.DB, { email: normalizeEmail(email), password, role });
  return c.json({ user: created }, 201);
});

admin.get("/users", async (c) => {
  const result = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.role, u.status, u.created_at,
            (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id AND k.revoked_at IS NULL) AS active_keys
       FROM users u ORDER BY u.created_at ASC`,
  ).all<{
    id: string;
    email: string;
    role: string;
    status: string;
    created_at: string;
    active_keys: number;
  }>();
  return c.json({ users: result.results ?? [] });
});

admin.patch("/users/:id", async (c) => {
  const me = sessionUser(c);
  const id = c.req.param("id");
  const body = await readJson<{ role?: unknown; status?: unknown; password?: unknown }>(c);

  if (body.role !== undefined && body.role !== "admin" && body.role !== "user") {
    throw new ApiError(400, "`role` must be `admin` or `user`", "invalid_request_error", "invalid_role");
  }
  if (body.status !== undefined && body.status !== "active" && body.status !== "disabled") {
    throw new ApiError(400, "`status` must be `active` or `disabled`", "invalid_request_error", "invalid_status");
  }
  if (id === me.id && body.status === "disabled") {
    throw new ApiError(400, "You cannot disable your own account", "invalid_request_error", "self_disable");
  }
  if (id === me.id && body.role === "user") {
    throw new ApiError(400, "You cannot demote yourself", "invalid_request_error", "self_demote");
  }

  const target = await c.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(id).first<{ id: string }>();
  if (!target) throw new ApiError(404, "User not found", "invalid_request_error", "user_not_found");

  if (body.role !== undefined) {
    await c.env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(body.role, id).run();
  }
  if (body.status !== undefined) {
    await c.env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(body.status, id).run();
    if (body.status === "disabled") {
      await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
    }
  }
  if (body.password !== undefined) {
    const password = requireString(body.password, "password", { min: 8, max: 200 });
    await c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
      .bind(await hashPassword(password), id)
      .run();
    await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  }

  return c.json({ ok: true });
});
