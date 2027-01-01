import type {
  ConversationDocument,
  ConversationTurn,
  ConversationUsage,
  FormatAdapter,
  ImageAttachment,
  ParseOptions,
  ParseWarning,
  SystemPromptItem,
  ToolCallItem,
  ToolResultItem
} from '../types.js';

interface RawToolCall {
  id?: string;
  type?: string;
  name?: string;
  arguments?: unknown;
  function?: {
    name?: string;
    arguments?: unknown;
  };
}

interface RawMessage {
  role?: string;
  content?: unknown;
  name?: string;
  tool_calls?: RawToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  thinking?: string;
  timestamp?: string;
  duration_ms?: number;
  is_error?: boolean;
}

interface RawEnvelope {
  title?: string;
  model?: string;
  created?: string | number;
  messages?: RawMessage[];
  choices?: Array<{ message?: RawMessage }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  role?: string;
}

function extractContent(content: unknown): { text: string; images: ImageAttachment[] } {
  const images: ImageAttachment[] = [];
  if (content == null) return { text: '', images };
  if (typeof content === 'string') return { text: content, images };

  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (obj.type === 'text' && typeof obj.text === 'string') {
          parts.push(obj.text);
        } else if (obj.type === 'image_url') {
          const img = obj.image_url as { url?: string; detail?: string } | string | undefined;
          const url = typeof img === 'string' ? img : img?.url;
          if (url) {
            images.push({
              url,
              detail: typeof img === 'object' ? img?.detail : undefined
            });
          }
        } else {
          parts.push(JSON.stringify(obj, null, 2));
        }
      }
    }
    return { text: parts.join('\n'), images };
  }

  return { text: JSON.stringify(content, null, 2), images };
}

function tryPrettyJson(input: unknown): { formatted: string; isJson: boolean } {
  if (typeof input !== 'string') {
    return { formatted: JSON.stringify(input ?? {}, null, 2), isJson: true };
  }
  const trimmed = input.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return { formatted: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true };
    } catch {
      return { formatted: input, isJson: false };
    }
  }
  return { formatted: input, isJson: false };
}

function summarizeArgs(rawArgs: unknown): string {
  try {
    const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>)
        .slice(0, 2)
        .map(([k, v]) => {
          if (typeof v === 'string') {
            return `${k}="${v.slice(0, 32)}${v.length > 32 ? '…' : ''}"`;
          }
          return `${k}=${JSON.stringify(v)}`;
        })
        .join(', ');
    }
  } catch {
    // Fallback to raw truncation
  }
  return String(rawArgs ?? '').slice(0, 48);
}

function formatCreated(created: string | number | undefined): string | undefined {
  if (created == null) return undefined;
  if (typeof created === 'number') {
    const ms = created > 1e12 ? created : created * 1000;
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
  return String(created);
}

export const openAIAdapter: FormatAdapter = {
  id: 'openai',
  name: 'OpenAI Chat Completions (JSON / JSONL)',

  detect(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.some((item) => item && typeof item === 'object' && 'role' in item);
      }
      if (parsed && typeof parsed === 'object') {
        const env = parsed as RawEnvelope;
        return Array.isArray(env.messages) || Array.isArray(env.choices) || typeof env.role === 'string';
      }
    } catch {
      const firstLine = trimmed.split('\n').find((l) => l.trim().length > 0);
      if (!firstLine) return false;
      try {
        const lineObj = JSON.parse(firstLine) as RawEnvelope;
        return Boolean(lineObj.role || Array.isArray(lineObj.messages) || Array.isArray(lineObj.choices));
      } catch {
        return false;
      }
    }
    return false;
  },

  parse(raw: string, options?: ParseOptions): ConversationDocument {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('Input is empty.');
    }

    const warnings: ParseWarning[] = [];
    let rawMessages: RawMessage[] = [];
    let model = 'gpt-4o';
    let title = options?.fileName
      ? options.fileName.replace(/\.(jsonl?|txt)$/i, '')
      : 'OpenAI Conversation';
    let usage: ConversationUsage | undefined;
    let created: string | undefined;
    let sourceFormat = 'OpenAI JSON';

    let parsedJson: unknown = null;
    let isJsonObject = false;
    try {
      parsedJson = JSON.parse(trimmed);
      isJsonObject = true;
    } catch {
      isJsonObject = false;
    }

    if (isJsonObject && parsedJson !== null) {
      if (Array.isArray(parsedJson)) {
        sourceFormat = 'OpenAI Messages Array';
        rawMessages = parsedJson as RawMessage[];
      } else if (typeof parsedJson === 'object') {
        const env = parsedJson as RawEnvelope;
        if (env.model) model = env.model;
        if (env.title) title = env.title;
        if (env.created != null) created = formatCreated(env.created);
        if (env.usage) {
          usage = {
            promptTokens: env.usage.prompt_tokens,
            completionTokens: env.usage.completion_tokens,
            totalTokens: env.usage.total_tokens
          };
        }
        if (Array.isArray(env.messages)) {
          rawMessages = [...env.messages];
        } else if (typeof env.role === 'string') {
          rawMessages = [env as RawMessage];
        }
        if (Array.isArray(env.choices) && env.choices[0]?.message) {
          rawMessages.push(env.choices[0].message);
        }
      }
    } else {
      sourceFormat = 'OpenAI JSONL';
      const lines = trimmed.split('\n');
      lines.forEach((line, idx) => {
        const clean = line.trim();
        if (!clean) return;
        try {
          const obj = JSON.parse(clean) as RawEnvelope;
          if (obj.model) model = obj.model;
          if (obj.title) title = obj.title;
          if (obj.created != null) created = formatCreated(obj.created);
          if (obj.usage) {
            usage = {
              promptTokens: obj.usage.prompt_tokens,
              completionTokens: obj.usage.completion_tokens,
              totalTokens: obj.usage.total_tokens
            };
          }
          if (typeof obj.role === 'string') {
            rawMessages.push(obj as RawMessage);
          } else if (Array.isArray(obj.messages)) {
            rawMessages = [...obj.messages];
            if (Array.isArray(obj.choices) && obj.choices[0]?.message) {
              rawMessages.push(obj.choices[0].message);
            }
          } else if (Array.isArray(obj.choices) && obj.choices[0]?.message) {
            rawMessages.push(obj.choices[0].message);
          } else {
            warnings.push({ line: idx + 1, message: 'Skipped JSON object without role or messages.' });
          }
        } catch (err) {
          warnings.push({
            line: idx + 1,
            message: `Malformed JSONL line skipped: ${err instanceof Error ? err.message : String(err)}`
          });
        }
      });
    }

    if (rawMessages.length === 0) {
      throw new Error(
        'No OpenAI messages found. Expected `{ messages: [...] }`, an array of `{ role, content }`, or OpenAI JSONL.'
      );
    }

    // Index tool responses by tool_call_id for pairing
    const toolResults = new Map<string, ToolResultItem>();
    for (const msg of rawMessages) {
      if (msg.role === 'tool' && msg.tool_call_id) {
        const { text } = extractContent(msg.content);
        const { formatted, isJson } = tryPrettyJson(text);
        toolResults.set(msg.tool_call_id, {
          content: text,
          formatted,
          isJson,
          isError: Boolean(msg.is_error) || /"error"\s*:|^Error:/i.test(text),
          durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : undefined
        });
      }
    }

    const systemPrompts: SystemPromptItem[] = [];
    const turns: ConversationTurn[] = [];
    const consumedToolIds = new Set<string>();
    let turnIndex = 0;

    for (const msg of rawMessages) {
      const role = msg.role;
      if (!role) continue;

      if (role === 'system' || role === 'developer') {
        const { text } = extractContent(msg.content);
        systemPrompts.push({
          id: `sys-${systemPrompts.length + 1}`,
          role,
          content: text
        });
        continue;
      }

      if (role === 'tool' && msg.tool_call_id && consumedToolIds.has(msg.tool_call_id)) {
        continue;
      }

      if (role === 'tool') {
        turnIndex++;
        const { text } = extractContent(msg.content);
        turns.push({
          id: `turn-${turnIndex}`,
          index: turnIndex,
          role: 'tool',
          content: text,
          toolName: msg.name || 'tool_result',
          toolCalls: [],
          timestamp: msg.timestamp,
          outlineLabel: `Tool · ${msg.name || 'result'}`
        });
        continue;
      }

      const normalizedRole = role === 'user' ? 'user' : 'assistant';
      turnIndex++;
      const { text, images } = extractContent(msg.content);

      const toolCalls: ToolCallItem[] = (msg.tool_calls ?? []).map((tc, idx) => {
        const callId = tc.id || `call_${turnIndex}_${idx}`;
        const fnName = tc.function?.name || tc.name || 'unknown_tool';
        const rawArgVal = tc.function?.arguments ?? tc.arguments ?? '{}';
        const rawArguments = typeof rawArgVal === 'string' ? rawArgVal : JSON.stringify(rawArgVal);
        const { formatted, isJson } = tryPrettyJson(rawArguments);
        const paired = toolResults.get(callId);
        if (paired) consumedToolIds.add(callId);

        return {
          id: callId,
          name: fnName,
          rawArguments,
          formattedArguments: formatted,
          argumentsIsJson: isJson,
          argSummary: summarizeArgs(rawArguments),
          result: paired
        };
      });

      const firstLine = (text.split('\n').find((l) => l.trim().length > 0) ?? '')
        .replace(/^#+\s*/, '')
        .replace(/[`*_]/g, '')
        .trim();

      const outlineLabel =
        firstLine ||
        (toolCalls.length > 0
          ? `Called ${toolCalls.map((c) => c.name).join(', ')}`
          : normalizedRole === 'user'
          ? 'User message'
          : 'Assistant response');

      turns.push({
        id: `turn-${turnIndex}`,
        index: turnIndex,
        role: normalizedRole,
        content: text,
        images: images.length > 0 ? images : undefined,
        reasoning: msg.reasoning_content || msg.thinking || undefined,
        toolCalls,
        timestamp: msg.timestamp,
        outlineLabel
      });
    }

    const totalToolCalls = turns.reduce((acc, t) => acc + t.toolCalls.length, 0);
    const totalChars =
      systemPrompts.reduce((a, s) => a + s.content.length, 0) +
      turns.reduce((a, t) => a + t.content.length, 0);
    const estTokens = usage?.totalTokens ?? Math.round(totalChars / 3.6);

    return {
      title,
      model,
      sourceFormat,
      created,
      usage,
      systemPrompts,
      turns,
      warnings,
      stats: {
        turns: turns.length,
        userTurns: turns.filter((t) => t.role === 'user').length,
        assistantTurns: turns.filter((t) => t.role === 'assistant').length,
        toolCalls: totalToolCalls,
        estTokens
      }
    };
  }
};
