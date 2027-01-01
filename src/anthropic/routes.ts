import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiKeyRow, AppEnv, Env, WorkBuddyRegion } from "../types";
import { recordConversation } from "../conversations";
import { ApiError, readJson } from "../lib/http";
import { keyGuardStub } from "../lib/key-guard-core";
import {
  assertKeyQuota,
  computeCreditCost,
  markKeyUsed,
  parseModelCreditMultiplier,
  recordKeyUsage,
} from "../lib/keys";
import { buildUpstreamUrl } from "../openai/generic";
import { decryptUpstreamKey, resolveRoute } from "../openai/router";
import { aggregateSseToChatCompletion, extractJsonUsage } from "../openai/sse";
import { dispatchTraeChat } from "../trae/dispatch";
import { dispatchWorkBuddyChat, poolStub } from "../workbuddy/dispatch";
import {
  anthropicToOpenAIRequest,
  estimateAnthropicTokens,
  openAISseToAnthropicSse,
  openAIToAnthropicResponse,
} from "./translate";

function anthropicError(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  type: string,
  message: string,
): Response {
  return c.json({ type: "error", error: { type, message } }, status);
}

function sessionKeyFromRequest(c: Context<AppEnv>): string {
  for (const header of ["x-session-id", "session_id", "x-session-affinity", "x-client-request-id"]) {
    const val = c.req.header(header);
    if (val && val.trim() !== "") return val.trim();
  }
  return "";
}

async function acquireConcurrencyLease(env: Env, apiKey: ApiKeyRow): Promise<() => Promise<void>> {
  if (apiKey.max_concurrency === null || apiKey.max_concurrency <= 0) {
    return async () => {};
  }
  const stub = keyGuardStub(env, apiKey.id);
  const res = await stub.acquire(apiKey.max_concurrency);
  if (!res.ok) {
    throw new ApiError(
      429,
      `Concurrency limit (${res.limit}) reached for API key '${apiKey.name}'`,
      "rate_limit_error",
      "concurrency_limit_exceeded",
    );
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await stub.release(res.leaseId).catch(() => undefined);
  };
}

async function lookupWorkBuddyMultiplier(
  env: Env,
  region: WorkBuddyRegion,
  modelId: string,
): Promise<number> {
  try {
    const models = await poolStub(env, region).getCatalog(false);
    const matched = models.find((m) => m.id === modelId);
    if (!matched) return 1;
    return parseModelCreditMultiplier(matched.credits, matched.free);
  } catch {
    return 1;
  }
}

export async function handleAnthropicCountTokens(c: Context<AppEnv>): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  return c.json({ input_tokens: estimateAnthropicTokens(body) });
}

export async function handleAnthropicMessages(c: Context<AppEnv>): Promise<Response> {
  const apiKey = c.get("apiKey");
  if (!apiKey) {
    return anthropicError(c, 401, "authentication_error", "Missing API key");
  }

  try {
    assertKeyQuota(apiKey);
  } catch (err) {
    if (err instanceof ApiError) {
      return anthropicError(c, err.status, err.type, err.message);
    }
    throw err;
  }

  const rawBody = await readJson<Record<string, unknown>>(c);
  const rawModel = typeof rawBody["model"] === "string" ? rawBody["model"].trim() : "";
  if (!rawModel) {
    return anthropicError(c, 400, "invalid_request_error", "Field `model` is required");
  }

  let target: Awaited<ReturnType<typeof resolveRoute>>;
  try {
    target = await resolveRoute(c.env.DB, apiKey, rawModel);
  } catch (err) {
    if (err instanceof ApiError) {
      return anthropicError(c, err.status, err.type, err.message);
    }
    throw err;
  }

  let releaseLease: () => Promise<void>;
  try {
    releaseLease = await acquireConcurrencyLease(c.env, apiKey);
  } catch (err) {
    if (err instanceof ApiError) {
      return anthropicError(c, err.status, err.type, err.message);
    }
    throw err;
  }

  const clientWantsStream = rawBody["stream"] === true;
  const sessionKey = sessionKeyFromRequest(c);
  const openAiReq = anthropicToOpenAIRequest(rawBody, target.upstreamModel);
  const startedAt = Date.now();

  let upstreamResponse: Response;
  let accountId: string | null = null;
  let wbRegion: WorkBuddyRegion | null = null;

  if (target.kind === "workbuddy" || target.kind === "trae") {
    wbRegion = target.kind === "workbuddy" ? target.region : null;
    let dispatched: Awaited<ReturnType<typeof dispatchWorkBuddyChat>>;
    try {
      dispatched =
        target.kind === "trae"
          ? await dispatchTraeChat(
              c.env,
              target.edition,
              openAiReq,
              { sessionKey, allowDefaultFallback: target.allowDefaultFallback },
              c.req.raw.signal,
            )
          : await dispatchWorkBuddyChat(
              c.env,
              target.region,
              openAiReq,
              sessionKey,
              c.req.raw.signal,
            );
    } catch (error) {
      await releaseLease();
      throw error;
    }

    if (!dispatched.ok) {
      await releaseLease();
      c.executionCtx.waitUntil(
        Promise.all([
          recordConversation(c.env, {
            apiKeyId: apiKey.id,
            sessionId: sessionKey || null,
            upstream: target.alias,
            account: dispatched.accountId,
            model: target.requestedModel,
            requestPayload: openAiReq,
            status: dispatched.status,
            error: dispatched.message,
            stream: clientWantsStream,
            durationMs: Date.now() - startedAt,
          }),
          markKeyUsed(c.env.DB, apiKey.id),
        ]).catch(() => undefined),
      );
      return anthropicError(c, dispatched.status, "api_error", dispatched.message);
    }

    upstreamResponse = dispatched.response;
    accountId = dispatched.accountId;
  } else {
    const upstream = target.upstream;
    const url = buildUpstreamUrl(upstream.base_url, "chat/completions");
    const headers = new Headers({ "content-type": "application/json" });
    const upstreamKey = await decryptUpstreamKey(upstream, c.env.SECRET);
    if (upstreamKey) headers.set("authorization", `Bearer ${upstreamKey}`);

    const outbound =
      clientWantsStream && upstream.stream_usage === 1
        ? { ...openAiReq, stream_options: { include_usage: true } }
        : openAiReq;

    try {
      upstreamResponse = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(outbound),
        signal: c.req.raw.signal,
      });
    } catch (error: unknown) {
      await releaseLease();
      c.executionCtx.waitUntil(
        Promise.all([
          recordConversation(c.env, {
            apiKeyId: apiKey.id,
            sessionId: sessionKey || null,
            upstream: upstream.alias,
            model: target.requestedModel,
            requestPayload: openAiReq,
            status: 502,
            error: `Upstream fetch error: ${String(error)}`,
            stream: clientWantsStream,
            durationMs: Date.now() - startedAt,
          }),
          markKeyUsed(c.env.DB, apiKey.id),
        ]).catch(() => undefined),
      );
      return anthropicError(
        c,
        502,
        "api_error",
        `Failed to reach upstream '${upstream.alias}': ${String(error)}`,
      );
    }

    if (!upstreamResponse.ok) {
      const errText = await upstreamResponse.text().catch(() => "");
      await releaseLease();
      const status = (upstreamResponse.status >= 400 && upstreamResponse.status < 600
        ? upstreamResponse.status
        : 502) as ContentfulStatusCode;
      c.executionCtx.waitUntil(
        Promise.all([
          recordConversation(c.env, {
            apiKeyId: apiKey.id,
            sessionId: sessionKey || null,
            upstream: upstream.alias,
            model: target.requestedModel,
            requestPayload: openAiReq,
            status,
            error: errText.slice(0, 1000),
            stream: clientWantsStream,
            durationMs: Date.now() - startedAt,
          }),
          markKeyUsed(c.env.DB, apiKey.id),
        ]).catch(() => undefined),
      );
      return anthropicError(c, status, "api_error", errText.slice(0, 500) || `Upstream HTTP ${status}`);
    }
  }

  const upstreamContentType = upstreamResponse.headers.get("content-type") ?? "";
  const isUpstreamSse = upstreamContentType.includes("text/event-stream");

  // Streaming Anthropic SSE response
  if (clientWantsStream && isUpstreamSse && upstreamResponse.body) {
    const converted = openAISseToAnthropicSse(upstreamResponse.body, target.requestedModel);
    c.executionCtx.waitUntil(
      converted.done
        .then(async (summary) => {
          const totalTokens = summary.usage.promptTokens + summary.usage.completionTokens;
          const multiplier = wbRegion
            ? await lookupWorkBuddyMultiplier(c.env, wbRegion, target.upstreamModel)
            : 1;
          const credits = computeCreditCost({
            promptTokens: summary.usage.promptTokens,
            completionTokens: summary.usage.completionTokens,
            cachedTokens: summary.usage.cachedTokens,
            modelMultiplier: multiplier,
            basePerMillion: apiKey.credit_per_million_tokens,
          });
          await Promise.all([
            recordConversation(c.env, {
              apiKeyId: apiKey.id,
              sessionId: sessionKey || null,
              upstream: target.alias,
              account: accountId,
              model: target.requestedModel,
              requestPayload: openAiReq,
              responsePayload: {
                content: summary.content,
                ...(summary.reasoningContent ? { reasoning_content: summary.reasoningContent } : {}),
                ...(summary.toolCalls.length > 0 ? { tool_calls: summary.toolCalls } : {}),
              },
              status: 200,
              stream: true,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              cachedTokens: summary.usage.cachedTokens,
              durationMs: Date.now() - startedAt,
            }),
            recordKeyUsage(c.env.DB, apiKey.id, { tokens: totalTokens, credits }),
          ]);
        })
        .catch(() => undefined)
        .finally(() => releaseLease()),
    );

    return new Response(converted.stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        "x-omnigate-upstream": target.alias,
      },
    });
  }

  // Non-streaming (or upstream returned JSON): aggregate SSE if needed, then convert to Anthropic JSON
  let openAiJson: Record<string, unknown>;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;

  try {
    if (isUpstreamSse) {
      const { json, summary } = await aggregateSseToChatCompletion(
        upstreamResponse.body,
        target.requestedModel,
      );
      openAiJson = json;
      promptTokens = summary.usage.promptTokens;
      completionTokens = summary.usage.completionTokens;
      cachedTokens = summary.usage.cachedTokens;
    } else {
      const text = await upstreamResponse.text();
      openAiJson = JSON.parse(text) as Record<string, unknown>;
      const usage = extractJsonUsage(openAiJson);
      promptTokens = usage.promptTokens;
      completionTokens = usage.completionTokens;
      cachedTokens = usage.cachedTokens;
    }
  } finally {
    await releaseLease();
  }

  const anthropicJson = openAIToAnthropicResponse(openAiJson, target.requestedModel);
  const totalTokens = promptTokens + completionTokens;

  c.executionCtx.waitUntil(
    (async () => {
      const multiplier = wbRegion
        ? await lookupWorkBuddyMultiplier(c.env, wbRegion, target.upstreamModel)
        : 1;
      const credits = computeCreditCost({
        promptTokens,
        completionTokens,
        cachedTokens,
        modelMultiplier: multiplier,
        basePerMillion: apiKey.credit_per_million_tokens,
      });
      await Promise.all([
        recordConversation(c.env, {
          apiKeyId: apiKey.id,
          sessionId: sessionKey || null,
          upstream: target.alias,
          account: accountId,
          model: target.requestedModel,
          requestPayload: openAiReq,
          responsePayload: openAiJson,
          status: 200,
          stream: false,
          promptTokens,
          completionTokens,
          cachedTokens,
          durationMs: Date.now() - startedAt,
        }),
        recordKeyUsage(c.env.DB, apiKey.id, { tokens: totalTokens, credits }),
      ]);
    })().catch(() => undefined),
  );

  return c.json(anthropicJson, 200, { "x-omnigate-upstream": target.alias });
}
