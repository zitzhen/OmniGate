/**
 * Trae SSE (`event: output` / `token_usage` / `done` / `error`) to standard OpenAI SSE translator,
 * with first-event probing so HTTP 200 SSE-level errors (e.g. code 1005 / quota errors) can be
 * classified and handled before committing a 200 stream to the client.
 *
 * Adapted from dsh-trae-api (MIT).
 */

import { extractTraeErrorMessage } from "./protocol";
import { createToolBufferState, feedToolBuffer, type ParsedToolCall } from "./tools";

export interface TraeSseEvent {
  event: string;
  data: string;
}

export type TraeSseProbeResult =
  | { ok: true; stream: ReadableStream<Uint8Array> }
  | { ok: false; rawError: string; message: string };

interface TraeUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
}

const textEncoder = new TextEncoder();

function safeJson(str: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(str);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function encodeChunk(payload: Record<string, unknown>): Uint8Array {
  return textEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function makeDeltaChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: TraeUsage,
): Record<string, unknown> {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

function makeToolCallChunk(
  id: string,
  created: number,
  model: string,
  call: ParsedToolCall,
  index: number,
): Record<string, unknown> {
  return makeDeltaChunk(id, created, model, {
    tool_calls: [
      {
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      },
    ],
  });
}

function parseUsageEvent(parsed: Record<string, unknown>): TraeUsage {
  const prompt = Number(parsed["prompt_tokens"] ?? parsed["input_tokens"] ?? 0) || 0;
  const completion = Number(parsed["completion_tokens"] ?? parsed["output_tokens"] ?? 0) || 0;
  const total = Number(parsed["total_tokens"] ?? 0) || prompt + completion;
  const cached =
    Number(
      parsed["cached_tokens"] ??
        parsed["prompt_cache_hit_tokens"] ??
        parsed["cache_read_input_tokens"] ??
        0,
    ) || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

/**
 * Incremental line parser for Trae's `event: <name>\ndata: <json>` SSE wire format.
 */
class TraeSseLineParser {
  private buffer = "";
  private currentEvent: string | null = null;

  push(chunk: string, flush = false): TraeSseEvent[] {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/u);
    this.buffer = flush ? "" : (lines.pop() ?? "");

    const events: TraeSseEvent[] = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("event:")) {
        this.currentEvent = trimmed.slice(6).trim();
      } else if (trimmed.startsWith("data:")) {
        const data = trimmed.slice(5).trim();
        const event = this.currentEvent ?? "message";
        this.currentEvent = null;
        events.push({ event, data });
      }
    }
    return events;
  }
}

/**
 * Probes the first meaningful Trae SSE event before committing an OpenAI SSE stream.
 * - If the upstream immediately sends `event: error` (before any output), returns `{ ok: false }`
 *   so callers can classify the error and fail over cleanly.
 * - Otherwise returns `{ ok: true, stream }` translating all Trae events (including buffered ones)
 *   into standard OpenAI SSE chunks.
 */
export async function probeAndTranslateTraeSse(
  body: ReadableStream<Uint8Array>,
  model: string,
  options: { parseTools: boolean },
): Promise<TraeSseProbeResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const parser = new TraeSseLineParser();

  const buffered: TraeSseEvent[] = [];
  let sawMeaningful = false;
  let streamEnded = false;

  try {
    while (!sawMeaningful) {
      const { done, value } = await reader.read();
      if (done) {
        streamEnded = true;
        const tail = parser.push(decoder.decode(), true);
        buffered.push(...tail);
        break;
      }
      const events = parser.push(decoder.decode(value, { stream: true }), false);
      for (const ev of events) {
        if (ev.event === "error" && !sawMeaningful) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          return {
            ok: false,
            rawError: ev.data,
            message: extractTraeErrorMessage(ev.data) || "Upstream SSE error",
          };
        }
        buffered.push(ev);
        if (ev.event === "output" || ev.event === "done") {
          sawMeaningful = true;
        }
      }
    }
  } catch (error: unknown) {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    return {
      ok: false,
      rawError: String(error),
      message: `Upstream stream read error: ${String(error)}`,
    };
  }

  // Check if any buffered tail event was an error before any output
  if (!sawMeaningful) {
    const errEvent = buffered.find((e) => e.event === "error");
    reader.releaseLock();
    if (errEvent) {
      return {
        ok: false,
        rawError: errEvent.data,
        message: extractTraeErrorMessage(errEvent.data) || "Upstream SSE error",
      };
    }
    const hasDone = buffered.some((e) => e.event === "done");
    if (!hasDone) {
      return {
        ok: false,
        rawError: "empty_stream",
        message: "Upstream returned no content",
      };
    }
  }

  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const toolState = createToolBufferState();
  let usage: TraeUsage | null = null;
  let pendingFinish: string | null = null;
  let finished = false;
  let sentRole = false;

  let stopRequested = false;
  let enqueuedCount = 0;

  const enqueue = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    bytes: Uint8Array,
  ) => {
    enqueuedCount += 1;
    controller.enqueue(bytes);
  };

  const emitEvent = (
    ev: TraeSseEvent,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): boolean => {
    if (ev.event === "token_usage") {
      const parsed = safeJson(ev.data);
      if (parsed) usage = parseUsageEvent(parsed);
      return false;
    }

    if (ev.event === "error") {
      const msg = extractTraeErrorMessage(ev.data) || "Upstream SSE error";
      enqueue(
        controller,
        encodeChunk({
          error: { message: `upstream error: ${msg}`, type: "upstream_error" },
        }),
      );
      return true;
    }

    if (ev.event === "output") {
      const parsed = safeJson(ev.data);
      if (!parsed) return false;

      const reasoning = typeof parsed["reasoning_content"] === "string" ? parsed["reasoning_content"] : "";
      const response = typeof parsed["response"] === "string" ? parsed["response"] : "";
      if (typeof parsed["finish_reason"] === "string" && parsed["finish_reason"] !== "") {
        pendingFinish = parsed["finish_reason"];
      }

      if (reasoning) {
        const delta: Record<string, unknown> = { reasoning_content: reasoning };
        if (!sentRole) {
          delta["role"] = "assistant";
          sentRole = true;
        }
        enqueue(controller, encodeChunk(makeDeltaChunk(completionId, created, model, delta)));
      }

      if (response) {
        const text = options.parseTools ? feedToolBuffer(toolState, response, false) : response;
        if (text) {
          const delta: Record<string, unknown> = { content: text };
          if (!sentRole) {
            delta["role"] = "assistant";
            sentRole = true;
          }
          enqueue(controller, encodeChunk(makeDeltaChunk(completionId, created, model, delta)));
        }
      }
      return false;
    }

    if (ev.event === "done") {
      const parsed = safeJson(ev.data);
      if (parsed && typeof parsed["finish_reason"] === "string" && parsed["finish_reason"] !== "") {
        pendingFinish = parsed["finish_reason"];
      }
      return true;
    }

    return false;
  };

  const finalize = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (finished) return;
    finished = true;

    if (options.parseTools) {
      const tailText = feedToolBuffer(toolState, "", true);
      if (tailText) {
        const delta: Record<string, unknown> = { content: tailText };
        if (!sentRole) {
          delta["role"] = "assistant";
          sentRole = true;
        }
        enqueue(controller, encodeChunk(makeDeltaChunk(completionId, created, model, delta)));
      }
      if (toolState.calls.length > 0) {
        for (let i = 0; i < toolState.calls.length; i++) {
          enqueue(
            controller,
            encodeChunk(makeToolCallChunk(completionId, created, model, toolState.calls[i]!, i)),
          );
        }
        enqueue(
          controller,
          encodeChunk(
            makeDeltaChunk(completionId, created, model, {}, "tool_calls", usage ?? undefined),
          ),
        );
        enqueue(controller, textEncoder.encode("data: [DONE]\n\n"));
        return;
      }
    }

    enqueue(
      controller,
      encodeChunk(
        makeDeltaChunk(
          completionId,
          created,
          model,
          {},
          pendingFinish ?? "stop",
          usage ?? undefined,
        ),
      ),
    );
    enqueue(controller, textEncoder.encode("data: [DONE]\n\n"));
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of buffered) {
        if (emitEvent(ev, controller)) {
          stopRequested = true;
          break;
        }
      }
      if (stopRequested || streamEnded) {
        finalize(controller);
        controller.close();
        if (!streamEnded) {
          reader.cancel().catch(() => undefined);
        }
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
    },
    async pull(controller) {
      if (finished) return;
      const before = enqueuedCount;
      try {
        while (enqueuedCount === before) {
          const { done, value } = await reader.read();
          if (done) {
            const tailEvents = parser.push(decoder.decode(), true);
            for (const ev of tailEvents) {
              if (emitEvent(ev, controller)) break;
            }
            finalize(controller);
            controller.close();
            reader.releaseLock();
            return;
          }
          const events = parser.push(decoder.decode(value, { stream: true }), false);
          for (const ev of events) {
            if (emitEvent(ev, controller)) {
              finalize(controller);
              controller.close();
              await reader.cancel().catch(() => undefined);
              reader.releaseLock();
              return;
            }
          }
        }
      } catch (error: unknown) {
        controller.error(error);
        reader.releaseLock();
      }
    },
    cancel() {
      if (!streamEnded) {
        reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
    },
  });

  return { ok: true, stream };
}
