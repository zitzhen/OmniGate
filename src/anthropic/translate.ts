/**
 * Bidirectional protocol translator between Anthropic Messages API (/v1/messages)
 * and OpenAI Chat Completions API (/v1/chat/completions).
 */

import type { AccumulatedToolCall, SseSummary, SseUsage } from "../openai/sse";

export interface AnthropicMessageResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: Record<string, unknown>[];
  stop_reason: string;
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function positiveInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (isRecord(item) && typeof item["text"] === "string") {
      parts.push(item["text"]);
    } else if (isRecord(item)) {
      parts.push(JSON.stringify(item));
    }
  }
  return parts.join("\n");
}

function convertImageBlock(block: Record<string, unknown>): Record<string, unknown> | null {
  const source = block["source"];
  if (!isRecord(source)) return null;
  if (source["type"] === "base64" && typeof source["data"] === "string") {
    const mediaType =
      typeof source["media_type"] === "string" && source["media_type"] !== ""
        ? source["media_type"]
        : "image/png";
    return {
      type: "image_url",
      image_url: { url: `data:${mediaType};base64,${source["data"]}` },
    };
  }
  if (source["type"] === "url" && typeof source["url"] === "string") {
    return {
      type: "image_url",
      image_url: { url: source["url"] },
    };
  }
  return null;
}

/**
 * Converts an Anthropic `POST /v1/messages` body into an OpenAI `/v1/chat/completions` body.
 */
export function anthropicToOpenAIRequest(
  body: Record<string, unknown>,
  upstreamModel: string,
): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];

  // 1. System prompt
  if (typeof body["system"] === "string" && body["system"] !== "") {
    messages.push({ role: "system", content: body["system"] });
  } else if (Array.isArray(body["system"])) {
    const sysText = extractTextFromBlocks(body["system"]);
    if (sysText !== "") messages.push({ role: "system", content: sysText });
  }

  // 2. Conversation messages
  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
  for (const raw of rawMessages) {
    if (!isRecord(raw)) continue;
    const role = raw["role"] === "assistant" ? "assistant" : "user";
    const content = raw["content"];

    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    if (role === "user") {
      const toolResults: Record<string, unknown>[] = [];
      const contentParts: Record<string, unknown>[] = [];
      let hasImage = false;

      for (const block of content) {
        if (typeof block === "string") {
          contentParts.push({ type: "text", text: block });
          continue;
        }
        if (!isRecord(block)) continue;
        const type = block["type"];
        if (type === "tool_result") {
          toolResults.push({
            role: "tool",
            tool_call_id: typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "",
            content: extractTextFromBlocks(block["content"]),
          });
        } else if (type === "text" && typeof block["text"] === "string") {
          contentParts.push({ type: "text", text: block["text"] });
        } else if (type === "image") {
          const img = convertImageBlock(block);
          if (img) {
            hasImage = true;
            contentParts.push(img);
          }
        }
      }

      // OpenAI expects tool result messages immediately after the assistant tool_calls turn
      for (const tr of toolResults) messages.push(tr);

      if (contentParts.length > 0) {
        if (!hasImage) {
          messages.push({
            role: "user",
            content: contentParts
              .map((p) => (typeof p["text"] === "string" ? p["text"] : ""))
              .join("\n"),
          });
        } else {
          messages.push({ role: "user", content: contentParts });
        }
      }
      continue;
    }

    // Assistant turn: combine text, thinking, and tool_use blocks
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: Record<string, unknown>[] = [];

    for (const block of content) {
      if (typeof block === "string") {
        textParts.push(block);
        continue;
      }
      if (!isRecord(block)) continue;
      const type = block["type"];
      if (type === "text" && typeof block["text"] === "string") {
        textParts.push(block["text"]);
      } else if (type === "thinking" && typeof block["thinking"] === "string") {
        thinkingParts.push(block["thinking"]);
      } else if (type === "tool_use") {
        const id =
          typeof block["id"] === "string" && block["id"] !== ""
            ? block["id"]
            : `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const name = typeof block["name"] === "string" ? block["name"] : "";
        const input = block["input"] ?? {};
        toolCalls.push({
          id,
          type: "function",
          function: {
            name,
            arguments: typeof input === "string" ? input : JSON.stringify(input),
          },
        });
      }
    }

    const msg: Record<string, unknown> = {
      role: "assistant",
      content: textParts.length > 0 ? textParts.join("\n") : toolCalls.length > 0 ? null : "",
    };
    if (thinkingParts.length > 0) msg["reasoning_content"] = thinkingParts.join("\n");
    if (toolCalls.length > 0) msg["tool_calls"] = toolCalls;
    messages.push(msg);
  }

  const out: Record<string, unknown> = {
    model: upstreamModel,
    messages,
    stream: body["stream"] === true,
  };

  if (typeof body["max_tokens"] === "number" && Number.isFinite(body["max_tokens"])) {
    out["max_tokens"] = Math.max(1, Math.floor(body["max_tokens"]));
  }
  if (typeof body["temperature"] === "number" && Number.isFinite(body["temperature"])) {
    out["temperature"] = body["temperature"];
  }
  if (typeof body["top_p"] === "number" && Number.isFinite(body["top_p"])) {
    out["top_p"] = body["top_p"];
  }
  if (Array.isArray(body["stop_sequences"]) && body["stop_sequences"].length > 0) {
    out["stop"] = body["stop_sequences"];
  }

  // Thinking -> reasoning_effort
  if (isRecord(body["thinking"])) {
    const tType = body["thinking"]["type"];
    if (tType === "enabled") {
      const budget = Number(body["thinking"]["budget_tokens"] ?? 0);
      out["reasoning_effort"] =
        budget > 0 && budget <= 4096 ? "low" : budget > 0 && budget <= 16384 ? "medium" : "high";
    } else if (tType === "adaptive") {
      out["reasoning_effort"] = "high";
    }
  }

  // Tools
  if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
    const openAiTools: Record<string, unknown>[] = [];
    for (const tool of body["tools"]) {
      if (!isRecord(tool) || typeof tool["name"] !== "string") continue;
      openAiTools.push({
        type: "function",
        function: {
          name: tool["name"],
          ...(typeof tool["description"] === "string" ? { description: tool["description"] } : {}),
          parameters: isRecord(tool["input_schema"])
            ? tool["input_schema"]
            : { type: "object", properties: {} },
        },
      });
    }
    if (openAiTools.length > 0) out["tools"] = openAiTools;
  }

  // Tool choice
  if (isRecord(body["tool_choice"])) {
    const tcType = body["tool_choice"]["type"];
    if (tcType === "auto") out["tool_choice"] = "auto";
    else if (tcType === "any") out["tool_choice"] = "required";
    else if (tcType === "none") out["tool_choice"] = "none";
    else if (tcType === "tool" && typeof body["tool_choice"]["name"] === "string") {
      out["tool_choice"] = {
        type: "function",
        function: { name: body["tool_choice"]["name"] },
      };
    }
  }

  return out;
}

export function mapStopReason(openAiFinishReason: string | null | undefined): string {
  switch (openAiFinishReason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "stop":
    default:
      return "end_turn";
  }
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw || raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) return parsed;
    return { value: parsed };
  } catch {
    return { raw };
  }
}

/**
 * Converts a non-streaming OpenAI `chat.completion` JSON object into an Anthropic `message` response.
 */
export function openAIToAnthropicResponse(
  openAiJson: Record<string, unknown>,
  requestedModel: string,
): AnthropicMessageResponse {
  const choices = Array.isArray(openAiJson["choices"]) ? openAiJson["choices"] : [];
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first["message"]) ? first["message"] : {};
  const content: Record<string, unknown>[] = [];

  const reasoning =
    typeof message["reasoning_content"] === "string"
      ? message["reasoning_content"]
      : typeof message["reasoning"] === "string"
        ? message["reasoning"]
        : "";
  if (reasoning) {
    content.push({ type: "thinking", thinking: reasoning });
  }

  if (typeof message["content"] === "string" && message["content"] !== "") {
    content.push({ type: "text", text: message["content"] });
  }

  const toolCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  for (const rawTc of toolCalls) {
    if (!isRecord(rawTc)) continue;
    const fn = isRecord(rawTc["function"]) ? rawTc["function"] : {};
    content.push({
      type: "tool_use",
      id:
        typeof rawTc["id"] === "string" && rawTc["id"] !== ""
          ? rawTc["id"]
          : `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name: typeof fn["name"] === "string" ? fn["name"] : "",
      input:
        typeof fn["arguments"] === "string"
          ? safeParseJsonObject(fn["arguments"])
          : isRecord(fn["arguments"])
            ? fn["arguments"]
            : {},
    });
  }

  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  const usageRaw = isRecord(openAiJson["usage"]) ? openAiJson["usage"] : {};
  const promptTokens = positiveInt(usageRaw["prompt_tokens"] ?? usageRaw["input_tokens"]);
  const completionTokens = positiveInt(usageRaw["completion_tokens"] ?? usageRaw["output_tokens"]);
  const promptDetails = isRecord(usageRaw["prompt_tokens_details"])
    ? usageRaw["prompt_tokens_details"]
    : {};
  const cachedTokens =
    positiveInt(promptDetails["cached_tokens"]) ||
    positiveInt(usageRaw["prompt_cache_hit_tokens"]) ||
    positiveInt(usageRaw["cache_read_input_tokens"]) ||
    positiveInt(usageRaw["cached_tokens"]);

  const rawId = typeof openAiJson["id"] === "string" ? openAiJson["id"] : "";
  const id = rawId.startsWith("msg_")
    ? rawId
    : `msg_${(rawId || crypto.randomUUID()).replace(/^chatcmpl-/u, "").replace(/-/g, "").slice(0, 24)}`;

  return {
    id,
    type: "message",
    role: "assistant",
    model: requestedModel,
    content,
    stop_reason: mapStopReason(
      typeof first["finish_reason"] === "string"
        ? first["finish_reason"]
        : toolCalls.length > 0
          ? "tool_calls"
          : "stop",
    ),
    stop_sequence: null,
    usage: {
      input_tokens: promptTokens,
      output_tokens: completionTokens,
      ...(cachedTokens > 0 ? { cache_read_input_tokens: cachedTokens } : {}),
    },
  };
}

function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function extractUsageFromChunk(raw: unknown): Partial<SseUsage> | null {
  if (!isRecord(raw)) return null;
  const promptTokens = positiveInt(raw["prompt_tokens"] ?? raw["input_tokens"]);
  const completionTokens = positiveInt(raw["completion_tokens"] ?? raw["output_tokens"]);
  const promptDetails = isRecord(raw["prompt_tokens_details"]) ? raw["prompt_tokens_details"] : {};
  const inputDetails = isRecord(raw["input_tokens_details"]) ? raw["input_tokens_details"] : {};
  const cachedTokens =
    positiveInt(promptDetails["cached_tokens"]) ||
    positiveInt(inputDetails["cached_tokens"]) ||
    positiveInt(raw["prompt_cache_hit_tokens"]) ||
    positiveInt(raw["cache_read_input_tokens"]) ||
    positiveInt(raw["cached_tokens"]);
  return { promptTokens, completionTokens, cachedTokens };
}

/**
 * Translates an upstream OpenAI SSE stream into a standard Anthropic Messages SSE stream,
 * while accumulating summary & usage for D1 conversation logging and key billing.
 */
export function openAISseToAnthropicSse(
  upstreamBody: ReadableStream<Uint8Array>,
  requestedModel: string,
): { stream: ReadableStream<Uint8Array>; done: Promise<SseSummary> } {
  const decoder = new TextDecoder();
  const msgId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  let buffer = "";
  let started = false;
  let nextBlockIndex = 0;
  let thinkingBlockIndex: number | null = null;
  let textBlockIndex: number | null = null;
  const toolBlockMap = new Map<number, { blockIndex: number; call: AccumulatedToolCall }>();

  let contentText = "";
  let reasoningText = "";
  let finishReason: string | null = null;
  const usage: SseUsage = {
    model: requestedModel,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
  };

  let resolveDone!: (summary: SseSummary) => void;
  const done = new Promise<SseSummary>((resolve) => {
    resolveDone = resolve;
  });

  const emitStart = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (started) return;
    started = true;
    controller.enqueue(
      encodeSseEvent("message_start", {
        type: "message_start",
        message: {
          id: msgId,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    );
  };

  const closeOpenTextOrThinking = (
    controller: TransformStreamDefaultController<Uint8Array>,
    keep: "thinking" | "text" | "none",
  ) => {
    if (thinkingBlockIndex !== null && keep !== "thinking") {
      controller.enqueue(
        encodeSseEvent("content_block_stop", {
          type: "content_block_stop",
          index: thinkingBlockIndex,
        }),
      );
      thinkingBlockIndex = null;
    }
    if (textBlockIndex !== null && keep !== "text") {
      controller.enqueue(
        encodeSseEvent("content_block_stop", {
          type: "content_block_stop",
          index: textBlockIndex,
        }),
      );
      textBlockIndex = null;
    }
  };

  const handleDataLine = (
    line: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const u = extractUsageFromChunk(parsed["usage"]);
    if (u) {
      if (u.promptTokens && u.promptTokens > 0) usage.promptTokens = u.promptTokens;
      if (u.completionTokens && u.completionTokens > 0) usage.completionTokens = u.completionTokens;
      if (u.cachedTokens && u.cachedTokens > 0) usage.cachedTokens = u.cachedTokens;
    }

    const choices = Array.isArray(parsed["choices"]) ? parsed["choices"] : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    if (!first) return;

    if (typeof first["finish_reason"] === "string" && first["finish_reason"] !== "") {
      finishReason = first["finish_reason"];
    }

    const delta = isRecord(first["delta"]) ? first["delta"] : null;
    if (!delta) return;

    emitStart(controller);

    const reasoningDelta =
      typeof delta["reasoning_content"] === "string"
        ? delta["reasoning_content"]
        : typeof delta["reasoning"] === "string"
          ? delta["reasoning"]
          : "";
    if (reasoningDelta) {
      reasoningText += reasoningDelta;
      if (thinkingBlockIndex === null) {
        closeOpenTextOrThinking(controller, "thinking");
        thinkingBlockIndex = nextBlockIndex++;
        controller.enqueue(
          encodeSseEvent("content_block_start", {
            type: "content_block_start",
            index: thinkingBlockIndex,
            content_block: { type: "thinking", thinking: "" },
          }),
        );
      }
      controller.enqueue(
        encodeSseEvent("content_block_delta", {
          type: "content_block_delta",
          index: thinkingBlockIndex,
          delta: { type: "thinking_delta", thinking: reasoningDelta },
        }),
      );
    }

    if (typeof delta["content"] === "string" && delta["content"] !== "") {
      contentText += delta["content"];
      if (textBlockIndex === null) {
        closeOpenTextOrThinking(controller, "text");
        textBlockIndex = nextBlockIndex++;
        controller.enqueue(
          encodeSseEvent("content_block_start", {
            type: "content_block_start",
            index: textBlockIndex,
            content_block: { type: "text", text: "" },
          }),
        );
      }
      controller.enqueue(
        encodeSseEvent("content_block_delta", {
          type: "content_block_delta",
          index: textBlockIndex,
          delta: { type: "text_delta", text: delta["content"] },
        }),
      );
    }

    if (Array.isArray(delta["tool_calls"])) {
      closeOpenTextOrThinking(controller, "none");
      for (const tcRaw of delta["tool_calls"]) {
        if (!isRecord(tcRaw)) continue;
        const tcIdx = typeof tcRaw["index"] === "number" ? tcRaw["index"] : 0;
        const fn = isRecord(tcRaw["function"]) ? tcRaw["function"] : {};
        let entry = toolBlockMap.get(tcIdx);
        if (!entry) {
          const blockIndex = nextBlockIndex++;
          const id =
            typeof tcRaw["id"] === "string" && tcRaw["id"] !== ""
              ? tcRaw["id"]
              : `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const name = typeof fn["name"] === "string" ? fn["name"] : "";
          entry = {
            blockIndex,
            call: { id, type: "function", function: { name, arguments: "" } },
          };
          toolBlockMap.set(tcIdx, entry);
          controller.enqueue(
            encodeSseEvent("content_block_start", {
              type: "content_block_start",
              index: blockIndex,
              content_block: { type: "tool_use", id, name, input: {} },
            }),
          );
        } else if (typeof fn["name"] === "string" && fn["name"] !== "" && !entry.call.function.name) {
          entry.call.function.name = fn["name"];
        }
        if (typeof fn["arguments"] === "string" && fn["arguments"] !== "") {
          entry.call.function.arguments += fn["arguments"];
          controller.enqueue(
            encodeSseEvent("content_block_delta", {
              type: "content_block_delta",
              index: entry.blockIndex,
              delta: { type: "input_json_delta", partial_json: fn["arguments"] },
            }),
          );
        }
      }
    }
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) handleDataLine(line.slice(5), controller);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      for (const line of buffer.split(/\r?\n/u)) {
        if (line.startsWith("data:")) handleDataLine(line.slice(5), controller);
      }

      emitStart(controller);
      closeOpenTextOrThinking(controller, "none");
      for (const entry of [...toolBlockMap.values()].sort((a, b) => a.blockIndex - b.blockIndex)) {
        controller.enqueue(
          encodeSseEvent("content_block_stop", {
            type: "content_block_stop",
            index: entry.blockIndex,
          }),
        );
      }

      const toolCalls = [...toolBlockMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, e]) => e.call);
      const stopReason = mapStopReason(finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"));

      controller.enqueue(
        encodeSseEvent("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: {
            input_tokens: usage.promptTokens,
            output_tokens: usage.completionTokens,
            ...(usage.cachedTokens > 0 ? { cache_read_input_tokens: usage.cachedTokens } : {}),
          },
        }),
      );
      controller.enqueue(encodeSseEvent("message_stop", { type: "message_stop" }));

      resolveDone({
        id: msgId,
        model: requestedModel,
        created,
        content: contentText,
        reasoningContent: reasoningText,
        toolCalls,
        finishReason: finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
        usage,
      });
    },
  });

  return { stream: upstreamBody.pipeThrough(transform), done };
}

/** Lightweight token estimator for `POST /v1/messages/count_tokens`. */
export function estimateAnthropicTokens(body: Record<string, unknown>): number {
  const serialized = JSON.stringify({
    system: body["system"] ?? "",
    messages: body["messages"] ?? [],
    tools: body["tools"] ?? [],
  });
  return Math.max(1, Math.ceil(serialized.length / 4));
}
