import { openAIAdapter } from './adapters/openai.js';
import type { ConversationDocument, FormatAdapter, ParseOptions } from './types.js';

const adapters: FormatAdapter[] = [openAIAdapter];

export function registerAdapter(adapter: FormatAdapter): void {
  const existingIdx = adapters.findIndex((a) => a.id === adapter.id);
  if (existingIdx >= 0) {
    adapters[existingIdx] = adapter;
  } else {
    adapters.unshift(adapter);
  }
}

export function listAdapters(): ReadonlyArray<FormatAdapter> {
  return adapters;
}

export function parseConversation(raw: string, options?: ParseOptions): ConversationDocument {
  if (options?.adapterId) {
    const adapter = adapters.find((a) => a.id === options.adapterId);
    if (!adapter) {
      throw new Error(`Unknown adapter "${options.adapterId}".`);
    }
    return adapter.parse(raw, options);
  }

  for (const adapter of adapters) {
    if (adapter.detect(raw)) {
      return adapter.parse(raw, options);
    }
  }

  throw new Error('Unsupported conversation format. Currently supported: OpenAI JSON / JSONL.');
}

export * from './types.js';
export { openAIAdapter } from './adapters/openai.js';
export { escapeHtml, highlightCode } from './highlight.js';
export { parseMarkdownBlocks, renderInlineHtml, renderMarkdownToHtml } from './markdown.js';
export type { MarkdownBlock } from './markdown.js';
export { redactDocument, redactText } from './redact.js';
export { exportToHtml } from './exporter.js';
