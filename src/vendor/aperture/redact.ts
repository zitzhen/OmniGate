import type { ConversationDocument } from './types.js';

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // OpenAI & Anthropic style secret keys
  { pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_API_KEY]' },
  // Bearer tokens
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/gi, replacement: '$1[REDACTED_TOKEN]' },
  // AWS access key IDs
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  // Generic key/token assignments in env or JSON
  {
    pattern: /((?:api[_-]?key|secret[_-]?key|access[_-]?token)["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{16,}/gi,
    replacement: '$1[REDACTED]'
  }
];

export function redactText(input: string): string {
  let out = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactDocument(doc: ConversationDocument): ConversationDocument {
  return {
    ...doc,
    title: redactText(doc.title),
    systemPrompts: doc.systemPrompts.map((sp) => ({
      ...sp,
      content: redactText(sp.content)
    })),
    turns: doc.turns.map((turn) => ({
      ...turn,
      content: redactText(turn.content),
      reasoning: turn.reasoning ? redactText(turn.reasoning) : undefined,
      outlineLabel: redactText(turn.outlineLabel),
      toolCalls: turn.toolCalls.map((tc) => ({
        ...tc,
        rawArguments: redactText(tc.rawArguments),
        formattedArguments: redactText(tc.formattedArguments),
        argSummary: redactText(tc.argSummary),
        result: tc.result
          ? {
              ...tc.result,
              content: redactText(tc.result.content),
              formatted: redactText(tc.result.formatted)
            }
          : undefined
      }))
    }))
  };
}
