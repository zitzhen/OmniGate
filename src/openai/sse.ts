/**
 * SSE stream tapper and non-streaming OpenAI chat.completion aggregator.
 */

export interface SseUsage {
  model: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

export interface AccumulatedToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface SseSummary {
  id: string;
  model: string | null;
  created: number;
  content: string;
  reasoningContent: string;
  toolCalls: AccumulatedToolCall[];
  finishReason: string | null;
  usage: SseUsage;
}

interface MutableAccumulator {
  id: string;
  model: string | null;
  created: number;
  content: string;
  reasoningContent: string;
  toolCalls: Map<number, AccumulatedToolCall>;
  finishReason: string | null;
  usage: SseUsage;
}

function createAccumulator(): MutableAccumulator {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    model: null,
    created: Math.floor(Date.now() / 1000),
    content: "",
    reasoningContent: "",
    toolCalls: new Map(),
    finishReason: null,
    usage: { model: null, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
  };
}

function positiveInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractUsageBlock(raw: unknown): Partial<SseUsage> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const promptTokens = positiveInt(u["prompt_tokens"] ?? u["input_tokens"]);
  const completionTokens = positiveInt(u["completion_tokens"] ?? u["output_tokens"]);

  const promptDetails =
    typeof u["prompt_tokens_details"] === "object" && u["prompt_tokens_details"] !== null
      ? (u["prompt_tokens_details"] as Record<string, unknown>)
      : {};
  const inputDetails =
    typeof u["input_tokens_details"] === "object" && u["input_tokens_details"] !== null
      ? (u["input_tokens_details"] as Record<string, unknown>)
      : {};

  let cachedTokens = 0;
  for (const candidate of [
    promptDetails["cached_tokens"],
    inputDetails["cached_tokens"],
    u["prompt_cache_hit_tokens"],
    u["cache_read_input_tokens"],
    u["cached_tokens"],
  ]) {
    const val = positiveInt(candidate);
    if (val > 0) {
      cachedTokens = val;
      break;
    }
  }

  return { promptTokens, completionTokens, cachedTokens };
}

function ingestDataLine(acc: MutableAccumulator, data: string): void {
  const trimmed = data.trim();
  if (!trimmed || trimmed === "[DONE]") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  const obj = parsed as Record<string, unknown>;

  if (typeof obj["id"] === "string" && obj["id"] !== "") acc.id = obj["id"];
  if (typeof obj["model"] === "string" && obj["model"] !== "") {
    acc.model = obj["model"];
    acc.usage.model = obj["model"];
  }
  if (typeof obj["created"] === "number" && obj["created"] > 0) acc.created = obj["created"];

  const usageBlock = extractUsageBlock(obj["usage"]);
  if (usageBlock) {
    if (usageBlock.promptTokens !== undefined && usageBlock.promptTokens > 0) {
      acc.usage.promptTokens = usageBlock.promptTokens;
    }
    if (usageBlock.completionTokens !== undefined && usageBlock.completionTokens > 0) {
      acc.usage.completionTokens = usageBlock.completionTokens;
    }
    if (usageBlock.cachedTokens !== undefined && usageBlock.cachedTokens > 0) {
      acc.usage.cachedTokens = usageBlock.cachedTokens;
    }
  }

  const choices = Array.isArray(obj["choices"]) ? (obj["choices"] as Record<string, unknown>[]) : [];
  const first = choices[0];
  if (!first || typeof first !== "object") return;

  if (typeof first["finish_reason"] === "string" && first["finish_reason"] !== "") {
    acc.finishReason = first["finish_reason"];
  }

  const delta = (first["delta"] ?? first["message"]) as Record<string, unknown> | undefined;
  if (!delta || typeof delta !== "object") return;

  if (typeof delta["content"] === "string") acc.content += delta["content"];
  if (typeof delta["reasoning_content"] === "string") acc.reasoningContent += delta["reasoning_content"];
  else if (typeof delta["reasoning"] === "string") acc.reasoningContent += delta["reasoning"];

  if (Array.isArray(delta["tool_calls"])) {
    for (const tcRaw of delta["tool_calls"]) {
      if (typeof tcRaw !== "object" || tcRaw === null) continue;
      const tc = tcRaw as Record<string, unknown>;
      const index = typeof tc["index"] === "number" ? tc["index"] : 0;
      const existing = acc.toolCalls.get(index) ?? {
        id: "",
        type: "function" as const,
        function: { name: "", arguments: "" },
      };
      if (typeof tc["id"] === "string" && tc["id"] !== "") existing.id = tc["id"];
      const fn = tc["function"];
      if (typeof fn === "object" && fn !== null) {
        const fnObj = fn as Record<string, unknown>;
        if (typeof fnObj["name"] === "string") existing.function.name += fnObj["name"];
        if (typeof fnObj["arguments"] === "string") existing.function.arguments += fnObj["arguments"];
      }
      acc.toolCalls.set(index, existing);
    }
  }
}

function finalizeAccumulator(acc: MutableAccumulator): SseSummary {
  const toolCalls = [...acc.toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({
      ...tc,
      id: tc.id || `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    }));

  return {
    id: acc.id,
    model: acc.model,
    created: acc.created,
    content: acc.content,
    reasoningContent: acc.reasoningContent,
    toolCalls,
    finishReason: acc.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
    usage: acc.usage,
  };
}

/**
 * Passthrough SSE tapper: relays bytes untouched while accumulating
 * content, reasoning, tool_calls, and token usage for conversation logging.
 */
export function tapSseStream(body: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  done: Promise<SseSummary>;
} {
  const decoder = new TextDecoder();
  const acc = createAccumulator();
  let buffer = "";
  let resolveDone!: (summary: SseSummary) => void;
  const done = new Promise<SseSummary>((resolve) => {
    resolveDone = resolve;
  });

  const processLines = (flush: boolean) => {
    const lines = buffer.split(/\r?\n/u);
    buffer = flush ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line.startsWith("data:")) {
        ingestDataLine(acc, line.slice(5));
      }
    }
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      buffer += decoder.decode(chunk, { stream: true });
      processLines(false);
    },
    flush() {
      buffer += decoder.decode();
      processLines(true);
      resolveDone(finalizeAccumulator(acc));
    },
  });

  const stream = body.pipeThrough(transform);
  return { stream, done };
}

/**
 * Consumes an upstream SSE stream and converts it into a standard
 * non-streaming OpenAI `chat.completion` JSON payload.
 */
export async function aggregateSseToChatCompletion(
  body: ReadableStream<Uint8Array> | null,
  fallbackModel: string,
): Promise<{ json: Record<string, unknown>; summary: SseSummary }> {
  const decoder = new TextDecoder();
  const acc = createAccumulator();
  let buffer = "";

  if (body) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/u);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.startsWith("data:")) ingestDataLine(acc, line.slice(5));
          }
        }
      }
      buffer += decoder.decode();
      for (const line of buffer.split(/\r?\n/u)) {
        if (line.startsWith("data:")) ingestDataLine(acc, line.slice(5));
      }
    } finally {
      reader.releaseLock();
    }
  }

  const summary = finalizeAccumulator(acc);
  const message: Record<string, unknown> = {
    role: "assistant",
    content: summary.content || (summary.toolCalls.length > 0 ? null : ""),
  };
  if (summary.reasoningContent) {
    message["reasoning_content"] = summary.reasoningContent;
  }
  if (summary.toolCalls.length > 0) {
    message["tool_calls"] = summary.toolCalls;
  }

  const totalTokens = summary.usage.promptTokens + summary.usage.completionTokens;
  const json: Record<string, unknown> = {
    id: summary.id,
    object: "chat.completion",
    created: summary.created,
    model: summary.model ?? fallbackModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: summary.finishReason,
      },
    ],
    usage: {
      prompt_tokens: summary.usage.promptTokens,
      completion_tokens: summary.usage.completionTokens,
      total_tokens: totalTokens,
      ...(summary.usage.cachedTokens > 0
        ? { prompt_tokens_details: { cached_tokens: summary.usage.cachedTokens } }
        : {}),
    },
  };

  return { json, summary };
}

export function extractJsonUsage(parsed: unknown): SseUsage {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { model: null, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  }
  const obj = parsed as Record<string, unknown>;
  const u = extractUsageBlock(obj["usage"]);
  return {
    model: typeof obj["model"] === "string" ? obj["model"] : null,
    promptTokens: u?.promptTokens ?? 0,
    completionTokens: u?.completionTokens ?? 0,
    cachedTokens: u?.cachedTokens ?? 0,
  };
}
