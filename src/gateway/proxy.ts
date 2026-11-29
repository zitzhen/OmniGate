import type { Context } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { ApiKeyRow, AppEnv, GatewayContext, UpstreamRow, UserRow } from "../types";
import { ApiError, errorBody } from "../lib/http";
import { hashApiKey } from "../lib/keys";
import { defaultUpstream, upstreamCredential } from "./upstream";
import { markKeyUsed, recordUsage, requestsToday } from "../lib/usage";
import { tapSseUsage } from "./sse";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-proto",
  "x-real-ip",
  "x-ominigate-upstream",
]);

/**
 * A model of the form `alias/model` pins the request to one upstream alias.
 * Plain model ids (`gpt-4o-mini`, `deepseek-chat`, …) use the key's upstream.
 */
export function splitModelRoute(model: string): { alias: string | null; model: string } {
  const index = model.indexOf("/");
  if (index <= 0 || index === model.length - 1) return { alias: null, model };
  return { alias: model.slice(0, index), model: model.slice(index + 1) };
}

export async function authenticateApiKey(db: D1Database, rawKey: string | null): Promise<GatewayContext> {
  if (!rawKey) {
    throw new ApiError(
      401,
      "Missing API key. Send it as `Authorization: Bearer sk-og-...`.",
      "authentication_error",
      "missing_api_key",
    );
  }
  const keyRow = await db
    .prepare("SELECT * FROM api_keys WHERE key_hash = ?")
    .bind(await hashApiKey(rawKey))
    .first<ApiKeyRow>();
  if (!keyRow) {
    throw new ApiError(401, "Invalid API key", "authentication_error", "invalid_api_key");
  }
  if (keyRow.revoked_at) {
    throw new ApiError(401, "This API key has been revoked", "authentication_error", "api_key_revoked");
  }
  const user = await db.prepare("SELECT * FROM users WHERE id = ?").bind(keyRow.user_id).first<UserRow>();
  if (!user) {
    throw new ApiError(
      401,
      "The account owning this API key no longer exists",
      "authentication_error",
      "account_missing",
    );
  }
  if (user.status !== "active") {
    throw new ApiError(403, "This account has been disabled", "permission_error", "account_disabled");
  }
  if (keyRow.daily_limit !== null && keyRow.daily_limit !== undefined) {
    const used = await requestsToday(db, keyRow.id);
    if (used >= keyRow.daily_limit) {
      throw new ApiError(
        429,
        `Daily request limit of ${keyRow.daily_limit} reached for this API key`,
        "rate_limit_error",
        "daily_limit_exceeded",
      );
    }
  }
  const upstream = (await resolveUpstreamForKey(db, keyRow)) ?? null;
  if (!upstream) {
    throw new ApiError(
      503,
      "No upstream is configured yet. Sign in to the console and add an OpenAI-compatible endpoint.",
      "configuration_error",
      "no_upstream",
    );
  }
  return { key: keyRow, user, upstream };
}

async function resolveUpstreamForKey(db: D1Database, keyRow: ApiKeyRow): Promise<UpstreamRow | null> {
  if (keyRow.upstream_id) {
    const pinned = await db
      .prepare("SELECT * FROM upstreams WHERE id = ? AND enabled = 1 AND user_id = ?")
      .bind(keyRow.upstream_id, keyRow.user_id)
      .first<UpstreamRow>();
    if (pinned) return pinned;
  }
  return defaultUpstream(db, keyRow.user_id);
}

/**
 * Joins a base URL with an API path such as `chat/completions`.
 *
 * A base URL already ending in `/v1` is used verbatim, everything else gets
 * `/v1` appended, so both `https://api.openai.com` and a reverse-proxied
 * `https://gateway.example.com/workbuddy/v1` work.
 */
export function buildUpstreamUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  const normalizedBase = /\/v1$/u.test(base) ? base : `${base}/v1`;
  return `${normalizedBase}/${path.replace(/^\/+/u, "")}`;
}

/**
 * Adds `stream_options.include_usage` so streamed responses still carry token
 * counts; providers that ignore the flag simply never report usage.
 */
function prepareBody(body: unknown, upstream: UpstreamRow, stream: boolean): unknown {
  if (body === undefined || body === null || typeof body !== "object" || Array.isArray(body)) return body;
  if (!stream || upstream.stream_usage !== 1) return body;
  const record = { ...(body as Record<string, unknown>) };
  const existing = record.stream_options;
  record.stream_options =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>), include_usage: true }
      : { include_usage: true };
  return record;
}

function forwardHeaders(upstreamResponse: Response): Headers {
  const headers = new Headers();
  upstreamResponse.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP.has(lower) && lower !== "set-cookie") headers.set(name, value);
  });
  headers.set("x-ominigate-upstream", "1");
  return headers;
}

/** Turns any upstream failure into the OpenAI error envelope clients expect. */
async function normalizeUpstreamError(response: Response): Promise<{ response: Response; message: string }> {
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  const nested = payload as { error?: { message?: string; type?: string; code?: string } } | null;
  const message =
    nested?.error?.message ??
    (text.trim() === "" ? `Upstream returned HTTP ${response.status}` : text.slice(0, 800));
  const body = errorBody(message, nested?.error?.type ?? "upstream_error", nested?.error?.code ?? null);
  const headers = forwardHeaders(response);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return {
    response: new Response(JSON.stringify(body), { status: response.status, headers }),
    message,
  };
}

export interface GatewayRequest {
  /** Path relative to the upstream OpenAI base, e.g. `chat/completions`. */
  path: string;
  body: unknown | undefined;
  /** Model requested by the client, recorded when the upstream omits one. */
  model: string;
  stream: boolean;
}

/**
 * Forwards one OpenAI-compatible request and records its usage.
 *
 * The client only ever speaks standard OpenAI: the request body is relayed
 * with minimal edits and responses (JSON or SSE) are relayed byte for byte.
 */
export async function handleGatewayRequest(
  c: Context<AppEnv>,
  gateway: GatewayContext,
  request: GatewayRequest,
  upstream: UpstreamRow,
): Promise<Response> {
  const started = Date.now();
  const credential = await upstreamCredential(c.env.DB, upstream, c.env.SECRET);
  const headers = new Headers();
  headers.set("content-type", "application/json");
  headers.set("accept", request.stream ? "text/event-stream" : "application/json");
  headers.set("user-agent", "OmniGate/0.1 (+https://github.com/zitzhen/OmniGate)");
  const inboundRequestId = c.req.raw.headers.get("x-request-id");
  if (inboundRequestId) headers.set("x-request-id", inboundRequestId);
  if (credential) headers.set("authorization", `Bearer ${credential}`);

  const body = prepareBody(request.body, upstream, request.stream);

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(buildUpstreamUrl(upstream.base_url, request.path), {
      method: "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    const message = `Cannot reach upstream "${upstream.alias}": ${
      error instanceof Error ? error.message : String(error)
    }`;
    await recordFailure(c.env.DB, gateway, upstream, request, 502, started, message);
    throw new ApiError(502, message, "upstream_error", "upstream_unreachable");
  }

  if (!upstreamResponse.ok) {
    const { response, message } = await normalizeUpstreamError(upstreamResponse);
    await recordFailure(c.env.DB, gateway, upstream, request, response.status, started, message);
    return response;
  }

  if (request.stream) {
    if (!upstreamResponse.body) {
      await recordFailure(c.env.DB, gateway, upstream, request, 502, started, "Upstream returned an empty stream");
      throw new ApiError(502, "Upstream returned an empty stream", "upstream_error", "empty_stream");
    }
    const tapped = tapSseUsage(upstreamResponse.body);
    const responseHeaders = forwardHeaders(upstreamResponse);
    responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
    responseHeaders.set("cache-control", "no-cache, no-transform");
    responseHeaders.set("x-accel-buffering", "no");
    c.executionCtx.waitUntil(
      tapped.done.then((usage) =>
        recordSuccess(c.env.DB, gateway, upstream, {
          model: usage.model ?? request.model,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          stream: true,
          started,
        }),
      ),
    );
    return new Response(tapped.stream, { status: upstreamResponse.status, headers: responseHeaders });
  }

  const rawText = await upstreamResponse.text();
  let promptTokens = 0;
  let completionTokens = 0;
  let model = request.model;
  try {
    const payload = JSON.parse(rawText) as {
      model?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    promptTokens = Number(payload.usage?.prompt_tokens ?? 0) || 0;
    completionTokens = Number(payload.usage?.completion_tokens ?? 0) || 0;
    if (typeof payload.model === "string" && payload.model !== "") model = payload.model;
  } catch {
    // A few OpenAI-compatible providers answer non-JSON on non-chat endpoints.
  }

  const responseHeaders = forwardHeaders(upstreamResponse);
  if (!responseHeaders.has("content-type")) responseHeaders.set("content-type", "application/json");
  c.executionCtx.waitUntil(
    recordSuccess(c.env.DB, gateway, upstream, {
      model,
      promptTokens,
      completionTokens,
      stream: false,
      started,
    }),
  );
  return new Response(rawText, { status: upstreamResponse.status, headers: responseHeaders });
}

async function recordSuccess(
  db: D1Database,
  gateway: GatewayContext,
  upstream: UpstreamRow,
  details: { model: string; promptTokens: number; completionTokens: number; stream: boolean; started: number },
): Promise<void> {
  await recordUsage(db, {
    userId: gateway.user.id,
    apiKeyId: gateway.key.id,
    upstreamId: upstream.id,
    model: details.model,
    status: 200,
    durationMs: Date.now() - details.started,
    promptTokens: details.promptTokens,
    completionTokens: details.completionTokens,
    stream: details.stream,
  });
  await markKeyUsed(db, gateway.key.id);
}

async function recordFailure(
  db: D1Database,
  gateway: GatewayContext,
  upstream: UpstreamRow | null,
  request: GatewayRequest,
  status: number,
  started: number,
  message: string,
): Promise<void> {
  await recordUsage(db, {
    userId: gateway.user.id,
    apiKeyId: gateway.key.id,
    upstreamId: upstream?.id ?? null,
    model: request.model,
    status,
    durationMs: Date.now() - started,
    promptTokens: 0,
    completionTokens: 0,
    stream: request.stream,
    error: message.slice(0, 500),
  });
  await markKeyUsed(db, gateway.key.id);
}
