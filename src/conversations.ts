import type { ConversationRow, Env, SqlDatabase } from "./types";
import { decryptText, encryptText } from "./lib/crypto";
import { getRuntimeSettings } from "./lib/settings";

/** Keep individual encrypted blobs well under D1's row size ceiling. */
const MAX_STORED_CHARS = 512_000;

export interface RecordConversationInput {
  apiKeyId: string | null;
  sessionId: string | null;
  upstream: string;
  account?: string | null;
  model: string;
  requestPayload: unknown;
  responsePayload?: unknown;
  status: number;
  error?: string | null;
  stream: boolean;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  durationMs: number;
}

function serializeCapped(payload: unknown): { text: string; truncated: boolean } {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
  if (raw.length <= MAX_STORED_CHARS) return { text: raw, truncated: false };
  return {
    text: `${raw.slice(0, MAX_STORED_CHARS)}\n...[truncated ${raw.length - MAX_STORED_CHARS} chars]`,
    truncated: true,
  };
}

export async function recordConversation(
  env: Env,
  input: RecordConversationInput,
): Promise<string | null> {
  const settings = await getRuntimeSettings(env.DB, env);
  if (!settings.logConversations) return null;

  const id = crypto.randomUUID();
  const req = serializeCapped(input.requestPayload);
  const res = input.responsePayload !== undefined ? serializeCapped(input.responsePayload) : null;
  const truncated = req.truncated || (res?.truncated ?? false) ? 1 : 0;

  const requestEnc = await encryptText(req.text, env.SECRET);
  const responseEnc = res !== null ? await encryptText(res.text, env.SECRET) : null;

  await env.DB.prepare(
    `INSERT INTO conversations (
      id, api_key_id, session_id, upstream, account, model,
      request_enc, response_enc, status, error, stream,
      prompt_tokens, completion_tokens, cached_tokens, duration_ms, truncated, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.apiKeyId,
      input.sessionId,
      input.upstream,
      input.account ?? null,
      input.model,
      requestEnc,
      responseEnc,
      input.status,
      input.error ? input.error.slice(0, 1000) : null,
      input.stream ? 1 : 0,
      input.promptTokens ?? 0,
      input.completionTokens ?? 0,
      input.cachedTokens ?? 0,
      Math.max(0, Math.floor(input.durationMs)),
      truncated,
      new Date().toISOString(),
    )
    .run();

  return id;
}

export type ConversationStatusFilter = "ok" | "error" | "4xx" | "5xx" | `${number}`;

export function parseConversationStatusFilter(
  raw: string | undefined | null,
): ConversationStatusFilter | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "all") return null;
  if (normalized === "ok" || normalized === "success") return "ok";
  if (normalized === "error" || normalized === "errors") return "error";
  if (normalized === "4xx" || normalized === "5xx") return normalized;
  if (/^[1-5]\d{2}$/u.test(normalized)) return normalized as `${number}`;
  return "invalid";
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, "\\$&");
}

const ERROR_CONDITION_SQL = "(c.status >= 400 OR (c.error IS NOT NULL AND c.error != ''))";
const OK_CONDITION_SQL = "(c.status < 400 AND (c.error IS NULL OR c.error = ''))";

export interface ConversationListQuery {
  limit?: number;
  offset?: number;
  model?: string;
  upstream?: string;
  apiKeyId?: string;
  sessionId?: string;
  status?: string;
  error?: string;
}

export interface ConversationSummary {
  id: string;
  api_key_id: string | null;
  api_key_name: string | null;
  api_key_hint: string | null;
  session_id: string | null;
  upstream: string;
  account: string | null;
  model: string;
  status: number;
  error: string | null;
  stream: boolean;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  cache_hit_rate: number | null;
  duration_ms: number;
  truncated: boolean;
  created_at: string;
}

function computeCacheHitRate(promptTokens: number, cachedTokens: number): number | null {
  if (promptTokens <= 0) return null;
  return Math.min(1, Math.max(0, cachedTokens / promptTokens));
}

export async function listConversations(
  db: SqlDatabase,
  query: ConversationListQuery = {},
): Promise<{ items: ConversationSummary[]; total: number; error_count: number }> {
  const limit = Math.max(1, Math.min(100, query.limit ?? 50));
  const offset = Math.max(0, query.offset ?? 0);
  const where: string[] = [];
  const binds: unknown[] = [];

  if (query.model) {
    where.push("c.model LIKE ?");
    binds.push(`%${query.model}%`);
  }
  if (query.upstream) {
    where.push("c.upstream = ?");
    binds.push(query.upstream);
  }
  if (query.apiKeyId) {
    where.push("c.api_key_id = ?");
    binds.push(query.apiKeyId);
  }
  if (query.sessionId) {
    where.push("c.session_id = ?");
    binds.push(query.sessionId);
  }
  const parsedStatus = parseConversationStatusFilter(query.status);
  if (parsedStatus === "error") {
    where.push(ERROR_CONDITION_SQL);
  } else if (parsedStatus === "ok") {
    where.push(OK_CONDITION_SQL);
  } else if (parsedStatus === "4xx") {
    where.push("(c.status >= 400 AND c.status < 500)");
  } else if (parsedStatus === "5xx") {
    where.push("c.status >= 500");
  } else if (parsedStatus && parsedStatus !== "invalid") {
    where.push("c.status = ?");
    binds.push(Number(parsedStatus));
  }
  const errorTerm = query.error?.trim();
  if (errorTerm) {
    where.push("c.error LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLikePattern(errorTerm)}%`);
  }

  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const countRow = await db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN ${ERROR_CONDITION_SQL} THEN 1 ELSE 0 END), 0) AS error_count
       FROM conversations c ${clause}`,
    )
    .bind(...binds)
    .first<{ count: number; error_count: number }>();

  const rows = await db
    .prepare(
      `SELECT c.id, c.api_key_id, k.name AS api_key_name, k.key_hint AS api_key_hint,
              c.session_id, c.upstream, c.account, c.model, c.status, c.error, c.stream,
              c.prompt_tokens, c.completion_tokens, c.cached_tokens, c.duration_ms, c.truncated, c.created_at
       FROM conversations c
       LEFT JOIN api_keys k ON c.api_key_id = k.id
       ${clause}
       ORDER BY c.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all<
      Omit<ConversationRow, "request_enc" | "response_enc"> & {
        api_key_name: string | null;
        api_key_hint: string | null;
      }
    >();

  const items: ConversationSummary[] = (rows.results ?? []).map((r) => ({
    ...r,
    api_key_name: r.api_key_name ?? null,
    api_key_hint: r.api_key_hint ?? null,
    stream: r.stream === 1,
    truncated: r.truncated === 1,
    cache_hit_rate: computeCacheHitRate(r.prompt_tokens, r.cached_tokens),
  }));

  return {
    items,
    total: countRow?.count ?? 0,
    error_count: countRow?.error_count ?? 0,
  };
}

export interface ConversationDetail extends ConversationSummary {
  request: unknown;
  response: unknown;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function getConversationDetail(
  env: Env,
  id: string,
): Promise<ConversationDetail | null> {
  const row = await env.DB.prepare(
    `SELECT c.*, k.name AS api_key_name, k.key_hint AS api_key_hint
     FROM conversations c
     LEFT JOIN api_keys k ON c.api_key_id = k.id
     WHERE c.id = ?`,
  )
    .bind(id)
    .first<ConversationRow & { api_key_name: string | null; api_key_hint: string | null }>();
  if (!row) return null;

  const requestText = await decryptText(row.request_enc, env.SECRET);
  const responseText = row.response_enc ? await decryptText(row.response_enc, env.SECRET) : null;

  return {
    id: row.id,
    api_key_id: row.api_key_id,
    api_key_name: row.api_key_name ?? null,
    api_key_hint: row.api_key_hint ?? null,
    session_id: row.session_id,
    upstream: row.upstream,
    account: row.account,
    model: row.model,
    status: row.status,
    error: row.error,
    stream: row.stream === 1,
    prompt_tokens: row.prompt_tokens,
    completion_tokens: row.completion_tokens,
    cached_tokens: row.cached_tokens,
    cache_hit_rate: computeCacheHitRate(row.prompt_tokens, row.cached_tokens),
    duration_ms: row.duration_ms,
    truncated: row.truncated === 1,
    created_at: row.created_at,
    request: tryParseJson(requestText),
    response: responseText !== null ? tryParseJson(responseText) : null,
  };
}

export async function deleteConversation(db: SqlDatabase, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM conversations WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function deleteConversationsBefore(db: SqlDatabase, cutoffIso: string): Promise<number> {
  const res = await db
    .prepare("DELETE FROM conversations WHERE created_at < ?")
    .bind(cutoffIso)
    .run();
  return res.meta.changes ?? 0;
}

export async function deleteAllConversations(db: SqlDatabase): Promise<number> {
  const res = await db.prepare("DELETE FROM conversations").run();
  return res.meta.changes ?? 0;
}

export async function pruneExpiredConversations(env: Env): Promise<number> {
  const settings = await getRuntimeSettings(env.DB, env);
  if (!settings.logRetentionEnabled) return 0;
  const cutoff = new Date(Date.now() - settings.logRetentionDays * 24 * 3600 * 1000).toISOString();
  return deleteConversationsBefore(env.DB, cutoff);
}

export interface TokenBucketStats {
  requests: number;
  errors: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  uncached_tokens: number;
  cache_hit_rate: number | null;
  cache_miss_rate: number | null;
}

function buildBucketStats(row: {
  requests: number;
  errors: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
} | null | undefined): TokenBucketStats {
  const prompt = row?.prompt_tokens ?? 0;
  const completion = row?.completion_tokens ?? 0;
  const cached = Math.min(prompt, row?.cached_tokens ?? 0);
  const uncached = Math.max(0, prompt - cached);
  const hitRate = computeCacheHitRate(prompt, cached);
  const missRate = hitRate !== null ? Math.max(0, 1 - hitRate) : null;
  return {
    requests: row?.requests ?? 0,
    errors: row?.errors ?? 0,
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    cached_tokens: cached,
    uncached_tokens: uncached,
    cache_hit_rate: hitRate,
    cache_miss_rate: missRate,
  };
}

export async function getConversationStats(db: SqlDatabase): Promise<{
  today: TokenBucketStats;
  last7Days: (TokenBucketStats & { day: string })[];
  total: TokenBucketStats;
}> {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const [todayRow, totalRow, dailyRows] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN status >= 400 OR (error IS NOT NULL AND error != '') THEN 1 ELSE 0 END), 0) AS errors,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens
         FROM conversations WHERE substr(created_at, 1, 10) = ?`,
      )
      .bind(todayPrefix)
      .first<{ requests: number; errors: number; prompt_tokens: number; completion_tokens: number; cached_tokens: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN status >= 400 OR (error IS NOT NULL AND error != '') THEN 1 ELSE 0 END), 0) AS errors,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens
         FROM conversations`,
      )
      .first<{ requests: number; errors: number; prompt_tokens: number; completion_tokens: number; cached_tokens: number }>(),
    db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN status >= 400 OR (error IS NOT NULL AND error != '') THEN 1 ELSE 0 END), 0) AS errors,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens
         FROM conversations
         WHERE substr(created_at, 1, 10) >= ?
         GROUP BY day ORDER BY day ASC`,
      )
      .bind(sevenDaysAgo)
      .all<{ day: string; requests: number; errors: number; prompt_tokens: number; completion_tokens: number; cached_tokens: number }>(),
  ]);

  return {
    today: buildBucketStats(todayRow),
    last7Days: (dailyRows.results ?? []).map((d) => ({
      day: d.day,
      ...buildBucketStats(d),
    })),
    total: buildBucketStats(totalRow),
  };
}
