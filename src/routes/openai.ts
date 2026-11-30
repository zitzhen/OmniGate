import { Hono } from "hono";
import type { Context } from "hono";
import type { D1Database } from "@cloudflare/workers-types";
import type { AppEnv, GatewayContext, UpstreamRow } from "../types";
import { ApiError, readJson } from "../lib/http";
import { extractBearer } from "../lib/keys";
import { authenticateApiKey, buildUpstreamUrl, handleGatewayRequest, splitModelRoute } from "../gateway/proxy";
import { listUpstreams, parseModels, upstreamByAlias, upstreamCredential } from "../gateway/upstream";
import { handleWorkBuddyRequest } from "../gateway/workbuddy/proxy";

export const openai = new Hono<AppEnv>();

/**
 * Every `/v1` call needs a gateway key. The key selects the account and its
 * default upstream; a `model` written as `alias/model` overrides the upstream
 * for that single request, so one key can reach several providers.
 */
openai.use("*", async (c, next) => {
  const token = extractBearer(c.req.header("authorization")) ?? c.req.header("x-api-key") ?? null;
  c.set("gateway", await authenticateApiKey(c.env.DB, token));
  await next();
});

function gatewayOf(c: Context<AppEnv>): GatewayContext {
  const gateway = c.get("gateway");
  if (!gateway) throw new ApiError(401, "Missing API key", "authentication_error", "missing_api_key");
  return gateway;
}

interface ResolvedModel {
  upstream: UpstreamRow;
  /** Model name as the client wrote it, recorded in usage logs. */
  model: string;
  /** Model name forwarded upstream, without any routing prefix. */
  bareModel: string;
}

/**
 * Picks the upstream for a request.
 *
 * `alias/model` pins the call to that upstream — but only when such an alias
 * exists. Model ids legitimately contain slashes (`anthropic/claude-3-5-sonnet`,
 * `meta-llama/Llama-3-70B`), so an unknown prefix is passed through untouched
 * to the default upstream instead of being rejected.
 */
async function resolveUpstream(c: Context<AppEnv>, gateway: GatewayContext, requested: unknown): Promise<ResolvedModel> {
  const rawModel = typeof requested === "string" ? requested.trim() : "";
  if (rawModel === "") {
    throw new ApiError(400, "Field `model` is required", "invalid_request_error", "missing_field");
  }
  const route = splitModelRoute(rawModel);
  if (route.alias) {
    const upstream = await upstreamByAlias(c.env.DB, gateway.user.id, route.alias);
    if (upstream) return { upstream, model: rawModel, bareModel: route.model };
  }
  return { upstream: gateway.upstream, model: rawModel, bareModel: rawModel };
}

async function relay(c: Context<AppEnv>, path: string): Promise<Response> {
  const gateway = gatewayOf(c);
  const body = await readJson<Record<string, unknown>>(c);
  const { upstream, model, bareModel } = await resolveUpstream(c, gateway, body.model);
  const stream = body.stream === true;
  if (upstream.kind === "workbuddy") {
    return handleWorkBuddyRequest(c, gateway, upstream, {
      model,
      body: { ...body, model: bareModel },
    });
  }
  return handleGatewayRequest(
    c,
    gateway,
    { path, body: { ...body, model: bareModel }, model, stream },
    upstream,
  );
}

/** `/v1` itself is not an endpoint; explain how to use the gateway instead of 404ing. */
openai.get("/", (c) =>
  c.json({
    object: "gateway",
    message: "OpenAI-compatible gateway. POST to /v1/chat/completions with an Authorization: Bearer sk-og-... header.",
    endpoints: ["/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/models"],
  }),
);

openai.post("/chat/completions", (c) => relay(c, "chat/completions"));
openai.post("/completions", (c) => relay(c, "completions"));
openai.post("/embeddings", (c) => relay(c, "embeddings"));

/**
 * Everything else under `/v1` is relayed verbatim so newly added OpenAI
 * endpoints keep working without changes to the gateway.
 */
openai.all("/:resource{.+}", async (c) => {
  const gateway = gatewayOf(c);
  const resource = c.req.param("resource");
  const method = c.req.method.toUpperCase();

  if (method === "GET" && resource === "models") return listModels(c, gateway);
  if (method === "GET" && resource.startsWith("models/")) {
    const id = decodeURIComponent(resource.slice("models/".length));
    const found = (await modelList(c.env.DB, gateway)).find((entry) => entry.id === id);
    if (!found) {
      throw new ApiError(404, `The model \`${id}\` does not exist`, "invalid_request_error", "model_not_found");
    }
    return c.json(found);
  }

  if (method !== "POST") {
    throw new ApiError(
      405,
      `Method ${method} is not supported on /v1/${resource}`,
      "invalid_request_error",
      "method_not_allowed",
    );
  }

  return relay(c, resource);
});

interface ModelEntry {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
}

/**
 * Model catalogue assembled from the account's enabled upstreams.
 *
 * The key's own upstream is listed with bare ids so the usual client config
 * (`model: gpt-4o-mini`) works; other upstreams are prefixed with their alias
 * so a request can target them explicitly. Ids come from what the operator
 * configured — the gateway never guesses on the client's behalf.
 */
async function modelList(db: D1Database, gateway: GatewayContext): Promise<ModelEntry[]> {
  const upstreams = await listUpstreams(db, gateway.user.id);
  const created = Math.floor(Date.now() / 1000);
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();

  const push = (id: string, owner: string) => {
    if (id === "" || seen.has(id)) return;
    seen.add(id);
    entries.push({ id, object: "model", created, owned_by: owner });
  };

  const isCurrent = (upstream: UpstreamRow) => upstream.id === gateway.upstream.id;
  const ordered = [...upstreams.filter(isCurrent), ...upstreams.filter((upstream) => !isCurrent(upstream))];
  for (const upstream of ordered) {
    for (const model of parseModels(upstream.models)) {
      push(isCurrent(upstream) ? model : `${upstream.alias}/${model}`, upstream.alias);
    }
  }
  return entries;
}

/**
 * Serves the catalogue. For a WorkBuddy upstream with no statically listed
 * models, fetch the live catalogue from the account's region.
 */
async function listModels(c: Context<AppEnv>, gateway: GatewayContext): Promise<Response> {
  const data = await modelList(c.env.DB, gateway);
  if (data.length > 0) return Response.json({ object: "list", data });

  if (gateway.upstream.kind === "workbuddy") {
    const region = gateway.upstream.alias === "workbuddy-ai" ? "global" : "cn";
    const { workbuddyCatalog } = await import("../gateway/workbuddy/proxy");
    const models = await workbuddyCatalog(c, gateway.user.id, region);
    const created = Math.floor(Date.now() / 1000);
    return Response.json({
      object: "list",
      data: models.map((model) => ({ id: model.id, object: "model", created, owned_by: gateway.upstream.alias })),
    });
  }

  const relayed = await relayModelList(c, gateway);
  if (relayed) return relayed;
  return Response.json({ object: "list", data: [] });
}

async function relayModelList(c: Context<AppEnv>, gateway: GatewayContext): Promise<Response | null> {
  const upstream = gateway.upstream;
  const url = buildUpstreamUrl(upstream.base_url, "models");
  const headers = new Headers({ accept: "application/json" });
  try {
    const credential = await upstreamCredential(c.env.DB, upstream, c.env.SECRET);
    if (credential) headers.set("authorization", `Bearer ${credential}`);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return null;
    const text = await response.text();
    const parsed = JSON.parse(text) as { data?: unknown };
    if (!Array.isArray(parsed.data)) return null;
    return new Response(text, {
      headers: { "content-type": "application/json", "x-ominigate-upstream": "1" },
    });
  } catch {
    return null;
  }
}
