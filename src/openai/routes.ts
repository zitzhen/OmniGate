import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, ApiKeyRow } from "../types";
import { recordConversation } from "../conversations";
import { ApiError, extractBearer, readJson } from "../lib/http";
import { authenticateApiKey, markKeyUsed } from "../lib/keys";
import { dispatchWorkBuddyChat, poolStub } from "../workbuddy/dispatch";
import { WORKBUDDY_VARIANTS } from "../workbuddy/variants";
import { buildUpstreamUrl, forwardGenericRequest } from "./generic";
import { decryptUpstreamKey, listUpstreams, resolveRoute } from "./router";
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
    message: "OmniGate OpenAI-compatible gateway. POST /v1/chat/completions with Authorization: Bearer sk-og-...",
    endpoints: ["/v1/models", "/v1/chat/completions", "/v1/completions", "/v1/embeddings"],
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

  // 2. Enabled generic OpenAI upstreams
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

  const groups = await Promise.all([...wbTasks, ...genericTasks]);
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

async function handleChatCompletions(c: Context<AppEnv>): Promise<Response> {
  const apiKey = requireKey(c);
  const body = await readJson<Record<string, unknown>>(c);
  const rawModel = typeof body["model"] === "string" ? body["model"].trim() : "";
  if (!rawModel) {
    throw new ApiError(400, "Field `model` is required", "invalid_request_error", "missing_field");
  }

  const target = await resolveRoute(c.env.DB, apiKey, rawModel);
  const sessionKey = sessionKeyFromRequest(c);
  const clientWantsStream = body["stream"] === true;

  if (target.kind === "generic") {
    return forwardGenericRequest(c, {
      upstream: target.upstream,
      path: "chat/completions",
      body: { ...body, model: target.upstreamModel },
      requestedModel: target.requestedModel,
      sessionId: sessionKey || null,
      apiKeyId: apiKey.id,
      stream: clientWantsStream,
    });
  }

  // WorkBuddy dispatch
  const startedAt = Date.now();
  const outboundBody = { ...body, model: target.upstreamModel };
  const dispatched = await dispatchWorkBuddyChat(
    c.env,
    target.region,
    outboundBody,
    sessionKey,
    c.req.raw.signal,
  );

  if (!dispatched.ok) {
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
      const { json, summary } = await aggregateSseToChatCompletion(
        dispatched.response.body,
        target.requestedModel,
      );
      c.executionCtx.waitUntil(
        Promise.all([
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
          markKeyUsed(c.env.DB, apiKey.id),
        ]).catch(() => undefined),
      );
      return c.json(json, 200, { "x-omnigate-upstream": target.alias });
    }

    const text = await dispatched.response.text();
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
      .then((summary) =>
        Promise.all([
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
          markKeyUsed(c.env.DB, apiKey.id),
        ]),
      )
      .catch(() => undefined),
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
  const body = await readJson<Record<string, unknown>>(c);
  const rawModel = typeof body["model"] === "string" ? body["model"].trim() : "";
  if (!rawModel) {
    throw new ApiError(400, "Field `model` is required", "invalid_request_error", "missing_field");
  }
  const target = await resolveRoute(c.env.DB, apiKey, rawModel);
  if (target.kind === "workbuddy") {
    throw new ApiError(
      400,
      `WorkBuddy does not support /v1/${path}; only /v1/chat/completions and /v1/models are supported.`,
      "invalid_request_error",
      "unsupported_endpoint",
    );
  }
  return forwardGenericRequest(c, {
    upstream: target.upstream,
    path,
    body: { ...body, model: target.upstreamModel },
    requestedModel: target.requestedModel,
    sessionId: sessionKeyFromRequest(c) || null,
    apiKeyId: apiKey.id,
    stream: body["stream"] === true,
  });
}

openaiRoutes.post("/chat/completions", handleChatCompletions);
openaiRoutes.post("/completions", (c) => handleGenericOnlyRelay(c, "completions"));
openaiRoutes.post("/embeddings", (c) => handleGenericOnlyRelay(c, "embeddings"));
openaiRoutes.post("/:resource{.+}", (c) => handleGenericOnlyRelay(c, c.req.param("resource")));
