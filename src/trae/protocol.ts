/**
 * Trae CN private protocol helpers: headers, error classification,
 * reasoning effort mapping, and message content normalization.
 *
 * Adapted from dsh-trae-api (MIT).
 */

import type { UpstreamErrorKind } from "../workbuddy/protocol";
import { variantForTraeEdition, type TraeEdition } from "./variants";

export interface TraeCredential {
  edition: TraeEdition;
  account: string;
  userId: string;
  nickname: string;
  host: string;
  token: string;
  refreshToken: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
}

export interface TraeCatalogModel {
  id: string;
  displayName: string;
  multimodal: boolean;
  contextLength: number;
  maxTokens: number;
  isDefault: boolean;
  efforts: string[];
  defaultEffort: string | null;
  function: string;
  configName: string;
  modelName: string;
}

export interface TraeContentBlock {
  type: "text";
  text: string;
}

const HARD_CREDIT_MARKERS = [
  "insufficient credit",
  "no credit",
  "credit exhausted",
  "credits exhausted",
  "out of credit",
  "quota exceeded",
  "quota exhaust",
  "payment required",
  "积分不足",
  "额度不足",
  "余额不足",
  "积分用完",
  "额度用尽",
  "没有积分",
] as const;

const SESSION_DEAD_MARKERS = [
  "token expired",
  "invalid token",
  "unauthorized",
  "jwt expired",
  "login expired",
  "登录已过期",
  "登录失效",
] as const;

const EFFORT_CANON: Readonly<Record<string, string>> = {
  minimal: "low",
  low: "low",
  light: "low",
  medium: "medium",
  high: "high",
  max: "max",
  extra_high: "max",
};

const EFFORT_ORDER = ["low", "medium", "high", "max"] as const;

const encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

async function generateMachineAndDeviceId(): Promise<{ machineId: string; deviceId: string }> {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const machineId = bytesToHex(random);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(machineId)));
  const deviceId = bytesToHex(digest).slice(0, 32);
  return { machineId, deviceId };
}

/**
 * Checks whether the Trae JWT is expiring within `graceMs` (default 30 minutes).
 */
export function isTraeTokenExpiringSoon(
  credential: Pick<TraeCredential, "expiresAtMs">,
  graceMs = 30 * 60 * 1000,
): boolean {
  if (credential.expiresAtMs <= 0) return false;
  return Date.now() + graceMs >= credential.expiresAtMs;
}

/**
 * Builds fusion-protocol headers for Trae CN (`batch_get_detail_param`, `llm_utils_chat`, credits).
 * Machine/device IDs are randomly generated per request (upstream does not pin device to account).
 */
export async function buildTraeHeaders(
  credential: Pick<TraeCredential, "edition" | "token" | "userId">,
  accept = "application/json",
): Promise<Record<string, string>> {
  const variant = variantForTraeEdition(credential.edition);
  const { machineId, deviceId } = await generateMachineAndDeviceId();
  return {
    Authorization: `Cloud-IDE-JWT ${credential.token}`,
    "X-Cloudide-Token": credential.token,
    "x-ide-token": credential.token,
    "x-uid": credential.userId || "",
    "x-app-id": variant.appId,
    "x-device-id": deviceId,
    "x-machine-id": machineId,
    "x-request-id": crypto.randomUUID(),
    "x-app-version": variant.clientVersion,
    "x-app-version-code": variant.clientVersionCode,
    "x-ide-version": variant.clientVersion,
    "x-ide-version-code": variant.clientVersionCode,
    "x-ide-version-type": "stable",
    "x-device-cpu": "AMD",
    "x-device-type": "windows",
    "x-os-version": "Windows 10",
    "x-system-type": "Windows",
    "Content-Type": "application/json",
    Accept: accept,
  };
}

/**
 * Extracts a human-readable message from Trae JSON / SSE error payloads.
 * Handles Trae's empty-message + `code` + `extra` convention (e.g. `code 1005: {"plan":5}`).
 */
export function extractTraeErrorMessage(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const title = /<title>([^<]{1,200})<\/title>/iu.exec(trimmed);
    return title?.[1]?.trim() ?? trimmed.slice(0, 200);
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        for (const key of ["message", "msg", "error"]) {
          const val = obj[key];
          if (typeof val === "string" && val.trim() !== "") return val.trim();
          if (typeof val === "object" && val !== null) return JSON.stringify(val);
        }
        if (obj["extra"] !== undefined && obj["extra"] !== null) {
          const extra =
            typeof obj["extra"] === "string" ? obj["extra"] : JSON.stringify(obj["extra"]);
          const code = obj["code"];
          return `${code ? `code ${String(code)}: ` : ""}${extra}`;
        }
        if (obj["code"] !== undefined) {
          return `code ${String(obj["code"])}`;
        }
      }
    } catch {
      // Not valid JSON
    }
  }
  return trimmed.slice(0, 300);
}

/**
 * Detects Trae's subscription-plan gate (`code 1005` / `{"plan":N}`),
 * which is a client/model access error and must NOT cool down the account.
 */
export function isPlanAccessError(body: string): boolean {
  if (body.includes('"code":1005') || body.includes("code 1005")) return true;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (Number(obj["code"]) === 1005) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Classifies a Trae HTTP or SSE-level error into OmniGate's `UpstreamErrorKind`.
 */
export function classifyTraeError(status: number, body: string): UpstreamErrorKind {
  if (isPlanAccessError(body)) return "client";
  if (status === 401 || status === 403) {
    // 403 could be token expired or access denied; inspect markers first
    const lower = body.toLowerCase();
    if (status === 401 || SESSION_DEAD_MARKERS.some((m) => lower.includes(m) || body.includes(m))) {
      return "session_dead";
    }
  }
  if (status === 402) return "hard_credit";

  const lower = body.toLowerCase();
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
  }
  for (const marker of SESSION_DEAD_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "session_dead";
  }
  if (status === 429) return "soft_rate";
  if (status === 404) return "not_found";
  if (status >= 500 || status === 0) return "server";
  return "client";
}

/**
 * Trae's `llm_utils_chat` requires `messages[].content` to be an array of
 * `{ type: "text", text }` blocks — a plain string returns HTTP 400.
 */
export function toTraeTextBlocks(content: unknown): TraeContentBlock[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (Array.isArray(content)) {
    const blocks: TraeContentBlock[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        blocks.push({ type: "text", text: item });
      } else if (typeof item === "object" && item !== null) {
        const obj = item as Record<string, unknown>;
        if (typeof obj["text"] === "string") {
          blocks.push({ type: "text", text: obj["text"] });
        } else if (typeof obj["content"] === "string") {
          blocks.push({ type: "text", text: obj["content"] });
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
  }
  return [{ type: "text", text: "" }];
}

/**
 * Extracts requested reasoning effort from OpenAI `reasoning_effort` or `reasoning.effort`.
 */
export function extractReasoningEffort(body: Record<string, unknown>): string | null {
  const direct = body["reasoning_effort"] ?? body["reasoningEffort"];
  if (typeof direct === "string" && direct.trim() !== "") {
    const val = direct.trim().toLowerCase();
    return val === "off" || val === "none" ? null : val;
  }
  const reasoning = body["reasoning"];
  if (typeof reasoning === "string" && reasoning.trim() !== "") {
    return reasoning.trim().toLowerCase();
  }
  if (typeof reasoning === "object" && reasoning !== null && !Array.isArray(reasoning)) {
    const effort = (reasoning as Record<string, unknown>)["effort"];
    if (typeof effort === "string" && effort.trim() !== "") {
      return effort.trim().toLowerCase();
    }
  }
  return null;
}

/**
 * Maps client reasoning effort (`low`/`medium`/`high`/`max`/etc.) to the closest
 * level supported by the target Trae model (e.g. `light`, `extra_high`).
 */
export function mapTraeReasoningEffort(
  level: string | null | undefined,
  supported: readonly string[] | undefined,
): string | null {
  if (!level) return null;
  const key = level.trim().toLowerCase();
  if (!key) return null;
  const want = EFFORT_CANON[key];
  if (!want) return key;

  const opts = (supported ?? [])
    .filter((raw) => typeof raw === "string" && raw.trim() !== "")
    .map((raw) => ({
      raw,
      canon: EFFORT_CANON[raw.toLowerCase()] ?? raw.toLowerCase(),
    }));
  if (opts.length === 0) return key;

  const exact = opts.find((o) => o.canon === want);
  if (exact) return exact.raw;

  const wantIdx = EFFORT_ORDER.indexOf(want as (typeof EFFORT_ORDER)[number]);
  let best = opts[0]!;
  let bestDist = Infinity;
  let bestIdx = -1;
  for (const o of opts) {
    const oi = EFFORT_ORDER.indexOf(o.canon as (typeof EFFORT_ORDER)[number]);
    if (oi < 0) continue;
    const dist = Math.abs(oi - wantIdx);
    // Prefer higher effort on ties (e.g., medium -> high rather than light)
    if (dist < bestDist || (dist === bestDist && oi > bestIdx)) {
      best = o;
      bestDist = dist;
      bestIdx = oi;
    }
  }
  return best.raw;
}
