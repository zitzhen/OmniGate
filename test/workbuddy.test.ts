import { describe, expect, it, vi } from "vitest";
import { createKey, createUpstream, jsonCall, registerAdmin, send, testEnv } from "./helpers";

function mockFetch(handler: (request: Request) => Response | Promise<Response>): Request[] {
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input as string, init);
    calls.push(request);
    return handler(request);
  });
  return calls;
}

/** A minimal WorkBuddy SSE chat response. */
function sseResponse(model: string) {
  return new Response(
    [
      `data: {"id":"c1","model":"${model}","choices":[{"delta":{"content":"hi"}}]}`,
      "",
      `data: {"id":"c1","model":"${model}","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}`,
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\n"),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("WorkBuddy account management API", () => {
  it("imports an access token and stores it encrypted", async () => {
    const cookie = await registerAdmin();
    const { status, body } = await jsonCall<{ account: { id: string; region: string; uid: string; enabled: boolean } }>(
      "/api/workbuddy/accounts",
      {
        method: "POST",
        cookie,
        body: JSON.stringify({
          region: "cn",
          accessToken: "secret-access-token",
          refreshToken: "secret-refresh-token",
          label: "My CN account",
        }),
      },
    );
    expect(status).toBe(201);
    expect(body.account.region).toBe("cn");
    expect(body.account.enabled).toBe(true);

    const row = await testEnv.DB.prepare("SELECT access_token_enc, refresh_token_enc FROM workbuddy_accounts").first<{
      access_token_enc: string;
      refresh_token_enc: string;
    }>();
    expect(row?.access_token_enc).toBeTruthy();
    expect(row?.access_token_enc).not.toContain("secret-access-token");
    expect(row?.refresh_token_enc).not.toContain("secret-refresh-token");

    // The plaintext is never returned by the listing endpoint.
    const listed = await jsonCall<{ accounts: unknown[] }>("/api/workbuddy/accounts", { cookie });
    expect(JSON.stringify(listed.body)).not.toContain("secret-access-token");
  });

  it("lists and deletes accounts scoped to the user", async () => {
    const cookie = await registerAdmin();
    await jsonCall("/api/workbuddy/accounts", {
      method: "POST",
      cookie,
      body: JSON.stringify({ region: "cn", accessToken: "tok" }),
    });
    const { body } = await jsonCall<{ accounts: { id: string }[] }>("/api/workbuddy/accounts", { cookie });
    expect(body.accounts).toHaveLength(1);

    const other = await jsonCall("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "other@example.com", password: "another-good-password" }),
    });
    const otherCookie = (other.response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const otherList = await jsonCall<{ accounts: unknown[] }>("/api/workbuddy/accounts", { cookie: otherCookie });
    expect(otherList.body.accounts).toHaveLength(0);

    await jsonCall(`/api/workbuddy/accounts/${body.accounts[0]?.id}`, { method: "DELETE", cookie });
    const after = await jsonCall<{ accounts: unknown[] }>("/api/workbuddy/accounts", { cookie });
    expect(after.body.accounts).toHaveLength(0);
  });
});

describe("WorkBuddy device-flow login", () => {
  it("starts a login and persists the pending state", async () => {
    const cookie = await registerAdmin();
    const calls = mockFetch(() =>
      Response.json({ code: 0, data: { state: "state-123", authUrl: "https://auth.example.com/go" } }),
    );
    const { status, body } = await jsonCall<{ state: string; authUrl: string }>("/api/workbuddy/login/start", {
      method: "POST",
      cookie,
      body: JSON.stringify({ region: "cn" }),
    });
    expect(status).toBe(200);
    expect(body.state).toBe("state-123");
    expect(body.authUrl).toBe("https://auth.example.com/go");
    expect(calls[0]?.url).toContain("/v2/plugin/auth/state");
    expect(calls[0]?.url).toContain("platform=CLI");

    const row = await testEnv.DB.prepare("SELECT * FROM workbuddy_logins WHERE state = ?").bind("state-123").first();
    expect(row).toBeTruthy();
  });

  it("polls and persists the completed credential", async () => {
    const cookie = await registerAdmin();
    const me = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie });
    await testEnv.DB.prepare(
      "INSERT INTO workbuddy_logins (state, user_id, region, created_at, expires_at) VALUES (?, ?, 'cn', ?, ?)",
    )
      .bind("state-123", me.body.user.id, new Date().toISOString(), new Date(Date.now() + 600000).toISOString())
      .run();

    const payload = { uid: "u123", enterpriseId: "e1" };
    const token = `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    mockFetch(() =>
      Response.json({
        code: 0,
        data: { accessToken: token, refreshToken: "rt", expiresAt: 2000000000, domain: "www.codebuddy.cn" },
      }),
    );

    const { status, body } = await jsonCall<{ status: string; account: { uid: string; region: string } }>(
      "/api/workbuddy/login/poll?state=state-123",
      { cookie },
    );
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.account.uid).toBe("u123");
    expect(body.account.region).toBe("cn");
  });
});

describe("WorkBuddy gateway routing", () => {
  it("routes a WorkBuddy-kind upstream through the private chat endpoint with impersonation headers", async () => {
    const cookie = await registerAdmin();
    // Import a CN account first.
    await jsonCall("/api/workbuddy/accounts", {
      method: "POST",
      cookie,
      body: JSON.stringify({ region: "cn", accessToken: "wb-access-token", uid: "u42" }),
    });
    // Create a WorkBuddy-kind upstream as default.
    await createUpstream(cookie, {
      name: "WorkBuddy CN",
      alias: "workbuddy",
      baseUrl: "https://copilot.tencent.com",
      models: "",
      kind: "workbuddy",
      isDefault: true,
    });
    const key = await createKey(cookie);

    const calls = mockFetch(() => sseResponse("deepseek-chat"));
    const { response, tasks } = await send("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    await Promise.all(tasks);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toContain("data: [DONE]");

    expect(calls).toHaveLength(1);
    const forwarded = calls[0] as Request;
    expect(forwarded.url).toBe("https://copilot.tencent.com/v2/chat/completions");
    expect(forwarded.headers.get("authorization")).toBe("Bearer wb-access-token");
    expect(forwarded.headers.get("x-ide-type")).toBe("WorkBuddy");
    expect(forwarded.headers.get("x-product")).toBe("SaaS");
    expect(forwarded.headers.get("x-user-id")).toBe("u42");

    const body = (await forwarded.json()) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.model).toBe("deepseek-chat");
  });

  it("returns 503 when no WorkBuddy account is configured", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie, {
      name: "WB",
      alias: "workbuddy",
      baseUrl: "https://copilot.tencent.com",
      models: "",
      kind: "workbuddy",
      isDefault: true,
    });
    const key = await createKey(cookie);

    const { status, body } = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(status).toBe(503);
    expect(body.error.code).toBe("no_workbuddy_account");
  });

  it("lists the live catalogue for a WorkBuddy upstream", async () => {
    const cookie = await registerAdmin();
    await jsonCall("/api/workbuddy/accounts", {
      method: "POST",
      cookie,
      body: JSON.stringify({ region: "cn", accessToken: "tok", uid: "u42" }),
    });
    await createUpstream(cookie, {
      name: "WB",
      alias: "workbuddy",
      baseUrl: "https://copilot.tencent.com",
      models: "",
      kind: "workbuddy",
      isDefault: true,
    });
    const key = await createKey(cookie);

    mockFetch((request) => {
      if (request.url.includes("/v3/config")) {
        return Response.json({
          data: {
            agents: [{ name: "cli", models: ["deepseek-chat"] }],
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat", maxInputTokens: 1000, maxOutputTokens: 500 }],
          },
        });
      }
      return sseResponse("deepseek-chat");
    });

    const { status, body } = await jsonCall<{ object: string; data: { id: string }[] }>("/v1/models", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(status).toBe(200);
    expect(body.object).toBe("list");
    expect(body.data.map((entry) => entry.id)).toContain("deepseek-chat");
  });
});

