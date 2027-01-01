import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, ApiKeyRow, Env, WorkBuddyRegion } from "../types";
import { handleAnthropicCountTokens, handleAnthropicMessages } from "../anthropic/routes";
import { recordConversation } from "../conversations";
import { ApiError, extractBearer, readJson } from "../lib/http";
import { keyGuardStub } from "../lib/key-guard-core";
import {
  assertKeyQuota,
  authenticateApiKey,
  computeCreditCost,
  markKeyUsed,
  parseModelCreditMultiplier,
  recordKeyUsage,
} from "../lib/keys";
import { dispatchTraeChat, traePoolStub } from "../trae/dispatch";
import { TRAE_VARIANTS } from "../trae/variants";
import { dispatchWorkBuddyChat, poolStub } from "../workbuddy/dispatch";
import { WORKBUDDY_VARIANTS } from "../workbuddy/variants";
import { buildUpstreamUrl, forwardGenericRequest } from "./generic";
import { decryptUpstreamKey, listUpstreams, resolveRoute, type ResolvedTarget } from "./router";
import { aggregateSseToChatCompletion, tapSseStream } from "./sse";

export const openaiRoutes = new Hono<AppEnv>();

openaiRoutes.use("*", async (c, next) => {
  const token = extractBearer(c.req.header("authorization")) ?? c.req.header("x-api-key") ?? null;
  const apiKey = await authenticateApiKey(c.env.DB, token);
  c.set("apiKey", apiKey);
  await next();
});

function requireKey(c: Context<AppEnv>): ApiKeyRow {
  const key = c.get("apiKey");
  if (!key) throw new ApiError(401, "Missing API key", "authentication_error", "missing_api_key");
  return key;
}

function sessionKeyFromRequest(c: Context<AppEnv>): string {
  for (const header of ["x-session-id", "session_id", "x-session-affinity", "x-client-request-id"]) {
    const val = c.req.header(header);
    if (val && val.trim() !== "") return val.trim();
  }
  return "";
}

openaiRoutes.get("/", (c) =>
  c.json({
    object: "gateway",
    message: "OmniGate OpenAI & Anthropic-compatible gateway.",
    endpoints: [
      "/v1/models",
      "/v1/chat/completions",
      "/v1/messages",
      "/v1/messages/count_tokens",
      "/v1/completions",
      "/v1/embeddings",
    ],
  }),
);

interface ModelEntry {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

async function aggregateModelList(c: Context<AppEnv>): Promise<ModelEntry[]> {
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();

  const push = (id: string, ownedBy: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    entries.push({ id, object: "model", created: 0, owned_by: ownedBy });
  };

  // 1. WorkBuddy regional catalogs (served from Durable Object cache)
  const wbTasks = WORKBUDDY_VARIANTS.map(async (variant) => {
    try {
      const models = await poolStub(c.env, variant.region).getCatalog(false);
      return models.map((m) => ({ id: `${variant.alias}/${m.id}`, ownedBy: variant.alias }));
    } catch {
      return [];
    }
  });

  // 2. Trae catalogs (served from TraePoolDO cache)
  const traeTasks = TRAE_VARIANTS.map(async (variant) => {
    try {
      const models = await traePoolStub(c.env, variant.edition).getCatalog(false);
      return models.map((m) => ({ id: `${variant.alias}/${m.id}`, ownedBy: variant.alias }));
    } catch {
      return [];
    }
  });

  // 3. Enabled generic OpenAI upstreams
  const upstreams = (await listUpstreams(c.env.DB)).filter((u) => u.enabled === 1);
  const genericTasks = upstreams.map(async (u) => {
    try {
      const headers = new Headers({ accept: "application/json" });
      const key = await decryptUpstreamKey(u, c.env.SECRET);
      if (key) headers.set("authorization", `Bearer ${key}`);
      const res = await fetch(buildUpstreamUrl(u.base_url, "models"), {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return [];
      const doc = (await res.json()) as { data?: unknown };
      if (!Array.isArray(doc.data)) return [];
      return doc.data
        .filter((row): row is { id: string } => typeof row === "object" && row !== null && typeof (row as Record<string, unknown>)["id"] === "string")
        .map((row) => ({ id: `${u.alias}/${row.id}`, ownedBy: u.alias }));
    } catch {
      return [];
    }
  });

  const groups = await Promise.all([...wbTasks, ...traeTasks, ...genericTasks]);
  for (const group of groups) {
    for (const item of group) push(item.id, item.ownedBy);
  }
  return entries;
}

openaiRoutes.get("/models", async (c) => {
  const data = await aggregateModelList(c);
  return c.json({ object: "list", data });
});

openaiRoutes.get("/models/:id{.+}", async (c) => {
  const id = decodeURIComponent(c.req.param("id"));
  const data = await aggregateModelList(c);
  const found = data.find((m) => m.id === id);
  if (!found) {
    throw new ApiError(404, `Model '${id}' not found`, "invalid_request_error", "model_not_found");
  }
  return c.json(found);
});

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

type PooledTarget = Extract<ResolvedTarget, { kind: "workbuddy" | "trae" }>;

async function dispatchPooledChat(
  env: Env,
  target: PooledTarget,
  body: Record<string, unknown>,
  sessionKey: string,
  signal?: AbortSignal,
) {
  if (target.kind === "trae") {
    return dispatchTraeChat(
      env,
      target.edition,
      body,
      { sessionKey, allowDefaultFallback: target.allowDefaultFallback },
      signal,
    );
  }
  return dispatchWorkBuddyChat(env, target.region, body, sessionKey, signal);
}

async function lookupPooledMultiplier(env: Env, target: PooledTarget): Promise<number> {
  if (target.kind === "workbuddy") {
    return lookupWorkBuddyMultiplier(env, target.region, target.upstreamModel);
  }
  return 1;
}

async function handleChatCompletions(c: Context<AppEnv>): Promise<Response> {
  const apiKey = requireKey(c);
  assertKeyQuota(apiKey);

  const body = await readJson<Record<string, unknown>>(c);
  const rawModel = typeof body["model"] === "string" ? body["model"].trim() : "";
  if (!rawModel) {
    throw new ApiError(400, "Field `model` is required", "invalid_request_error", "missing_field");
  }

  const target = await resolveRoute(c.env.DB, apiKey, rawModel);
  const sessionKey = sessionKeyFromRequest(c);
  const clientWantsStream = body["stream"] === true;
  const releaseLease = await acquireConcurrencyLease(c.env, apiKey);

  if (target.kind === "generic") {
    return forwardGenericRequest(c, {
      upstream: target.upstream,
      path: "chat/completions",
      body: { ...body, model: target.upstreamModel },
      requestedModel: target.requestedModel,
      sessionId: sessionKey || null,
      apiKey,
      stream: clientWantsStream,
      releaseLease,
    });
  }

  // Built-in pooled provider dispatch (WorkBuddy / Trae)
  const startedAt = Date.now();
  const outboundBody = { ...body, model: target.upstreamModel };
  let dispatched: Awaited<ReturnType<typeof dispatchPooledChat>>;
  try {
    dispatched = await dispatchPooledChat(
      c.env,
      target,
      outboundBody,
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
          requestPayload: body,
          status: dispatched.status,
          error: dispatched.message,
          stream: clientWantsStream,
          durationMs: Date.now() - startedAt,
        }),
        markKeyUsed(c.env.DB, apiKey.id),
      ]).catch(() => undefined),
    );
    throw new ApiError(dispatched.status, dispatched.message, "upstream_error", dispatched.kind);
  }

  const upstreamContentType = dispatched.response.headers.get("content-type") ?? "";
  const isUpstreamSse = upstreamContentType.includes("text/event-stream");

  // Non-streaming client: aggregate upstream SSE into standard OpenAI JSON response
  if (!clientWantsStream) {
    if (isUpstreamSse) {
      let aggregated: Awaited<ReturnType<typeof aggregateSseToChatCompletion>>;
      try {
        aggregated = await aggregateSseToChatCompletion(
          dispatched.response.body,
          target.requestedModel,
        );
      } finally {
        await releaseLease();
      }
      const { json, summary } = aggregated;
      const totalTokens = summary.usage.promptTokens + summary.usage.completionTokens;
      c.executionCtx.waitUntil(
        (async () => {
          const multiplier = await lookupPooledMultiplier(c.env, target);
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
              account: dispatched.accountId,
              model: target.requestedModel,
              requestPayload: body,
              responsePayload: json,
              status: 200,
              stream: false,
              promptTokens: summary.usage.promptTokens,
              completionTokens: summary.usage.completionTokens,
              cachedTokens: summary.usage.cachedTokens,
              durationMs: Date.now() - startedAt,
            }),
            recordKeyUsage(c.env.DB, apiKey.id, { tokens: totalTokens, credits }),
          ]);
        })().catch(() => undefined),
      );
      return c.json(json, 200, { "x-omnigate-upstream": target.alias });
    }

    let text: string;
    try {
      text = await dispatched.response.text();
    } finally {
      await releaseLease();
    }
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw
    }
    c.executionCtx.waitUntil(
      Promise.all([
        recordConversation(c.env, {
          apiKeyId: apiKey.id,
          sessionId: sessionKey || null,
          upstream: target.alias,
          account: dispatched.accountId,
          model: target.requestedModel,
          requestPayload: body,
          responsePayload: parsed,
          status: dispatched.response.status,
          stream: false,
          durationMs: Date.now() - startedAt,
        }),
        markKeyUsed(c.env.DB, apiKey.id),
      ]).catch(() => undefined),
    );
    return new Response(text, {
      status: dispatched.response.status,
      headers: {
        "content-type": upstreamContentType || "application/json; charset=utf-8",
        "x-omnigate-upstream": target.alias,
      },
    });
  }

  // Streaming client: passthrough SSE while tapping usage + text for D1 log
  if (!dispatched.response.body) {
    await releaseLease();
    return new Response("data: [DONE]\n\n", {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "x-omnigate-upstream": target.alias,
      },
    });
  }

  const tapped = tapSseStream(dispatched.response.body);
  c.executionCtx.waitUntil(
    tapped.done
      .then(async (summary) => {
        const totalTokens = summary.usage.promptTokens + summary.usage.completionTokens;
        const multiplier = await lookupPooledMultiplier(c.env, target);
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
            account: dispatched.accountId,
            model: target.requestedModel,
            requestPayload: body,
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

  return new Response(tapped.stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "x-omnigate-upstream": target.alias,
    },
  });
}

async function handleGenericOnlyRelay(c: Context<AppEnv>, path: string): Promise<Response> {
  const apiKey = requireKey(c);
  assertKeyQuota(apiKey);
  const body = await readJson<Record<string, unknown>>(c);
  const rawModel = typeof body["model"] === "string" ? body["model"].trim() : "";
  if (!rawModel) {
    throw new ApiError(400, "Field `model` is required", "invalid_request_error", "missing_field");
  }
  const target = await resolveRoute(c.env.DB, apiKey, rawModel);
  if (target.kind === "workbuddy" || target.kind === "trae") {
    throw new ApiError(
      400,
      `${target.kind === "trae" ? "Trae" : "WorkBuddy"} does not support /v1/${path}; only /v1/chat/completions, /v1/messages, and /v1/models are supported.`,
      "invalid_request_error",
      "unsupported_endpoint",
    );
  }
  const releaseLease = await acquireConcurrencyLease(c.env, apiKey);
  return forwardGenericRequest(c, {
    upstream: target.upstream,
    path,
    body: { ...body, model: target.upstreamModel },
    requestedModel: target.requestedModel,
    sessionId: sessionKeyFromRequest(c) || null,
    apiKey,
    stream: body["stream"] === true,
    releaseLease,
  });
}

openaiRoutes.post("/chat/completions", handleChatCompletions);
openaiRoutes.post("/messages", handleAnthropicMessages);
openaiRoutes.post("/messages/count_tokens", handleAnthropicCountTokens);
openaiRoutes.post("/completions", (c) => handleGenericOnlyRelay(c, "completions"));
openaiRoutes.post("/embeddings", (c) => handleGenericOnlyRelay(c, "embeddings"));
openaiRoutes.post("/:resource{.+}", (c) => handleGenericOnlyRelay(c, c.req.param("resource")));
