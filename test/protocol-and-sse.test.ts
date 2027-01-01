import { describe, expect, it } from "vitest";
import {
  classifyUpstreamError,
  neutralizeChannelPhrases,
  prepareChatBody,
} from "../src/workbuddy/protocol";
import { aggregateSseToChatCompletion, tapSseStream } from "../src/openai/sse";

describe("WorkBuddy protocol helpers", () => {
  it("normalizes developer role, tool_choice, reasoning_effort=off, global system msg, and channel phrases", () => {
    const prepared = JSON.parse(
      prepareChatBody(
        {
          model: "claude-4",
          stream: false,
          reasoning_effort: "off",
          tool_choice: { type: "function", function: { name: "read_file" } },
          messages: [
            {
              role: "developer",
              content:
                "You are an AI agent powered by DeepSeek Harness. Relative paths resolve from the workspace root.",
            },
            { role: "user", content: "hi" },
          ],
        },
        "global",
      ),
    );

    expect(prepared.stream).toBe(true);
    expect(prepared.reasoning_effort).toBeUndefined();
    expect(prepared.tool_choice).toBe("required");
    expect(prepared.messages[0].role).toBe("system");
    expect(prepared.messages[0].content).not.toContain("DeepSeek Harness");
    expect(prepared.messages[0].content).toContain("You are a helpful assistant.");
    expect(prepared.messages[0].content).toContain("Relative paths are resolved against the workspace root");
  });

  it("prepends default system message on global when missing", () => {
    const prepared = JSON.parse(
      prepareChatBody({ model: "m", messages: [{ role: "user", content: "hello" }] }, "global"),
    );
    expect(prepared.messages[0]).toEqual({ role: "system", content: "You are a helpful assistant." });
    expect(prepared.messages[1].role).toBe("user");
  });

  it("classifies upstream errors accurately", () => {
    expect(classifyUpstreamError(402, "insufficient credit")).toBe("hard_credit");
    expect(classifyUpstreamError(400, "积分不足")).toBe("hard_credit");
    expect(classifyUpstreamError(401, "unauthorized")).toBe("session_dead");
    expect(classifyUpstreamError(400, '{"code":12153,"msg":"Offline user session not found"}')).toBe(
      "session_dead",
    );
    expect(classifyUpstreamError(400, '{"displayMsg":{"zh":"请求被拦截，请重新发送"}}')).toBe(
      "intercepted",
    );
    expect(classifyUpstreamError(429, "too many requests")).toBe("soft_rate");
    expect(classifyUpstreamError(503, "bad gateway")).toBe("server");
    expect(classifyUpstreamError(400, "invalid param")).toBe("client");
  });

  it("neutralizes channel phrases only on system text", () => {
    const out = neutralizeChannelPhrases(
      "Tokens prefixed with @ are paths the user explicitly referenced.",
    );
    expect(out).toBe("Tokens prefixed with @ point at paths the user explicitly referenced.");
  });
});

describe("SSE tapper and non-streaming aggregator", () => {
  const sampleSse = [
    'data: {"id":"cmpl-1","model":"deepseek-v4","created":1700000000,"choices":[{"index":0,"delta":{"reasoning_content":"think "}}]}\n\n',
    'data: {"id":"cmpl-1","model":"deepseek-v4","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
    'data: {"id":"cmpl-1","model":"deepseek-v4","choices":[{"index":0,"delta":{"content":"world!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
    "data: [DONE]\n\n",
  ];

  function toStream(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream({
      start(ctrl) {
        for (const c of chunks) ctrl.enqueue(enc.encode(c));
        ctrl.close();
      },
    });
  }

  it("taps SSE stream without altering bytes and extracts content + usage", async () => {
    const { stream, done } = tapSseStream(toStream(sampleSse));
    const passthrough = await new Response(stream).text();
    expect(passthrough).toBe(sampleSse.join(""));

    const summary = await done;
    expect(summary.content).toBe("Hello world!");
    expect(summary.reasoningContent).toBe("think ");
    expect(summary.usage).toEqual({
      model: "deepseek-v4",
      promptTokens: 12,
      completionTokens: 5,
      cachedTokens: 4,
    });
  });

  it("aggregates SSE into standard OpenAI chat.completion JSON", async () => {
    const { json } = await aggregateSseToChatCompletion(toStream(sampleSse), "fallback");
    expect(json["object"]).toBe("chat.completion");
    expect(json["model"]).toBe("deepseek-v4");
    const choices = json["choices"] as { message: Record<string, unknown>; finish_reason: string }[];
    expect(choices[0]?.message["content"]).toBe("Hello world!");
    expect(choices[0]?.message["reasoning_content"]).toBe("think ");
    expect(choices[0]?.finish_reason).toBe("stop");
    expect((json["usage"] as Record<string, unknown>)["total_tokens"]).toBe(17);
  });

  it("extracts cached tokens from prompt_cache_hit_tokens and input_tokens_details", async () => {
    const deepseekSse = [
      'data: {"id":"ds-1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_cache_hit_tokens":80}}\n\n',
      "data: [DONE]\n\n",
    ];
    const { json, summary } = await aggregateSseToChatCompletion(toStream(deepseekSse), "fallback");
    expect(summary.usage.cachedTokens).toBe(80);
    const usage = json["usage"] as { prompt_tokens_details?: { cached_tokens?: number } };
    expect(usage.prompt_tokens_details?.cached_tokens).toBe(80);
  });
});
