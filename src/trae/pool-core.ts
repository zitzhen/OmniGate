/**
 * Runtime-agnostic SQLite-backed core for managing Trae CN accounts, cooldowns,
 * session affinity, ExchangeToken refreshes, catalog cache, and credits.
 * Shared by Cloudflare TraePoolDO and the Node.js / Docker SQLite adapter.
 */

import type { SqlValue, SyncSqlStorage, TraePoolStub } from "../types";
import type { AccountProbeResult, CreditSnapshot } from "../workbuddy/upstream";
import { decryptText, encryptText } from "../lib/crypto";
import {
  isTraeTokenExpiringSoon,
  type TraeCatalogModel,
  type TraeCredential,
} from "./protocol";
import { parseImportedCredential } from "./tc-decrypt";
import {
  fetchTraeCatalog,
  fetchTraeCredits,
  probeTraeAccount,
  refreshTraeToken,
} from "./upstream";
import { variantForTraeEdition, type TraeEdition } from "./variants";

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 3_600_000;
const STICKY_MAX_ENTRIES = 4096;
const CATALOG_TTL_MS = 10 * 60 * 1000;
const CREDITS_TTL_MS = 10 * 60 * 1000;

interface TraeAccountRow {
  [key: string]: SqlValue;
  id: string;
  edition: string;
  nickname: string;
  host: string;
  user_id: string;
  token_enc: string;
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

export interface PublicTraeAccountInfo {
  id: string;
  edition: TraeEdition;
  nickname: string;
  host: string;
  userId: string;
  disabled: boolean;
  cooling: boolean;
  cooldownRemainingMs: number;
  failStreak: number;
  lastError: string;
  lastUsedAtMs: number;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
  expired: boolean;
  hasRefreshToken: boolean;
  modelCount: number;
  catalogError: string;
  credits?: CreditSnapshot;
  creditsAtMs: number;
  creditsError: string;
}

export interface ImportTraeAccountInput {
  edition: TraeEdition;
  credential: string;
  nickname?: string;
}

export interface AcquiredTraeAccount {
  id: string;
  credential: TraeCredential;
}

export class TraePoolCore implements TraePoolStub {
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
        edition            TEXT NOT NULL,
        nickname           TEXT NOT NULL DEFAULT '',
        host               TEXT NOT NULL DEFAULT '',
        user_id            TEXT NOT NULL DEFAULT '',
        token_enc          TEXT NOT NULL,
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

      CREATE INDEX IF NOT EXISTS idx_trae_sticky_updated ON sticky_sessions (updated_at_ms);
    `);
  }

  private getRow(id: string): TraeAccountRow | null {
    const rows = this.sql.exec<TraeAccountRow>("SELECT * FROM accounts WHERE id = ?", id).toArray();
    return rows[0] ?? null;
  }

  private allRows(): TraeAccountRow[] {
    return this.sql
      .exec<TraeAccountRow>("SELECT * FROM accounts ORDER BY created_at_ms ASC")
      .toArray();
  }

  private async toCredential(row: TraeAccountRow): Promise<TraeCredential> {
    const token = await decryptText(row.token_enc, this.secret);
    const refreshToken = row.refresh_token_enc
      ? await decryptText(row.refresh_token_enc, this.secret)
      : "";
    return {
      edition: "cn",
      account: row.id,
      userId: row.user_id,
      nickname: row.nickname,
      host: row.host,
      token,
      refreshToken,
      expiresAtMs: row.expires_at_ms,
      refreshExpiresAtMs: row.refresh_expires_ms,
    };
  }

  private toPublic(row: TraeAccountRow): PublicTraeAccountInfo {
    const now = Date.now();
    let models: TraeCatalogModel[] = [];
    try {
      const parsed: unknown = JSON.parse(row.models_json);
      if (Array.isArray(parsed)) models = parsed as TraeCatalogModel[];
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
      edition: "cn",
      nickname: row.nickname,
      host: row.host,
      userId: row.user_id,
      disabled: row.disabled === 1,
      cooling: row.cooldown_until_ms > now,
      cooldownRemainingMs: Math.max(0, row.cooldown_until_ms - now),
      failStreak: row.fail_streak,
      lastError: row.last_error,
      lastUsedAtMs: row.last_used_at_ms,
      expiresAtMs: row.expires_at_ms,
      refreshExpiresAtMs: row.refresh_expires_ms,
      expired: row.expires_at_ms > 0 && row.expires_at_ms <= now,
      hasRefreshToken: row.refresh_token_enc !== null && row.refresh_token_enc !== "",
      modelCount: models.length,
      catalogError: row.catalog_error,
      ...(credits ? { credits } : {}),
      creditsAtMs: row.credits_at_ms,
      creditsError: row.credits_error ?? "",
    };
  }

  async listAccounts(): Promise<PublicTraeAccountInfo[]> {
    return this.allRows().map((r) => this.toPublic(r));
  }

  async importAccount(input: ImportTraeAccountInput): Promise<PublicTraeAccountInfo> {
    const parsed = await parseImportedCredential(input.credential);
    const variant = variantForTraeEdition(input.edition);
    const userId = parsed.userId;
    const id = userId || `manual-${crypto.randomUUID().slice(0, 8)}`;
    const nickname = input.nickname?.trim() || parsed.nickname || "";
    const host = parsed.host || variant.authHost;
    const tokenEnc = await encryptText(parsed.token, this.secret);
    const refreshTokenEnc = parsed.refreshToken
      ? await encryptText(parsed.refreshToken, this.secret)
      : null;
    const now = Date.now();

    this.sql.exec(
      `INSERT INTO accounts (
        id, edition, nickname, host, user_id,
        token_enc, refresh_token_enc, expires_at_ms, refresh_expires_ms,
        disabled, cooldown_until_ms, fail_streak, last_error,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        edition = excluded.edition,
        nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE accounts.nickname END,
        host = excluded.host,
        user_id = CASE WHEN excluded.user_id != '' THEN excluded.user_id ELSE accounts.user_id END,
        token_enc = excluded.token_enc,
        refresh_token_enc = COALESCE(excluded.refresh_token_enc, accounts.refresh_token_enc),
        expires_at_ms = excluded.expires_at_ms,
        refresh_expires_ms = CASE WHEN excluded.refresh_expires_ms > 0 THEN excluded.refresh_expires_ms ELSE accounts.refresh_expires_ms END,
        disabled = 0,
        cooldown_until_ms = 0,
        fail_streak = 0,
        last_error = '',
        updated_at_ms = excluded.updated_at_ms`,
      id,
      input.edition,
      nickname,
      host,
      userId,
      tokenEnc,
      refreshTokenEnc,
      parsed.expiresAtMs,
      parsed.refreshExpiresAtMs,
      now,
      now,
    );

    return this.toPublic(this.getRow(id)!);
  }

  async removeAccount(id: string): Promise<boolean> {
    const existing = this.getRow(id);
    if (!existing) return false;
    this.sql.exec("DELETE FROM accounts WHERE id = ?", id);
    this.sql.exec("DELETE FROM sticky_sessions WHERE account_id = ?", id);
    return true;
  }

  async setDisabled(id: string, disabled: boolean): Promise<PublicTraeAccountInfo | null> {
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

  async acquire(sessionKey: string, excludeIds: string[] = []): Promise<AcquiredTraeAccount | null> {
    const now = Date.now();
    const excluded = new Set(excludeIds);
    const candidates = this.sql
      .exec<TraeAccountRow>(
        "SELECT * FROM accounts WHERE disabled = 0 AND cooldown_until_ms <= ? ORDER BY last_used_at_ms ASC, created_at_ms ASC",
        now,
      )
      .toArray()
      .filter((r) => !excluded.has(r.id));

    if (candidates.length === 0) return null;

    let chosen: TraeAccountRow | undefined;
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
    if (isTraeTokenExpiringSoon(credential) && credential.refreshToken !== "") {
      credential = await this.tryRefreshRow(chosen, credential);
    }

    return { id: chosen.id, credential };
  }

  async refreshAccount(accountId: string): Promise<TraeCredential | null> {
    const row = this.getRow(accountId);
    if (!row) return null;
    const before = await this.toCredential(row);
    if (!before.refreshToken) return null;
    const after = await this.tryRefreshRow(row, before);
    return after.token !== before.token ? after : null;
  }

  private async tryRefreshRow(
    row: TraeAccountRow,
    credential: TraeCredential,
  ): Promise<TraeCredential> {
    try {
      const next = await refreshTraeToken(credential);
      const now = Date.now();
      const tokenEnc = await encryptText(next.token, this.secret);
      const refreshTokenEnc = next.refreshToken
        ? await encryptText(next.refreshToken, this.secret)
        : row.refresh_token_enc;
      const expiresAtMs = next.expiresAtMs ?? row.expires_at_ms;
      const refreshExpiresAtMs = next.refreshExpiresAtMs ?? row.refresh_expires_ms;

      this.sql.exec(
        `UPDATE accounts SET
          token_enc = ?, refresh_token_enc = ?, expires_at_ms = ?, refresh_expires_ms = ?,
          cooldown_until_ms = 0, fail_streak = 0, last_error = '', updated_at_ms = ?
         WHERE id = ?`,
        tokenEnc,
        refreshTokenEnc,
        expiresAtMs,
        refreshExpiresAtMs,
        now,
        row.id,
      );

      return {
        ...credential,
        token: next.token,
        refreshToken: next.refreshToken ?? credential.refreshToken,
        expiresAtMs,
        refreshExpiresAtMs,
      };
    } catch (error: unknown) {
      this.sql.exec(
        "UPDATE accounts SET last_error = ?, updated_at_ms = ? WHERE id = ?",
        `Token refresh failed: ${String(error)}`.slice(0, 500),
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

  async getCatalog(forceRefresh = false): Promise<TraeCatalogModel[]> {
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
          if (isTraeTokenExpiringSoon(cred) && cred.refreshToken !== "") {
            cred = await this.tryRefreshRow(row, cred);
          }
          const models = await fetchTraeCatalog(cred);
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
    const seen = new Map<string, TraeCatalogModel>();
    for (const row of updated) {
      try {
        const list = JSON.parse(row.models_json) as TraeCatalogModel[];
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
      ? [this.getRow(accountId)].filter((r): r is TraeAccountRow => r !== null)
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
        if (isTraeTokenExpiringSoon(cred) && cred.refreshToken !== "") {
          cred = await this.tryRefreshRow(row, cred);
        }
        const snap = await fetchTraeCredits(cred);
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
    if (isTraeTokenExpiringSoon(cred) && cred.refreshToken !== "") {
      cred = await this.tryRefreshRow(row, cred);
    }

    let cachedCatalog: TraeCatalogModel[] = [];
    try {
      const parsed = JSON.parse(row.models_json) as TraeCatalogModel[];
      if (Array.isArray(parsed)) cachedCatalog = parsed;
    } catch {
      cachedCatalog = [];
    }

    if (cachedCatalog.length === 0) {
      try {
        cachedCatalog = await fetchTraeCatalog(cred);
        this.sql.exec(
          "UPDATE accounts SET models_json = ?, models_at_ms = ?, catalog_error = '', updated_at_ms = ? WHERE id = ?",
          JSON.stringify(cachedCatalog),
          Date.now(),
          Date.now(),
          row.id,
        );
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        this.sql.exec(
          "UPDATE accounts SET catalog_error = ?, last_error = ?, updated_at_ms = ? WHERE id = ?",
          msg.slice(0, 500),
          msg.slice(0, 500),
          Date.now(),
          row.id,
        );
        return { ok: false, status: 502, model: "", kind: "server", message: msg };
      }
    }

    const result = await probeTraeAccount(cred, cachedCatalog);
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
      if (!isTraeTokenExpiringSoon(cred) || !cred.refreshToken) continue;
      const before = cred.token;
      const after = await this.tryRefreshRow(row, cred);
      if (after.token !== before) refreshed += 1;
      else failed += 1;
    }
    return { refreshed, failed };
  }
}
