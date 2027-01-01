import type { D1Database } from "@cloudflare/workers-types";
import type { ConversationRow, Env } from "./types";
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

export interface ConversationListQuery {
  limit?: number;
  offset?: number;
  model?: string;
  upstream?: string;
  apiKeyId?: string;
  sessionId?: string;
}

export interface ConversationSummary {
  id: string;
  api_key_id: string | null;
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
  db: D1Database,
  query: ConversationListQuery = {},
): Promise<{ items: ConversationSummary[]; total: number }> {
  const limit = Math.max(1, Math.min(100, query.limit ?? 50));
  const offset = Math.max(0, query.offset ?? 0);
  const where: string[] = [];
  const binds: unknown[] = [];

  if (query.model) {
    where.push("model LIKE ?");
    binds.push(`%${query.model}%`);
  }
  if (query.upstream) {
    where.push("upstream = ?");
    binds.push(query.upstream);
  }
  if (query.apiKeyId) {
    where.push("api_key_id = ?");
    binds.push(query.apiKeyId);
  }
  if (query.sessionId) {
    where.push("session_id = ?");
    binds.push(query.sessionId);
  }

  const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS count FROM conversations ${clause}`)
    .bind(...binds)
    .first<{ count: number }>();

  const rows = await db
    .prepare(
      `SELECT id, api_key_id, session_id, upstream, account, model, status, error, stream,
              prompt_tokens, completion_tokens, cached_tokens, duration_ms, truncated, created_at
       FROM conversations ${clause}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all<Omit<ConversationRow, "request_enc" | "response_enc">>();

  const items: ConversationSummary[] = (rows.results ?? []).map((r) => ({
    ...r,
    stream: r.stream === 1,
    truncated: r.truncated === 1,
    cache_hit_rate: computeCacheHitRate(r.prompt_tokens, r.cached_tokens),
  }));

  return { items, total: countRow?.count ?? 0 };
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
  const row = await env.DB.prepare("SELECT * FROM conversations WHERE id = ?")
    .bind(id)
    .first<ConversationRow>();
  if (!row) return null;

  const requestText = await decryptText(row.request_enc, env.SECRET);
  const responseText = row.response_enc ? await decryptText(row.response_enc, env.SECRET) : null;

  return {
    id: row.id,
    api_key_id: row.api_key_id,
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

export async function deleteConversation(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM conversations WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function deleteConversationsBefore(db: D1Database, cutoffIso: string): Promise<number> {
  const res = await db
    .prepare("DELETE FROM conversations WHERE created_at < ?")
    .bind(cutoffIso)
    .run();
  return res.meta.changes ?? 0;
}

export async function deleteAllConversations(db: D1Database): Promise<number> {
  const res = await db.prepare("DELETE FROM conversations").run();
  return res.meta.changes ?? 0;
}

export async function pruneExpiredConversations(env: Env): Promise<number> {
  const settings = await getRuntimeSettings(env.DB, env);
  if (!settings.logRetentionEnabled) return 0;
  const cutoff = new Date(Date.now() - settings.logRetentionDays * 24 * 3600 * 1000).toISOString();
  return deleteConversationsBefore(env.DB, cutoff);
}

export async function getConversationStats(db: D1Database): Promise<{
  today: {
    requests: number;
    errors: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    cache_hit_rate: number | null;
  };
  last7Days: {
    day: string;
    requests: number;
    errors: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    cache_hit_rate: number | null;
  }[];
  total: {
    requests: number;
    errors: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    cache_hit_rate: number | null;
  };
}> {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const [todayRow, totalRow, dailyRows] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS requests,
                SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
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
                SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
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
                SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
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

  const todayPrompt = todayRow?.prompt_tokens ?? 0;
  const todayCached = todayRow?.cached_tokens ?? 0;
  const totalPrompt = totalRow?.prompt_tokens ?? 0;
  const totalCached = totalRow?.cached_tokens ?? 0;

  return {
    today: {
      requests: todayRow?.requests ?? 0,
      errors: todayRow?.errors ?? 0,
      prompt_tokens: todayPrompt,
      completion_tokens: todayRow?.completion_tokens ?? 0,
      cached_tokens: todayCached,
      cache_hit_rate: computeCacheHitRate(todayPrompt, todayCached),
    },
    last7Days: (dailyRows.results ?? []).map((d) => ({
      ...d,
      cache_hit_rate: computeCacheHitRate(d.prompt_tokens, d.cached_tokens),
    })),
    total: {
      requests: totalRow?.requests ?? 0,
      errors: totalRow?.errors ?? 0,
      prompt_tokens: totalPrompt,
      completion_tokens: totalRow?.completion_tokens ?? 0,
      cached_tokens: totalCached,
      cache_hit_rate: computeCacheHitRate(totalPrompt, totalCached),
    },
  };
}
