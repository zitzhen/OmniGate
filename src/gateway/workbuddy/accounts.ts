/**
 * WorkBuddy account persistence.
 *
 * Access/refresh tokens are stored AES-GCM encrypted (same SECRET as upstream
 * credentials). Decryption happens per request and produces an in-memory
 * credential that is never returned to the browser.
 */

import type { D1Database } from "@cloudflare/workers-types";
import type { WorkBuddyAccountRow, WorkBuddyCredential, WorkBuddyRegion } from "../../types";
import { decryptSecret, encryptSecret, randomId } from "../../lib/crypto";
import { resolveEncryptionSecret } from "../../lib/settings";
import { ApiError } from "../../lib/http";

export interface NewWorkBuddyAccount {
  region: WorkBuddyRegion;
  label: string;
  uid: string;
  enterpriseId: string;
  domain: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
}

export async function listAccounts(db: D1Database, userId: string): Promise<WorkBuddyAccountRow[]> {
  const result = await db
    .prepare("SELECT * FROM workbuddy_accounts WHERE user_id = ? ORDER BY created_at ASC")
    .bind(userId)
    .all<WorkBuddyAccountRow>();
  return result.results ?? [];
}

export async function accountById(db: D1Database, userId: string, id: string): Promise<WorkBuddyAccountRow | null> {
  return db
    .prepare("SELECT * FROM workbuddy_accounts WHERE user_id = ? AND id = ?")
    .bind(userId, id)
    .first<WorkBuddyAccountRow>();
}

export async function enabledAccountsByRegion(
  db: D1Database,
  userId: string,
  region: WorkBuddyRegion,
): Promise<WorkBuddyAccountRow[]> {
  const result = await db
    .prepare("SELECT * FROM workbuddy_accounts WHERE user_id = ? AND region = ? AND enabled = 1 ORDER BY created_at ASC")
    .bind(userId, region)
    .all<WorkBuddyAccountRow>();
  return result.results ?? [];
}

async function encrypt(db: D1Database, secret: string | undefined, value: string): Promise<string> {
  return encryptSecret(value, await resolveEncryptionSecret(db, secret));
}

export async function upsertAccount(
  db: D1Database,
  userId: string,
  secret: string | undefined,
  account: NewWorkBuddyAccount,
): Promise<WorkBuddyAccountRow> {
  const now = new Date().toISOString();
  const id = randomId();
  await db
    .prepare(
      `INSERT INTO workbuddy_accounts
         (id, user_id, region, label, uid, enterprise_id, domain,
          access_token_enc, refresh_token_enc, expires_at_ms, refresh_expires_ms,
          enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      id,
      userId,
      account.region,
      account.label,
      account.uid,
      account.enterpriseId,
      account.domain,
      await encrypt(db, secret, account.accessToken),
      account.refreshToken === "" ? null : await encrypt(db, secret, account.refreshToken),
      account.expiresAtMs,
      account.refreshExpiresAtMs,
      now,
      now,
    )
    .run();

  const created = await accountById(db, userId, id);
  if (!created) throw new ApiError(500, "Failed to persist WorkBuddy account", "server_error", "insert_failed");
  return created;
}

export async function removeAccount(db: D1Database, userId: string, id: string): Promise<void> {
  await db.prepare("DELETE FROM workbuddy_accounts WHERE user_id = ? AND id = ?").bind(userId, id).run();
}

export async function setAccountEnabled(
  db: D1Database,
  userId: string,
  id: string,
  enabled: boolean,
): Promise<void> {
  await db
    .prepare("UPDATE workbuddy_accounts SET enabled = ?, updated_at = ? WHERE user_id = ? AND id = ?")
    .bind(enabled ? 1 : 0, new Date().toISOString(), userId, id)
    .run();
}

export async function markAccountUsed(db: D1Database, id: string): Promise<void> {
  await db
    .prepare("UPDATE workbuddy_accounts SET last_used_at = ?, last_error = NULL WHERE id = ?")
    .bind(new Date().toISOString(), id)
    .run();
}

export async function markAccountError(db: D1Database, id: string, error: string): Promise<void> {
  await db
    .prepare("UPDATE workbuddy_accounts SET last_error = ?, last_used_at = ? WHERE id = ?")
    .bind(error.slice(0, 500), new Date().toISOString(), id)
    .run();
}

/** Decrypts a row into a live credential; throws when the secret cannot decrypt. */
export async function decryptAccount(
  db: D1Database,
  row: WorkBuddyAccountRow,
  secret: string | undefined,
): Promise<WorkBuddyCredential> {
  const key = await resolveEncryptionSecret(db, secret);
  const accessToken = await decryptSecret(row.access_token_enc, key);
  const refreshToken = row.refresh_token_enc ? await decryptSecret(row.refresh_token_enc, key) : "";
  return {
    id: row.id,
    region: row.region,
    uid: row.uid,
    enterpriseId: row.enterprise_id,
    domain: row.domain,
    accessToken,
    refreshToken,
    expiresAtMs: row.expires_at_ms,
    refreshExpiresAtMs: row.refresh_expires_ms,
  };
}

/** Re-encrypts the live token set for an existing account (used after refresh). */
export async function updateAccountTokens(
  db: D1Database,
  row: WorkBuddyAccountRow,
  secret: string | undefined,
  tokens: { accessToken: string; refreshToken?: string; expiresAtMs?: number; domain?: string },
): Promise<void> {
  const key = await resolveEncryptionSecret(db, secret);
  await db
    .prepare(
      `UPDATE workbuddy_accounts
         SET access_token_enc = ?,
             refresh_token_enc = ?,
             expires_at_ms = ?,
             domain = ?,
             updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      await encryptSecret(tokens.accessToken, key),
      tokens.refreshToken ? await encryptSecret(tokens.refreshToken, key) : row.refresh_token_enc,
      tokens.expiresAtMs ?? row.expires_at_ms,
      tokens.domain ?? row.domain,
      new Date().toISOString(),
      row.id,
    )
    .run();
}

/** True when an access token is within `graceMs` of expiry. */
export function isExpiringSoon(credential: WorkBuddyCredential, graceMs = 5 * 60 * 1000): boolean {
  if (credential.expiresAtMs <= 0) return false;
  return Date.now() + graceMs >= credential.expiresAtMs;
}
