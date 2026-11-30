/**
 * WorkBuddy upstream HTTP client.
 *
 * Translates a standard OpenAI chat-completion request into WorkBuddy's
 * private `/v2/chat/completions` protocol and relays the (always streamed)
 * response back. It also reads the private `/v3/config` model catalogue and the
 * `/v2/plugin/auth/*` device-flow login endpoints.
 *
 * Everything here mirrors the behaviour of the reference DSH plugin
 * `dsh-hyperworkbuddy` so that OmniGate can stand in for it as a hosted
 * gateway instead of a per-client plugin.
 */

import type { WorkBuddyCredential, WorkBuddyRegion } from "../../types";
import { clientUserAgent, regionOfDomain, variantFor } from "./variants";

const JSON_TIMEOUT_MS = 30_000;

export interface WorkBuddyChatResult {
  ok: true;
  response: Response;
  upstreamModel: string;
}

export interface WorkBuddyChatFailure {
  ok: false;
  status: number;
  kind: WorkBuddyErrorKind;
  message: string;
}

export type WorkBuddyErrorKind =
  | "hard_credit"
  | "soft_rate"
  | "session_dead"
  | "intercepted"
  | "not_found"
  | "server"
  | "client";

// ---------------------------------------------------------------------------
// Error classification (mirrors dsh-hyperworkbuddy).
// ---------------------------------------------------------------------------

const HARD_CREDIT_MARKERS = [
  "insufficient credit",
  "no credit",
  "credit exhausted",
  "credits exhausted",
  "out of credit",
  "quota exceeded",
  "quota exhaust",
  "payment required",
  "credit not enough",
  "not enough credit",
  "积分不足",
  "额度不足",
  "余额不足",
  "积分用完",
  "额度用尽",
  "没有积分",
];

const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];
const INTERCEPTED_MARKERS = ["请求被拦截", "请重新发送"];

function classifyError(status: number, body: string): WorkBuddyErrorKind {
  if (status === 402) return "hard_credit";
  if (status === 401) return "session_dead";
  const lower = body.toLowerCase();
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
  }
  for (const marker of SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return "session_dead";
  }
  for (const marker of INTERCEPTED_MARKERS) {
    if (body.includes(marker)) return "intercepted";
  }
  if (status === 429) return "soft_rate";
  if (status === 404) return "not_found";
  if (status >= 500) return "server";
  return "client";
}

function extractDisplayMessage(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.startsWith("<")) {
    const title = /<title>([^<]{1,200})<\/title>/iu.exec(trimmed);
    if (title !== null) return title[1]?.trim();
    return undefined;
  }
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const displayMsg = parsed["displayMsg"];
    if (typeof displayMsg === "object" && displayMsg !== null) {
      const localized = displayMsg as Record<string, unknown>;
      const zh = localized["zh"];
      if (typeof zh === "string" && zh.trim() !== "") return zh.trim();
      const en = localized["en"];
      if (typeof en === "string" && en.trim() !== "") return en.trim();
    }
    const msg = parsed["msg"];
    if (typeof msg === "string" && msg.trim() !== "") return msg.trim();
  } catch {
    // ignore
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Impersonation headers.
// ---------------------------------------------------------------------------

function commonHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const referer = variantFor(credential.region).billingBase;
  return {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: referer,
    Referer: `${referer}/`,
    "User-Agent": "CLI/2.63.2 CodeBuddy/2.63.2",
  };
}

function conversationHeaders(): Record<string, string> {
  return {
    "X-Conversation-ID": crypto.randomUUID(),
    "X-Conversation-Request-ID": crypto.randomUUID(),
    "X-Conversation-Message-ID": crypto.randomUUID(),
  };
}

function chatHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const variant = variantFor(credential.region);
  return {
    ...commonHeaders(credential),
    ...conversationHeaders(),
    "User-Agent": clientUserAgent(credential.region, variant.defaultClientVersion),
    "Content-Type": "application/json",
    ...(credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid }),
    ...(credential.enterpriseId === ""
      ? { "X-No-Enterprise-Id": "1" }
      : { "X-Enterprise-Id": credential.enterpriseId }),
    ...(credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain }),
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": variant.defaultClientVersion,
    "X-Product": "SaaS",
  };
}

// ---------------------------------------------------------------------------
// Body transformation.
// ---------------------------------------------------------------------------

/**
 * Phrases the upstream rejects at the content level. Rewriting only the
 * `system` messages is a well-known mitigation; `user` turns are never touched.
 */
const CHANNEL_BLOCKED_PHRASES = ["You are an AI agent powered by DeepSeek Harness"];

const BRAND_REWRITES: Array<[RegExp, string]> = [[/DeepSeek Harness/gu, "host application"]];

const PARAGRAPH_REWRITES: Array<[string, string]> = [
  ["Tokens prefixed with @ are paths the user explicitly referenced.", "Tokens prefixed with @ point at paths the user explicitly referenced."],
  ["Relative paths resolve from the workspace root", "Relative paths are resolved against the workspace root"],
  ["whose URL the runtime context names", "whose URL is named in the runtime context"],
];

function neutralizeChannelPhrases(text: string): string {
  let output = text;
  for (const phrase of CHANNEL_BLOCKED_PHRASES) {
    if (output.includes(phrase)) output = output.split(phrase).join("You are a helpful assistant.");
  }
  for (const [from, to] of PARAGRAPH_REWRITES) {
    if (output.includes(from)) output = output.split(from).join(to);
  }
  for (const [pattern, replacement] of BRAND_REWRITES) output = output.replace(pattern, replacement);
  return output;
}

interface ChatMessage {
  role?: string;
  content?: string | unknown;
  [key: string]: unknown;
}

interface ChatBody {
  messages?: ChatMessage[];
  [key: string]: unknown;
}

/**
 * Prepares an OpenAI chat body for WorkBuddy's private endpoint:
 * - `developer` → `system`
 * - neutralizes channel-detection phrases in `system` turns
 * - normalizes `tool_choice`
 * - forces `stream: true` (WorkBuddy only streams)
 * - global variant prepends a system prompt when absent
 */
export function prepareChatBody(raw: unknown, region: WorkBuddyRegion): string {
  let parsed: ChatBody;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as ChatBody;
    } catch {
      return raw;
    }
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    parsed = { ...(raw as ChatBody) };
  } else {
    return raw === undefined ? "{}" : String(raw);
  }

  const messages: ChatMessage[] = Array.isArray(parsed.messages)
    ? parsed.messages.map((message) => ({ ...message }))
    : [];

  for (const message of messages) {
    if (message.role === "developer") message.role = "system";
  }

  const toolChoice = parsed["tool_choice"];
  if (typeof toolChoice === "object" && toolChoice !== null && !Array.isArray(toolChoice)) {
    const fn = (toolChoice as { function?: { name?: unknown } })["function"];
    const name = typeof fn === "object" && fn !== null ? fn["name"] : undefined;
    parsed["tool_choice"] = typeof name === "string" ? "required" : "auto";
  }

  if (parsed["reasoning_effort"] === "off") delete parsed["reasoning_effort"];

  if (region === "global") {
    const first = messages[0];
    if (first === undefined || first.role !== "system") {
      messages.unshift({ role: "system", content: "You are a helpful assistant." });
    }
  }

  for (const message of messages) {
    if (message.role !== "system") continue;
    if (typeof message.content === "string") {
      message.content = neutralizeChannelPhrases(message.content);
    }
  }

  parsed.messages = messages;
  parsed["stream"] = true;
  return JSON.stringify(parsed);
}

// ---------------------------------------------------------------------------
// Chat completions.
// ---------------------------------------------------------------------------

export async function workbuddyChat(
  credential: WorkBuddyCredential,
  rawBody: unknown,
  signal?: AbortSignal,
): Promise<WorkBuddyChatResult | WorkBuddyChatFailure> {
  const prepared = prepareChatBody(rawBody, credential.region);
  const url = `${variantFor(credential.region).chatBase}/v2/chat/completions`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        ...chatHeaders(credential),
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: prepared,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      kind: "server",
      message: `连接上游失败：${String(error)}`,
    };
  }
  if (!response.ok) {
    const body = await readErrorBody(response);
    const kind = classifyError(response.status, body);
    const message = extractDisplayMessage(body) ?? `上游返回 HTTP ${response.status}`;
    return { ok: false, status: response.status, kind, message };
  }
  const model = modelOfBody(rawBody);
  return { ok: true, response, upstreamModel: model };
}

function modelOfBody(raw: unknown): string {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "";
  const model = (raw as Record<string, unknown>)["model"];
  return typeof model === "string" ? model : "";
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 4096);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Model catalogue (private /v3/config).
// ---------------------------------------------------------------------------

export interface WorkBuddyModel {
  id: string;
  name: string;
  maxInputTokens: number;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  supportsReasoning: boolean;
  supportedEfforts: string[];
}

const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"];

function toModel(row: Record<string, unknown>): WorkBuddyModel | undefined {
  const id = typeof row["id"] === "string" ? row["id"] : "";
  if (id === "") return undefined;
  if (row["disabled"] === true) return undefined;
  const maxInput = Number(row["maxInputTokens"] ?? 0);
  if (!Number.isFinite(maxInput) || maxInput <= 0) return undefined;
  const maxOutput = Number(row["maxOutputTokens"] ?? 0);

  let contextWindow = maxInput;
  const contextRaw = row["contextWindow"];
  if (typeof contextRaw === "object" && contextRaw !== null) {
    const box = contextRaw as Record<string, unknown>;
    const preferred = Number(box["defaultLength"] ?? 0);
    if (Number.isFinite(preferred) && preferred > 0) contextWindow = preferred;
  } else if (Number.isFinite(contextRaw) && Number(contextRaw) > 0) {
    contextWindow = Number(contextRaw);
  }

  const reasoningRaw = typeof row["reasoning"] === "object" && row["reasoning"] !== null ? (row["reasoning"] as Record<string, unknown>) : {};
  const effortsRaw = reasoningRaw["supportedEfforts"];
  const supportedEfforts = Array.isArray(effortsRaw)
    ? effortsRaw.filter((v): v is string => typeof v === "string" && EFFORT_VALUES.includes(v))
    : [];

  return {
    id,
    name: typeof row["name"] === "string" && row["name"] !== "" ? row["name"] : id,
    maxInputTokens: maxInput,
    contextWindow,
    maxTokens: Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : Math.max(4096, Math.floor(contextWindow / 3)),
    supportsImages: row["supportsImages"] === true && row["disabledMultimodal"] !== true,
    supportsReasoning: row["supportsReasoning"] === true || supportedEfforts.length > 0,
    supportedEfforts,
  };
}

export async function fetchCatalog(credential: WorkBuddyCredential): Promise<WorkBuddyModel[]> {
  const variant = variantFor(credential.region);
  const url = `${variant.chatBase}/v3/config`;
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (credential.region === "global") {
    headers["User-Agent"] = `WorkBuddyAI/${variant.defaultClientVersion}`;
    headers["X-Requested-With"] = "XMLHttpRequest";
    headers["X-Product"] = "SaaS";
  } else {
    headers["User-Agent"] = "CLI/2.63.2 CodeBuddy/2.63.2";
    delete headers["X-Requested-With"];
  }

  const response = await fetch(url, { headers, signal: AbortSignal.timeout(JSON_TIMEOUT_MS) });
  const text = await response.text();
  if (!response.ok) {
    const kind = classifyError(response.status, text);
    const detail = extractDisplayMessage(text) ?? `HTTP ${response.status}`;
    throw new Error(`目录拉取失败（${kind}）：${detail}`);
  }
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("目录响应不是合法 JSON");
  }
  const data = (typeof document["data"] === "object" && document["data"] !== null
    ? document["data"]
    : document) as Record<string, unknown>;
  const agents = Array.isArray(data["agents"]) ? (data["agents"] as Record<string, unknown>[]) : [];
  const cli = agents.find((agent) => agent["name"] === "cli");
  const ids = cli !== undefined && Array.isArray(cli["models"])
    ? (cli["models"] as unknown[]).filter((id): id is string => typeof id === "string" && id !== "")
    : [];
  if (ids.length === 0) throw new Error("目录里没有 cli 模型名单");

  const rows = Array.isArray(data["models"]) ? (data["models"] as Record<string, unknown>[]) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = row["id"];
    if (typeof id === "string" && id !== "") byId.set(id, row);
  }

  const out: WorkBuddyModel[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) continue;
    const model = toModel(row);
    if (model !== undefined) out.push(model);
  }
  return out;
}

// ---------------------------------------------------------------------------
// OAuth device-flow login.
// ---------------------------------------------------------------------------

const LOGIN_PENDING = 11217;

export interface LoginStart {
  state: string;
  authUrl: string;
}

export interface LoginPollResult {
  status: "pending" | "error" | "ok";
  message?: string;
  credential?: {
    uid: string;
    enterpriseId: string;
    domain: string;
    accessToken: string;
    refreshToken: string;
    expiresAtMs: number;
    region: WorkBuddyRegion;
  };
}

function loginHeaders(region: WorkBuddyRegion, token?: string): Record<string, string> {
  const variant = variantFor(region);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": variant.loginUa,
    Origin: variant.origin,
    Referer: `${variant.origin}/`,
  };
  if (token !== undefined && token !== "") headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

async function readEnvelope(response: Response): Promise<{ code: number; msg: string; data: Record<string, unknown> }> {
  const text = await response.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`上游返回非 JSON（HTTP ${response.status}）`);
  }
  return {
    code: typeof parsed["code"] === "number" ? parsed["code"] : 0,
    msg: typeof parsed["msg"] === "string" ? parsed["msg"] : "",
    data: (typeof parsed["data"] === "object" && parsed["data"] !== null ? parsed["data"] : {}) as Record<string, unknown>,
  };
}

export async function startLogin(region: WorkBuddyRegion): Promise<LoginStart> {
  const variant = variantFor(region);
  const url = `${variant.chatBase}/v2/plugin/auth/state?platform=${encodeURIComponent("CLI")}`;
  const response = await fetch(url, {
    method: "POST",
    headers: loginHeaders(region),
    body: "{}",
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  const envelope = await readEnvelope(response);
  if (!response.ok || envelope.code !== 0) {
    throw new Error(`发起登录失败（code ${envelope.code}）：${envelope.msg || `HTTP ${response.status}`}`);
  }
  const state = typeof envelope.data["state"] === "string" ? envelope.data["state"] : "";
  const authUrl = typeof envelope.data["authUrl"] === "string" ? envelope.data["authUrl"] : "";
  if (state === "" || authUrl === "") throw new Error("授权接口没有返回 state / authUrl");
  return { state, authUrl };
}

export async function pollLogin(region: WorkBuddyRegion, state: string): Promise<LoginPollResult> {
  const variant = variantFor(region);
  const url = `${variant.chatBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`;
  let envelope: { code: number; msg: string; data: Record<string, unknown> };
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: loginHeaders(region),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    envelope = await readEnvelope(response);
  } catch (error) {
    return { status: "pending", message: `轮询出错：${String(error)}` };
  }
  if (envelope.code === LOGIN_PENDING) {
    return { status: "pending", message: envelope.msg || "等待浏览器完成授权" };
  }
  if (envelope.code !== 0) {
    return { status: "error", message: `code ${envelope.code}：${envelope.msg || "上游未说明原因"}` };
  }
  const accessToken = typeof envelope.data["accessToken"] === "string" ? envelope.data["accessToken"] : "";
  if (accessToken === "") return { status: "pending", message: "等待令牌下发" };
  const uid = jwtUid(accessToken);
  const enterpriseId = typeof envelope.data["enterpriseId"] === "string" ? envelope.data["enterpriseId"] : "";
  const domain =
    typeof envelope.data["domain"] === "string" && envelope.data["domain"] !== ""
      ? envelope.data["domain"]
      : variant.origin.replace("https://", "");
  return {
    status: "ok",
    credential: {
      uid,
      enterpriseId,
      domain,
      accessToken,
      refreshToken: typeof envelope.data["refreshToken"] === "string" ? envelope.data["refreshToken"] : "",
      expiresAtMs: normalizeEpoch(envelope.data["expiresAt"]),
      region,
    },
  };
}

/** Decodes a uid from a JWT's payload (base64url, not padded). */
export function jwtUid(token: string): string {
  const segments = token.split(".");
  if (segments.length !== 3) return "";
  try {
    const payload = JSON.parse(atobUrl(segments[1] as string)) as Record<string, unknown>;
    for (const key of ["uid", "sub", "user_id", "userId"]) {
      const value = payload[key];
      if (typeof value === "string" && value !== "") return value;
    }
  } catch {
    // ignore
  }
  return "";
}

function atobUrl(value: string): string {
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  // atob is available in Workers; decode manually to be safe against padding.
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function normalizeEpoch(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric <= 1e12 ? numeric * 1000 : numeric;
}

// ---------------------------------------------------------------------------
// Token refresh.
// ---------------------------------------------------------------------------

export interface RefreshResult {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
  domain?: string;
}

export async function refreshAccessToken(credential: WorkBuddyCredential): Promise<RefreshResult> {
  const variant = variantFor(credential.region);
  const url = `${variant.chatBase}/v2/plugin/auth/token/refresh`;
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    "X-Refresh-Token": credential.refreshToken,
    "X-Auth-Refresh-Source": "workbuddy",
  };
  if (credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
  const response = await fetch(url, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`刷新 token 失败（HTTP ${response.status}）：${text.slice(0, 200)}`);
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("刷新响应不是合法 JSON");
  }
  const data = (typeof document["data"] === "object" && document["data"] !== null
    ? document["data"]
    : {}) as Record<string, unknown>;
  const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
  if (accessToken === "") throw new Error("刷新响应里没有 accessToken");
  return {
    accessToken,
    ...(typeof data["refreshToken"] === "string" && data["refreshToken"] !== "" ? { refreshToken: data["refreshToken"] } : {}),
    ...(Number.isFinite(Number(data["expiresIn"])) ? { expiresInSec: Number(data["expiresIn"]) } : {}),
    ...(typeof data["domain"] === "string" && data["domain"] !== "" ? { domain: data["domain"] } : {}),
  };
}

// ---------------------------------------------------------------------------
// Daily check-in (CN only).
// ---------------------------------------------------------------------------

const CHECKIN_ALREADY = 10001;

export async function checkin(credential: WorkBuddyCredential): Promise<{ ok: boolean; code: number; message: string }> {
  const variant = variantFor(credential.region);
  if (credential.region !== "cn") {
    return { ok: false, code: -1, message: "签到只有国内版账号支持" };
  }
  const response = await fetch(`${variant.billingBase}/v2/billing/meter/daily-checkin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${credential.accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  let envelope: { code: number; msg: string };
  try {
    envelope = await readEnvelope(response) as { code: number; msg: string; data: Record<string, unknown> };
  } catch (error) {
    return { ok: false, code: -1, message: String(error) };
  }
  const ok = envelope.code === 0 || envelope.code === CHECKIN_ALREADY;
  return {
    ok,
    code: envelope.code,
    message: envelope.msg !== "" ? envelope.msg : ok ? "签到成功" : `HTTP ${response.status}`,
  };
}

export { regionOfDomain };
