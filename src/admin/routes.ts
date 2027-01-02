import { Hono } from "hono";
import type { AppEnv, TraeEdition, WorkBuddyRegion } from "../types";
import { normalizeApertureTheme, renderConversationHtml } from "../aperture";
import {
  deleteAllConversations,
  deleteConversation,
  deleteConversationsBefore,
  getConversationDetail,
  getConversationStats,
  listConversations,
  parseConversationStatusFilter,
  pruneExpiredConversations,
} from "../conversations";
import { ApiError, constantTimeEquals, extractBearer, readJson } from "../lib/http";
import { keyGuardStub } from "../lib/key-guard-core";
import {
  adjustApiKeyUsage,
  createApiKey,
  deleteApiKey,
  effectiveDailyTokensUsed,
  listApiKeys,
  revokeApiKey,
  updateApiKeyLimits,
} from "../lib/keys";
import { getRuntimeSettings, updateRuntimeSettings } from "../lib/settings";
import { createUpstream, deleteUpstream, listUpstreams, updateUpstream } from "../openai/router";
import { traePoolStub } from "../trae/dispatch";
import { poolStub } from "../workbuddy/dispatch";
import { normalizeEpoch } from "../workbuddy/protocol";
import { pollLogin, startLogin } from "../workbuddy/upstream";

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use("*", async (c, next) => {
  const configured = c.env.ADMIN_KEY?.trim() ?? "";
  if (!configured) {
    throw new ApiError(503, "ADMIN_KEY secret is not configured", "configuration_error", "admin_disabled");
  }
  const presented =
    extractBearer(c.req.header("authorization")) ?? c.req.header("x-admin-key")?.trim() ?? null;
  if (!presented || !constantTimeEquals(presented, configured)) {
    throw new ApiError(401, "Invalid ADMIN_KEY", "authentication_error", "unauthorized");
  }
  await next();
});

function parseRegion(raw: string): WorkBuddyRegion {
  if (raw === "cn" || raw === "global") return raw;
  throw new ApiError(400, "Region must be 'cn' or 'global'");
}

function parseTraeEdition(raw: string): TraeEdition {
  if (raw === "cn") return raw;
  throw new ApiError(400, "Trae edition must be 'cn'");
}

adminRoutes.get("/ping", (c) => c.json({ ok: true }));

// ---------------------------------------------------------------------------
// Settings & Stats
// ---------------------------------------------------------------------------

adminRoutes.get("/settings", async (c) => {
  const settings = await getRuntimeSettings(c.env.DB, c.env);
  return c.json({ ok: true, settings });
});

adminRoutes.patch("/settings", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const settings = await updateRuntimeSettings(c.env.DB, c.env, {
    ...(typeof body["logConversations"] === "boolean"
      ? { logConversations: body["logConversations"] }
      : {}),
    ...(typeof body["logRetentionEnabled"] === "boolean"
      ? { logRetentionEnabled: body["logRetentionEnabled"] }
      : {}),
    ...(typeof body["logRetentionDays"] === "number"
      ? { logRetentionDays: body["logRetentionDays"] }
      : {}),
    ...(typeof body["compactTokenUnits"] === "boolean"
      ? { compactTokenUnits: body["compactTokenUnits"] }
      : {}),
  });
  return c.json({ ok: true, settings });
});

adminRoutes.get("/stats", async (c) => {
  const [convStats, cnAccounts, aiAccounts, traeAccounts, keys, upstreams, settings] = await Promise.all([
    getConversationStats(c.env.DB),
    poolStub(c.env, "cn").listAccounts(),
    poolStub(c.env, "global").listAccounts(),
    traePoolStub(c.env, "cn").listAccounts(),
    listApiKeys(c.env.DB),
    listUpstreams(c.env.DB),
    getRuntimeSettings(c.env.DB, c.env),
  ]);
  return c.json({
    ok: true,
    stats: convStats,
    counts: {
      cnAccounts: cnAccounts.length,
      cnActive: cnAccounts.filter((a) => !a.disabled && !a.cooling).length,
      aiAccounts: aiAccounts.length,
      aiActive: aiAccounts.filter((a) => !a.disabled && !a.cooling).length,
      traeAccounts: traeAccounts.length,
      traeActive: traeAccounts.filter((a) => !a.disabled && !a.cooling).length,
      apiKeys: keys.filter((k) => !k.revoked_at).length,
      upstreams: upstreams.filter((u) => u.enabled === 1).length,
    },
    settings,
  });
});

// ---------------------------------------------------------------------------
// API Keys
// ---------------------------------------------------------------------------

function serializeKeyRow(r: Awaited<ReturnType<typeof listApiKeys>>[number], activeConcurrency = 0) {
  return {
    id: r.id,
    name: r.name,
    key_hint: r.key_hint,
    upstream_alias: r.upstream_alias,
    max_concurrency: r.max_concurrency,
    active_concurrency: activeConcurrency,
    token_limit: r.token_limit,
    daily_token_limit: r.daily_token_limit,
    tokens_used: r.tokens_used,
    daily_tokens_used: effectiveDailyTokensUsed(r),
    credit_limit: r.credit_limit,
    credits_used: r.credits_used,
    credit_per_million_tokens: r.credit_per_million_tokens,
    created_at: r.created_at,
    last_used_at: r.last_used_at,
    revoked_at: r.revoked_at,
  };
}

adminRoutes.get("/keys", async (c) => {
  const rows = await listApiKeys(c.env.DB);
  const keys = await Promise.all(
    rows.map(async (r) => {
      let active = 0;
      if (r.max_concurrency !== null && !r.revoked_at) {
        try {
          active = (await keyGuardStub(c.env, r.id).status()).active;
        } catch {
          active = 0;
        }
      }
      return serializeKeyRow(r, active);
    }),
  );
  return c.json({ ok: true, keys });
});

adminRoutes.post("/keys", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const created = await createApiKey(c.env.DB, {
    name: typeof body["name"] === "string" ? body["name"] : "",
    upstreamAlias: typeof body["upstream_alias"] === "string" ? body["upstream_alias"] : null,
    maxConcurrency: body["max_concurrency"] as number | null | undefined,
    tokenLimit: body["token_limit"] as number | null | undefined,
    dailyTokenLimit: body["daily_token_limit"] as number | null | undefined,
    creditLimit: body["credit_limit"] as number | null | undefined,
    creditPerMillionTokens: body["credit_per_million_tokens"] as number | undefined,
  });
  return c.json(
    {
      ok: true,
      key: serializeKeyRow(created.row, 0),
      plaintext: created.plaintext,
    },
    201,
  );
});

adminRoutes.patch("/keys/:id", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const updated = await updateApiKeyLimits(c.env.DB, c.req.param("id"), {
    ...("upstream_alias" in body
      ? { upstreamAlias: typeof body["upstream_alias"] === "string" ? body["upstream_alias"] : null }
      : {}),
    ...("max_concurrency" in body
      ? { maxConcurrency: body["max_concurrency"] as number | null }
      : {}),
    ...("token_limit" in body ? { tokenLimit: body["token_limit"] as number | null } : {}),
    ...("daily_token_limit" in body
      ? { dailyTokenLimit: body["daily_token_limit"] as number | null }
      : {}),
    ...("credit_limit" in body ? { creditLimit: body["credit_limit"] as number | null } : {}),
    ...("credit_per_million_tokens" in body
      ? { creditPerMillionTokens: body["credit_per_million_tokens"] as number }
      : {}),
  });
  if (!updated) throw new ApiError(404, "API key not found");
  return c.json({ ok: true, key: serializeKeyRow(updated, 0) });
});

adminRoutes.post("/keys/:id/usage", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const updated = await adjustApiKeyUsage(c.env.DB, c.req.param("id"), {
    resetTokens: body["resetTokens"] === true,
    resetDaily: body["resetDaily"] === true,
    resetCredits: body["resetCredits"] === true,
    addCredits: typeof body["addCredits"] === "number" ? body["addCredits"] : undefined,
  });
  if (!updated) throw new ApiError(404, "API key not found");
  return c.json({ ok: true, key: serializeKeyRow(updated, 0) });
});

adminRoutes.post("/keys/:id/revoke", async (c) => {
  const ok = await revokeApiKey(c.env.DB, c.req.param("id"));
  if (!ok) throw new ApiError(404, "API key not found or already revoked");
  return c.json({ ok: true });
});

adminRoutes.delete("/keys/:id", async (c) => {
  const ok = await deleteApiKey(c.env.DB, c.req.param("id"));
  if (!ok) throw new ApiError(404, "API key not found");
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Generic OpenAI Upstreams
// ---------------------------------------------------------------------------

adminRoutes.get("/upstreams", async (c) => {
  const rows = await listUpstreams(c.env.DB);
  return c.json({
    ok: true,
    upstreams: rows.map((u) => ({
      id: u.id,
      alias: u.alias,
      base_url: u.base_url,
      has_api_key: Boolean(u.api_key_enc),
      stream_usage: u.stream_usage === 1,
      enabled: u.enabled === 1,
      is_default: u.is_default === 1,
      created_at: u.created_at,
      updated_at: u.updated_at,
    })),
  });
});

adminRoutes.post("/upstreams", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const created = await createUpstream(c.env.DB, c.env.SECRET, {
    alias: typeof body["alias"] === "string" ? body["alias"] : "",
    baseUrl: typeof body["base_url"] === "string" ? body["base_url"] : "",
    apiKey: typeof body["api_key"] === "string" ? body["api_key"] : null,
    streamUsage: body["stream_usage"] !== false,
    isDefault: body["is_default"] === true,
  });
  return c.json(
    {
      ok: true,
      upstream: {
        id: created.id,
        alias: created.alias,
        base_url: created.base_url,
        has_api_key: Boolean(created.api_key_enc),
        stream_usage: created.stream_usage === 1,
        enabled: created.enabled === 1,
        is_default: created.is_default === 1,
      },
    },
    201,
  );
});

adminRoutes.patch("/upstreams/:id", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const updated = await updateUpstream(c.env.DB, c.env.SECRET, c.req.param("id"), {
    ...(typeof body["base_url"] === "string" ? { baseUrl: body["base_url"] } : {}),
    ...(body["api_key"] === null || typeof body["api_key"] === "string"
      ? { apiKey: body["api_key"] as string | null }
      : {}),
    ...(typeof body["stream_usage"] === "boolean" ? { streamUsage: body["stream_usage"] } : {}),
    ...(typeof body["enabled"] === "boolean" ? { enabled: body["enabled"] } : {}),
    ...(typeof body["is_default"] === "boolean" ? { isDefault: body["is_default"] } : {}),
  });
  if (!updated) throw new ApiError(404, "Upstream not found");
  return c.json({ ok: true, id: updated.id });
});

adminRoutes.delete("/upstreams/:id", async (c) => {
  const ok = await deleteUpstream(c.env.DB, c.req.param("id"));
  if (!ok) throw new ApiError(404, "Upstream not found");
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// WorkBuddy Accounts & Browser Device-Flow Login
// ---------------------------------------------------------------------------

adminRoutes.get("/workbuddy/:region/accounts", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const accounts = await poolStub(c.env, region).listAccounts();
  return c.json({ ok: true, region, accounts });
});

adminRoutes.post("/workbuddy/:region/accounts", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const body = await readJson<Record<string, unknown>>(c);
  const accessToken = typeof body["accessToken"] === "string" ? body["accessToken"].trim() : "";
  if (!accessToken) throw new ApiError(400, "accessToken is required");

  const account = await poolStub(c.env, region).importAccount({
    region,
    accessToken,
    refreshToken: typeof body["refreshToken"] === "string" ? body["refreshToken"] : undefined,
    uid: typeof body["uid"] === "string" ? body["uid"] : undefined,
    enterpriseId: typeof body["enterpriseId"] === "string" ? body["enterpriseId"] : undefined,
    domain: typeof body["domain"] === "string" ? body["domain"] : undefined,
    nickname: typeof body["nickname"] === "string" ? body["nickname"] : undefined,
    expiresAtMs: body["expiresAt"] !== undefined ? normalizeEpoch(body["expiresAt"]) : undefined,
    refreshExpiresAtMs:
      body["refreshExpiresAt"] !== undefined ? normalizeEpoch(body["refreshExpiresAt"]) : undefined,
  });
  return c.json({ ok: true, account }, 201);
});

adminRoutes.patch("/workbuddy/:region/accounts/:id", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const id = decodeURIComponent(c.req.param("id"));
  const body = await readJson<Record<string, unknown>>(c);
  if (typeof body["disabled"] !== "boolean") {
    throw new ApiError(400, "Field `disabled` (boolean) is required");
  }
  const updated = await poolStub(c.env, region).setDisabled(id, body["disabled"]);
  if (!updated) throw new ApiError(404, "Account not found");
  return c.json({ ok: true, account: updated });
});

adminRoutes.delete("/workbuddy/:region/accounts/:id", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const id = decodeURIComponent(c.req.param("id"));
  const ok = await poolStub(c.env, region).removeAccount(id);
  if (!ok) throw new ApiError(404, "Account not found");
  return c.json({ ok: true });
});

adminRoutes.post("/workbuddy/:region/accounts/:id/test", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const id = decodeURIComponent(c.req.param("id"));
  const result = await poolStub(c.env, region).testAccount(id);
  return c.json({ ok: result.ok, result });
});

adminRoutes.post("/workbuddy/:region/refresh", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const stub = poolStub(c.env, region);
  const [models, credits] = await Promise.all([
    stub.getCatalog(true),
    stub.refreshCredits(undefined, true),
  ]);
  return c.json({ ok: true, modelCount: models.length, credits });
});

adminRoutes.post("/workbuddy/:region/checkin", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const results = await poolStub(c.env, region).checkinAll();
  return c.json({ ok: true, results });
});

adminRoutes.post("/workbuddy/:region/login", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const { state, authUrl } = await startLogin(region);
  const now = new Date();
  const expires = new Date(now.getTime() + 10 * 60 * 1000);
  await c.env.DB.prepare(
    "INSERT OR REPLACE INTO workbuddy_logins (state, region, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(state, region, now.toISOString(), expires.toISOString())
    .run();
  return c.json({ ok: true, state, authUrl, expiresAt: expires.toISOString() });
});

adminRoutes.get("/workbuddy/:region/login/:state", async (c) => {
  const region = parseRegion(c.req.param("region"));
  const state = c.req.param("state");
  const row = await c.env.DB.prepare(
    "SELECT * FROM workbuddy_logins WHERE state = ? AND region = ?",
  )
    .bind(state, region)
    .first<{ state: string; region: string; expires_at: string }>();

  if (!row) {
    throw new ApiError(404, "Login session not found or already completed");
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await c.env.DB.prepare("DELETE FROM workbuddy_logins WHERE state = ?").bind(state).run();
    return c.json({ ok: false, status: "expired", message: "Authorization session expired" });
  }

  const poll = await pollLogin(region, state);
  if (poll.status === "pending") {
    return c.json({ ok: true, status: "pending", message: poll.message });
  }
  if (poll.status === "error") {
    await c.env.DB.prepare("DELETE FROM workbuddy_logins WHERE state = ?").bind(state).run();
    return c.json({ ok: false, status: "error", message: poll.message });
  }

  const account = await poolStub(c.env, region).importAccount({
    region,
    accessToken: poll.credential.accessToken,
    refreshToken: poll.credential.refreshToken,
    uid: poll.credential.uid,
    enterpriseId: poll.credential.enterpriseId,
    domain: poll.credential.domain,
    nickname: poll.credential.nickname,
    expiresAtMs: poll.credential.expiresAtMs,
    refreshExpiresAtMs: poll.credential.refreshExpiresAtMs,
  });
  await c.env.DB.prepare("DELETE FROM workbuddy_logins WHERE state = ?").bind(state).run();
  return c.json({ ok: true, status: "ok", account });
});

// ---------------------------------------------------------------------------
// Trae CN Accounts
// ---------------------------------------------------------------------------

adminRoutes.get("/trae/:edition/accounts", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const accounts = await traePoolStub(c.env, edition).listAccounts();
  return c.json({ ok: true, edition, accounts });
});

adminRoutes.post("/trae/:edition/accounts", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const body = await readJson<Record<string, unknown>>(c);
  const credential = typeof body["credential"] === "string" ? body["credential"].trim() : "";
  if (!credential) {
    throw new ApiError(400, "Field `credential` is required");
  }

  try {
    const account = await traePoolStub(c.env, edition).importAccount({
      edition,
      credential,
      nickname: typeof body["nickname"] === "string" ? body["nickname"] : undefined,
    });
    return c.json({ ok: true, account }, 201);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, `Failed to import Trae credential: ${msg}`);
  }
});

adminRoutes.patch("/trae/:edition/accounts/:id", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const id = decodeURIComponent(c.req.param("id"));
  const body = await readJson<Record<string, unknown>>(c);
  if (typeof body["disabled"] !== "boolean") {
    throw new ApiError(400, "Field `disabled` (boolean) is required");
  }
  const updated = await traePoolStub(c.env, edition).setDisabled(id, body["disabled"]);
  if (!updated) throw new ApiError(404, "Account not found");
  return c.json({ ok: true, account: updated });
});

adminRoutes.delete("/trae/:edition/accounts/:id", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const id = decodeURIComponent(c.req.param("id"));
  const ok = await traePoolStub(c.env, edition).removeAccount(id);
  if (!ok) throw new ApiError(404, "Account not found");
  return c.json({ ok: true });
});

adminRoutes.post("/trae/:edition/accounts/:id/test", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const id = decodeURIComponent(c.req.param("id"));
  const result = await traePoolStub(c.env, edition).testAccount(id);
  return c.json({ ok: result.ok, result });
});

adminRoutes.post("/trae/:edition/refresh", async (c) => {
  const edition = parseTraeEdition(c.req.param("edition"));
  const stub = traePoolStub(c.env, edition);
  const [models, credits] = await Promise.all([
    stub.getCatalog(true),
    stub.refreshCredits(undefined, true),
  ]);
  return c.json({ ok: true, modelCount: models.length, credits });
});

// ---------------------------------------------------------------------------
// Encrypted D1 Conversation Logs
// ---------------------------------------------------------------------------

adminRoutes.get("/conversations", async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  const offset = Number(c.req.query("offset") ?? 0);
  const rawStatus = c.req.query("status");
  const errorsOnly = c.req.query("errors_only");
  const effectiveStatus =
    rawStatus !== undefined && rawStatus !== ""
      ? rawStatus
      : errorsOnly === "1" || errorsOnly === "true"
        ? "error"
        : undefined;
  const parsedStatus = parseConversationStatusFilter(effectiveStatus);
  if (parsedStatus === "invalid") {
    throw new ApiError(
      400,
      "Invalid status filter; expected 'all', 'ok', 'error', '4xx', '5xx', or an HTTP status code (100-599)",
    );
  }
  const data = await listConversations(c.env.DB, {
    limit: Number.isFinite(limit) ? limit : 50,
    offset: Number.isFinite(offset) ? offset : 0,
    model: c.req.query("model") || undefined,
    upstream: c.req.query("upstream") || undefined,
    apiKeyId: c.req.query("api_key_id") || undefined,
    sessionId: c.req.query("session_id") || undefined,
    status: parsedStatus ?? undefined,
    error: c.req.query("error") || undefined,
  });
  return c.json({ ok: true, ...data });
});

adminRoutes.get("/conversations/:id", async (c) => {
  const detail = await getConversationDetail(c.env, c.req.param("id"));
  if (!detail) throw new ApiError(404, "Conversation not found");
  return c.json({ ok: true, conversation: detail });
});

adminRoutes.get("/conversations/:id/render", async (c) => {
  const detail = await getConversationDetail(c.env, c.req.param("id"));
  if (!detail) throw new ApiError(404, "Conversation not found");
  const theme = normalizeApertureTheme(c.req.query("theme"));
  const redact = c.req.query("redact") !== "false";
  const expandSystem = c.req.query("expandSystem") === "true";
  const html = renderConversationHtml(detail, { theme, redact, expandSystem });
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  if (c.req.query("download") === "1") {
    headers.set("content-disposition", `attachment; filename="omnigate-${detail.id.slice(0, 8)}.html"`);
  }
  return new Response(html, { status: 200, headers });
});

adminRoutes.delete("/conversations/:id", async (c) => {
  const ok = await deleteConversation(c.env.DB, c.req.param("id"));
  if (!ok) throw new ApiError(404, "Conversation not found");
  return c.json({ ok: true });
});

adminRoutes.post("/conversations/prune", async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  if (body["all"] === true) {
    const deleted = await deleteAllConversations(c.env.DB);
    return c.json({ ok: true, deleted });
  }
  if (typeof body["olderThanDays"] === "number" && Number.isFinite(body["olderThanDays"])) {
    const days = Math.max(0, body["olderThanDays"]);
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
    const deleted = await deleteConversationsBefore(c.env.DB, cutoff);
    return c.json({ ok: true, deleted });
  }
  const deleted = await pruneExpiredConversations(c.env);
  return c.json({ ok: true, deleted });
});
