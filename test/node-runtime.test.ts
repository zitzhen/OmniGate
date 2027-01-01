import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeRuntime, type NodeRuntime } from "../src/node/runtime";

const ADMIN_KEY = "node-test-admin-secret";
const SECRET = "node-test-encryption-secret-32bytes!!";
const MIGRATIONS_DIR = path.resolve(process.cwd(), "migrations");
const PUBLIC_DIR = path.resolve(process.cwd(), "public");

let tempDir: string;
let runtime: NodeRuntime;

function adminRequest(route: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${ADMIN_KEY}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return Promise.resolve(runtime.fetch(new Request(`http://omnigate.local/admin/api${route}`, { ...init, headers })));
}

function apiRequest(route: string, apiKey: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return Promise.resolve(runtime.fetch(new Request(`http://omnigate.local/v1${route}`, { ...init, headers })));
}

function bootRuntime(dir: string): NodeRuntime {
  return createNodeRuntime({
    dataDir: dir,
    migrationsDir: MIGRATIONS_DIR,
    publicDir: PUBLIC_DIR,
    adminKey: ADMIN_KEY,
    secret: SECRET,
    cronIntervalMs: 0,
  });
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "omnigate-node-test-"));
  runtime = bootRuntime(tempDir);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await runtime.close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Node 24 SQLite runtime adapter", () => {
  it("applies migrations idempotently and serves healthz + static SPA assets safely", async () => {
    expect(runtime.appliedMigrations).toEqual(["0001_init.sql", "0002_key_limits.sql"]);

    // Health check
    const health = await runtime.fetch(new Request("http://omnigate.local/healthz"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, service: "omnigate" });

    // Admin auth guard
    const unauth = await runtime.fetch(new Request("http://omnigate.local/admin/api/ping"));
    expect(unauth.status).toBe(401);
    const authed = await adminRequest("/ping");
    expect(authed.status).toBe(200);

    // Static assets & SPA fallback
    const rootRes = await runtime.fetch(new Request("http://omnigate.local/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(await rootRes.text()).toContain("OmniGate");

    const jsRes = await runtime.fetch(new Request("http://omnigate.local/app.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");

    const spaRes = await runtime.fetch(new Request("http://omnigate.local/some/deep/spa/path"));
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("content-type")).toContain("text/html");

    // Path traversal blocked (encoded slash reaches decodeURIComponent -> 403)
    const traversal = await runtime.fetch(new Request("http://omnigate.local/%2e%2e%2fpackage.json"));
    expect(traversal.status).toBe(403);

    // URL-normalized traversal must never leak workspace files
    const normalizedTraversal = await runtime.fetch(new Request("http://omnigate.local/%2e%2e/package.json"));
    expect(await normalizedTraversal.text()).not.toContain('"devDependencies"');

    // Restart on the same dataDir skips already-applied migrations
    await runtime.close();
    runtime = bootRuntime(tempDir);
    expect(runtime.appliedMigrations).toEqual([]);
  });

  it("proxies generic OpenAI upstream, logs encrypted conversation, renders Aperture HTML, and flushes on close", async () => {
    const upRes = await adminRequest("/upstreams", {
      method: "POST",
      body: JSON.stringify({
        alias: "local-demo",
        base_url: "https://upstream.invalid",
        api_key: "sk-up-secret",
        is_default: true,
      }),
    });
    expect(upRes.status).toBe(201);

    const keyRes = await adminRequest("/keys", {
      method: "POST",
      body: JSON.stringify({ name: "docker-client", max_concurrency: 1 }),
    });
    expect(keyRes.status).toBe(201);
    const { plaintext: apiKey, key: keyRow } = (await keyRes.json()) as {
      plaintext: string;
      key: { id: string };
    };

    // Hold concurrency slot -> verify 429 from LocalKeyGuardNamespace
    const guard = runtime.env.KEY_GUARD.get(runtime.env.KEY_GUARD.idFromName(keyRow.id));
    const held = await guard.acquire(1);
    expect(held.ok).toBe(true);

    const blocked = await apiRequest("/chat/completions", apiKey, {
      method: "POST",
      body: JSON.stringify({ model: "local-demo/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(blocked.status).toBe(429);
    if (held.ok) await guard.release(held.leaseId);

    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-node-1",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "Hello from Node SQLite!" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const chatRes = await apiRequest("/chat/completions", apiKey, {
      method: "POST",
      body: JSON.stringify({
        model: "local-demo/gpt-4o",
        messages: [{ role: "user", content: "Top secret local prompt" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Flush waitUntil background writes before inspecting SQLite
    await runtime.flushBackground();

    const rawRow = await runtime.env.DB.prepare("SELECT id, request_enc FROM conversations LIMIT 1").first<{
      id: string;
      request_enc: string;
    }>();
    expect(rawRow).toBeTruthy();
    expect(rawRow!.request_enc.startsWith("v1:")).toBe(true);
    expect(rawRow!.request_enc).not.toContain("Top secret local prompt");

    const detailRes = await adminRequest(`/conversations/${rawRow!.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      conversation: { request: { messages: { content: string }[] }; prompt_tokens: number };
    };
    expect(detail.conversation.request.messages[0]?.content).toBe("Top secret local prompt");
    expect(detail.conversation.prompt_tokens).toBe(12);

    const renderRes = await adminRequest(`/conversations/${rawRow!.id}/render?theme=dark`);
    expect(renderRes.status).toBe(200);
    const html = await renderRes.text();
    expect(html.toLowerCase()).toContain("<!doctype html>");
    expect(html).toContain("Hello from Node SQLite!");

    // Persist across runtime restart
    await runtime.close();
    runtime = bootRuntime(tempDir);
    const afterRestart = (await (await adminRequest("/conversations")).json()) as { total: number };
    expect(afterRestart.total).toBe(1);
  });

  it("isolates WorkBuddy cn/global pools, fails over, persists state across restart, and deduplicates concurrent token refreshes", async () => {
    await adminRequest("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "cn-tok-1", uid: "cn1", nickname: "CN-1" }),
    });
    await adminRequest("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "cn-tok-2", uid: "cn2", nickname: "CN-2" }),
    });
    await adminRequest("/workbuddy/global/accounts", {
      method: "POST",
      body: JSON.stringify({
        accessToken: "ai-expiring",
        refreshToken: "ai-refresh-1",
        uid: "ai1",
        nickname: "AI-1",
        expiresAt: Date.now() + 60_000, // expiring soon (< 10 min)
      }),
    });

    // Verify cn and global pools are strictly isolated
    const cnList = (await (await adminRequest("/workbuddy/cn/accounts")).json()) as { accounts: { id: string }[] };
    const aiList = (await (await adminRequest("/workbuddy/global/accounts")).json()) as { accounts: { id: string }[] };
    expect(cnList.accounts.map((a) => a.id)).toEqual(["cn1:", "cn2:"]);
    expect(aiList.accounts.map((a) => a.id)).toEqual(["ai1:"]);

    const keyRes = await adminRequest("/keys", {
      method: "POST",
      body: JSON.stringify({ name: "wb-node-client", upstream_alias: "wb-cn" }),
    });
    const { plaintext: apiKey } = (await keyRes.json()) as { plaintext: string };

    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/v2/plugin/auth/token/refresh")) {
          refreshCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(
            JSON.stringify({
              data: { accessToken: "ai-fresh-token", refreshToken: "ai-refresh-2", expiresIn: 7200 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (headers.get("authorization") === "Bearer cn-tok-1") {
          return new Response(JSON.stringify({ msg: "积分不足" }), {
            status: 402,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          [
            'data: {"id":"wb-node","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"Failover OK"}}]}\n\n',
            'data: {"id":"wb-node","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
            "data: [DONE]\n\n",
          ].join(""),
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );
      }),
    );

    // Failover from cn1 (402) to cn2
    const chatRes = await apiRequest("/chat/completions", apiKey, {
      method: "POST",
      headers: { "x-session-id": "sess-node-1" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const json = (await chatRes.json()) as { choices: { message: { content: string } }[] };
    expect(json.choices[0]?.message.content).toBe("Failover OK");

    // Concurrent acquire on expiring global account must deduplicate refresh into a single HTTP call
    const globalPool = runtime.env.POOL.get(runtime.env.POOL.idFromName("global"));
    const [acq1, acq2] = await Promise.all([
      globalPool.acquire("s-a"),
      globalPool.acquire("s-b"),
    ]);
    expect(refreshCalls).toBe(1);
    expect(acq1?.credential.accessToken).toBe("ai-fresh-token");
    expect(acq2?.credential.accessToken).toBe("ai-fresh-token");

    // Restart and verify account cooldown + refreshed token persisted in pool-*.db
    await runtime.close();
    runtime = bootRuntime(tempDir);

    const cnAfter = (await (await adminRequest("/workbuddy/cn/accounts")).json()) as {
      accounts: { id: string; cooling: boolean }[];
    };
    expect(cnAfter.accounts.find((a) => a.id === "cn1:")?.cooling).toBe(true);
    expect(cnAfter.accounts.find((a) => a.id === "cn2:")?.cooling).toBe(false);

    const globalAfter = runtime.env.POOL.get(runtime.env.POOL.idFromName("global"));
    const acqAfter = await globalAfter.acquire("s-c");
    expect(acqAfter?.credential.accessToken).toBe("ai-fresh-token");
  });

  it("prunes expired conversations and expired workbuddy_logins via runCron", async () => {
    const oldIso = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
    const recentIso = new Date().toISOString();

    await runtime.env.DB.prepare(
      `INSERT INTO conversations (
        id, upstream, model, request_enc, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind("old-conv", "demo", "m", "v1:a.b", 200, oldIso)
      .run();
    await runtime.env.DB.prepare(
      `INSERT INTO conversations (
        id, upstream, model, request_enc, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind("new-conv", "demo", "m", "v1:a.b", 200, recentIso)
      .run();
    await runtime.env.DB.prepare(
      "INSERT INTO workbuddy_logins (state, region, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
      .bind("expired-state", "cn", oldIso, oldIso)
      .run();

    await runtime.runCron();

    const remainingConvs = await runtime.env.DB.prepare("SELECT id FROM conversations").all<{ id: string }>();
    expect(remainingConvs.results?.map((r) => r.id)).toEqual(["new-conv"]);

    const remainingLogins = await runtime.env.DB.prepare("SELECT state FROM workbuddy_logins").all<{ state: string }>();
    expect(remainingLogins.results).toEqual([]);
  });

  it("filters conversations by error status and error message keyword on Node SQLite", async () => {
    const entries = [
      { id: "n-ok", upstream: "demo", model: "gpt-4o", status: 200, error: null, createdAt: "2027-01-01T00:00:01.000Z" },
      { id: "n-429", upstream: "demo", model: "gpt-4o", status: 429, error: "rate_limit_exceeded", createdAt: "2027-01-01T00:00:02.000Z" },
      { id: "n-502", upstream: "wb-cn", model: "deepseek-v4", status: 502, error: "Upstream fetch error: ECONNRESET", createdAt: "2027-01-01T00:00:03.000Z" },
    ];
    for (const e of entries) {
      await runtime.env.DB.prepare(
        `INSERT INTO conversations (
          id, upstream, model, request_enc, status, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(e.id, e.upstream, e.model, "v1:a.b", e.status, e.error, e.createdAt)
        .run();
    }

    const errOnly = (await (await adminRequest("/conversations?status=error")).json()) as {
      items: { id: string }[];
      total: number;
      error_count: number;
    };
    expect(errOnly.items.map((x) => x.id)).toEqual(["n-502", "n-429"]);
    expect(errOnly.total).toBe(2);
    expect(errOnly.error_count).toBe(2);

    const fiveXx = (await (await adminRequest("/conversations?status=5xx&error=ECONNRESET")).json()) as {
      items: { id: string }[];
      total: number;
    };
    expect(fiveXx.items.map((x) => x.id)).toEqual(["n-502"]);

    const okOnly = (await (await adminRequest("/conversations?status=ok")).json()) as {
      items: { id: string }[];
      total: number;
    };
    expect(okOnly.items.map((x) => x.id)).toEqual(["n-ok"]);

    const invalid = await adminRequest("/conversations?status=999");
    expect(invalid.status).toBe(400);
  });
});
