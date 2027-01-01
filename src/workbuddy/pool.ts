import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import {
  AccountPoolCore,
  type AcquiredAccount,
  type ImportAccountInput,
  type PublicAccountInfo,
} from "./pool-core";
import type { AccountProbeResult, UpstreamModel } from "./upstream";

export type { AcquiredAccount, ImportAccountInput, PublicAccountInfo };

/**
 * Per-region SQLite-backed Durable Object managing WorkBuddy accounts.
 * Delegates all core behavior to AccountPoolCore for Cloudflare + Node/Docker parity.
 */
export class AccountPoolDO extends DurableObject<Env> {
  private readonly core: AccountPoolCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new AccountPoolCore(ctx.storage.sql, env.SECRET);
  }

  listAccounts(): Promise<PublicAccountInfo[]> {
    return this.core.listAccounts();
  }

  importAccount(input: ImportAccountInput): Promise<PublicAccountInfo> {
    return this.core.importAccount(input);
  }

  removeAccount(id: string): Promise<boolean> {
    return this.core.removeAccount(id);
  }

  setDisabled(id: string, disabled: boolean): Promise<PublicAccountInfo | null> {
    return this.core.setDisabled(id, disabled);
  }

  availableCount(): Promise<number> {
    return this.core.availableCount();
  }

  acquire(sessionKey: string, excludeIds?: string[]): Promise<AcquiredAccount | null> {
    return this.core.acquire(sessionKey, excludeIds);
  }

  reportSuccess(accountId: string, sessionKey?: string): Promise<void> {
    return this.core.reportSuccess(accountId, sessionKey);
  }

  reportFailure(accountId: string, message: string, cooldown: boolean): Promise<void> {
    return this.core.reportFailure(accountId, message, cooldown);
  }

  getCatalog(forceRefresh?: boolean): Promise<UpstreamModel[]> {
    return this.core.getCatalog(forceRefresh);
  }

  refreshCredits(
    accountId?: string,
    force?: boolean,
  ): Promise<{ ok: number; failed: number; errors: string[] }> {
    return this.core.refreshCredits(accountId, force);
  }

  testAccount(accountId: string): Promise<AccountProbeResult> {
    return this.core.testAccount(accountId);
  }

  refreshDueTokens(): Promise<{ refreshed: number; failed: number }> {
    return this.core.refreshDueTokens();
  }

  checkinAll(): Promise<{ account: string; ok: boolean; message: string }[]> {
    return this.core.checkinAll();
  }
}
