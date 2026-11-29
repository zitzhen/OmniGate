/**
 * SSE passthrough that counts tokens on the way through.
 *
 * Bytes are forwarded untouched — the client sees exactly what the upstream
 * sent — while `data:` lines are scanned for `usage` objects.
 */

export interface StreamUsage {
  model?: string;
  promptTokens: number;
  completionTokens: number;
  /** True when the upstream actually reported a `usage` object. */
  reported: boolean;
}

interface ChatChunk {
  model?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
}

/**
 * Wraps an upstream SSE body.
 *
 * `done` always resolves once the stream ends, errors or is cancelled by the
 * client, which makes it safe to record usage from `waitUntil`.
 */
export function tapSseUsage(source: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  done: Promise<StreamUsage>;
} {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const usage: StreamUsage = { promptTokens: 0, completionTokens: 0, reported: false };
  let buffer = "";
  let settled = false;
  let resolveDone: (value: StreamUsage) => void = () => {};
  const done = new Promise<StreamUsage>((resolve) => {
    resolveDone = resolve;
  });
  const settle = () => {
    if (settled) return;
    settled = true;
    resolveDone(usage);
  };

  const inspectLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "" || payload === "[DONE]") return;
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(payload) as ChatChunk;
    } catch {
      return;
    }
    if (typeof chunk.model === "string" && chunk.model !== "") usage.model = chunk.model;
    if (chunk.usage && typeof chunk.usage === "object") {
      usage.reported = true;
      usage.promptTokens = Number(chunk.usage.prompt_tokens ?? 0) || 0;
      usage.completionTokens = Number(chunk.usage.completion_tokens ?? 0) || 0;
    }
  };

  const inspect = (bytes: Uint8Array) => {
    buffer += decoder.decode(bytes, { stream: true });
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      inspectLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: finished, value } = await reader.read();
        if (finished) {
          buffer += decoder.decode();
          if (buffer !== "") inspectLine(buffer);
          settle();
          controller.close();
          return;
        }
        if (value) {
          inspect(value);
          controller.enqueue(value);
        }
      } catch (error) {
        settle();
        controller.error(error);
      }
    },
    async cancel(reason) {
      settle();
      await reader.cancel(reason);
    },
  });

  return { stream, done };
}
