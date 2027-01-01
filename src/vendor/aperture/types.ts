export type MessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export type ReadingTheme = 'editorial' | 'dark' | 'swiss';

export interface ImageAttachment {
  url: string;
  detail?: string;
}

export interface ToolResultItem {
  content: string;
  formatted: string;
  isJson: boolean;
  isError: boolean;
  durationMs?: number;
}

export interface ToolCallItem {
  id: string;
  name: string;
  rawArguments: string;
  formattedArguments: string;
  argumentsIsJson: boolean;
  argSummary: string;
  result?: ToolResultItem;
}

export interface SystemPromptItem {
  id: string;
  role: 'system' | 'developer';
  content: string;
}

export interface ConversationTurn {
  id: string;
  index: number;
  role: Exclude<MessageRole, 'system' | 'developer'>;
  content: string;
  images?: ImageAttachment[];
  reasoning?: string;
  toolName?: string;
  toolCalls: ToolCallItem[];
  timestamp?: string;
  outlineLabel: string;
}

export interface ParseWarning {
  line?: number;
  message: string;
}

export interface ConversationUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ConversationStats {
  turns: number;
  userTurns: number;
  assistantTurns: number;
  toolCalls: number;
  estTokens: number;
}

export interface ConversationDocument {
  title: string;
  model: string;
  sourceFormat: string;
  created?: string;
  usage?: ConversationUsage;
  systemPrompts: SystemPromptItem[];
  turns: ConversationTurn[];
  warnings: ParseWarning[];
  stats: ConversationStats;
}

export interface ParseOptions {
  fileName?: string;
  adapterId?: string;
}

export interface FormatAdapter {
  id: string;
  name: string;
  detect(raw: string): boolean;
  parse(raw: string, options?: ParseOptions): ConversationDocument;
}

export interface ExportHtmlOptions {
  theme?: ReadingTheme;
  title?: string;
  expandSystem?: boolean;
  redact?: boolean;
}
