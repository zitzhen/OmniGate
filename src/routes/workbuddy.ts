import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, SessionUser, WorkBuddyRegion } from "../types";
import { ApiError, readJson, requireString } from "../lib/http";
import { requireUserMiddleware } from "./auth";
import {
  decryptAccount,
  listAccounts,
  removeAccount,
  setAccountEnabled,
  upsertAccount,
} from "../gateway/workbuddy/accounts";
import { checkin, fetchCatalog, jwtUid, pollLogin, startLogin } from "../gateway/workbuddy/client";
import { regionOfDomain, variantFor, WORKBUDDY_VARIANTS } from "../gateway/workbuddy/variants";
import { randomId } from "../lib/crypto";

export const workbuddy = new Hono<AppEnv>();

workbuddy.use("*", requireUserMiddleware);

function sessionUser(c: Context<AppEnv>): SessionUser {
  const user = c.get("user");
  if (!user) throw new ApiError(401, "Sign in to continue", "authentication_error", "not_signed_in");
  return user;
}

function parseRegion(value: unknown): WorkBuddyRegion {
  if (value === "global" || value === "workbuddy-ai" || value === "ai") return "global";
  if (value === "cn" || value === "workbuddy" || value === undefined || value === "") return "cn";
  throw new ApiError(400, "`region` must be `cn` or `global`", "invalid_request_error", "invalid_region");
}

function serializeAccount(row: Awaited<ReturnType<typeof listAccounts>>[number]) {
  return {
    id: row.id,
    region: row.region,
    label: row.label,
    uid: row.uid,
    enterpriseId: row.enterprise_id,
    domain: row.domain,
    enabled: row.enabled === 1,
    expiresAtMs: row.expires_at_ms,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    lastError: row.last_error,
  };
}

// ------------------------------------------------------------------- account

workbuddy.get("/accounts", async (c) => {
  const user = sessionUser(c);
  const rows = await listAccounts(c.env.DB, user.id);
  return c.json({ accounts: rows.map(serializeAccount), regions: WORKBUDDY_VARIANTS.map((v) => v.id) });
});

/** Import an account by pasting an access token directly. */
workbuddy.post("/accounts", async (c) => {
  const user = sessionUser(c);
  const body = await readJson<{
    accessToken?: unknown;
    refreshToken?: unknown;
    region?: unknown;
    label?: unknown;
    domain?: unknown;
    enterpriseId?: unknown;
    uid?: unknown;
  }>(c);

  const accessToken = requireString(body.accessToken, "accessToken", { max: 20_000 });
  const region = parseRegion(body.region);
  const domain = typeof body.domain === "string" && body.domain.trim() !== ""
    ? body.domain.trim()
    : variantFor(region).origin.replace("https://", "");
  const uid = typeof body.uid === "string" && body.uid.trim() !== "" ? body.uid.trim() : jwtUid(accessToken);
  const enterpriseId = typeof body.enterpriseId === "string" ? body.enterpriseId.trim() : "";
  const label = typeof body.label === "string" && body.label.trim() !== ""
    ? body.label.trim()
    : `${variantFor(region).displayName} · ${uid === "" ? "导入" : uid.slice(0, 8)}`;

  const row = await upsertAccount(c.env.DB, user.id, c.env.SECRET, {
    region,
    label,
    uid,
    enterpriseId,
    domain,
    accessToken,
    refreshToken: typeof body.refreshToken === "string" ? body.refreshToken.trim() : "",
    expiresAtMs: 0,
    refreshExpiresAtMs: 0,
  });
  return c.json({ account: serializeAccount(row) }, 201);
});

workbuddy.delete("/accounts/:id", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const existing = (await listAccounts(c.env.DB, user.id)).find((row) => row.id === id);
  if (!existing) throw new ApiError(404, "WorkBuddy account not found", "invalid_request_error", "account_not_found");
  await removeAccount(c.env.DB, user.id, id);
  return c.json({ ok: true });
});

workbuddy.post("/accounts/:id/enabled", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const body = await readJson<{ enabled?: unknown }>(c);
  const existing = (await listAccounts(c.env.DB, user.id)).find((row) => row.id === id);
  if (!existing) throw new ApiError(404, "WorkBuddy account not found", "invalid_request_error", "account_not_found");
  await setAccountEnabled(c.env.DB, user.id, id, body.enabled !== false);
  return c.json({ ok: true });
});

// -------------------------------------------------------------------- login

/** Step 1 of the device flow: get an auth URL for the browser. */
workbuddy.post("/login/start", async (c) => {
  const user = sessionUser(c);
  const body = await readJson<{ region?: unknown }>(c);
  const region = parseRegion(body.region);
  const { state, authUrl } = await startLogin(region);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await c.env.DB.prepare(
    "INSERT INTO workbuddy_logins (state, user_id, region, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(state, user.id, region, now, expiresAt)
    .run();
  return c.json({ state, authUrl, region });
});

/** Step 2: poll for completion; on success, persist the account. */
workbuddy.get("/login/poll", async (c) => {
  const user = sessionUser(c);
  const state = c.req.query("state");
  if (!state) throw new ApiError(400, "Missing `state` query parameter", "invalid_request_error", "missing_state");
  const loginRow = await c.env.DB.prepare(
    "SELECT * FROM workbuddy_logins WHERE state = ? AND user_id = ?",
  )
    .bind(state, user.id)
    .first<{ region: WorkBuddyRegion; expires_at: string }>();
  if (!loginRow) throw new ApiError(404, "Login session not found", "invalid_request_error", "login_not_found");

  const result = await pollLogin(loginRow.region, state);
  if (result.status === "pending") {
    return c.json({ status: "pending", message: result.message });
  }
  if (result.status === "error" || !result.credential) {
    return c.json({ status: "error", message: result.message ?? "登录失败" });
  }

  const cred = result.credential;
  const variant = variantFor(loginRow.region);
  const row = await upsertAccount(c.env.DB, user.id, c.env.SECRET, {
    region: loginRow.region,
    label: `${variant.displayName} · ${cred.uid === "" ? "登录" : cred.uid.slice(0, 8)}`,
    uid: cred.uid,
    enterpriseId: cred.enterpriseId,
    domain: cred.domain,
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken,
    expiresAtMs: cred.expiresAtMs,
    refreshExpiresAtMs: 0,
  });
  await c.env.DB.prepare("DELETE FROM workbuddy_logins WHERE state = ?").bind(state).run();
  return c.json({ status: "ok", account: serializeAccount(row) });
});

// ------------------------------------------------------------------ catalog

/** Live model catalogue for one region (uses the first enabled account). */
workbuddy.get("/catalog", async (c) => {
  const user = sessionUser(c);
  const region = parseRegion(c.req.query("region"));
  const accounts = await listAccounts(c.env.DB, user.id);
  const account = accounts.find((row) => row.region === region && row.enabled === 1);
  if (!account) {
    throw new ApiError(404, `No ${variantFor(region).displayName} account available`, "invalid_request_error", "no_account");
  }
  const credential = await decryptAccount(c.env.DB, account, c.env.SECRET);
  const models = await fetchCatalog(credential);
  return c.json({
    region,
    models: models.map((model) => ({ id: model.id, name: model.name, maxInputTokens: model.maxInputTokens, contextWindow: model.contextWindow, maxTokens: model.maxTokens, supportsImages: model.supportsImages, supportsReasoning: model.supportsReasoning, supportedEfforts: model.supportedEfforts })),
  });
});

// ------------------------------------------------------------------ checkin

workbuddy.post("/accounts/:id/checkin", async (c) => {
  const user = sessionUser(c);
  const id = c.req.param("id");
  const account = (await listAccounts(c.env.DB, user.id)).find((row) => row.id === id);
  if (!account) throw new ApiError(404, "WorkBuddy account not found", "invalid_request_error", "account_not_found");
  const credential = await decryptAccount(c.env.DB, account, c.env.SECRET);
  return c.json(await checkin(credential));
});

export { regionOfDomain, randomId };
