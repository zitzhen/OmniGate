-- OmniGate v1 D1 Schema
-- Single-admin gateway: API keys, generic OpenAI upstreams, encrypted conversation logs, and runtime settings.

CREATE TABLE IF NOT EXISTS api_keys (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  key_hash       TEXT NOT NULL UNIQUE,
  key_hint       TEXT NOT NULL,
  upstream_alias TEXT,
  created_at     TEXT NOT NULL,
  last_used_at   TEXT,
  revoked_at     TEXT
);

CREATE TABLE IF NOT EXISTS upstreams (
  id           TEXT PRIMARY KEY,
  alias        TEXT NOT NULL UNIQUE,
  base_url     TEXT NOT NULL,
  api_key_enc  TEXT,
  stream_usage INTEGER NOT NULL DEFAULT 1,
  enabled      INTEGER NOT NULL DEFAULT 1,
  is_default   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id                TEXT PRIMARY KEY,
  api_key_id        TEXT,
  session_id        TEXT,
  upstream          TEXT NOT NULL,
  account           TEXT,
  model             TEXT NOT NULL,
  request_enc       TEXT NOT NULL,
  response_enc      TEXT,
  status            INTEGER NOT NULL,
  error             TEXT,
  stream            INTEGER NOT NULL DEFAULT 0,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  truncated         INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conv_time ON conversations (created_at);
CREATE INDEX IF NOT EXISTS idx_conv_session ON conversations (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_conv_key ON conversations (api_key_id, created_at);

CREATE TABLE IF NOT EXISTS workbuddy_logins (
  state      TEXT PRIMARY KEY,
  region     TEXT NOT NULL CHECK (region IN ('cn', 'global')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
