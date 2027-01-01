import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import type { AccountProbeResult } from "../workbuddy/upstream";
import type { TraeCatalogModel, TraeCredential } from "./protocol";
import {
  TraePoolCore,
  type AcquiredTraeAccount,
  type ImportTraeAccountInput,
  type PublicTraeAccountInfo,
} from "./pool-core";

export type { AcquiredTraeAccount, ImportTraeAccountInput, PublicTraeAccountInfo };

/**
 * Per-edition SQLite-backed Durable Object managing Trae CN accounts.
 * Delegates all core behavior to TraePoolCore for Cloudflare + Node/Docker parity.
 */
export class TraePoolDO extends DurableObject<Env> {
  private readonly core: TraePoolCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new TraePoolCore(ctx.storage.sql, env.SECRET);
  }

  listAccounts(): Promise<PublicTraeAccountInfo[]> {
    return this.core.listAccounts();
  }

  importAccount(input: ImportTraeAccountInput): Promise<PublicTraeAccountInfo> {
    return this.core.importAccount(input);
  }

  removeAccount(id: string): Promise<boolean> {
    return this.core.removeAccount(id);
  }

  setDisabled(id: string, disabled: boolean): Promise<PublicTraeAccountInfo | null> {
    return this.core.setDisabled(id, disabled);
  }

  availableCount(): Promise<number> {
    return this.core.availableCount();
  }

  acquire(sessionKey: string, excludeIds?: string[]): Promise<AcquiredTraeAccount | null> {
    return this.core.acquire(sessionKey, excludeIds);
  }

  refreshAccount(accountId: string): Promise<TraeCredential | null> {
    return this.core.refreshAccount(accountId);
  }

  reportSuccess(accountId: string, sessionKey?: string): Promise<void> {
    return this.core.reportSuccess(accountId, sessionKey);
  }

  reportFailure(accountId: string, message: string, cooldown: boolean): Promise<void> {
    return this.core.reportFailure(accountId, message, cooldown);
  }

  getCatalog(forceRefresh?: boolean): Promise<TraeCatalogModel[]> {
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
}
