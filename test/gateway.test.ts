import { describe, expect, it } from "vitest";
import {
  call,
  createKey,
  createUpstream,
  jsonCall,
  mockUpstream,
  registerAdmin,
  send,
  testEnv,
} from "./helpers";
import { buildUpstreamUrl } from "../src/gateway/proxy";
import { splitModelRoute } from "../src/gateway/proxy";

async function setup(overrides: Record<string, unknown> = {}) {
  const cookie = await registerAdmin();
  const upstream = await createUpstream(cookie, overrides);
  const key = await createKey(cookie);
  return { cookie, upstream, key, headers: { authorization: `Bearer ${key}` } };
}

describe("authentication on /v1", () => {
  it("rejects requests without a key", async () => {
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(status).toBe(401);
    expect(body.error.code).toBe("missing_api_key");
  });

  it("rejects unknown keys", async () => {
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-og-not-a-real-key" },
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(status).toBe(401);
    expect(body.error.code).toBe("invalid_api_key");
  });

  it("accepts x-api-key as an alternative to bearer auth", async () => {
    const { key } = await setup();
    mockUpstream();
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers: { "x-api-key": key },
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(200);
  });

  it("errors clearly when no upstream exists", async () => {
    const cookie = await registerAdmin();
    const key = await createKey(cookie);
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(status).toBe(503);
    expect(body.error.code).toBe("no_upstream");
  });

  it("blocks keys whose owner was disabled", async () => {
    const { cookie, key } = await setup();
    await testEnv.DB.prepare("UPDATE users SET status = 'disabled'").run();
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/models", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(status).toBe(403);
    expect(body.error.code).toBe("account_disabled");
    void cookie;
  });
});

describe("chat completions passthrough", () => {
  it("forwards the request body and relays the response untouched", async () => {
    const { headers } = await setup();
    const payload = {
      id: "chatcmpl-42",
      object: "chat.completion",
      model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "hello" } }],
      usage: { prompt_tokens: 7, completion_tokens: 11 },
    };
    const calls = mockUpstream(() => Response.json(payload));

    const { response, tasks } = await send("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }], temperature: 0.2 }),
    });
    await Promise.all(tasks);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);

    expect(calls).toHaveLength(1);
    const forwarded = calls[0] as Request;
    expect(forwarded.url).toBe("https://upstream.test/v1/chat/completions");
    expect(forwarded.method).toBe("POST");
    const body = (await forwarded.json()) as Record<string, unknown>;
    expect(body.model).toBe("test-model");
    expect(body.temperature).toBe(0.2);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
    // No invented stream options on a non-streaming call.
    expect(body.stream_options).toBeUndefined();
    expect(forwarded.headers.get("authorization")).toBeNull();
  });

  it("attaches the decrypted upstream credential", async () => {
    const { headers } = await setup({ apiKey: "upstream-secret-key" });
    const calls = mockUpstream();
    await call("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect((calls[0] as Request).headers.get("authorization")).toBe("Bearer upstream-secret-key");
  });

  it("relays upstream errors in the OpenAI error envelope", async () => {
    const { headers } = await setup();
    mockUpstream(() =>
      Response.json({ error: { message: "model not found", type: "invalid_request_error" } }, { status: 404 }),
    );

    const { status, body } = await jsonCall<{ error: { message: string; type: string } }>(
      "/v1/chat/completions",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "test-model", messages: [] }),
      },
    );
    expect(status).toBe(404);
    expect(body.error.message).toBe("model not found");
    expect(body.error.type).toBe("invalid_request_error");
  });

  it("turns plain-text upstream failures into JSON errors", async () => {
    const { headers } = await setup();
    mockUpstream(() => new Response("upstream exploded", { status: 500 }));
    const { status, body } = await jsonCall<{ error: { message: string } }>("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(status).toBe(500);
    expect(body.error.message).toContain("upstream exploded");
  });

  it("reports unreachable upstreams as 502", async () => {
    const { headers } = await setup();
    const { vi } = await import("vitest");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("network down")));
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(status).toBe(502);
    expect(body.error.code).toBe("upstream_unreachable");
  });

  it("requires a model field", async () => {
    const { headers } = await setup();
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: [] }),
    });
    expect(status).toBe(400);
    expect(body.error.code).toBe("missing_field");
  });

  it("records usage with token counts from the upstream", async () => {
    const { headers } = await setup();
    mockUpstream();
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });
    expect(response.status).toBe(200);

    const row = await testEnv.DB.prepare("SELECT * FROM usage_logs").first<{
      model: string;
      status: number;
      prompt_tokens: number;
      completion_tokens: number;
      stream: number;
    }>();
    expect(row?.model).toBe("test-model");
    expect(row?.status).toBe(200);
    expect(row?.prompt_tokens).toBe(3);
    expect(row?.completion_tokens).toBe(5);
    expect(row?.stream).toBe(0);

    const keyRow = await testEnv.DB.prepare("SELECT last_used_at FROM api_keys").first<{ last_used_at: string }>();
    expect(keyRow?.last_used_at).toBeTruthy();
  });
});

describe("streaming", () => {
  it("passes SSE bytes through and counts usage", async () => {
    const { headers } = await setup();
    const sse = [
      'data: {"id":"c1","model":"test-model","choices":[{"delta":{"content":"he"}}]}\n\n',
      'data: {"id":"c1","model":"test-model","choices":[{"delta":{"content":"llo"}}]}\n\n',
      'data: {"id":"c1","model":"test-model","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":4}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const calls = mockUpstream(
      () =>
        new Response(sse, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        }),
    );

    const { response, tasks } = await send("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const received = await response.text();
    await Promise.all(tasks);

    expect(received).toBe(sse);

    const forwarded = (await (calls[0] as Request).json()) as Record<string, unknown>;
    expect(forwarded.stream).toBe(true);
    expect(forwarded.stream_options).toEqual({ include_usage: true });

    const row = await testEnv.DB.prepare("SELECT prompt_tokens, completion_tokens, stream FROM usage_logs").first<{
      prompt_tokens: number;
      completion_tokens: number;
      stream: number;
    }>();
    expect(row?.prompt_tokens).toBe(9);
    expect(row?.completion_tokens).toBe(4);
    expect(row?.stream).toBe(1);
  });

  it("keeps client-supplied stream options and adds include_usage", async () => {
    const { headers } = await setup();
    const calls = mockUpstream(() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    const { response, tasks } = await send("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "test-model",
        stream: true,
        stream_options: { custom: "keep-me" },
        messages: [],
      }),
    });
    await response.text();
    await Promise.all(tasks);
    const forwarded = (await (calls[0] as Request).json()) as Record<string, unknown>;
    expect(forwarded.stream_options).toEqual({ custom: "keep-me", include_usage: true });
  });

  it("does not request usage when the upstream disables it", async () => {
    const { headers } = await setup({ streamUsage: false });
    const calls = mockUpstream(() => new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
    const { response, tasks } = await send("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", stream: true, messages: [] }),
    });
    await response.text();
    await Promise.all(tasks);
    const forwarded = (await (calls[0] as Request).json()) as Record<string, unknown>;
    expect(forwarded.stream_options).toBeUndefined();
  });
});

describe("model routing", () => {
  it("answers GET /v1 with usage instructions instead of a 404", async () => {
    const { headers } = await setup();
    const { status, body } = await jsonCall<{ object: string; endpoints: string[] }>("/v1", { headers });
    expect(status).toBe(200);
    expect(body.object).toBe("gateway");
    expect(body.endpoints).toContain("/v1/chat/completions");
  });

  it("lists bare model ids for the key's own upstream", async () => {
    const { headers } = await setup({ models: "alpha, beta" });
    const { body } = await jsonCall<{ object: string; data: { id: string }[] }>("/v1/models", { headers });
    expect(body.object).toBe("list");
    expect(body.data.map((entry) => entry.id).sort()).toEqual(["alpha", "beta"]);
  });

  it("lists other upstreams under their alias", async () => {
    const { cookie, headers } = await setup({ models: "alpha" });
    await createUpstream(cookie, {
      name: "Second",
      alias: "second",
      baseUrl: "https://second.test",
      models: "gamma",
      isDefault: false,
    });

    const { body } = await jsonCall<{ data: { id: string }[] }>("/v1/models", { headers });
    expect(body.data.map((entry) => entry.id).sort()).toEqual(["alpha", "second/gamma"]);
  });

  it("routes alias-prefixed models to the matching upstream and strips the prefix", async () => {
    const { cookie, headers } = await setup({ models: "alpha" });
    await createUpstream(cookie, {
      name: "Second",
      alias: "second",
      baseUrl: "https://second.test",
      models: "gamma",
      isDefault: false,
    });

    const calls = mockUpstream();
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "second/gamma", messages: [] }),
    });
    expect(response.status).toBe(200);

    const forwarded = calls[0] as Request;
    expect(forwarded.url).toBe("https://second.test/v1/chat/completions");
    const body = (await forwarded.json()) as Record<string, unknown>;
    expect(body.model).toBe("gamma");
  });

  it("passes slash-containing model ids through when no alias matches", async () => {
    // `anthropic/claude-3-5-sonnet` is a real model id, not a routing prefix.
    const { headers } = await setup();
    const calls = mockUpstream();
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "anthropic/claude-3-5-sonnet", messages: [] }),
    });
    expect(response.status).toBe(200);
    const forwarded = calls[0] as Request;
    expect(forwarded.url).toBe("https://upstream.test/v1/chat/completions");
    expect(((await forwarded.json()) as { model: string }).model).toBe("anthropic/claude-3-5-sonnet");
  });

  it("gets a single model by id", async () => {
    const { headers } = await setup({ models: "alpha" });
    const found = await jsonCall<{ id: string; object: string }>("/v1/models/alpha", { headers });
    expect(found.status).toBe(200);
    expect(found.body.id).toBe("alpha");

    const missing = await jsonCall("/v1/models/nope", { headers });
    expect(missing.status).toBe(404);
  });
});

describe("generic relay", () => {
  it("relays any other POST route, such as /v1/embeddings", async () => {
    const { headers } = await setup();
    const calls = mockUpstream(() => Response.json({ object: "list", data: [{ embedding: [0.1] }] }));
    const response = await call("/v1/embeddings", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", input: "hello" }),
    });
    expect(response.status).toBe(200);
    expect((calls[0] as Request).url).toBe("https://upstream.test/v1/embeddings");
  });

  it("rejects unsupported methods on unknown routes", async () => {
    const { headers } = await setup();
    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/files", {
      method: "PUT",
      headers,
      body: JSON.stringify({}),
    });
    expect(status).toBe(405);
    expect(body.error.code).toBe("method_not_allowed");
  });
});

describe("url and route helpers", () => {
  it("appends /v1 only when it is missing", () => {
    expect(buildUpstreamUrl("https://api.openai.com", "chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(buildUpstreamUrl("https://api.openai.com/v1", "chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(buildUpstreamUrl("https://proxy.test/workbuddy/v1/", "/chat/completions")).toBe(
      "https://proxy.test/workbuddy/v1/chat/completions",
    );
  });

  it("splits alias/model routes", () => {
    expect(splitModelRoute("gpt-4o")).toEqual({ alias: null, model: "gpt-4o" });
    expect(splitModelRoute("workbuddy/gpt-4o")).toEqual({ alias: "workbuddy", model: "gpt-4o" });
    expect(splitModelRoute("/leading")).toEqual({ alias: null, model: "/leading" });
    expect(splitModelRoute("trailing/")).toEqual({ alias: null, model: "trailing/" });
  });
});
