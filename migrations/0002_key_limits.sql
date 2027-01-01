-- Per-API-key concurrency, token quota (total & daily), and credit/balance limits.

ALTER TABLE api_keys ADD COLUMN max_concurrency INTEGER;
ALTER TABLE api_keys ADD COLUMN token_limit INTEGER;
ALTER TABLE api_keys ADD COLUMN daily_token_limit INTEGER;
ALTER TABLE api_keys ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE api_keys ADD COLUMN daily_tokens_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE api_keys ADD COLUMN daily_reset_day TEXT;
ALTER TABLE api_keys ADD COLUMN credit_limit REAL;
ALTER TABLE api_keys ADD COLUMN credits_used REAL NOT NULL DEFAULT 0;
ALTER TABLE api_keys ADD COLUMN credit_per_million_tokens REAL NOT NULL DEFAULT 1.0;
