/** Bindings and per-request variables shared across the worker. */

export interface Env {
  /** D1 database holding users, API keys, upstreams and usage. */
  DB: D1Database;
  /** Static site binding (Material Design console). */
  ASSETS?: Fetcher;
  /** Public product name shown in the console. */
  APP_NAME?: string;
  /** Secret used to encrypt upstream credentials at rest. */
  SECRET?: string;
  /** Set to "false" to close public registration. */
  ALLOW_SIGNUP?: string;
  /** PBKDF2 iterations used for password hashing (defaults to 30000). */
  PASSWORD_ITERATIONS?: string;
}

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  created_at: string;
}

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_hash: string;
  key_hint: string;
  upstream_id: string | null;
  daily_limit: number | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface UpstreamRow {
  id: string;
  name: string;
  alias: string;
  base_url: string;
  api_key_enc: string | null;
  models: string | null;
  is_default: number;
  stream_usage: number;
  enabled: number;
  kind: "openai" | "workbuddy";
  created_at: string;
  updated_at: string;
}

export type WorkBuddyRegion = "cn" | "global";

/** A stored WorkBuddy account, owned by one OmniGate user. */
export interface WorkBuddyAccountRow {
  id: string;
  user_id: string;
  region: WorkBuddyRegion;
  label: string;
  uid: string;
  enterprise_id: string;
  domain: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at_ms: number;
  refresh_expires_ms: number;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  last_error: string | null;
}

/** A decrypted, in-memory WorkBuddy credential. */
export interface WorkBuddyCredential {
  id: string;
  region: WorkBuddyRegion;
  uid: string;
  enterpriseId: string;
  domain: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
}

export interface UsageLogRow {
  id: string;
  user_id: string;
  api_key_id: string | null;
  upstream_id: string | null;
  model: string;
  status: number;
  duration_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  stream: number;
  error: string | null;
  created_at: string;
}

/** Session user attached to a request after cookie authentication. */
export interface SessionUser {
  id: string;
  email: string;
  role: "admin" | "user";
  status: "active" | "disabled";
}

/** Resolved API key used by the OpenAI-compatible surface. */
export interface GatewayContext {
  key: ApiKeyRow;
  user: UserRow;
  upstream: UpstreamRow;
}

export interface AppVariables {
  user?: SessionUser;
  gateway?: GatewayContext;
}

export type AppEnv = { Bindings: Env; Variables: AppVariables };
