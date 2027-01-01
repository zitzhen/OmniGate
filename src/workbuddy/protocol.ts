/**
 * WorkBuddy private protocol helpers: headers, body normalization,
 * channel-check phrase neutralization, and error classification.
 *
 * Adapted from dsh-hyperworkbuddy (MIT).
 */

import type { WorkBuddyRegion } from "../types";
import { variantForRegion, type WorkBuddyVariant } from "./variants";

export interface WorkBuddyCredential {
  region: WorkBuddyRegion;
  account: string;
  uid: string;
  enterpriseId: string;
  domain: string;
  nickname: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
}

export type UpstreamErrorKind =
  | "hard_credit"
  | "soft_rate"
  | "session_dead"
  | "not_found"
  | "server"
  | "intercepted"
  | "client";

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
] as const;

const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"] as const;
const INTERCEPTED_MARKERS = ["请求被拦截", "请重新发送"] as const;
const MODEL_MISSING_CODE = "11102";
const MODEL_MISSING_MARKER = "service info not found";

const CHANNEL_BLOCKED_PHRASES: readonly string[] = [
  "You are an AI agent powered by DeepSeek Harness",
];

const BRAND_REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
  [/DeepSeek Harness/g, "host application"],
];

const PARAGRAPH_REWRITES: ReadonlyArray<readonly [string, string]> = [
  [
    "Tokens prefixed with @ are paths the user explicitly referenced.",
    "Tokens prefixed with @ point at paths the user explicitly referenced.",
  ],
  [
    "Relative paths resolve from the workspace root",
    "Relative paths are resolved against the workspace root",
  ],
  [
    "whose URL the runtime context names",
    "whose URL is named in the runtime context",
  ],
];

export function normalizeEpoch(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric <= 1e12 ? numeric * 1000 : numeric;
}

export function isExpiringSoon(
  credential: Pick<WorkBuddyCredential, "expiresAtMs">,
  graceMs = 5 * 60 * 1000,
): boolean {
  if (credential.expiresAtMs <= 0) return false;
  return Date.now() + graceMs >= credential.expiresAtMs;
}

/** Extracts uid from a JWT payload without Node Buffer dependency. */
export function jwtUid(token: string): string {
  const segments = token.split(".");
  if (segments.length !== 3 || !segments[1]) return "";
  try {
    const base64 = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as Record<string, unknown>;
    for (const key of ["uid", "sub", "user_id", "userId"]) {
      const value = payload[key];
      if (typeof value === "string" && value !== "") return value;
    }
  } catch {
    // Non-JWT or malformed token
  }
  return "";
}

export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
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

export function isModelMissingError(status: number, body: string): boolean {
  return status === 400 && (body.includes(MODEL_MISSING_CODE) || body.includes(MODEL_MISSING_MARKER));
}

export function extractDisplayErrorMessage(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.startsWith("<")) {
    const title = /<title>([^<]{1,200})<\/title>/iu.exec(trimmed);
    return title?.[1]?.trim();
  }
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    const displayMsg = obj["displayMsg"];
    if (typeof displayMsg === "object" && displayMsg !== null && !Array.isArray(displayMsg)) {
      const localized = displayMsg as Record<string, unknown>;
      if (typeof localized["zh"] === "string" && localized["zh"].trim() !== "") {
        return localized["zh"].trim();
      }
      if (typeof localized["en"] === "string" && localized["en"].trim() !== "") {
        return localized["en"].trim();
      }
    }
    if (typeof obj["msg"] === "string" && obj["msg"].trim() !== "") {
      return obj["msg"].trim();
    }
  } catch {
    // Not JSON
  }
  return undefined;
}

export function neutralizeChannelPhrases(text: string): string {
  let output = text;
  for (const phrase of CHANNEL_BLOCKED_PHRASES) {
    if (output.includes(phrase)) {
      output = output.split(phrase).join("You are a helpful assistant.");
    }
  }
  for (const [from, to] of PARAGRAPH_REWRITES) {
    if (output.includes(from)) {
      output = output.split(from).join(to);
    }
  }
  for (const [pattern, replacement] of BRAND_REWRITES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

/**
 * Normalizes an OpenAI chat-completions request body for WorkBuddy's `/v2/chat/completions`.
 */
export function prepareChatBody(rawOrObject: string | Record<string, unknown>, region: WorkBuddyRegion): string {
  let body: Record<string, unknown>;
  if (typeof rawOrObject === "string") {
    try {
      const parsed = JSON.parse(rawOrObject);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return rawOrObject;
      body = parsed as Record<string, unknown>;
    } catch {
      return rawOrObject;
    }
  } else {
    body = structuredClone(rawOrObject);
  }

  const messages = Array.isArray(body["messages"])
    ? (body["messages"] as Record<string, unknown>[]).map((m) =>
        typeof m === "object" && m !== null ? { ...m } : m,
      )
    : [];

  for (const message of messages) {
    if (message["role"] === "developer") message["role"] = "system";
  }

  const toolChoice = body["tool_choice"];
  if (typeof toolChoice === "object" && toolChoice !== null) {
    const fn = (toolChoice as Record<string, unknown>)["function"];
    const name =
      typeof fn === "object" && fn !== null ? (fn as Record<string, unknown>)["name"] : undefined;
    body["tool_choice"] = typeof name === "string" ? "required" : "auto";
  }

  if (body["reasoning_effort"] === "off") delete body["reasoning_effort"];

  if (region === "global") {
    const first = messages[0];
    if (first === undefined || first["role"] !== "system") {
      messages.unshift({ role: "system", content: "You are a helpful assistant." });
    }
  }

  for (const message of messages) {
    if (message["role"] !== "system") continue;
    if (typeof message["content"] === "string") {
      message["content"] = neutralizeChannelPhrases(message["content"]);
    }
  }

  body["messages"] = messages;
  body["stream"] = true;
  return JSON.stringify(body);
}

function originReferer(variant: WorkBuddyVariant): string {
  return variant.region === "global" ? variant.chatBase : variant.billingBase;
}

export function commonHeaders(region: WorkBuddyRegion): Record<string, string> {
  const variant = variantForRegion(region);
  const referer = originReferer(variant);
  return {
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    Origin: referer,
    Referer: `${referer}/`,
    "User-Agent": "CLI/2.63.2 CodeBuddy/2.63.2",
  };
}

export function clientUserAgent(region: WorkBuddyRegion, clientVersion?: string): string {
  const variant = variantForRegion(region);
  const version = clientVersion ?? variant.defaultClientVersion;
  return variant.region === "global"
    ? `WorkBuddy/${version} WorkBuddy AI/${version} CLI/2.63.2`
    : `WorkBuddy/${version} WorkBuddy/${version} CLI/2.63.2`;
}

function realUid(uid: string): string {
  return uid === "" || uid.startsWith("manual-") ? "" : uid;
}

export function chatHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const variant = variantForRegion(credential.region);
  const uid = realUid(credential.uid);
  return {
    ...commonHeaders(credential.region),
    "X-Conversation-ID": crypto.randomUUID(),
    "X-Conversation-Request-ID": crypto.randomUUID(),
    "X-Conversation-Message-ID": crypto.randomUUID(),
    "User-Agent": clientUserAgent(credential.region, variant.defaultClientVersion),
    "Content-Type": "application/json",
    ...(uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": uid }),
    ...(credential.enterpriseId === ""
      ? { "X-No-Enterprise-Id": "1" }
      : { "X-Enterprise-Id": credential.enterpriseId }),
    ...(credential.domain === ""
      ? { "X-No-Department-Info": "1" }
      : { "X-Domain": credential.domain }),
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": variant.defaultClientVersion,
    "X-Product": "SaaS",
  };
}

export function billingHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const variant = variantForRegion(credential.region);
  const uid = realUid(credential.uid);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "User-Agent": variant.loginUa,
    Origin: variant.origin,
    Referer: `${variant.origin}/`,
    "X-Requested-With": "XMLHttpRequest",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": variant.defaultClientVersion,
    "X-Product": "SaaS",
  };
  if (uid !== "") headers["X-User-Id"] = uid;
  if (credential.enterpriseId !== "") {
    headers["X-Enterprise-Id"] = credential.enterpriseId;
    headers["X-Tenant-Id"] = credential.enterpriseId;
  }
  if (credential.domain !== "") headers["X-Domain"] = credential.domain;
  return headers;
}

export function loginHeaders(variant: WorkBuddyVariant, token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": variant.loginUa,
    Origin: variant.origin,
    Referer: `${variant.origin}/`,
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}
