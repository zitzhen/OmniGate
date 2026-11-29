import { Hono } from "hono";
import type { Context, Next } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv, SessionUser } from "../types";
import { ApiError, isEmail, readJson, requireString } from "../lib/http";
import {
  authenticateUser,
  countUsers,
  createSession,
  createUser,
  destroySession,
  normalizeEmail,
  resolveSession,
  SESSION_COOKIE,
  writeSessionCookie,
} from "../lib/auth";
import { hashPassword, sha256Hex } from "../lib/crypto";

export const auth = new Hono<AppEnv>();

export const MIN_PASSWORD_LENGTH = 8;

function enforcePassword(value: unknown): string {
  const password = requireString(value, "password", { min: MIN_PASSWORD_LENGTH, max: 200 });
  return password;
}

function signupOpen(c: Context<AppEnv>): boolean {
  return (c.env.ALLOW_SIGNUP ?? "true").toLowerCase() !== "false";
}

/** Returns the signed-in user or `null`; never throws. */
export async function optionalUser(c: Context<AppEnv>): Promise<SessionUser | null> {
  const token = getCookie(c, SESSION_COOKIE);
  return token ? resolveSession(c.env.DB, token) : null;
}

export async function requireUser(c: Context<AppEnv>): Promise<SessionUser> {
  const user = await optionalUser(c);
  if (!user) throw new ApiError(401, "Sign in to continue", "authentication_error", "not_signed_in");
  return user;
}

export const requireUserMiddleware = async (c: Context<AppEnv>, next: Next) => {
  c.set("user", await requireUser(c));
  await next();
};

export async function requireAdmin(c: Context<AppEnv>): Promise<SessionUser> {
  const user = await requireUser(c);
  if (user.role !== "admin") {
    throw new ApiError(403, "Administrator access required", "permission_error", "admin_only");
  }
  return user;
}

export const requireAdminMiddleware = async (c: Context<AppEnv>, next: Next) => {
  c.set("user", await requireAdmin(c));
  await next();
};

/** Public bootstrap info the SPA needs before it renders the login screen. */
auth.get("/config", async (c) => {
  const total = await countUsers(c.env.DB);
  return c.json({
    appName: c.env.APP_NAME ?? "OmniGate",
    signupOpen: signupOpen(c),
    /** True until the first account exists — that account becomes the admin. */
    setupRequired: total === 0,
    minPasswordLength: MIN_PASSWORD_LENGTH,
  });
});

auth.get("/me", async (c) => {
  return c.json({ user: await optionalUser(c) });
});

auth.post("/register", async (c) => {
  const body = await readJson<{ email?: unknown; password?: unknown }>(c);
  if (!signupOpen(c)) {
    throw new ApiError(403, "Registration is closed on this deployment", "permission_error", "signup_closed");
  }
  const email = requireString(body.email, "email", { max: 254 });
  if (!isEmail(email)) {
    throw new ApiError(400, "Enter a valid email address", "invalid_request_error", "invalid_email");
  }
  const password = enforcePassword(body.password);

  const isFirstUser = (await countUsers(c.env.DB)) === 0;
  const user = await createUser(c.env.DB, {
    email: normalizeEmail(email),
    password,
    role: isFirstUser ? "admin" : "user",
  });
  const session = await createSession(c.env.DB, user.id);
  writeSessionCookie(c, session.token, session.expiresAt);
  return c.json({ user, firstUser: isFirstUser }, 201);
});

auth.post("/login", async (c) => {
  const body = await readJson<{ email?: unknown; password?: unknown }>(c);
  const email = requireString(body.email, "email", { max: 254 });
  const password = requireString(body.password, "password", { max: 200 });
  const user = await authenticateUser(c.env.DB, email, password);
  const session = await createSession(c.env.DB, user.id);
  writeSessionCookie(c, session.token, session.expiresAt);
  return c.json({ user });
});

auth.post("/logout", async (c) => {
  await destroySession(c, c.env.DB);
  return c.json({ ok: true });
});

/** Password rotation also drops every other session for this account. */
auth.post("/password", requireUserMiddleware, async (c) => {
  const user = c.get("user") as SessionUser;
  const body = await readJson<{ currentPassword?: unknown; newPassword?: unknown }>(c);
  const current = requireString(body.currentPassword, "currentPassword", { max: 200 });
  const next = enforcePassword(body.newPassword);
  await authenticateUser(c.env.DB, user.email, current);

  await c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .bind(await hashPassword(next), user.id)
    .run();

  const token = getCookie(c, SESSION_COOKIE);
  const keep = token ? await sha256Hex(token) : "";
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(user.id, keep).run();
  return c.json({ ok: true });
});
