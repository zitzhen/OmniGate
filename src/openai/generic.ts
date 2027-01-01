import type { Context } from "hono";
import type { ApiKeyRow, AppEnv, UpstreamRow } from "../types";
import { recordConversation } from "../conversations";
import { computeCreditCost, markKeyUsed, recordKeyUsage } from "../lib/keys";
import { decryptUpstreamKey } from "./router";
import { extractJsonUsage, tapSseStream } from "./sse";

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
  "authorization",
  "x-api-key",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-proto",
  "x-real-ip",
]);

export function buildUpstreamUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/u, "");
  const normalizedBase = /\/v1$/u.test(base) ? base : `${base}/v1`;
  return `${normalizedBase}/${path.replace(/^\/+/u, "")}`;
}

function prepareGenericBody(
  body: Record<string, unknown>,
  upstream: UpstreamRow,
  stream: boolean,
): Record<string, unknown> {
  if (!stream || upstream.stream_usage !== 1) return body;
  const existing = body["stream_options"];
  return {
    ...body,
    stream_options:
      existing && typeof existing === "object" && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>), include_usage: true }
        : { include_usage: true },
  };
}

export async function forwardGenericRequest(
  c: Context<AppEnv>,
  options: {
    upstream: UpstreamRow;
    path: string;
    body: Record<string, unknown>;
    requestedModel: string;
    sessionId: string | null;
    apiKey: ApiKeyRow;
    stream: boolean;
    releaseLease?: () => Promise<void>;
  },
): Promise<Response> {
  const { upstream, path, body, requestedModel, sessionId, apiKey, stream, releaseLease } = options;
  const apiKeyId = apiKey.id;
  const startedAt = Date.now();
  const url = buildUpstreamUrl(upstream.base_url, path);

  const headers = new Headers();
  c.req.raw.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  headers.set("content-type", "application/json");

  const upstreamKey = await decryptUpstreamKey(upstream, c.env.SECRET);
  if (upstreamKey) {
    headers.set("authorization", `Bearer ${upstreamKey}`);
  }

  const outboundBody = prepareGenericBody(body, upstream, stream);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(outboundBody),
      signal: c.req.raw.signal,
    });
  } catch (error: unknown) {
    await releaseLease?.();
    const durationMs = Date.now() - startedAt;
    c.executionCtx.waitUntil(
      Promise.all([
        recordConversation(c.env, {
          apiKeyId,
          sessionId,
          upstream: upstream.alias,
          model: requestedModel,
          requestPayload: body,
          status: 502,
          error: `Upstream fetch error: ${String(error)}`,
          stream,
          durationMs,
        }),
        markKeyUsed(c.env.DB, apiKeyId),
      ]).catch(() => undefined),
    );
    return c.json(
      {
        error: {
          message: `Failed to reach upstream '${upstream.alias}': ${String(error)}`,
          type: "upstream_error",
          code: "upstream_unreachable",
        },
      },
      502,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (response.ok && contentType.includes("text/event-stream") && response.body) {
    const tapped = tapSseStream(response.body);
    const outHeaders = new Headers();
    outHeaders.set("content-type", "text/event-stream; charset=utf-8");
    outHeaders.set("cache-control", "no-cache, no-transform");
    outHeaders.set("x-accel-buffering", "no");
    outHeaders.set("x-omnigate-upstream", upstream.alias);

    c.executionCtx.waitUntil(
      tapped.done
        .then((summary) => {
          const totalTokens = summary.usage.promptTokens + summary.usage.completionTokens;
          const credits = computeCreditCost({
            promptTokens: summary.usage.promptTokens,
            completionTokens: summary.usage.completionTokens,
            cachedTokens: summary.usage.cachedTokens,
            modelMultiplier: 1,
            basePerMillion: apiKey.credit_per_million_tokens,
          });
          return Promise.all([
            recordConversation(c.env, {
              apiKeyId,
              sessionId,
              upstream: upstream.alias,
              model: summary.model ?? requestedModel,
              requestPayload: body,
              responsePayload: {
                content: summary.content,
                ...(summary.reasoningContent ? { reasoning_content: summary.reasoningContent } : {}),
                ...(summary.toolCalls.length > 0 ? { tool_calls: summary.toolCalls } : {}),
              },
              status: response.status,
              stream: true,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              cachedTokens: summary.usage.cachedTokens,
              durationMs: Date.now() - startedAt,
            }),
            recordKeyUsage(c.env.DB, apiKeyId, { tokens: totalTokens, credits }),
          ]);
        })
        .catch(() => undefined)
        .finally(() => releaseLease?.()),
    );

    return new Response(tapped.stream, { status: response.status, headers: outHeaders });
  }

  let text: string;
  try {
    text = await response.text();
  } finally {
    await releaseLease?.();
  }
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Non-JSON upstream error
  }
  const usage = response.ok ? extractJsonUsage(parsed) : null;
  const durationMs = Date.now() - startedAt;
  const totalTokens = (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0);
  const credits = usage
    ? computeCreditCost({
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        modelMultiplier: 1,
        basePerMillion: apiKey.credit_per_million_tokens,
      })
    : 0;

  c.executionCtx.waitUntil(
    Promise.all([
      recordConversation(c.env, {
        apiKeyId,
        sessionId,
        upstream: upstream.alias,
        model: usage?.model ?? requestedModel,
        requestPayload: body,
        responsePayload: parsed,
        status: response.status,
        error: response.ok ? null : text.slice(0, 1000),
        stream: false,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        cachedTokens: usage?.cachedTokens ?? 0,
        durationMs,
      }),
      recordKeyUsage(c.env.DB, apiKeyId, { tokens: totalTokens, credits }),
    ]).catch(() => undefined),
  );

  const outHeaders = new Headers();
  outHeaders.set("content-type", contentType || "application/json; charset=utf-8");
  outHeaders.set("x-omnigate-upstream", upstream.alias);
  return new Response(text, { status: response.status, headers: outHeaders });
}
