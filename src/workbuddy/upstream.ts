/**
 * WorkBuddy upstream HTTP client (chat, catalog, credits, token refresh, browser login, probe).
 * Adapted from dsh-hyperworkbuddy (MIT).
 */

import type { WorkBuddyRegion } from "../types";
import {
  billingHeaders,
  chatHeaders,
  classifyUpstreamError,
  commonHeaders,
  extractDisplayErrorMessage,
  isModelMissingError,
  jwtUid,
  loginHeaders,
  normalizeEpoch,
  prepareChatBody,
  type UpstreamErrorKind,
  type WorkBuddyCredential,
} from "./protocol";
import { variantForRegion } from "./variants";

export interface UpstreamModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  credits?: string;
  free: boolean;
}

export interface CreditSnapshot {
  remaining?: number;
  total?: number;
  unlimited?: boolean;
  packages: { name: string; remain?: number; size?: number }[];
}

export type ChatResult =
  | { ok: true; response: Response }
  | {
      ok: false;
      status: number;
      kind: UpstreamErrorKind;
      message: string;
      modelMissing: boolean;
    };

export type LoginPoll =
  | { status: "pending"; message: string }
  | { status: "ok"; credential: WorkBuddyCredential }
  | { status: "error"; message: string };

export interface AccountProbeResult {
  ok: boolean;
  status: number;
  model: string;
  kind: string;
  message: string;
}

const ERROR_BODY_LIMIT = 4096;
const JSON_TIMEOUT_MS = 30_000;
const LOGIN_PENDING = 11217;
const CHECKIN_ALREADY = 10001;
const PROBE_MODEL_ID = "deepseek-v4.1-flash";

interface Envelope {
  code: number;
  msg: string;
  data: unknown;
}

async function readEnvelope(response: Response, what: string): Promise<Envelope> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${what}: non-JSON response (HTTP ${response.status})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${what}: unexpected response shape (HTTP ${response.status})`);
  }
  const doc = parsed as Record<string, unknown>;
  return {
    code: typeof doc["code"] === "number" ? doc["code"] : 0,
    msg: typeof doc["msg"] === "string" ? doc["msg"] : "",
    data: doc["data"],
  };
}

export async function chatCompletions(
  credential: WorkBuddyCredential,
  rawOrBody: string | Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ChatResult> {
  const variant = variantForRegion(credential.region);
  const prepared = prepareChatBody(rawOrBody, credential.region);
  const url = `${variant.chatBase}/v2/chat/completions`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        ...chatHeaders(credential),
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: prepared,
      ...(signal ? { signal } : {}),
    });
  } catch (error: unknown) {
    return {
      ok: false,
      status: 0,
      kind: "server",
      message: `Upstream connection failed: ${String(error)}`,
      modelMissing: false,
    };
  }
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).slice(0, ERROR_BODY_LIMIT);
    const kind = classifyUpstreamError(response.status, body);
    const detail = extractDisplayErrorMessage(body) ?? `Upstream HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      kind,
      message: detail,
      modelMissing: isModelMissingError(response.status, body),
    };
  }
  return { ok: true, response };
}

function toUpstreamModel(row: Record<string, unknown>): UpstreamModel | undefined {
  const id = typeof row["id"] === "string" ? row["id"] : "";
  if (id === "" || row["disabled"] === true) return undefined;
  const maxInput = Number(row["maxInputTokens"] ?? 0);
  if (!Number.isFinite(maxInput) || maxInput <= 0) return undefined;
  const maxOutput = Number(row["maxOutputTokens"] ?? 0);
  let contextWindow = maxInput;
  const contextRaw = row["contextWindow"];
  if (typeof contextRaw === "object" && contextRaw !== null) {
    const preferred = Number((contextRaw as Record<string, unknown>)["defaultLength"] ?? 0);
    if (Number.isFinite(preferred) && preferred > 0) contextWindow = preferred;
  } else if (Number.isFinite(contextRaw) && Number(contextRaw) > 0) {
    contextWindow = Number(contextRaw);
  }
  const creditsRaw = row["credits"];
  const credits =
    typeof creditsRaw === "string" && creditsRaw.trim() !== ""
      ? creditsRaw.trim().replace(/\s+credits?$/iu, "").trim()
      : undefined;
  return {
    id,
    name: typeof row["name"] === "string" && row["name"] !== "" ? row["name"] : id,
    contextWindow,
    maxTokens:
      Number.isFinite(maxOutput) && maxOutput > 0
        ? maxOutput
        : Math.max(4096, Math.floor(contextWindow / 3)),
    supportsImages: row["supportsImages"] === true && row["disabledMultimodal"] !== true,
    ...(credits ? { credits } : {}),
    free: credits !== undefined && /^x?0(?:\.0+)?$/iu.test(credits),
  };
}

export async function fetchCatalog(credential: WorkBuddyCredential): Promise<UpstreamModel[]> {
  const variant = variantForRegion(credential.region);
  const url = `${variant.chatBase}/v3/config`;
  const headers: Record<string, string> = {
    ...commonHeaders(credential.region),
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (variant.region === "global") {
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
    const kind = classifyUpstreamError(response.status, text);
    const detail = extractDisplayErrorMessage(text) ?? `HTTP ${response.status}`;
    throw new Error(`Catalog fetch failed (${kind}): ${detail}`);
  }
  const root = JSON.parse(text) as Record<string, unknown>;
  const data =
    typeof root["data"] === "object" && root["data"] !== null
      ? (root["data"] as Record<string, unknown>)
      : root;
  const agents = Array.isArray(data["agents"]) ? (data["agents"] as Record<string, unknown>[]) : [];
  const cli = agents.find((a) => a["name"] === "cli");
  const ids =
    cli && Array.isArray(cli["models"])
      ? cli["models"].filter((id): id is string => typeof id === "string" && id !== "")
      : [];
  if (ids.length === 0) throw new Error("Catalog has no cli model list");

  const rows = Array.isArray(data["models"]) ? (data["models"] as Record<string, unknown>[]) : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (typeof row["id"] === "string" && row["id"] !== "") byId.set(row["id"], row);
  }

  const out: UpstreamModel[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    const model = toUpstreamModel(row);
    if (model) out.push(model);
  }
  return out;
}

function formatBillingTime(date: Date, offsetHours: number): string {
  const shifted = new Date(date.getTime() + offsetHours * 3600 * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

async function fetchCreditsFromBase(
  base: string,
  credential: WorkBuddyCredential,
): Promise<CreditSnapshot> {
  if (credential.region === "cn" && credential.enterpriseId !== "") {
    const res = await fetch(`${base}/v2/billing/meter/get-enterprise-user-usage`, {
      method: "POST",
      headers: billingHeaders(credential),
      body: "{}",
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const env = await readEnvelope(res, "Enterprise credits failed");
    if (!res.ok || env.code !== 0) {
      throw new Error(`Enterprise credits failed (${env.code || res.status}): ${env.msg}`);
    }
    const root = (typeof env.data === "object" && env.data !== null ? env.data : {}) as Record<
      string,
      unknown
    >;
    const pick = (...keys: string[]) => {
      for (const k of keys) {
        const v = Number(root[k]);
        if (Number.isFinite(v)) return v;
      }
      return Number.NaN;
    };
    const limit = pick("limitNum", "limit_num");
    const used = pick("credit", "used_num");
    const unlimited = limit === -1;
    const remaining =
      unlimited || !Number.isFinite(limit) || !Number.isFinite(used)
        ? undefined
        : Math.max(0, limit - used);
    return {
      ...(unlimited ? { unlimited: true } : {}),
      ...(!unlimited && Number.isFinite(limit) ? { total: limit } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      packages: [
        {
          name: "Enterprise",
          ...(!unlimited && Number.isFinite(limit) ? { size: limit } : {}),
          ...(remaining !== undefined ? { remain: remaining } : {}),
        },
      ],
    };
  }

  const now = new Date();
  const offsetHours = credential.region === "cn" ? 8 : 0;
  const res = await fetch(`${base}/v2/billing/meter/get-user-resource`, {
    method: "POST",
    headers: billingHeaders(credential),
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: "p_tcaca",
      Status: [0, 3],
      PackageEndTimeRangeBegin: formatBillingTime(now, offsetHours),
      PackageEndTimeRangeEnd: formatBillingTime(
        new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000),
        offsetHours,
      ),
    }),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  const env = await readEnvelope(res, "Credits fetch failed");
  if (!res.ok || env.code !== 0) {
    throw new Error(`Credits fetch failed (${env.code || res.status}): ${env.msg}`);
  }
  const root = (typeof env.data === "object" && env.data !== null ? env.data : {}) as Record<
    string,
    unknown
  >;
  const wrapper = (typeof root["Response"] === "object" && root["Response"] !== null
    ? root["Response"]
    : root) as Record<string, unknown>;
  const inner = (typeof wrapper["Data"] === "object" && wrapper["Data"] !== null
    ? wrapper["Data"]
    : {}) as Record<string, unknown>;
  const rows = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];

  const num = (src: Record<string, unknown>, k: string) => {
    const v = Number(src[k]);
    return Number.isFinite(v) ? v : 0;
  };

  let remaining = 0;
  let total = 0;
  const packages: CreditSnapshot["packages"] = [];
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) continue;
    const acc = raw as Record<string, unknown>;
    const size = num(acc, "CycleCapacitySize");
    const cycleRemain = num(acc, "CycleCapacityRemain");
    const cycleUsed = num(acc, "CycleCapacityUsed");
    const capRemain = num(acc, "CapacityRemain");
    const remain = Math.max(0, size > 0 || cycleRemain > 0 || cycleUsed > 0 ? cycleRemain : capRemain);
    const pkgSize = size > 0 ? size : num(acc, "CapacitySize");
    remaining += remain;
    total += pkgSize;
    packages.push({
      name: typeof acc["PackageName"] === "string" ? acc["PackageName"] : "(unnamed)",
      remain,
      size: pkgSize,
    });
  }
  return { remaining, total, packages };
}

export async function fetchCredits(credential: WorkBuddyCredential): Promise<CreditSnapshot> {
  const variant = variantForRegion(credential.region);
  const bases =
    variant.billingBase === variant.chatBase
      ? [variant.billingBase]
      : [variant.billingBase, variant.chatBase];

  let lastError: unknown;
  for (const base of bases) {
    try {
      return await fetchCreditsFromBase(base, credential);
    } catch (error: unknown) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function refreshAccessToken(
  credential: WorkBuddyCredential,
): Promise<{ accessToken: string; refreshToken?: string; expiresInSec?: number; domain?: string }> {
  const variant = variantForRegion(credential.region);
  const url = `${variant.chatBase}/v2/plugin/auth/token/refresh`;
  const headers: Record<string, string> = {
    ...commonHeaders(credential.region),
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
  if (!response.ok) {
    throw new Error(`Refresh token failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  const root = JSON.parse(text) as Record<string, unknown>;
  const data =
    typeof root["data"] === "object" && root["data"] !== null
      ? (root["data"] as Record<string, unknown>)
      : root;
  const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
  if (accessToken === "") throw new Error("Refresh response missing accessToken");
  return {
    accessToken,
    ...(typeof data["refreshToken"] === "string" && data["refreshToken"] !== ""
      ? { refreshToken: data["refreshToken"] }
      : {}),
    ...(Number.isFinite(Number(data["expiresIn"]))
      ? { expiresInSec: Number(data["expiresIn"]) }
      : {}),
    ...(typeof data["domain"] === "string" && data["domain"] !== ""
      ? { domain: data["domain"] }
      : {}),
  };
}

export async function startLogin(
  region: WorkBuddyRegion,
): Promise<{ state: string; authUrl: string }> {
  const variant = variantForRegion(region);
  const url = `${variant.chatBase}/v2/plugin/auth/state?platform=${encodeURIComponent("CLI")}`;
  const response = await fetch(url, {
    method: "POST",
    headers: loginHeaders(variant),
    body: "{}",
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  const env = await readEnvelope(response, "Start login failed");
  if (!response.ok || env.code !== 0) {
    throw new Error(`Start login failed (code ${env.code || response.status}): ${env.msg}`);
  }
  const data = (typeof env.data === "object" && env.data !== null ? env.data : {}) as Record<
    string,
    unknown
  >;
  const state = typeof data["state"] === "string" ? data["state"] : "";
  const authUrl = typeof data["authUrl"] === "string" ? data["authUrl"] : "";
  if (!state || !authUrl) throw new Error("Auth endpoint did not return state/authUrl");
  return { state, authUrl };
}

async function fetchLoginNickname(
  region: WorkBuddyRegion,
  state: string,
  token: string,
): Promise<string> {
  const variant = variantForRegion(region);
  const url = `${variant.chatBase}/v2/plugin/login/account?state=${encodeURIComponent(state)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: loginHeaders(variant, token),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  const parsed = (await res.json()) as Record<string, unknown>;
  const data = (typeof parsed["data"] === "object" && parsed["data"] !== null
    ? parsed["data"]
    : {}) as Record<string, unknown>;
  return typeof data["nickname"] === "string" ? data["nickname"] : "";
}

export async function pollLogin(region: WorkBuddyRegion, state: string): Promise<LoginPoll> {
  const variant = variantForRegion(region);
  const url = `${variant.chatBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`;
  let env: Envelope;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: loginHeaders(variant),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    env = await readEnvelope(res, "Poll login failed");
  } catch (error: unknown) {
    return { status: "pending", message: `Poll network error: ${String(error)}` };
  }
  if (env.code === LOGIN_PENDING) {
    return { status: "pending", message: env.msg || "Waiting for browser authorization" };
  }
  if (env.code !== 0) {
    return { status: "error", message: `code ${env.code}: ${env.msg || "unknown error"}` };
  }
  const data = (typeof env.data === "object" && env.data !== null ? env.data : {}) as Record<
    string,
    unknown
  >;
  const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
  if (accessToken === "") return { status: "pending", message: "Waiting for accessToken" };

  const uid = jwtUid(accessToken);
  const enterpriseId = typeof data["enterpriseId"] === "string" ? data["enterpriseId"] : "";
  const nickname = await fetchLoginNickname(region, state, accessToken).catch(() => "");
  const domain =
    typeof data["domain"] === "string" && data["domain"] !== ""
      ? data["domain"]
      : variant.origin.replace(/^https?:\/\//u, "");

  return {
    status: "ok",
    credential: {
      region,
      account: `${uid || "user"}:${enterpriseId}`,
      uid,
      enterpriseId,
      domain,
      nickname,
      accessToken,
      refreshToken: typeof data["refreshToken"] === "string" ? data["refreshToken"] : "",
      expiresAtMs: normalizeEpoch(data["expiresAt"]),
      refreshExpiresAtMs: normalizeEpoch(data["refreshExpiresAt"]),
    },
  };
}

export async function probeAccount(
  credential: WorkBuddyCredential,
  fallbacks: readonly string[] = [],
  signal?: AbortSignal,
): Promise<AccountProbeResult> {
  const candidates = [
    PROBE_MODEL_ID,
    ...fallbacks.filter((id) => id !== "" && id !== PROBE_MODEL_ID),
  ];
  let result: AccountProbeResult = {
    ok: false,
    status: 0,
    model: PROBE_MODEL_ID,
    kind: "server",
    message: "No probe model available",
  };
  for (const model of candidates) {
    const outcome = await chatCompletions(
      credential,
      {
        model,
        stream: true,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      },
      signal,
    );
    if (outcome.ok) {
      try {
        await outcome.response.body?.cancel();
      } catch {
        // ignore
      }
      return { ok: true, status: outcome.response.status, model, kind: "", message: "OK" };
    }
    result = {
      ok: false,
      status: outcome.status,
      model,
      kind: outcome.kind,
      message: outcome.message,
    };
    if (!outcome.modelMissing) return result;
  }
  return result;
}

export async function checkin(
  credential: WorkBuddyCredential,
): Promise<{ ok: boolean; code: number; message: string }> {
  const variant = variantForRegion(credential.region);
  if (!variant.hasCheckin) {
    return { ok: false, code: -1, message: "Checkin is only supported for CN accounts" };
  }
  const response = await fetch(`${variant.billingBase}/v2/billing/meter/daily-checkin`, {
    method: "POST",
    headers: billingHeaders(credential),
    body: "{}",
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  try {
    const env = await readEnvelope(response, "Checkin failed");
    const ok = env.code === 0 || env.code === CHECKIN_ALREADY;
    return { ok, code: env.code, message: env.msg || (ok ? "OK" : `HTTP ${response.status}`) };
  } catch (error: unknown) {
    return { ok: false, code: -1, message: String(error) };
  }
}
