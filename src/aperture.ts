/**
 * Bridge between OmniGate D1 conversations and Aperture (@aperture/core, MIT).
 * Converts a decrypted ConversationDetail into an OpenAI conversation envelope
 * and renders a self-contained HTML document with syntax highlighting,
 * reasoning traces, and paired tool calls/results.
 */

import type { ConversationDetail } from "./conversations";
import {
  exportToHtml,
  parseConversation,
  type ExportHtmlOptions,
  type ReadingTheme,
} from "./vendor/aperture/index";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeApertureTheme(raw: string | undefined | null): ReadingTheme {
  if (raw === "editorial" || raw === "dark" || raw === "swiss") return raw;
  return "dark";
}

function extractAssistantMessage(detail: ConversationDetail): Record<string, unknown> | null {
  const res = detail.response;
  if (isRecord(res)) {
    // Full OpenAI chat.completion payload
    if (Array.isArray(res["choices"]) && res["choices"].length > 0) {
      const first = res["choices"][0];
      if (isRecord(first) && isRecord(first["message"])) {
        return { role: "assistant", ...first["message"] };
      }
    }
    // Tapped streaming summary: { content, reasoning_content?, tool_calls? }
    if (
      typeof res["content"] === "string" ||
      typeof res["reasoning_content"] === "string" ||
      Array.isArray(res["tool_calls"])
    ) {
      return {
        role: "assistant",
        content: typeof res["content"] === "string" ? res["content"] : "",
        ...(typeof res["reasoning_content"] === "string" && res["reasoning_content"] !== ""
          ? { reasoning_content: res["reasoning_content"] }
          : {}),
        ...(Array.isArray(res["tool_calls"]) && res["tool_calls"].length > 0
          ? { tool_calls: res["tool_calls"] }
          : {}),
      };
    }
    return { role: "assistant", content: "```json\n" + JSON.stringify(res, null, 2) + "\n```" };
  }
  if (typeof res === "string" && res.trim() !== "") {
    return { role: "assistant", content: res };
  }
  if (detail.error) {
    return {
      role: "assistant",
      content: `**Upstream Error (HTTP ${detail.status})**\n\n\`\`\`\n${detail.error}\n\`\`\``,
    };
  }
  return null;
}

function formatKeyTitle(detail: ConversationDetail): string {
  if (detail.api_key_name) {
    return detail.api_key_hint
      ? `${detail.api_key_name} (${detail.api_key_hint})`
      : detail.api_key_name;
  }
  if (detail.api_key_id) return `deleted-key:${detail.api_key_id.slice(0, 8)}`;
  return "";
}

export function buildApertureEnvelope(detail: ConversationDetail): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  const req = detail.request;

  if (isRecord(req) && Array.isArray(req["messages"])) {
    for (const msg of req["messages"]) {
      if (isRecord(msg)) messages.push(msg);
    }
  } else if (req !== null && req !== undefined) {
    messages.push({
      role: "user",
      content:
        typeof req === "string" ? req : "```json\n" + JSON.stringify(req, null, 2) + "\n```",
    });
  }

  const assistantMsg = extractAssistantMessage(detail);
  if (assistantMsg) {
    messages.push(assistantMsg);
  }

  const keyLabel = formatKeyTitle(detail);
  const titleParts = [detail.model, detail.upstream, keyLabel].filter(Boolean);

  return {
    title: titleParts.join(" · "),
    model: detail.model,
    created: detail.created_at,
    messages,
    usage: {
      prompt_tokens: detail.prompt_tokens,
      completion_tokens: detail.completion_tokens,
      total_tokens: detail.prompt_tokens + detail.completion_tokens,
    },
  };
}

export function renderConversationHtml(
  detail: ConversationDetail,
  options: ExportHtmlOptions = {},
): string {
  const envelope = buildApertureEnvelope(detail);
  const doc = parseConversation(JSON.stringify(envelope), { adapterId: "openai" });
  return exportToHtml(doc, {
    theme: options.theme ?? "dark",
    title: options.title ?? String(envelope["title"]),
    expandSystem: options.expandSystem ?? false,
    redact: options.redact ?? true,
  });
}
