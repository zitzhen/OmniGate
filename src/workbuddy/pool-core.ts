import type { PoolStub, SqlValue, SyncSqlStorage, WorkBuddyRegion } from "../types";
import { decryptText, encryptText } from "../lib/crypto";
import { isExpiringSoon, jwtUid, type WorkBuddyCredential } from "./protocol";
import {
  checkin,
  fetchCatalog,
  fetchCredits,
  probeAccount,
  refreshAccessToken,
  type AccountProbeResult,
  type CreditSnapshot,
  type UpstreamModel,
} from "./upstream";
import { variantForRegion } from "./variants";

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 3_600_000;
const STICKY_MAX_ENTRIES = 4096;
const CATALOG_TTL_MS = 15 * 60 * 1000;
const CREDITS_TTL_MS = 10 * 60 * 1000;

interface AccountDbRow {
  [key: string]: SqlValue;
  id: string;
  region: string;
  nickname: string;
  domain: string;
  uid: string;
  enterprise_id: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at_ms: number;
  refresh_expires_ms: number;
  disabled: number;
  cooldown_until_ms: number;
  fail_streak: number;
  last_error: string;
  last_used_at_ms: number;
  credits_json: string | null;
  credits_at_ms: number;
  credits_error: string;
  models_json: string;
  models_at_ms: number;
  catalog_error: string;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface PublicAccountInfo {
  id: string;
  region: WorkBuddyRegion;
  nickname: string;
  domain: string;
  uid: string;
  enterpriseId: string;
  disabled: boolean;
  cooling: boolean;
  cooldownRemainingMs: number;
  failStreak: number;
  lastError: string;
  lastUsedAtMs: number;
  expiresAtMs: number;
  expired: boolean;
  hasRefreshToken: boolean;
  modelCount: number;
  catalogError: string;
  credits?: CreditSnapshot;
  creditsAtMs: number;
  creditsError: string;
}

export interface ImportAccountInput {
  region: WorkBuddyRegion;
  accessToken: string;
  refreshToken?: string;
  uid?: string;
  enterpriseId?: string;
  domain?: string;
  nickname?: string;
  expiresAtMs?: number;
  refreshExpiresAtMs?: number;
}

export interface AcquiredAccount {
  id: string;
  credential: WorkBuddyCredential;
}

/**
 * Runtime-agnostic SQLite-backed WorkBuddy account pool managing accounts,
 * cooldowns, session affinity, deduplicated token refreshes, and catalog cache.
 */
export class AccountPoolCore implements PoolStub {
  private readonly refreshing = new Map<string, Promise<WorkBuddyCredential>>();

  constructor(
    private readonly sql: SyncSqlStorage,
    private readonly secret: string,
  ) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id                 TEXT PRIMARY KEY,
        region             TEXT NOT NULL,
        nickname           TEXT NOT NULL DEFAULT '',
        domain             TEXT NOT NULL DEFAULT '',
        uid                TEXT NOT NULL DEFAULT '',
        enterprise_id      TEXT NOT NULL DEFAULT '',
        access_token_enc   TEXT NOT NULL,
        refresh_token_enc  TEXT,
        expires_at_ms      INTEGER NOT NULL DEFAULT 0,
        refresh_expires_ms INTEGER NOT NULL DEFAULT 0,
        disabled           INTEGER NOT NULL DEFAULT 0,
        cooldown_until_ms  INTEGER NOT NULL DEFAULT 0,
        fail_streak        INTEGER NOT NULL DEFAULT 0,
        last_error         TEXT NOT NULL DEFAULT '',
        last_used_at_ms    INTEGER NOT NULL DEFAULT 0,
        credits_json       TEXT,
        credits_at_ms      INTEGER NOT NULL DEFAULT 0,
        credits_error      TEXT NOT NULL DEFAULT '',
        models_json        TEXT NOT NULL DEFAULT '[]',
        models_at_ms       INTEGER NOT NULL DEFAULT 0,
        catalog_error      TEXT NOT NULL DEFAULT '',
        created_at_ms      INTEGER NOT NULL,
        updated_at_ms      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sticky_sessions (
        session_key   TEXT PRIMARY KEY,
        account_id    TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sticky_updated ON sticky_sessions (updated_at_ms);
    `);
    try {
      this.sql.exec("ALTER TABLE accounts ADD COLUMN credits_error TEXT NOT NULL DEFAULT ''");
    } catch {
      // Column already exists on fresh or migrated SQLite
    }
  }

  private getRow(id: string): AccountDbRow | null {
    const rows = this.sql.exec<AccountDbRow>("SELECT * FROM accounts WHERE id = ?", id).toArray();
    return rows[0] ?? null;
  }

  private allRows(): AccountDbRow[] {
    return this.sql
      .exec<AccountDbRow>("SELECT * FROM accounts ORDER BY created_at_ms ASC")
      .toArray();
  }

  private async toCredential(row: AccountDbRow): Promise<WorkBuddyCredential> {
    const accessToken = await decryptText(row.access_token_enc, this.secret);
    const refreshToken = row.refresh_token_enc
      ? await decryptText(row.refresh_token_enc, this.secret)
      : "";
    return {
      region: row.region === "global" ? "global" : "cn",
      account: row.id,
      uid: row.uid,
      enterpriseId: row.enterprise_id,
      domain: row.domain,
      nickname: row.nickname,
      accessToken,
      refreshToken,
      expiresAtMs: row.expires_at_ms,
      refreshExpiresAtMs: row.refresh_expires_ms,
    };
  }

  private toPublic(row: AccountDbRow): PublicAccountInfo {
    const now = Date.now();
    let models: UpstreamModel[] = [];
    try {
      const parsed = JSON.parse(row.models_json);
      if (Array.isArray(parsed)) models = parsed as UpstreamModel[];
    } catch {
      models = [];
    }
    let credits: CreditSnapshot | undefined;
    if (row.credits_json) {
      try {
        credits = JSON.parse(row.credits_json) as CreditSnapshot;
      } catch {
        credits = undefined;
      }
    }
    return {
      id: row.id,
      region: row.region === "global" ? "global" : "cn",
      nickname: row.nickname,
      domain: row.domain,
      uid: row.uid,
      enterpriseId: row.enterprise_id,
      disabled: row.disabled === 1,
      cooling: row.cooldown_until_ms > now,
      cooldownRemainingMs: Math.max(0, row.cooldown_until_ms - now),
      failStreak: row.fail_streak,
      lastError: row.last_error,
      lastUsedAtMs: row.last_used_at_ms,
      expiresAtMs: row.expires_at_ms,
      expired: row.expires_at_ms > 0 && row.expires_at_ms <= now,
      hasRefreshToken: row.refresh_token_enc !== null && row.refresh_token_enc !== "",
      modelCount: models.length,
      catalogError: row.catalog_error,
      ...(credits ? { credits } : {}),
      creditsAtMs: row.credits_at_ms,
      creditsError: row.credits_error ?? "",
    };
  }

  async listAccounts(): Promise<PublicAccountInfo[]> {
    return this.allRows().map((r) => this.toPublic(r));
  }

  async importAccount(input: ImportAccountInput): Promise<PublicAccountInfo> {
    const token = input.accessToken.trim();
    if (!token) throw new Error("accessToken is required");
    const uid = input.uid?.trim() || jwtUid(token) || `manual-${crypto.randomUUID().slice(0, 8)}`;
    const enterpriseId = input.enterpriseId?.trim() ?? "";
    const id = `${uid}:${enterpriseId}`;
    const variant = variantForRegion(input.region);
    const domain = input.domain?.trim() || variant.origin.replace(/^https?:\/\//u, "");
    const nickname = input.nickname?.trim() ?? "";
    const accessTokenEnc = await encryptText(token, this.secret);
    const refreshTokenTrimmed = input.refreshToken?.trim() ?? "";
    const refreshTokenEnc = refreshTokenTrimmed
      ? await encryptText(refreshTokenTrimmed, this.secret)
      : null;
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO accounts (
        id, region, nickname, domain, uid, enterprise_id,
        access_token_enc, refresh_token_enc, expires_at_ms, refresh_expires_ms,
        disabled, cooldown_until_ms, fail_streak, last_error,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        region = excluded.region,
        nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE accounts.nickname END,
        domain = excluded.domain,
        uid = excluded.uid,
        enterprise_id = excluded.enterprise_id,
        access_token_enc = excluded.access_token_enc,
        refresh_token_enc = COALESCE(excluded.refresh_token_enc, accounts.refresh_token_enc),
        expires_at_ms = excluded.expires_at_ms,
        refresh_expires_ms = excluded.refresh_expires_ms,
        disabled = 0,
        cooldown_until_ms = 0,
        fail_streak = 0,
        last_error = '',
        updated_at_ms = excluded.updated_at_ms`,
      id,
      input.region,
      nickname,
      domain,
      uid,
      enterpriseId,
      accessTokenEnc,
      refreshTokenEnc,
      input.expiresAtMs ?? 0,
      input.refreshExpiresAtMs ?? 0,
      now,
      now,
    );

    const row = this.getRow(id)!;
    return this.toPublic(row);
  }

  async removeAccount(id: string): Promise<boolean> {
    const existing = this.getRow(id);
    if (!existing) return false;
    this.sql.exec("DELETE FROM accounts WHERE id = ?", id);
    this.sql.exec("DELETE FROM sticky_sessions WHERE account_id = ?", id);
    return true;
  }

  async setDisabled(id: string, disabled: boolean): Promise<PublicAccountInfo | null> {
    const existing = this.getRow(id);
    if (!existing) return null;
    const now = Date.now();
    if (disabled) {
      this.sql.exec("UPDATE accounts SET disabled = 1, updated_at_ms = ? WHERE id = ?", now, id);
    } else {
      this.sql.exec(
        "UPDATE accounts SET disabled = 0, cooldown_until_ms = 0, fail_streak = 0, last_error = '', updated_at_ms = ? WHERE id = ?",
        now,
        id,
      );
    }
    return this.toPublic(this.getRow(id)!);
  }

  async availableCount(): Promise<number> {
    const now = Date.now();
    const row = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM accounts WHERE disabled = 0 AND cooldown_until_ms <= ?",
        now,
      )
      .one();
    return row.count;
  }

  /**
   * Acquires the next best account for a request:
   * 1. Sticky session binding (if available and not excluded)
   * 2. Least recently used available account
   * Automatically refreshes accessToken if expiring soon (deduplicated per account).
   */
  async acquire(sessionKey: string, excludeIds: string[] = []): Promise<AcquiredAccount | null> {
    const now = Date.now();
    const excluded = new Set(excludeIds);
    const candidates = this.sql
      .exec<AccountDbRow>(
        "SELECT * FROM accounts WHERE disabled = 0 AND cooldown_until_ms <= ? ORDER BY last_used_at_ms ASC, created_at_ms ASC",
        now,
      )
      .toArray()
      .filter((r) => !excluded.has(r.id));

    if (candidates.length === 0) return null;

    let chosen: AccountDbRow | undefined;
    if (sessionKey) {
      const sticky = this.sql
        .exec<{ account_id: string }>(
          "SELECT account_id FROM sticky_sessions WHERE session_key = ?",
          sessionKey,
        )
        .toArray()[0];
      if (sticky) {
        chosen = candidates.find((c) => c.id === sticky.account_id);
      }
    }
    if (!chosen) {
      chosen = candidates[0]!;
    }

    let credential = await this.toCredential(chosen);
    if (isExpiringSoon(credential) && credential.refreshToken !== "") {
      credential = await this.tryRefreshRow(chosen, credential);
    }

    return { id: chosen.id, credential };
  }

  private tryRefreshRow(
    row: AccountDbRow,
    credential: WorkBuddyCredential,
  ): Promise<WorkBuddyCredential> {
    const existing = this.refreshing.get(row.id);
    if (existing) return existing;

    const promise = this.doRefreshRow(row, credential).finally(() => {
      this.refreshing.delete(row.id);
    });
    this.refreshing.set(row.id, promise);
    return promise;
  }

  private async doRefreshRow(
    row: AccountDbRow,
    credential: WorkBuddyCredential,
  ): Promise<WorkBuddyCredential> {
    try {
      const next = await refreshAccessToken(credential);
      const now = Date.now();
      const accessTokenEnc = await encryptText(next.accessToken, this.secret);
      const refreshTokenEnc = next.refreshToken
        ? await encryptText(next.refreshToken, this.secret)
        : row.refresh_token_enc;
      const expiresAtMs =
        next.expiresInSec !== undefined ? now + next.expiresInSec * 1000 : row.expires_at_ms;
      const domain = next.domain ?? row.domain;

      this.sql.exec(
        `UPDATE accounts SET
          access_token_enc = ?, refresh_token_enc = ?, expires_at_ms = ?, domain = ?,
          cooldown_until_ms = 0, fail_streak = 0, last_error = '', updated_at_ms = ?
         WHERE id = ?`,
        accessTokenEnc,
        refreshTokenEnc,
        expiresAtMs,
        domain,
        now,
        row.id,
      );

      return {
        ...credential,
        accessToken: next.accessToken,
        refreshToken: next.refreshToken ?? credential.refreshToken,
        expiresAtMs,
        domain,
      };
    } catch (error: unknown) {
      this.sql.exec(
        "UPDATE accounts SET last_error = ?, updated_at_ms = ? WHERE id = ?",
        `Token refresh failed: ${String(error)}`,
        Date.now(),
        row.id,
      );
      return credential;
    }
  }

  async reportSuccess(accountId: string, sessionKey = ""): Promise<void> {
    const now = Date.now();
    this.sql.exec(
      `UPDATE accounts
       SET cooldown_until_ms = 0, fail_streak = 0, last_error = '', last_used_at_ms = ?, updated_at_ms = ?
       WHERE id = ?`,
      now,
      now,
      accountId,
    );
    if (sessionKey) {
      this.sql.exec(
        `INSERT INTO sticky_sessions (session_key, account_id, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(session_key) DO UPDATE SET account_id = excluded.account_id, updated_at_ms = excluded.updated_at_ms`,
        sessionKey,
        accountId,
        now,
      );
      const countRow = this.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM sticky_sessions")
        .one();
      if (countRow.count > STICKY_MAX_ENTRIES) {
        const toDelete = countRow.count - Math.floor(STICKY_MAX_ENTRIES / 2);
        this.sql.exec(
          `DELETE FROM sticky_sessions WHERE session_key IN (
            SELECT session_key FROM sticky_sessions ORDER BY updated_at_ms ASC LIMIT ?
          )`,
          toDelete,
        );
      }
    }
  }

  async reportFailure(accountId: string, message: string, cooldown: boolean): Promise<void> {
    const row = this.getRow(accountId);
    if (!row) return;
    const now = Date.now();
    const nextStreak = row.fail_streak + 1;
    const cooldownUntil = cooldown
      ? now + Math.min(COOLDOWN_BASE_MS * 2 ** (nextStreak - 1), COOLDOWN_MAX_MS)
      : row.cooldown_until_ms;

    this.sql.exec(
      `UPDATE accounts
       SET fail_streak = ?, last_error = ?, last_used_at_ms = ?, cooldown_until_ms = ?, updated_at_ms = ?
       WHERE id = ?`,
      nextStreak,
      message.slice(0, 500),
      now,
      cooldownUntil,
      now,
      accountId,
    );
  }

  async getCatalog(forceRefresh = false): Promise<UpstreamModel[]> {
    const rows = this.allRows().filter((r) => r.disabled === 0);
    if (rows.length === 0) return [];

    const now = Date.now();
    const needsRefresh =
      forceRefresh ||
      rows.every((r) => r.models_at_ms === 0 || now - r.models_at_ms > CATALOG_TTL_MS);

    if (needsRefresh) {
      for (const row of rows) {
        try {
          let cred = await this.toCredential(row);
          if (isExpiringSoon(cred) && cred.refreshToken !== "") {
            cred = await this.tryRefreshRow(row, cred);
          }
          const models = await fetchCatalog(cred);
          this.sql.exec(
            "UPDATE accounts SET models_json = ?, models_at_ms = ?, catalog_error = '', updated_at_ms = ? WHERE id = ?",
            JSON.stringify(models),
            Date.now(),
            Date.now(),
            row.id,
          );
          if (!forceRefresh && models.length > 0) break;
        } catch (error: unknown) {
          this.sql.exec(
            "UPDATE accounts SET catalog_error = ?, updated_at_ms = ? WHERE id = ?",
            String(error).slice(0, 500),
            Date.now(),
            row.id,
          );
        }
      }
    }

    const updated = this.allRows().filter((r) => r.disabled === 0);
    const seen = new Map<string, UpstreamModel>();
    for (const row of updated) {
      try {
        const list = JSON.parse(row.models_json) as UpstreamModel[];
        if (Array.isArray(list)) {
          for (const m of list) {
            if (m?.id && !seen.has(m.id)) seen.set(m.id, m);
          }
        }
      } catch {
        // ignore corrupt cache
      }
    }
    return [...seen.values()];
  }

  async refreshCredits(
    accountId?: string,
    force = false,
  ): Promise<{ ok: number; failed: number; errors: string[] }> {
    const targets = accountId
      ? [this.getRow(accountId)].filter((r): r is AccountDbRow => r !== null)
      : this.allRows().filter((r) => r.disabled === 0);

    let ok = 0;
    let failed = 0;
    const errors: string[] = [];
    const now = Date.now();
    for (const row of targets) {
      if (!force && row.credits_json && now - row.credits_at_ms < CREDITS_TTL_MS) {
        ok += 1;
        continue;
      }
      try {
        let cred = await this.toCredential(row);
        if (isExpiringSoon(cred) && cred.refreshToken !== "") {
          cred = await this.tryRefreshRow(row, cred);
        }
        const snap = await fetchCredits(cred);
        this.sql.exec(
          "UPDATE accounts SET credits_json = ?, credits_at_ms = ?, credits_error = '', updated_at_ms = ? WHERE id = ?",
          JSON.stringify(snap),
          Date.now(),
          Date.now(),
          row.id,
        );
        ok += 1;
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.sql.exec(
          "UPDATE accounts SET credits_error = ?, updated_at_ms = ? WHERE id = ?",
          msg.slice(0, 500),
          Date.now(),
          row.id,
        );
        errors.push(`${row.id}: ${msg}`);
        failed += 1;
      }
    }
    return { ok, failed, errors };
  }

  async testAccount(accountId: string): Promise<AccountProbeResult> {
    const row = this.getRow(accountId);
    if (!row) {
      return { ok: false, status: 404, model: "", kind: "not_found", message: "Account not found" };
    }
    let cred = await this.toCredential(row);
    if (cred.refreshToken !== "") {
      cred = await this.tryRefreshRow(row, cred);
    }
    let fallbacks: string[] = [];
    try {
      const parsed = JSON.parse(row.models_json) as UpstreamModel[];
      if (Array.isArray(parsed)) fallbacks = parsed.map((m) => m.id);
    } catch {
      fallbacks = [];
    }
    const result = await probeAccount(cred, fallbacks);
    if (result.ok) {
      await this.reportSuccess(accountId);
    } else {
      const shouldCooldown =
        result.kind === "hard_credit" ||
        result.kind === "soft_rate" ||
        result.kind === "session_dead" ||
        result.kind === "server";
      await this.reportFailure(accountId, `${result.kind}: ${result.message}`, shouldCooldown);
    }
    return result;
  }

  async refreshDueTokens(): Promise<{ refreshed: number; failed: number }> {
    let refreshed = 0;
    let failed = 0;
    for (const row of this.allRows()) {
      if (row.disabled === 1) continue;
      const cred = await this.toCredential(row);
      if (!isExpiringSoon(cred) || !cred.refreshToken) continue;
      const before = cred.accessToken;
      const after = await this.tryRefreshRow(row, cred);
      if (after.accessToken !== before) refreshed += 1;
      else failed += 1;
    }
    return { refreshed, failed };
  }

  async checkinAll(): Promise<{ account: string; ok: boolean; message: string }[]> {
    const results: { account: string; ok: boolean; message: string }[] = [];
    for (const row of this.allRows()) {
      if (row.disabled === 1) continue;
      const cred = await this.toCredential(row);
      const r = await checkin(cred);
      results.push({ account: row.id, ok: r.ok, message: r.message });
    }
    return results;
  }
}
