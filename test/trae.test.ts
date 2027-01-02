import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyTraeError, mapTraeReasoningEffort } from "../src/trae/protocol";
import { probeAndTranslateTraeSse } from "../src/trae/sse";
import {
  decryptStorageValue,
  encryptStorageValue,
  parseImportedCredential,
} from "../src/trae/tc-decrypt";
import {
  convertOpenAiMessagesForTrae,
  createToolBufferState,
  feedToolBuffer,
} from "../src/trae/tools";
import { adminFetch, apiFetch, resetDb } from "./helpers";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64url = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig123`;
}

function makeTraeSseBody(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

const SAMPLE_CATALOG_RESPONSE = {
  function_configs: [
    {
      function: "chat_v3",
      config_info_list: [
        {
          config_name: "Doubao-Seed-2.1-Pro",
          config_switch: true,
          is_invisible_to_user: false,
          is_default: true,
          display_config: { display_name: "Doubao Seed 2.1 Pro", multimodal: false, is_custom_model: false },
          display_contact_config: JSON.stringify({ access: { enable: true, data: { identity_list: [0, 1] } } }),
          reasoning_effort_config: { options: ["light", "medium", "high", "extra_high"], default_level: "medium" },
          model_detail_list: [
            { model_name: "doubao_seed_21_pro__dev", prompt_max_tokens: 200000, max_tokens: 16384 },
          ],
        },
        {
          config_name: "glm-5.4-vip",
          config_switch: true,
          display_config: { display_name: "GLM 5.4 VIP" },
          display_contact_config: JSON.stringify({ access: { enable: true, data: { identity_list: [5] } } }),
          model_detail_list: [{ model_name: "glm_54__dev", max_tokens: 8192 }],
        },
        {
          config_name: "title_generation",
          config_switch: true,
          model_detail_list: [{ model_name: "title_gen__dev", max_tokens: 1024 }],
        },
        {
          config_name: "DeepSeek-V4-Pro",
          config_switch: true,
          display_config: { display_name: "DeepSeek V4 Pro" },
          model_detail_list: [{ model_name: "deepseek_v4_pro__dev", max_tokens: 8192 }],
        },
      ],
    },
  ],
};

describe("Trae tc decryption and credential import parser", () => {
  it("roundtrips AES and AES_PRIVATE encrypted values and rejects tampered ciphertext", async () => {
    const authPayload = JSON.stringify({
      token: "jwt-token-cn",
      refreshToken: "rt-cn-1",
      userId: "uid-1001",
      account: { username: "oliver_cn" },
      expiredAt: "2030-01-01T00:00:00.000Z",
      refreshExpiredAt: "2031-01-01T00:00:00.000Z",
      host: "https://api.trae.cn",
    });

    const encAes = await encryptStorageValue(authPayload, "AES");
    expect(await decryptStorageValue(encAes)).toBe(authPayload);

    const encPrivate = await encryptStorageValue(authPayload, "AES_PRIVATE");
    expect(await decryptStorageValue(encPrivate)).toBe(authPayload);

    // Tamper last character to trigger decryption / SHA-512 verification failure
    const tampered = `${encAes.slice(0, -2)}${encAes.endsWith("AA") ? "BB" : "AA"}`;
    await expect(decryptStorageValue(tampered)).rejects.toThrow();
  });

  it("auto-detects quoted tc value, full storage.json, plaintext JSON, and bare JWT", async () => {
    const rawAuth = {
      token: "tok-auto",
      refreshToken: "rt-auto",
      userId: "u-auto",
      account: { username: "auto_user" },
      expiredAt: "2030-06-01T00:00:00.000Z",
    };
    const tcVal = await encryptStorageValue(JSON.stringify(rawAuth), "AES");

    // Quoted tc string (copied straight from storage.json)
    const fromQuoted = await parseImportedCredential(`"${tcVal}"`);
    expect(fromQuoted.token).toBe("tok-auto");
    expect(fromQuoted.userId).toBe("u-auto");
    expect(fromQuoted.nickname).toBe("auto_user");

    // Full storage.json wrapper
    const fromStorage = await parseImportedCredential(
      JSON.stringify({ "iCubeAuthInfo://icube.cloudide": tcVal, other: 123 }),
    );
    expect(fromStorage.refreshToken).toBe("rt-auto");

    // Plaintext JSON
    const fromJson = await parseImportedCredential(JSON.stringify(rawAuth));
    expect(fromJson.userId).toBe("u-auto");

    // Bare JWT
    const jwt = makeFakeJwt({ user_id: "u-jwt", exp: 1900000000 });
    const fromJwt = await parseImportedCredential(jwt);
    expect(fromJwt.token).toBe(jwt);
    expect(fromJwt.userId).toBe("u-jwt");
    expect(fromJwt.expiresAtMs).toBe(1900000000 * 1000);
  });
});

describe("Trae prompt tool-calling, reasoning effort, and SSE translation", () => {
  it("converts OpenAI tools and tool-result turns into Trae plain-text messages", () => {
    const flat = convertOpenAiMessagesForTrae(
      [
        { role: "developer", content: "Be terse." },
        { role: "user", content: "Read README.md" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } },
          ],
        },
        { role: "tool", name: "read_file", content: "# OmniGate" },
      ],
      [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ],
    );

    expect(flat[0]?.role).toBe("system");
    expect(flat[0]?.content).toContain("<tool_call>");
    expect(flat[0]?.content).toContain("### read_file");
    expect(flat[0]?.content).toContain("Be terse.");
    expect(flat[2]).toEqual({
      role: "assistant",
      content: '[Called tool: read_file]\n{"path":"README.md"}',
    });
    expect(flat[3]).toEqual({
      role: "user",
      content: "[Tool Result: read_file]\n# OmniGate",
    });
  });

  it("extracts chunk-split, multi-call, shorthand, and preserves invalid <tool_call> blocks", () => {
    const state = createToolBufferState();
    let visible = "";
    const pieces = [
      "Thinking first. <too",
      'l_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_',
      'call> mid <tool_call>run_cmd {"cmd":"ls"}</tool_call>',
      " bad: <tool_call>not-json</tool_call> tail",
    ];
    for (const p of pieces) visible += feedToolBuffer(state, p, false);
    visible += feedToolBuffer(state, "", true);

    expect(state.calls).toHaveLength(2);
    expect(state.calls[0]?.name).toBe("read_file");
    expect(JSON.parse(state.calls[0]!.arguments)).toEqual({ path: "a.ts" });
    expect(state.calls[1]?.name).toBe("run_cmd");
    expect(JSON.parse(state.calls[1]!.arguments)).toEqual({ cmd: "ls" });
    expect(visible).toBe("Thinking first.  mid  bad: <tool_call>not-json</tool_call> tail");
  });

  it("maps reasoning effort and translates Trae SSE with reasoning_content, usage, and error probing", async () => {
    expect(mapTraeReasoningEffort("low", ["light", "high", "extra_high"])).toBe("light");
    expect(mapTraeReasoningEffort("max", ["light", "high", "extra_high"])).toBe("extra_high");
    expect(mapTraeReasoningEffort("medium", ["light", "high"])).toBe("high");

    // 1. Happy path SSE
    const okStream = makeTraeSseBody([
      'event: output\ndata: {"reasoning_content":"step 1","response":""}\n\n',
      'event: output\ndata: {"response":"Hello "}\n\n',
      'event: output\ndata: {"response":"world"}\n\n',
      'event: token_usage\ndata: {"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}\n\n',
      'event: done\ndata: {"finish_reason":"stop"}\n\n',
    ]);
    const probed = await probeAndTranslateTraeSse(okStream, "Doubao-Seed-2.1-Pro", {
      parseTools: false,
    });
    expect(probed.ok).toBe(true);
    if (probed.ok) {
      const text = await new Response(probed.stream).text();
      expect(text).toContain('"reasoning_content":"step 1"');
      expect(text).toContain('"content":"Hello "');
      expect(text).toContain('"content":"world"');
      expect(text).toContain('"prompt_tokens":11');
      expect(text).toContain('"finish_reason":"stop"');
      expect(text).toContain("data: [DONE]");
    }

    // 2. First-event SSE error (plan 5 gate -> client, no cooldown)
    const errStream = makeTraeSseBody([
      'event: error\ndata: {"code":1005,"message":"","extra":{"plan":5}}\n\n',
    ]);
    const errProbe = await probeAndTranslateTraeSse(errStream, "glm-5.4-vip", {
      parseTools: false,
    });
    expect(errProbe.ok).toBe(false);
    if (!errProbe.ok) {
      expect(errProbe.message).toContain("1005");
      expect(classifyTraeError(200, errProbe.rawError)).toBe("client");
    }
  });
});

describe("Trae CN gateway integration (TraePoolDO, failover, refresh, OpenAI & Anthropic)", () => {
  beforeEach(async () => {
    await resetDb();
    const stub = env.TRAE_POOL.get(env.TRAE_POOL.idFromName("cn"));
    for (const acc of await stub.listAccounts()) {
      await stub.removeAccount(acc.id);
    }
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });

  afterEach(() => {
    fetchMock.deactivate();
  });

  async function mintKey(name: string, upstreamAlias: string | null = null): Promise<string> {
    const res = await adminFetch("/keys", {
      method: "POST",
      body: JSON.stringify({ name, upstream_alias: upstreamAlias }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { plaintext: string }).plaintext;
  }

  it("imports tc credential, refreshes catalog/credits, lists /v1/models, and rejects reserved alias", async () => {
    const tcVal = await encryptStorageValue(
      JSON.stringify({
        token: "trae-tok-1",
        refreshToken: "trae-rt-1",
        userId: "trae-u1",
        account: { username: "alice_trae" },
        expiredAt: "2030-01-01T00:00:00.000Z",
      }),
      "AES",
    );

    const impRes = await adminFetch("/trae/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ credential: tcVal }),
    });
    expect(impRes.status).toBe(201);
    const impBody = (await impRes.json()) as { account: { id: string; nickname: string } };
    expect(impBody.account.id).toBe("trae-u1");
    expect(impBody.account.nickname).toBe("alice_trae");

    // Reserved alias check
    const badUpstream = await adminFetch("/upstreams", {
      method: "POST",
      body: JSON.stringify({ alias: "trae-cn", base_url: "https://example.com" }),
    });
    expect(badUpstream.status).toBe(400);

    // Refresh catalog + credits
    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/ide/v1/batch_get_detail_param", method: "POST" })
      .reply(200, JSON.stringify(SAMPLE_CATALOG_RESPONSE), {
        headers: { "content-type": "application/json" },
      });
    fetchMock
      .get("https://api.trae.cn")
      .intercept({ path: "/trae/api/v2/pay/ide_user_ent_usage", method: "GET" })
      .reply(
        200,
        JSON.stringify({
          total_balance: 850,
          usage_summary: { total_amount: 1000, consumed_amount: 150 },
          user_entitlement_pack_list: [{ display_desc: "CN Free", usage: { remaining: 850, total: 1000 } }],
        }),
        { headers: { "content-type": "application/json" } },
      );

    const refRes = await adminFetch("/trae/cn/refresh", { method: "POST" });
    expect(refRes.status).toBe(200);
    const refData = (await refRes.json()) as { modelCount: number; credits: { ok: number } };
    // High-plan glm-5.4-vip and internal title_generation must be filtered out
    expect(refData.modelCount).toBe(2);
    expect(refData.credits.ok).toBe(1);

    const key = await mintKey("models-key");
    const modelsRes = await apiFetch("/models", key);
    expect(modelsRes.status).toBe(200);
    const modelsData = (await modelsRes.json()) as { data: { id: string }[] };
    const ids = modelsData.data.map((m) => m.id);
    expect(ids).toContain("trae-cn/Doubao-Seed-2.1-Pro");
    expect(ids).toContain("trae-cn/DeepSeek-V4-Pro");
    expect(ids).not.toContain("trae-cn/glm-5.4-vip");
    expect(ids).not.toContain("trae-cn/title_generation");

    // Explicit trae-cn/<unknown> returns 400
    const unknownRes = await apiFetch("/chat/completions", key, {
      method: "POST",
      body: JSON.stringify({
        model: "trae-cn/non-existent-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(unknownRes.status).toBe(400);
  });

  it("refreshes token in place on 401 ExchangeToken and fails over on 402 with stream:false aggregation", async () => {
    await adminFetch("/trae/cn/accounts", {
      method: "POST",
      body: JSON.stringify({
        credential: JSON.stringify({
          token: "old-tok-1",
          refreshToken: "rt-1",
          userId: "u-refresh",
          expiredAt: "2030-01-01T00:00:00.000Z",
        }),
      }),
    });
    await adminFetch("/trae/cn/accounts", {
      method: "POST",
      body: JSON.stringify({
        credential: JSON.stringify({
          token: "tok-2",
          refreshToken: "rt-2",
          userId: "u-backup",
          expiredAt: "2030-01-01T00:00:00.000Z",
        }),
      }),
    });

    // Seed catalog once
    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/ide/v1/batch_get_detail_param", method: "POST" })
      .reply(200, JSON.stringify(SAMPLE_CATALOG_RESPONSE), {
        headers: { "content-type": "application/json" },
      });

    // Account 1 returns 401 -> triggers ExchangeToken -> retried with new token -> returns 402 hard_credit
    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({
        path: "/api/agent/v3/llm_utils_chat",
        method: "POST",
        headers: { authorization: "Cloud-IDE-JWT old-tok-1" },
      })
      .reply(401, JSON.stringify({ msg: "token expired" }));

    fetchMock
      .get("https://api.trae.cn")
      .intercept({ path: "/cloudide/api/v3/trae/oauth/ExchangeToken", method: "POST" })
      .reply(
        200,
        JSON.stringify({
          Result: {
            Token: "fresh-tok-1",
            RefreshToken: "rt-1-next",
            TokenExpireAt: "2030-02-01T00:00:00.000Z",
          },
        }),
        { headers: { "content-type": "application/json" } },
      );

    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({
        path: "/api/agent/v3/llm_utils_chat",
        method: "POST",
        headers: { authorization: "Cloud-IDE-JWT fresh-tok-1" },
      })
      .reply(402, JSON.stringify({ message: "积分不足" }));

    // Account 2 succeeds with Trae SSE
    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({
        path: "/api/agent/v3/llm_utils_chat",
        method: "POST",
        headers: { authorization: "Cloud-IDE-JWT tok-2" },
      })
      .reply(
        200,
        [
          'event: output\ndata: {"reasoning_content":"check","response":""}\n\n',
          'event: output\ndata: {"response":"Recovered from Trae!"}\n\n',
          'event: token_usage\ndata: {"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}\n\n',
          'event: done\ndata: {"finish_reason":"stop"}\n\n',
        ].join(""),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    const key = await mintKey("trae-client", "trae-cn");
    const res = await apiFetch("/chat/completions", key, {
      method: "POST",
      headers: { "x-session-id": "sess-trae-1" },
      body: JSON.stringify({
        model: "Doubao-Seed-2.1-Pro",
        stream: false,
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-omnigate-upstream")).toBe("trae-cn");
    const json = (await res.json()) as {
      choices: { message: { content: string; reasoning_content?: string } }[];
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(json.choices[0]?.message.content).toBe("Recovered from Trae!");
    expect(json.choices[0]?.message.reasoning_content).toBe("check");
    expect(json.usage.prompt_tokens).toBe(10);
    expect(json.usage.completion_tokens).toBe(4);

    // Account 1 should now be cooling down; account 2 healthy
    const accRes = await adminFetch("/trae/cn/accounts");
    const accData = (await accRes.json()) as {
      accounts: { id: string; cooling: boolean; failStreak: number }[];
    };
    const u1 = accData.accounts.find((a) => a.id === "u-refresh");
    const u2 = accData.accounts.find((a) => a.id === "u-backup");
    expect(u1?.cooling).toBe(true);
    expect(u2?.cooling).toBe(false);
  });

  it("supports Anthropic /v1/messages with default-model fallback, thinking, and <tool_call> -> tool_use", async () => {
    await adminFetch("/trae/cn/accounts", {
      method: "POST",
      body: JSON.stringify({
        credential: JSON.stringify({
          token: "tok-anth",
          userId: "u-anth",
          expiredAt: "2030-01-01T00:00:00.000Z",
        }),
      }),
    });

    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/ide/v1/batch_get_detail_param", method: "POST" })
      .reply(200, JSON.stringify(SAMPLE_CATALOG_RESPONSE), {
        headers: { "content-type": "application/json" },
      });

    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/agent/v3/llm_utils_chat", method: "POST" })
      .reply(
        200,
        [
          'event: output\ndata: {"reasoning_content":"need to check file"}\n\n',
          'event: output\ndata: {"response":"Checking... <tool_call>{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"index.ts\\"}}</tool_call>"}\n\n',
          'event: token_usage\ndata: {"prompt_tokens":20,"completion_tokens":15,"total_tokens":35}\n\n',
          'event: done\ndata: {"finish_reason":"stop"}\n\n',
        ].join(""),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    // Pinned to trae-cn: bare Claude model name falls back to Trae default model
    const key = await mintKey("claude-code-trae", "trae-cn");
    const res = await apiFetch("/messages", key, {
      method: "POST",
      headers: { "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        thinking: { type: "enabled", budget_tokens: 4096 },
        tools: [
          {
            name: "read_file",
            description: "Read a workspace file",
            input_schema: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        messages: [{ role: "user", content: "Inspect index.ts" }],
      }),
    });

    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      stop_reason: string;
      content: { type: string; thinking?: string; text?: string; name?: string; input?: Record<string, unknown> }[];
    };
    expect(data.stop_reason).toBe("tool_use");
    expect(data.content.some((b) => b.type === "thinking" && b.thinking === "need to check file")).toBe(true);
    expect(data.content.some((b) => b.type === "text" && b.text?.includes("Checking..."))).toBe(true);
    const toolBlock = data.content.find((b) => b.type === "tool_use");
    expect(toolBlock?.name).toBe("read_file");
    expect(toolBlock?.input).toEqual({ path: "index.ts" });
  });

  it("does not cool down account on first-event SSE code 1005 plan error", async () => {
    await adminFetch("/trae/cn/accounts", {
      method: "POST",
      body: JSON.stringify({
        credential: JSON.stringify({
          token: "tok-plan",
          userId: "u-plan",
          expiredAt: "2030-01-01T00:00:00.000Z",
        }),
      }),
    });

    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/ide/v1/batch_get_detail_param", method: "POST" })
      .reply(200, JSON.stringify(SAMPLE_CATALOG_RESPONSE), {
        headers: { "content-type": "application/json" },
      });

    fetchMock
      .get("https://trae-api-cn.mchost.guru")
      .intercept({ path: "/api/agent/v3/llm_utils_chat", method: "POST" })
      .reply(200, 'event: error\ndata: {"code":1005,"message":"","extra":{"plan":5}}\n\n', {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });

    const key = await mintKey("plan-key");
    const res = await apiFetch("/chat/completions", key, {
      method: "POST",
      body: JSON.stringify({
        model: "trae-cn/Doubao-Seed-2.1-Pro",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);

    const accRes = await adminFetch("/trae/cn/accounts");
    const accData = (await accRes.json()) as { accounts: { id: string; cooling: boolean }[] };
    expect(accData.accounts[0]?.cooling).toBe(false);
  });
});
