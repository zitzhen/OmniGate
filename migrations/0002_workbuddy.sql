-- WorkBuddy account pool and upstream kind discriminator.

-- Mark upstreams as either a generic OpenAI-compatible endpoint or a WorkBuddy
-- account-backed endpoint. Existing rows default to 'openai'.
ALTER TABLE upstreams ADD COLUMN kind TEXT NOT NULL DEFAULT 'openai' CHECK (kind IN ('openai', 'workbuddy'));

-- WorkBuddy account pool, tenant-scoped per OmniGate user. Credentials are
-- encrypted at rest (AES-GCM) via the same SECRET binding as upstreams.
CREATE TABLE IF NOT EXISTS workbuddy_accounts (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  region             TEXT NOT NULL CHECK (region IN ('cn', 'global')),
  label              TEXT NOT NULL,
  uid                TEXT NOT NULL,
  enterprise_id      TEXT NOT NULL DEFAULT '',
  domain             TEXT NOT NULL DEFAULT '',
  access_token_enc   TEXT NOT NULL,
  refresh_token_enc  TEXT,
  expires_at_ms      INTEGER NOT NULL DEFAULT 0,
  refresh_expires_ms INTEGER NOT NULL DEFAULT 0,
  enabled            INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  last_used_at       TEXT,
  last_error         TEXT
);

CREATE INDEX IF NOT EXISTS idx_workbuddy_accounts_user ON workbuddy_accounts (user_id);

CREATE TABLE IF NOT EXISTS workbuddy_logins (
  state       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  region      TEXT NOT NULL CHECK (region IN ('cn', 'global')),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workbuddy_logins_user ON workbuddy_logins (user_id);
