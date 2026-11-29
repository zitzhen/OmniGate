import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { D1Database } from "@cloudflare/workers-types";
import type { SessionUser } from "../types";
import { ApiError } from "./http";
import { hashPassword, randomId, randomToken, sha256Hex, verifyPassword } from "./crypto";

export const SESSION_COOKIE = "og_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

interface SessionRow {
  id: string;
  user_id: string;
  expires_at: string;
}

interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: "admin" | "user";
  status: "active" | "disabled";
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function countUsers(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS total FROM users").first<{ total: number }>();
  return Number(row?.total ?? 0);
}

export async function findUserByEmail(db: D1Database, email: string): Promise<UserRecord | null> {
  return db
    .prepare("SELECT id, email, password_hash, role, status FROM users WHERE email = ?")
    .bind(normalizeEmail(email))
    .first<UserRecord>();
}

export async function findUserById(db: D1Database, id: string): Promise<UserRecord | null> {
  return db
    .prepare("SELECT id, email, password_hash, role, status FROM users WHERE id = ?")
    .bind(id)
    .first<UserRecord>();
}

export interface CreateUserOptions {
  email: string;
  password: string;
  role?: "admin" | "user";
}

export async function createUser(db: D1Database, options: CreateUserOptions): Promise<SessionUser> {
  const email = normalizeEmail(options.email);
  const existing = await findUserByEmail(db, email);
  if (existing) {
    throw new ApiError(409, "An account with this email already exists", "conflict_error", "email_taken");
  }
  const id = randomId();
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO users (id, email, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)",
    )
    .bind(id, email, await hashPassword(options.password), options.role ?? "user", now)
    .run();
  return { id, email, role: options.role ?? "user", status: "active" };
}

export async function authenticateUser(
  db: D1Database,
  email: string,
  password: string,
): Promise<SessionUser> {
  const user = await findUserByEmail(db, email);
  // Always run the KDF so a missing account and a bad password cost the same.
  const stored = user?.password_hash ?? "pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const ok = await verifyPassword(password, stored);
  if (!user || !ok) {
    throw new ApiError(401, "Invalid email or password", "authentication_error", "invalid_credentials");
  }
  if (user.status !== "active") {
    throw new ApiError(403, "This account has been disabled", "permission_error", "account_disabled");
  }
  return { id: user.id, email: user.email, role: user.role, status: user.status };
}

export async function createSession(db: D1Database, userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  await db
    .prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, new Date().toISOString(), expiresAt.toISOString())
    .run();
  return { token, expiresAt };
}

export function writeSessionCookie(c: Context, token: string, expiresAt: Date): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

export async function resolveSession(db: D1Database, token: string): Promise<SessionUser | null> {
  const id = await sha256Hex(token);
  const session = await db
    .prepare("SELECT id, user_id, expires_at FROM sessions WHERE id = ?")
    .bind(id)
    .first<SessionRow>();
  if (!session) return null;
  if (new Date(session.expires_at).getTime() <= Date.now()) {
    await db.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
    return null;
  }
  const user = await findUserById(db, session.user_id);
  if (!user || user.status !== "active") return null;
  return { id: user.id, email: user.email, role: user.role, status: user.status };
}

export async function currentUser(c: Context, db: D1Database): Promise<SessionUser | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  return resolveSession(db, token);
}

export async function destroySession(c: Context, db: D1Database): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  clearSessionCookie(c);
  if (token) {
    await db.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256Hex(token)).run();
  }
}

export async function purgeExpiredSessions(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(new Date().toISOString()).run();
}
