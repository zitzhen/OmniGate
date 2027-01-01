import type { D1Database, DurableObjectNamespace, Fetcher } from "@cloudflare/workers-types";
import type { KeyGuardDO } from "./lib/key-guard";
import type { AccountPoolDO } from "./workbuddy/pool";

export type WorkBuddyRegion = "cn" | "global";

export interface Env {
  DB: D1Database;
  POOL: DurableObjectNamespace<AccountPoolDO>;
  KEY_GUARD: DurableObjectNamespace<KeyGuardDO>;
  ASSETS?: Fetcher;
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
