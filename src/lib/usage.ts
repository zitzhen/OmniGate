import type { D1Database } from "@cloudflare/workers-types";
import { randomId } from "./crypto";

export interface UsageRecord {
  userId: string;
  apiKeyId: string | null;
  upstreamId: string | null;
  model: string;
  status: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  stream: boolean;
  error?: string | null;
}

export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Reads today's request counter for a key, used for the optional daily quota. */
export async function requestsToday(db: D1Database, apiKeyId: string): Promise<number> {
  const row = await db
    .prepare("SELECT requests FROM usage_counters WHERE api_key_id = ? AND day = ?")
    .bind(apiKeyId, todayUtc())
    .first<{ requests: number }>();
  return Number(row?.requests ?? 0);
}

export async function recordUsage(db: D1Database, record: UsageRecord): Promise<void> {
  const createdAt = new Date().toISOString();
  const statements = [
    db
      .prepare(
        `INSERT INTO usage_logs
           (id, user_id, api_key_id, upstream_id, model, status, duration_ms,
            prompt_tokens, completion_tokens, stream, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        randomId(),
        record.userId,
        record.apiKeyId,
        record.upstreamId,
        record.model,
        record.status,
        Math.max(0, Math.round(record.durationMs)),
        record.promptTokens,
        record.completionTokens,
        record.stream ? 1 : 0,
        record.error ?? null,
        createdAt,
      ),
  ];

  // Per-key daily counters only make sense for calls made with an API key;
  // console actions (e.g. probing an upstream) have no key to attribute to.
  if (record.apiKeyId) {
    statements.push(
      db
        .prepare(
          `INSERT INTO usage_counters (api_key_id, day, requests, prompt_tokens, completion_tokens)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT (api_key_id, day) DO UPDATE SET
             requests = requests + 1,
             prompt_tokens = prompt_tokens + excluded.prompt_tokens,
             completion_tokens = completion_tokens + excluded.completion_tokens`,
        )
        .bind(record.apiKeyId, todayUtc(), record.promptTokens, record.completionTokens),
    );
  }

  await db.batch(statements);
}

export async function markKeyUsed(db: D1Database, apiKeyId: string): Promise<void> {
  await db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(new Date().toISOString(), apiKeyId).run();
}

export interface UsageSummary {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  errors: number;
}

export async function usageSummary(db: D1Database, userId: string, days: number): Promise<UsageSummary> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors
         FROM usage_logs WHERE user_id = ? AND created_at >= ?`,
    )
    .bind(userId, since)
    .first<{ requests: number; prompt_tokens: number; completion_tokens: number; errors: number }>();
  return {
    requests: Number(row?.requests ?? 0),
    promptTokens: Number(row?.prompt_tokens ?? 0),
    completionTokens: Number(row?.completion_tokens ?? 0),
    errors: Number(row?.errors ?? 0),
  };
}

export interface RecentUsageRow {
  id: string;
  model: string;
  status: number;
  duration_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  stream: number;
  created_at: string;
  api_key_id: string | null;
}

export async function recentUsage(db: D1Database, userId: string, limit = 20): Promise<RecentUsageRow[]> {
  const result = await db
    .prepare(
      `SELECT id, model, status, duration_ms, prompt_tokens, completion_tokens, stream, created_at, api_key_id
         FROM usage_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(userId, limit)
    .all<RecentUsageRow>();
  return result.results ?? [];
}
