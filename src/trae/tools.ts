/**
 * Prompt-based tool calling bridge for Trae CN (`llm_utils_chat` has no native `tools` field).
 * Injects `<tool_call>` instructions into system messages, flattens historical tool calls/results
 * into plain text, and incrementally extracts `<tool_call>...</tool_call>` blocks from output text.
 *
 * Adapted from dsh-trae-api (MIT).
 */

export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolBufferState {
  buf: string;
  calls: ParsedToolCall[];
}

export interface FlatChatMessage {
  role: string;
  content: string;
}

export const TOOL_OPEN = "<tool_call>";
export const TOOL_CLOSE = "</tool_call>";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function flattenContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isRecord(block)) {
        if (typeof block["text"] === "string") parts.push(block["text"]);
        else if (typeof block["content"] === "string") parts.push(block["content"]);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Formats OpenAI/Anthropic tool definitions as a `<tool_call>` system prompt section.
 */
export function toolsToSystemPrompt(tools: unknown): string {
  if (!Array.isArray(tools) || tools.length === 0) return "";

  const lines: string[] = [
    "You have access to the following tools. To use a tool, output EXACTLY this format:",
    "",
    TOOL_OPEN,
    '{"name": "tool_name", "arguments": {"param": "value"}}',
    TOOL_CLOSE,
    "",
    "Available tools:",
  ];

  for (const rawTool of tools) {
    if (!isRecord(rawTool)) continue;
    const fn = isRecord(rawTool["function"]) ? rawTool["function"] : null;
    const name =
      (typeof rawTool["name"] === "string" && rawTool["name"]) ||
      (typeof fn?.["name"] === "string" && fn["name"]) ||
      "unknown";
    const desc =
      (typeof rawTool["description"] === "string" && rawTool["description"]) ||
      (typeof fn?.["description"] === "string" && fn["description"]) ||
      "";
    lines.push(`\n### ${name}`);
    if (desc) lines.push(desc);

    const params =
      (isRecord(rawTool["input_schema"]) ? rawTool["input_schema"] : null) ??
      (isRecord(rawTool["parameters"]) ? rawTool["parameters"] : null) ??
      (isRecord(fn?.["parameters"]) ? fn["parameters"] : null);

    if (params && isRecord(params["properties"])) {
      const requiredList = Array.isArray(params["required"])
        ? new Set(params["required"].filter((x): x is string => typeof x === "string"))
        : new Set<string>();
      lines.push("Parameters:");
      for (const [key, val] of Object.entries(params["properties"])) {
        const schema = isRecord(val) ? val : {};
        const typeStr = typeof schema["type"] === "string" ? schema["type"] : "any";
        const descStr = typeof schema["description"] === "string" ? schema["description"] : "";
        const reqTag = requiredList.has(key) ? " (required)" : "";
        lines.push(`- ${key}: ${typeStr}${reqTag}${descStr ? ` - ${descStr}` : ""}`);
      }
    }
  }

  return lines.join("\n");
}

/**
 * Converts OpenAI chat messages (including `developer`, `tool`, and `assistant.tool_calls`)
 * into a flat message list suitable for Trae's `llm_utils_chat`.
 */
export function convertOpenAiMessagesForTrae(
  rawMessages: unknown,
  tools?: unknown,
): FlatChatMessage[] {
  const messages = Array.isArray(rawMessages) ? rawMessages.filter(isRecord) : [];
  const systemParts: string[] = [];

  const toolPrompt = toolsToSystemPrompt(tools);
  if (toolPrompt) systemParts.push(toolPrompt);

  for (const m of messages) {
    const role = typeof m["role"] === "string" ? m["role"] : "";
    if (role === "system" || role === "developer") {
      const text = flattenContent(m["content"]).trim();
      if (text) systemParts.push(text);
    }
  }

  const out: FlatChatMessage[] = [];
  if (systemParts.length > 0) {
    out.push({ role: "system", content: systemParts.join("\n\n") });
  }

  for (const m of messages) {
    const role = typeof m["role"] === "string" ? m["role"] : "";
    if (role === "system" || role === "developer" || !role) continue;

    const rawText = flattenContent(m["content"]).trim();

    if (role === "tool") {
      const toolName = typeof m["name"] === "string" && m["name"] ? m["name"] : "";
      const header = toolName ? `[Tool Result: ${toolName}]` : "[Tool Result]";
      out.push({ role: "user", content: rawText ? `${header}\n${rawText}` : header });
      continue;
    }

    if (role === "assistant" && Array.isArray(m["tool_calls"]) && m["tool_calls"].length > 0) {
      const calls: string[] = [];
      for (const tcRaw of m["tool_calls"]) {
        if (!isRecord(tcRaw)) continue;
        const fn = isRecord(tcRaw["function"]) ? tcRaw["function"] : tcRaw;
        const name = typeof fn["name"] === "string" && fn["name"] ? fn["name"] : "unknown";
        const rawArgs = fn["arguments"];
        const args =
          typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
        calls.push(`[Called tool: ${name}]\n${args}`);
      }
      const combined = [rawText, ...calls].filter(Boolean).join("\n\n");
      if (combined) out.push({ role: "assistant", content: combined });
      continue;
    }

    if (rawText || role === "user") {
      out.push({ role, content: rawText });
    }
  }

  return out;
}

export function createToolBufferState(): ToolBufferState {
  return { buf: "", calls: [] };
}

function partialTagPrefixLength(buf: string, tag: string): number {
  const max = Math.min(buf.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (buf.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

function makeToolCall(name: string, args: unknown): ParsedToolCall {
  let argStr: string;
  if (typeof args === "string") {
    argStr = args;
  } else {
    try {
      argStr = JSON.stringify(args ?? {});
    } catch {
      argStr = "{}";
    }
  }
  return {
    id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    name: String(name),
    arguments: argStr,
  };
}

/**
 * Parses the inner body of a `<tool_call>...</tool_call>` block.
 * Supports both JSON (`{"name": "...", "arguments": {...}}`) and
 * `tool_name {"key": "val"}` shorthand.
 */
export function parseToolCallJson(jsonText: string): ParsedToolCall | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    // Fallback for `read_file {"path": "..."}` shorthand
    const match = /^([A-Za-z0-9_.-]+)\s+([\s\S]+)$/u.exec(jsonText);
    if (!match) return null;
    let obj: unknown;
    try {
      obj = JSON.parse(match[2]!);
    } catch {
      return null;
    }
    if (isRecord(obj)) {
      const args = obj["arguments"] ?? obj["parameters"] ?? obj["args"] ?? obj["input"] ?? obj;
      return makeToolCall(match[1]!, args);
    }
    return makeToolCall(match[1]!, obj);
  }

  if (!isRecord(parsed)) return null;
  const fn = isRecord(parsed["function"]) ? parsed["function"] : null;
  const name =
    (typeof parsed["name"] === "string" && parsed["name"]) ||
    (typeof parsed["tool"] === "string" && parsed["tool"]) ||
    (typeof fn?.["name"] === "string" && fn["name"]) ||
    "";
  if (!name) return null;

  const args =
    parsed["arguments"] ??
    parsed["parameters"] ??
    parsed["args"] ??
    parsed["input"] ??
    fn?.["arguments"] ??
    {};
  return makeToolCall(name, args);
}

/**
 * Feeds incoming text into the tool-call buffer, extracting complete `<tool_call>...</tool_call>`
 * blocks into `state.calls` and returning plain text safe to emit downstream.
 * Invalid JSON blocks are emitted verbatim so content is never silently swallowed.
 */
export function feedToolBuffer(state: ToolBufferState, text: string, flush: boolean): string {
  state.buf += text;
  let out = "";

  while (true) {
    const open = state.buf.indexOf(TOOL_OPEN);
    if (open < 0) {
      const keep = flush ? 0 : partialTagPrefixLength(state.buf, TOOL_OPEN);
      out += state.buf.slice(0, state.buf.length - keep);
      state.buf = state.buf.slice(state.buf.length - keep);
      break;
    }

    out += state.buf.slice(0, open);
    const close = state.buf.indexOf(TOOL_CLOSE, open + TOOL_OPEN.length);
    if (close < 0) {
      if (flush) {
        out += state.buf.slice(open);
        state.buf = "";
      } else {
        state.buf = state.buf.slice(open);
      }
      break;
    }

    const inner = state.buf.slice(open + TOOL_OPEN.length, close).trim();
    const call = parseToolCallJson(inner);
    if (call) {
      state.calls.push(call);
    } else {
      out += state.buf.slice(open, close + TOOL_CLOSE.length);
    }
    state.buf = state.buf.slice(close + TOOL_CLOSE.length);
  }

  return out;
}
