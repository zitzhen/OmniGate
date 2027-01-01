import type { AcquireSlotResult } from "./lib/key-guard-core";
import type {
  AcquiredTraeAccount,
  ImportTraeAccountInput,
  PublicTraeAccountInfo,
} from "./trae/pool-core";
import type { TraeCatalogModel, TraeCredential } from "./trae/protocol";
import type { TraeEdition } from "./trae/variants";
import type {
  AcquiredAccount,
  ImportAccountInput,
  PublicAccountInfo,
} from "./workbuddy/pool-core";
import type { AccountProbeResult, UpstreamModel } from "./workbuddy/upstream";

export type WorkBuddyRegion = "cn" | "global";
export type { TraeEdition };

export type SqlValue = string | number | null | ArrayBuffer;

export interface SqlRunResult {
  meta: {
    changes?: number;
  };
}

export interface SqlAllResult<T> {
  results?: T[];
}

export interface SqlPreparedStatement {
  bind(...values: unknown[]): SqlPreparedStatement;
  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<SqlAllResult<T>>;
  run(): Promise<SqlRunResult>;
}

export interface SqlDatabase {
  prepare(query: string): SqlPreparedStatement;
}

export interface SyncSqlCursor<T> {
  toArray(): T[];
  one(): T;
}

export interface SyncSqlStorage {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): SyncSqlCursor<T>;
}

export interface PoolStub {
  listAccounts(): Promise<PublicAccountInfo[]>;
  importAccount(input: ImportAccountInput): Promise<PublicAccountInfo>;
  removeAccount(id: string): Promise<boolean>;
  setDisabled(id: string, disabled: boolean): Promise<PublicAccountInfo | null>;
  availableCount(): Promise<number>;
  acquire(sessionKey: string, excludeIds?: string[]): Promise<AcquiredAccount | null>;
  reportSuccess(accountId: string, sessionKey?: string): Promise<void>;
  reportFailure(accountId: string, message: string, cooldown: boolean): Promise<void>;
  getCatalog(forceRefresh?: boolean): Promise<UpstreamModel[]>;
  refreshCredits(
    accountId?: string,
    force?: boolean,
  ): Promise<{ ok: number; failed: number; errors: string[] }>;
  testAccount(accountId: string): Promise<AccountProbeResult>;
  refreshDueTokens(): Promise<{ refreshed: number; failed: number }>;
  checkinAll(): Promise<{ account: string; ok: boolean; message: string }[]>;
}

export interface TraePoolStub {
  listAccounts(): Promise<PublicTraeAccountInfo[]>;
  importAccount(input: ImportTraeAccountInput): Promise<PublicTraeAccountInfo>;
  removeAccount(id: string): Promise<boolean>;
  setDisabled(id: string, disabled: boolean): Promise<PublicTraeAccountInfo | null>;
  availableCount(): Promise<number>;
  acquire(sessionKey: string, excludeIds?: string[]): Promise<AcquiredTraeAccount | null>;
  refreshAccount(accountId: string): Promise<TraeCredential | null>;
  reportSuccess(accountId: string, sessionKey?: string): Promise<void>;
  reportFailure(accountId: string, message: string, cooldown: boolean): Promise<void>;
  getCatalog(forceRefresh?: boolean): Promise<TraeCatalogModel[]>;
  refreshCredits(
    accountId?: string,
    force?: boolean,
  ): Promise<{ ok: number; failed: number; errors: string[] }>;
  testAccount(accountId: string): Promise<AccountProbeResult>;
  refreshDueTokens(): Promise<{ refreshed: number; failed: number }>;
}

export interface KeyGuardStub {
  acquire(maxConcurrency: number, ttlMs?: number): Promise<AcquireSlotResult>;
  release(leaseId: string): Promise<{ active: number }>;
  status(): Promise<{ active: number }>;
}

export type DurableId = object | string;

export interface PoolNamespace {
  idFromName(name: string): DurableId;
  get(id: DurableId): PoolStub;
}

export interface TraePoolNamespace {
  idFromName(name: string): DurableId;
  get(id: DurableId): TraePoolStub;
}

export interface KeyGuardNamespace {
  idFromName(name: string): DurableId;
  get(id: DurableId): KeyGuardStub;
}

export interface AssetFetcher {
  fetch(request: never): Promise<unknown>;
}

export interface Env {
  DB: SqlDatabase;
  POOL: PoolNamespace;
  TRAE_POOL: TraePoolNamespace;
  KEY_GUARD: KeyGuardNamespace;
  ASSETS?: AssetFetcher;
  ADMIN_KEY: string;
  SECRET: string;
  LOG_CONVERSATIONS?: string;
  LOG_RETENTION_ENABLED?: string;
  LOG_RETENTION_DAYS?: string;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  key_hash: string;
  key_hint: string;
  upstream_alias: string | null;
  max_concurrency: number | null;
  token_limit: number | null;
  daily_token_limit: number | null;
  tokens_used: number;
  daily_tokens_used: number;
  daily_reset_day: string | null;
  credit_limit: number | null;
  credits_used: number;
  credit_per_million_tokens: number;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface UpstreamRow {
  id: string;
  alias: string;
  base_url: string;
  api_key_enc: string | null;
  stream_usage: number;
  enabled: number;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface ConversationRow {
  id: string;
  api_key_id: string | null;
  session_id: string | null;
  upstream: string;
  account: string | null;
  model: string;
  request_enc: string;
  response_enc: string | null;
  status: number;
  error: string | null;
  stream: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  duration_ms: number;
  truncated: number;
  created_at: string;
}

export interface AppVariables {
  apiKey?: ApiKeyRow;
}

export interface AppEnv {
  Bindings: Env;
  Variables: AppVariables;
}
