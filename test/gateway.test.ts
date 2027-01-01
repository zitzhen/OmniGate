import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminFetch, apiFetch, resetDb } from "./helpers";

beforeEach(async () => {
  await resetDb();
  // Clean DO accounts between tests
  for (const region of ["cn", "global"] as const) {
    const stub = env.POOL.get(env.POOL.idFromName(region));
    for (const acc of await stub.listAccounts()) {
      await stub.removeAccount(acc.id);
    }
  }
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.deactivate();
});

async function mintKey(name = "test-key", upstreamAlias: string | null = null): Promise<string> {
  const res = await adminFetch("/keys", {
    method: "POST",
    body: JSON.stringify({ name, upstream_alias: upstreamAlias }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { plaintext: string };
  return data.plaintext;
}

describe("Admin auth, API keys, and generic OpenAI proxy", () => {
  it("rejects unauthorized admin requests and invalid API keys", async () => {
    const r1 = await SELF.fetch("https://omnigate.test/admin/api/ping");
    expect(r1.status).toBe(401);

    const r2 = await apiFetch("/models", "sk-og-invalid");
    expect(r2.status).toBe(401);
  });

  it("routes generic OpenAI upstream and logs encrypted conversation in D1", async () => {
    const upRes = await adminFetch("/upstreams", {
      method: "POST",
      body: JSON.stringify({
        alias: "demo",
        base_url: "https://mock-openai.example",
        api_key: "sk-upstream-secret",
        is_default: true,
      }),
    });
    expect(upRes.status).toBe(201);

    const key = await mintKey("generic-client");

    fetchMock
      .get("https://mock-openai.example")
      .intercept({ path: "/v1/chat/completions", method: "POST" })
      .reply(
        200,
        JSON.stringify({
          id: "chatcmpl-gen",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Hi from mock!" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
        { headers: { "content-type": "application/json" } },
      );

    const chatRes = await apiFetch("/chat/completions", key, {
      method: "POST",
      body: JSON.stringify({
        model: "demo/gpt-4o-mini",
        messages: [{ role: "user", content: "Secret user prompt" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const body = (await chatRes.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe("Hi from mock!");

    // Give ctx.waitUntil a moment to flush the encrypted D1 write
    await new Promise((r) => setTimeout(r, 50));

    // Verify D1 stores encrypted blob (not plaintext) and admin API decrypts it
    const rawRow = await env.DB.prepare("SELECT id, request_enc, response_enc FROM conversations LIMIT 1").first<{
      id: string;
      request_enc: string;
      response_enc: string;
    }>();
    expect(rawRow).toBeTruthy();
    expect(rawRow!.request_enc.startsWith("v1:")).toBe(true);
    expect(rawRow!.request_enc).not.toContain("Secret user prompt");

    const detailRes = await adminFetch(`/conversations/${rawRow!.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      conversation: {
        api_key_id: string | null;
        api_key_name: string | null;
        api_key_hint: string | null;
        request: { messages: { content: string }[] };
        prompt_tokens: number;
      };
    };
    expect(detail.conversation.request.messages[0]?.content).toBe("Secret user prompt");
    expect(detail.conversation.prompt_tokens).toBe(10);
    expect(detail.conversation.api_key_name).toBe("generic-client");
    expect(detail.conversation.api_key_hint).toMatch(/^sk-og-/);

    // Filter conversations by api_key_id
    const listFiltered = (await (
      await adminFetch(`/conversations?api_key_id=${encodeURIComponent(detail.conversation.api_key_id!)}`)
    ).json()) as { items: { api_key_name: string | null }[]; total: number };
    expect(listFiltered.total).toBe(1);
    expect(listFiltered.items[0]?.api_key_name).toBe("generic-client");

    // Aperture HTML render endpoint returns self-contained HTML with rendered turns and API key attribution
    const renderRes = await adminFetch(`/conversations/${rawRow!.id}/render?theme=editorial&redact=true`);
    expect(renderRes.status).toBe(200);
    expect(renderRes.headers.get("content-type")).toContain("text/html");
    const html = await renderRes.text();
    expect(html.toLowerCase()).toContain("<!doctype html>");
    expect(html).toContain("Aperture");
    expect(html).toContain("generic-client");
    expect(html).toContain("Secret user prompt");
    expect(html).toContain("Hi from mock!");

    // Manual single delete works
    const delRes = await adminFetch(`/conversations/${rawRow!.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const afterList = (await (await adminFetch("/conversations")).json()) as { total: number };
    expect(afterList.total).toBe(0);
  });

  it("toggles 30-day retention switch and compact units via settings API", async () => {
    const get1 = (await (await adminFetch("/settings")).json()) as {
      settings: { logRetentionEnabled: boolean; logRetentionDays: number; compactTokenUnits: boolean };
    };
    expect(get1.settings.logRetentionEnabled).toBe(true);
    expect(get1.settings.logRetentionDays).toBe(30);
    expect(get1.settings.compactTokenUnits).toBe(true);

    const patch = (await (
      await adminFetch("/settings", {
        method: "PATCH",
        body: JSON.stringify({ logRetentionEnabled: false, logRetentionDays: 60, compactTokenUnits: false }),
      })
    ).json()) as { settings: { logRetentionEnabled: boolean; logRetentionDays: number; compactTokenUnits: boolean } };
    expect(patch.settings.logRetentionEnabled).toBe(false);
    expect(patch.settings.logRetentionDays).toBe(60);
    expect(patch.settings.compactTokenUnits).toBe(false);
  });

  it("filters conversations by error status, status class, exact code, and error message keyword", async () => {
    const keyA = await mintKey("err-filter-a");
    const keyB = await mintKey("err-filter-b");
    const keysRes = (await (await adminFetch("/keys")).json()) as {
      keys: { id: string; name: string }[];
    };
    const keyAId = keysRes.keys.find((k) => k.name === "err-filter-a")!.id;
    const keyBId = keysRes.keys.find((k) => k.name === "err-filter-b")!.id;
    expect(keyA).toMatch(/^sk-og-/);
    expect(keyB).toMatch(/^sk-og-/);

    const rows = [
      { id: "c-ok", apiKeyId: keyAId, upstream: "demo", model: "gpt-4o", status: 200, error: null, createdAt: "2027-01-01T00:00:01.000Z" },
      { id: "c-429", apiKeyId: keyAId, upstream: "demo", model: "gpt-4o", status: 429, error: "rate_limit_exceeded: slow down", createdAt: "2027-01-01T00:00:02.000Z" },
      { id: "c-502", apiKeyId: keyBId, upstream: "wb-cn", model: "deepseek-v4", status: 502, error: "Upstream fetch error: timeout", createdAt: "2027-01-01T00:00:03.000Z" },
      { id: "c-402", apiKeyId: keyBId, upstream: "wb-cn", model: "deepseek-v4", status: 402, error: "积分不足", createdAt: "2027-01-01T00:00:04.000Z" },
      { id: "c-200-err", apiKeyId: keyAId, upstream: "demo", model: "gpt-4o", status: 200, error: "partial stream_error", createdAt: "2027-01-01T00:00:05.000Z" },
    ];
    for (const r of rows) {
      await env.DB.prepare(
        `INSERT INTO conversations (
          id, api_key_id, upstream, model, request_enc, status, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(r.id, r.apiKeyId, r.upstream, r.model, "v1:stub.stub", r.status, r.error, r.createdAt)
        .run();
    }

    type ConvListResp = { items: { id: string; status: number; error: string | null }[]; total: number; error_count: number };

    // All records report total=5 and error_count=4
    const all = (await (await adminFetch("/conversations")).json()) as ConvListResp;
    expect(all.total).toBe(5);
    expect(all.error_count).toBe(4);

    // status=error and errors_only=true return status>=400 OR non-empty error
    const errOnly = (await (await adminFetch("/conversations?status=error")).json()) as ConvListResp;
    expect(errOnly.items.map((x) => x.id)).toEqual(["c-200-err", "c-402", "c-502", "c-429"]);
    expect(errOnly.total).toBe(4);
    expect(errOnly.error_count).toBe(4);

    const errFlag = (await (await adminFetch("/conversations?errors_only=true")).json()) as ConvListResp;
    expect(errFlag.total).toBe(4);

    // status=ok excludes status>=400 and rows with error messages
    const okOnly = (await (await adminFetch("/conversations?status=ok")).json()) as ConvListResp;
    expect(okOnly.items.map((x) => x.id)).toEqual(["c-ok"]);
    expect(okOnly.error_count).toBe(0);

    // 4xx / 5xx / exact code filters
    const fourXx = (await (await adminFetch("/conversations?status=4xx")).json()) as ConvListResp;
    expect(fourXx.items.map((x) => x.id)).toEqual(["c-402", "c-429"]);

    const fiveXx = (await (await adminFetch("/conversations?status=5xx")).json()) as ConvListResp;
    expect(fiveXx.items.map((x) => x.id)).toEqual(["c-502"]);

    const code429 = (await (await adminFetch("/conversations?status=429")).json()) as ConvListResp;
    expect(code429.items.map((x) => x.id)).toEqual(["c-429"]);

    // Error text substring filter (including literal underscore escaping) and composition with upstream/api_key_id
    const byErrorText = (await (
      await adminFetch("/conversations?error=rate_limit")
    ).json()) as ConvListResp;
    expect(byErrorText.items.map((x) => x.id)).toEqual(["c-429"]);

    const byWrongUnderscore = (await (
      await adminFetch("/conversations?error=rateXlimit")
    ).json()) as ConvListResp;
    expect(byWrongUnderscore.total).toBe(0);

    const combined = (await (
      await adminFetch(`/conversations?status=error&upstream=wb-cn&api_key_id=${encodeURIComponent(keyBId)}&error=${encodeURIComponent("积分")}`)
    ).json()) as ConvListResp;
    expect(combined.items.map((x) => x.id)).toEqual(["c-402"]);

    // Invalid status filter returns 400
    const badStatus = await adminFetch("/conversations?status=bogus");
    expect(badStatus.status).toBe(400);
  });
});

describe("WorkBuddy multi-account failover, session affinity, and stream:false aggregation", () => {
  it("fails over from account 1 (402 hard_credit) to account 2 and aggregates stream:false", async () => {
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "tok-1", uid: "u1", nickname: "acc1" }),
    });
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "tok-2", uid: "u2", nickname: "acc2" }),
    });

    const key = await mintKey("wb-client", "wb-cn");

    // Account 1 fails with 402 hard_credit
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({
        path: "/v2/chat/completions",
        method: "POST",
        headers: { authorization: "Bearer tok-1" },
      })
      .reply(402, JSON.stringify({ msg: "积分不足" }), {
        headers: { "content-type": "application/json" },
      });

    // Account 2 succeeds with SSE
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({
        path: "/v2/chat/completions",
        method: "POST",
        headers: { authorization: "Bearer tok-2" },
      })
      .reply(
        200,
        [
          'data: {"id":"wb-1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"Recovered!"}}]}\n\n',
          'data: {"id":"wb-1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    // Non-streaming request should succeed via failover AND return standard JSON
    const res = await apiFetch("/chat/completions", key, {
      method: "POST",
      headers: { "x-session-id": "sess-alpha" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      object: string;
      choices: { message: { content: string } }[];
    };
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0]?.message.content).toBe("Recovered!");

    // Account 1 should now be cooling down in DO
    const listRes = (await (await adminFetch("/workbuddy/cn/accounts")).json()) as {
      accounts: { id: string; cooling: boolean; failStreak: number }[];
    };
    const acc1 = listRes.accounts.find((a) => a.id === "u1:");
    const acc2 = listRes.accounts.find((a) => a.id === "u2:");
    expect(acc1?.cooling).toBe(true);
    expect(acc1?.failStreak).toBe(1);
    expect(acc2?.cooling).toBe(false);
  });

  it("supports browser device-flow login and auto-imports account into DO", async () => {
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/plugin/auth/state?platform=CLI", method: "POST" })
      .reply(
        200,
        JSON.stringify({
          code: 0,
          data: { state: "st-123", authUrl: "https://www.codebuddy.cn/auth?state=st-123" },
        }),
      );

    const startRes = await adminFetch("/workbuddy/cn/login", { method: "POST" });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { state: string; authUrl: string };
    expect(started.state).toBe("st-123");

    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/plugin/auth/token?state=st-123", method: "GET" })
      .reply(
        200,
        JSON.stringify({
          code: 0,
          data: { accessToken: "live-access-tok", refreshToken: "live-refresh-tok", domain: "codebuddy.cn" },
        }),
      );

    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/plugin/login/account?state=st-123", method: "GET" })
      .reply(200, JSON.stringify({ code: 0, data: { nickname: "Alice" } }));

    const pollRes = await adminFetch("/workbuddy/cn/login/st-123");
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { status: string; account: { nickname: string } };
    expect(polled.status).toBe("ok");
    expect(polled.account.nickname).toBe("Alice");
  });

  it("retries intercepted in place without cooling down and preserves session affinity", async () => {
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "tok-sticky-1", uid: "s1" }),
    });
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "tok-sticky-2", uid: "s2" }),
    });
    const key = await mintKey("wb-sticky", "wb-cn");

    // First attempt returns intercepted (400), retry on SAME account succeeds
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({
        path: "/v2/chat/completions",
        method: "POST",
        headers: { authorization: "Bearer tok-sticky-1" },
      })
      .reply(400, JSON.stringify({ displayMsg: { zh: "请求被拦截，请重新发送" } }), {
        headers: { "content-type": "application/json" },
      });

    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({
        path: "/v2/chat/completions",
        method: "POST",
        headers: { authorization: "Bearer tok-sticky-1" },
      })
      .reply(
        200,
        'data: {"id":"r1","model":"m","choices":[{"index":0,"delta":{"content":"ok1"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    // Second request with same x-session-id MUST stick to tok-sticky-1 (not rotate to tok-sticky-2)
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({
        path: "/v2/chat/completions",
        method: "POST",
        headers: { authorization: "Bearer tok-sticky-1" },
      })
      .reply(
        200,
        'data: {"id":"r2","model":"m","choices":[{"index":0,"delta":{"content":"ok2"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    const r1 = await apiFetch("/chat/completions", key, {
      method: "POST",
      headers: { "x-session-id": "sticky-session-1" },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "1" }] }),
    });
    expect(r1.status).toBe(200);

    const r2 = await apiFetch("/chat/completions", key, {
      method: "POST",
      headers: { "x-session-id": "sticky-session-1" },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "2" }] }),
    });
    expect(r2.status).toBe(200);

    // Account s1 must NOT be cooling down after intercepted
    const listRes = (await (await adminFetch("/workbuddy/cn/accounts")).json()) as {
      accounts: { id: string; cooling: boolean }[];
    };
    expect(listRes.accounts.find((a) => a.id === "s1:")?.cooling).toBe(false);
  });

  it("falls back to copilot.tencent.com when www.codebuddy.cn billing fails for CN credits", async () => {
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "tok-cn-credits", uid: "u-cn" }),
    });

    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v3/config", method: "GET" })
      .reply(
        200,
        JSON.stringify({
          data: {
            agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }],
            models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek", maxInputTokens: 64000 }],
          },
        }),
      );

    // Primary billingBase (www.codebuddy.cn) fails with 403/HTML
    fetchMock
      .get("https://www.codebuddy.cn")
      .intercept({ path: "/v2/billing/meter/get-user-resource", method: "POST" })
      .reply(403, "<html><title>Forbidden</title></html>");

    // Fallback chatBase (copilot.tencent.com) returns CN credits
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/billing/meter/get-user-resource", method: "POST" })
      .reply(
        200,
        JSON.stringify({
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageName: "Free",
                    CycleCapacitySize: "200",
                    CycleCapacityRemain: "150",
                    CycleCapacityUsed: "50",
                  },
                ],
              },
            },
          },
        }),
      );

    const refreshRes = await adminFetch("/workbuddy/cn/refresh", { method: "POST" });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      modelCount: number;
      credits: { ok: number; failed: number };
    };
    expect(refreshed.modelCount).toBe(1);
    expect(refreshed.credits.ok).toBe(1);

    const listRes = (await (await adminFetch("/workbuddy/cn/accounts")).json()) as {
      accounts: { id: string; credits?: { remaining?: number; total?: number }; creditsError: string }[];
    };
    const acc = listRes.accounts.find((a) => a.id === "u-cn:");
    expect(acc?.credits?.remaining).toBe(150);
    expect(acc?.credits?.total).toBe(200);
    expect(acc?.creditsError).toBe("");
  });
});

describe("Per-API-key concurrency, token quota, and credit/balance limits", () => {
  it("enforces concurrency limit via KeyGuardDO, token quota, and credit balance with top-up/reset", async () => {
    await adminFetch("/upstreams", {
      method: "POST",
      body: JSON.stringify({
        alias: "billing-demo",
        base_url: "https://mock-billing.example",
        api_key: "sk-up",
        is_default: true,
      }),
    });

    // Create a key with max_concurrency=1, token_limit=500, credit_limit=0.01, rate=1000 per 1M tokens
    const createRes = await adminFetch("/keys", {
      method: "POST",
      body: JSON.stringify({
        name: "limited-client",
        max_concurrency: 1,
        token_limit: 500,
        daily_token_limit: 500,
        credit_limit: 0.01,
        credit_per_million_tokens: 1000,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { key: { id: string }; plaintext: string };

    // 1. Concurrency test: hold the single slot in KeyGuardDO, verify request returns 429
    const guard = env.KEY_GUARD.get(env.KEY_GUARD.idFromName(created.key.id));
    const held = await guard.acquire(1);
    expect(held.ok).toBe(true);

    const blockedConc = await apiFetch("/chat/completions", created.plaintext, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(blockedConc.status).toBe(429);
    const concErr = (await blockedConc.json()) as { error: { code: string } };
    expect(concErr.error.code).toBe("concurrency_limit_exceeded");

    if (held.ok) await guard.release(held.leaseId);

    // 2. Successful call consumes 100 tokens -> 0.1 credits (exceeds credit_limit 0.01)
    fetchMock
      .get("https://mock-billing.example")
      .intercept({ path: "/v1/chat/completions", method: "POST" })
      .reply(
        200,
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
        }),
        { headers: { "content-type": "application/json" } },
      );

    const okRes = await apiFetch("/chat/completions", created.plaintext, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(okRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));

    // Verify usage recorded and concurrency slot released
    expect((await guard.status()).active).toBe(0);

    // 3. Next request should be rejected with 402 credit_limit_exceeded
    const blockedCredit = await apiFetch("/chat/completions", created.plaintext, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "again" }] }),
    });
    expect(blockedCredit.status).toBe(402);
    const creditErr = (await blockedCredit.json()) as { error: { code: string } };
    expect(creditErr.error.code).toBe("credit_limit_exceeded");

    // 4. Top up credits and lower token_limit to 100 -> should now reject with 429 token_limit_exceeded
    await adminFetch(`/keys/${created.key.id}/usage`, {
      method: "POST",
      body: JSON.stringify({ addCredits: 10 }),
    });
    await adminFetch(`/keys/${created.key.id}`, {
      method: "PATCH",
      body: JSON.stringify({ token_limit: 100 }),
    });

    const blockedTokens = await apiFetch("/chat/completions", created.plaintext, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "again" }] }),
    });
    expect(blockedTokens.status).toBe(429);
    const tokErr = (await blockedTokens.json()) as { error: { code: string } };
    expect(tokErr.error.code).toBe("token_limit_exceeded");

    // 5. Resetting usage unlocks the key
    const resetRes = await adminFetch(`/keys/${created.key.id}/usage`, {
      method: "POST",
      body: JSON.stringify({ resetTokens: true, resetDaily: true, resetCredits: true }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as { key: { tokens_used: number; credits_used: number } };
    expect(resetBody.key.tokens_used).toBe(0);
    expect(resetBody.key.credits_used).toBe(0);
  });
});
