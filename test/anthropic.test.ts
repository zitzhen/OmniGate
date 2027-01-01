import { env, fetchMock, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  anthropicToOpenAIRequest,
  openAIToAnthropicResponse,
} from "../src/anthropic/translate";
import { adminFetch, resetDb } from "./helpers";

beforeEach(async () => {
  await resetDb();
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

async function mintKey(name = "claude-code", upstreamAlias: string | null = null): Promise<string> {
  const res = await adminFetch("/keys", {
    method: "POST",
    body: JSON.stringify({ name, upstream_alias: upstreamAlias }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { plaintext: string }).plaintext;
}

describe("Anthropic <-> OpenAI translator", () => {
  it("translates system, tool_use, tool_result, images, tools, tool_choice and thinking", () => {
    const out = anthropicToOpenAIRequest(
      {
        model: "wb-cn/claude-4",
        max_tokens: 2048,
        system: [{ type: "text", text: "You are concise." }],
        stop_sequences: ["END"],
        thinking: { type: "enabled", budget_tokens: 8000 },
        tools: [
          {
            name: "read_file",
            description: "Read a file",
            input_schema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
        tool_choice: { type: "any" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect this image" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AAAA" },
              },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Let me read it" },
              { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_1", content: "file content" },
              { type: "text", text: "Now summarize" },
            ],
          },
        ],
      },
      "claude-4",
    );

    expect(out["model"]).toBe("claude-4");
    expect(out["max_tokens"]).toBe(2048);
    expect(out["stop"]).toEqual(["END"]);
    expect(out["reasoning_effort"]).toBe("medium");
    expect(out["tool_choice"]).toBe("required");
    expect(Array.isArray(out["tools"])).toBe(true);

    const msgs = out["messages"] as Record<string, unknown>[];
    expect(msgs[0]).toEqual({ role: "system", content: "You are concise." });
    expect(msgs[1]?.["role"]).toBe("user");
    expect(Array.isArray(msgs[1]?.["content"])).toBe(true);
    expect(msgs[2]?.["role"]).toBe("assistant");
    expect(msgs[2]?.["reasoning_content"]).toBe("Let me read it");
    expect(Array.isArray(msgs[2]?.["tool_calls"])).toBe(true);
    expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "toolu_1", content: "file content" });
    expect(msgs[4]).toEqual({ role: "user", content: "Now summarize" });
  });

  it("converts OpenAI chat.completion with reasoning and tool_calls into Anthropic message", () => {
    const res = openAIToAnthropicResponse(
      {
        id: "chatcmpl-abc",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Thinking...",
              content: "Calling tool",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: '{"city":"Shenzhen"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 15, prompt_cache_hit_tokens: 30 },
      },
      "wb-cn/claude-4",
    );

    expect(res.type).toBe("message");
    expect(res.stop_reason).toBe("tool_use");
    expect(res.usage).toEqual({
      input_tokens: 50,
      output_tokens: 15,
      cache_read_input_tokens: 30,
    });
    expect(res.content).toEqual([
      { type: "thinking", thinking: "Thinking..." },
      { type: "text", text: "Calling tool" },
      { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Shenzhen" } },
    ]);
  });
});

describe("Anthropic /v1/messages gateway integration", () => {
  it("handles non-streaming and streaming /v1/messages via WorkBuddy with x-api-key auth", async () => {
    await adminFetch("/workbuddy/cn/accounts", {
      method: "POST",
      body: JSON.stringify({ accessToken: "wb-tok-ant", uid: "u-ant" }),
    });
    const key = await mintKey("claude-code-client", "wb-cn");

    // Non-streaming request
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/chat/completions", method: "POST" })
      .reply(
        200,
        [
          'data: {"id":"w1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"step1 "}}]}\n\n',
          'data: {"id":"w1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"Hello Anthropic!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":8,"prompt_cache_hit_tokens":10}}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    const res = await SELF.fetch("https://omnigate.test/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        max_tokens: 1024,
        messages: [{ role: "user", content: "Say hello" }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      type: string;
      content: { type: string; text?: string; thinking?: string }[];
      stop_reason: string;
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
    };
    expect(json.type).toBe("message");
    expect(json.stop_reason).toBe("end_turn");
    expect(json.content[0]).toEqual({ type: "thinking", thinking: "step1 " });
    expect(json.content[1]).toEqual({ type: "text", text: "Hello Anthropic!" });
    expect(json.usage).toEqual({
      input_tokens: 20,
      output_tokens: 8,
      cache_read_input_tokens: 10,
    });

    // Streaming request
    fetchMock
      .get("https://copilot.tencent.com")
      .intercept({ path: "/v2/chat/completions", method: "POST" })
      .reply(
        200,
        [
          'data: {"id":"w2","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"Streamed "}}]}\n\n',
          'data: {"id":"w2","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":15,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );

    const streamRes = await SELF.fetch("https://omnigate.test/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: "Stream test" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await streamRes.text();
    expect(sseText).toContain("event: message_start");
    expect(sseText).toContain("event: content_block_start");
    expect(sseText).toContain("event: content_block_delta");
    expect(sseText).toContain("Streamed ");
    expect(sseText).toContain("event: message_delta");
    expect(sseText).toContain("event: message_stop");

    // count_tokens endpoint
    const countRes = await SELF.fetch("https://omnigate.test/v1/messages/count_tokens", {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: "hello world" }],
      }),
    });
    expect(countRes.status).toBe(200);
    const counted = (await countRes.json()) as { input_tokens: number };
    expect(counted.input_tokens).toBeGreaterThan(0);
  });
});
