/**
 * Trae CN upstream HTTP client (chat via llm_utils_chat, fusion catalog,
 * credits, OAuth ExchangeToken refresh, and account probe).
 *
 * Adapted from dsh-trae-api (MIT).
 */

import type { UpstreamErrorKind } from "../workbuddy/protocol";
import type { AccountProbeResult, CreditSnapshot } from "../workbuddy/upstream";
import {
  buildTraeHeaders,
  classifyTraeError,
  extractReasoningEffort,
  extractTraeErrorMessage,
  isPlanAccessError,
  mapTraeReasoningEffort,
  toTraeTextBlocks,
  type TraeCatalogModel,
  type TraeCredential,
} from "./protocol";
import { probeAndTranslateTraeSse } from "./sse";
import { convertOpenAiMessagesForTrae } from "./tools";
import { variantForTraeEdition } from "./variants";

export type TraeChatResult =
  | { ok: true; response: Response }
  | {
      ok: false;
      status: number;
      kind: UpstreamErrorKind;
      message: string;
    };

export interface TraeRefreshResult {
  token: string;
  refreshToken?: string;
  expiresAtMs?: number;
  refreshExpiresAtMs?: number;
}

const JSON_TIMEOUT_MS = 30_000;
const ERROR_BODY_LIMIT = 4096;

const FUSION_FUNCTIONS = [
  "chat_v3",
  "solo_work_lite",
  "solo_agent",
  "solo_agent_lite",
  "solo_coder",
  "builder_v3",
  "builder",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInternalModel(name: string): boolean {
  return (
    /^custom_model/iu.test(name) ||
    /^(summary|deepsearch|intent|title_generation|input_optimization|fast_apply)/iu.test(name) ||
    /subagent|search_agent|browser_use|computer_use/iu.test(name)
  );
}

/**
 * Checks `display_contact_config.access.data.identity_list`:
 * Models excluding `0` require higher subscription tiers (fail with `code 1005 {"plan":5}`).
 */
function accessAllows(raw: unknown): boolean {
  if (!raw) return true;
  try {
    const cfg = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    if (!isRecord(cfg)) return true;
    const access = cfg["access"];
    if (!isRecord(access)) return true;
    if (access["enable"] === false) return false;
    const data = access["data"];
    if (!isRecord(data)) return true;
    const list = data["identity_list"];
    if (!Array.isArray(list) || list.length === 0) return true;
    return list.includes(0);
  } catch {
    return true;
  }
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value <= 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum <= 1e12 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function authHostFor(credential: TraeCredential): string {
  const variant = variantForTraeEdition(credential.edition);
  const custom = credential.host.trim().replace(/\/+$/u, "");
  return custom || variant.authHost;
}

/**
 * Fetches the account's real fusion model catalog (`POST /api/ide/v1/batch_get_detail_param`).
 */
export async function fetchTraeCatalog(credential: TraeCredential): Promise<TraeCatalogModel[]> {
  const variant = variantForTraeEdition(credential.edition);
  const headers = await buildTraeHeaders(credential, "application/json");
  const resp = await fetch(`${variant.chatBase}/api/ide/v1/batch_get_detail_param`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      functions: FUSION_FUNCTIONS,
      agent_type: "",
      current_config_info: { config_name: "", is_custom_model: false },
      mode_type: 0,
      access_type: 1,
      ab_force_vids: "",
      ab_autotest_advanced_mode: 0,
    }),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });

  const text = await resp.text();
  if (!resp.ok) {
    const kind = classifyTraeError(resp.status, text);
    const detail = extractTraeErrorMessage(text) || `HTTP ${resp.status}`;
    throw new Error(`Trae catalog fetch failed (${kind}): ${detail}`);
  }

  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error(`Trae catalog returned non-JSON (HTTP ${resp.status})`);
  }
  if (!isRecord(root)) throw new Error("Trae catalog returned unexpected payload");

  const groups = Array.isArray(root["function_configs"]) ? root["function_configs"] : [];
  const catalog: TraeCatalogModel[] = [];
  const seen = new Set<string>();

  for (const groupRaw of groups) {
    if (!isRecord(groupRaw)) continue;
    const fnName = typeof groupRaw["function"] === "string" ? groupRaw["function"] : "";
    if (!fnName) continue;
    const configs = Array.isArray(groupRaw["config_info_list"]) ? groupRaw["config_info_list"] : [];

    for (const cfgRaw of configs) {
      if (!isRecord(cfgRaw)) continue;
      const name = typeof cfgRaw["config_name"] === "string" ? cfgRaw["config_name"].trim() : "";
      if (!name || seen.has(name)) continue;
      if (cfgRaw["config_switch"] === false || cfgRaw["is_invisible_to_user"] === true) continue;
      if (isInternalModel(name)) continue;
      if (!accessAllows(cfgRaw["display_contact_config"])) continue;

      const display = isRecord(cfgRaw["display_config"]) ? cfgRaw["display_config"] : {};
      if (display["is_custom_model"] === true) continue;

      const details = Array.isArray(cfgRaw["model_detail_list"])
        ? cfgRaw["model_detail_list"].filter(isRecord)
        : [];
      const detail =
        details.find(
          (d) => typeof d["model_name"] === "string" && /__dev$/iu.test(d["model_name"]),
        ) ?? details[0];
      if (!detail || typeof detail["model_name"] !== "string" || !detail["model_name"]) continue;

      const ctxObj = isRecord(cfgRaw["context_window_tokens"])
        ? cfgRaw["context_window_tokens"]
        : null;
      const contextLength =
        Number(detail["prompt_max_tokens"] ?? ctxObj?.["dev"] ?? ctxObj?.["max"] ?? 0) || 128_000;
      const maxTokens = Number(detail["max_tokens"] ?? 0) || 0;

      const effortCfg = isRecord(cfgRaw["reasoning_effort_config"])
        ? cfgRaw["reasoning_effort_config"]
        : null;
      const efforts = Array.isArray(effortCfg?.["options"])
        ? effortCfg["options"].filter((x): x is string => typeof x === "string" && x.trim() !== "")
        : [];
      const defaultEffort =
        typeof effortCfg?.["default_level"] === "string" && effortCfg["default_level"]
          ? effortCfg["default_level"]
          : null;

      seen.add(name);
      catalog.push({
        id: name,
        displayName:
          typeof display["display_name"] === "string" && display["display_name"]
            ? display["display_name"]
            : name,
        multimodal: display["multimodal"] === true,
        contextLength,
        maxTokens,
        isDefault: cfgRaw["is_default"] === true,
        efforts,
        defaultEffort,
        function: fnName,
        configName: name,
        modelName: detail["model_name"],
      });
    }
  }

  return catalog;
}

/**
 * Fetches account credit balance (`GET {authHost}/trae/api/v2/pay/ide_user_ent_usage`).
 */
export async function fetchTraeCredits(credential: TraeCredential): Promise<CreditSnapshot> {
  const host = authHostFor(credential);
  const headers = await buildTraeHeaders(credential, "application/json");
  const resp = await fetch(`${host}/trae/api/v2/pay/ide_user_ent_usage`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });

  const text = await resp.text();
  if (!resp.ok) {
    const detail = extractTraeErrorMessage(text) || `HTTP ${resp.status}`;
    throw new Error(`Trae credits fetch failed (${resp.status}): ${detail}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Trae credits returned non-JSON (HTTP ${resp.status})`);
  }
  if (!isRecord(data)) throw new Error("Trae credits returned unexpected payload");

  const usage = isRecord(data["usage_summary"]) ? data["usage_summary"] : {};
  const balance = Number(data["total_balance"]);
  const total = Number(usage["total_amount"]);

  const rawPacks = Array.isArray(data["user_entitlement_pack_list"])
    ? data["user_entitlement_pack_list"]
    : [];
  const packages: CreditSnapshot["packages"] = [];
  for (const raw of rawPacks) {
    if (!isRecord(raw)) continue;
    const name =
      (typeof raw["display_desc"] === "string" && raw["display_desc"]) ||
      (typeof raw["group_name"] === "string" && raw["group_name"]) ||
      "(unnamed)";
    const packUsage = isRecord(raw["usage"]) ? raw["usage"] : null;
    const remain = packUsage ? Number(packUsage["remaining"] ?? packUsage["balance"]) : Number.NaN;
    const size = packUsage ? Number(packUsage["total"] ?? packUsage["quota"]) : Number.NaN;
    packages.push({
      name,
      ...(Number.isFinite(remain) ? { remain } : {}),
      ...(Number.isFinite(size) ? { size } : {}),
    });
  }

  return {
    ...(Number.isFinite(balance) ? { remaining: balance } : {}),
    ...(Number.isFinite(total) ? { total } : {}),
    packages,
  };
}

/**
 * Refreshes a Trae JWT via `POST {authHost}/cloudide/api/v3/trae/oauth/ExchangeToken`.
 */
export async function refreshTraeToken(credential: TraeCredential): Promise<TraeRefreshResult> {
  if (!credential.refreshToken) {
    throw new Error("No refreshToken available");
  }
  const variant = variantForTraeEdition(credential.edition);
  const host = authHostFor(credential);
  const resp = await fetch(`${host}/cloudide/api/v3/trae/oauth/ExchangeToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ClientID: variant.oauthClientId,
      RefreshToken: credential.refreshToken,
      ClientSecret: "-",
      UserID: credential.userId || "",
    }),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });

  const text = await resp.text();
  if (!resp.ok) {
    const detail = extractTraeErrorMessage(text) || text.slice(0, 200);
    throw new Error(`ExchangeToken failed (HTTP ${resp.status}): ${detail}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("ExchangeToken returned non-JSON");
  }
  const root = isRecord(data) ? data : {};
  const result = isRecord(root["Result"]) ? root["Result"] : root;
  const token = typeof result["Token"] === "string" ? result["Token"].trim() : "";
  if (!token) {
    throw new Error("ExchangeToken response missing Result.Token");
  }

  const refreshToken =
    typeof result["RefreshToken"] === "string" && result["RefreshToken"].trim() !== ""
      ? result["RefreshToken"].trim()
      : undefined;
  const expiresAtMs = parseEpochMs(result["TokenExpireAt"]);
  const refreshExpiresAtMs = parseEpochMs(result["RefreshExpireAt"]);

  return {
    token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    ...(refreshExpiresAtMs !== undefined ? { refreshExpiresAtMs } : {}),
  };
}

/**
 * Executes a fusion chat request (`POST /api/agent/v3/llm_utils_chat`), probes the first
 * Trae SSE event for immediate errors, and returns a standard OpenAI SSE Response.
 */
export async function traeChatCompletions(
  credential: TraeCredential,
  catalogEntry: TraeCatalogModel,
  openAiBody: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<TraeChatResult> {
  const variant = variantForTraeEdition(credential.edition);
  const tools = openAiBody["tools"];
  const parseTools = Array.isArray(tools) && tools.length > 0;
  const flatMessages = convertOpenAiMessagesForTrae(openAiBody["messages"], tools);

  const outboundBody: Record<string, unknown> = {
    messages: flatMessages.map((m) => ({
      role: m.role,
      content: toTraeTextBlocks(m.content),
    })),
    function: catalogEntry.function,
    config_name: catalogEntry.configName,
    model: catalogEntry.configName,
    model_name: catalogEntry.modelName,
    stream: true,
    request_id: crypto.randomUUID(),
    session_id: crypto.randomUUID(),
  };

  const askedMaxTokens = Number(openAiBody["max_tokens"] ?? openAiBody["max_completion_tokens"] ?? 0);
  if (catalogEntry.maxTokens > 0) {
    outboundBody["max_tokens"] =
      Number.isFinite(askedMaxTokens) && askedMaxTokens > 0
        ? Math.min(Math.floor(askedMaxTokens), catalogEntry.maxTokens)
        : catalogEntry.maxTokens;
  } else if (Number.isFinite(askedMaxTokens) && askedMaxTokens > 0) {
    outboundBody["max_tokens"] = Math.floor(askedMaxTokens);
  }

  const rawEffort = extractReasoningEffort(openAiBody);
  const mappedEffort = mapTraeReasoningEffort(rawEffort, catalogEntry.efforts);
  if (mappedEffort) {
    outboundBody["reasoning_effort"] = mappedEffort;
  }

  const headers = await buildTraeHeaders(credential, "text/event-stream");
  let response: Response;
  try {
    response = await fetch(`${variant.chatBase}/api/agent/v3/llm_utils_chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(outboundBody),
      ...(signal ? { signal } : {}),
    });
  } catch (error: unknown) {
    return {
      ok: false,
      status: 0,
      kind: "server",
      message: `Upstream connection failed: ${String(error)}`,
    };
  }

  if (!response.ok) {
    const errText = (await response.text().catch(() => "")).slice(0, ERROR_BODY_LIMIT);
    const kind = classifyTraeError(response.status, errText);
    const detail = extractTraeErrorMessage(errText) || `Upstream HTTP ${response.status}`;
    return {
      ok: false,
      status: response.status,
      kind,
      message: detail,
    };
  }

  if (!response.body) {
    return {
      ok: false,
      status: 502,
      kind: "server",
      message: "Upstream returned empty response body",
    };
  }

  const responseModel =
    typeof openAiBody["model"] === "string" && openAiBody["model"].trim() !== ""
      ? openAiBody["model"].trim()
      : catalogEntry.id;

  const probed = await probeAndTranslateTraeSse(response.body, responseModel, { parseTools });
  if (!probed.ok) {
    if (probed.rawError === "empty_stream") {
      return {
        ok: false,
        status: 502,
        kind: "server",
        message: probed.message,
      };
    }
    const kind = isPlanAccessError(probed.rawError)
      ? "client"
      : classifyTraeError(200, probed.rawError);
    const status =
      kind === "hard_credit"
        ? 402
        : kind === "session_dead"
          ? 401
          : kind === "soft_rate"
            ? 429
            : kind === "client"
              ? 400
              : 502;
    return {
      ok: false,
      status,
      kind,
      message: probed.message,
    };
  }

  return {
    ok: true,
    response: new Response(probed.stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }),
  };
}

/**
 * Probes a Trae account by fetching its catalog (if empty) and sending a minimal chat turn.
 */
export async function probeTraeAccount(
  credential: TraeCredential,
  cachedCatalog: readonly TraeCatalogModel[] = [],
  signal?: AbortSignal,
): Promise<AccountProbeResult> {
  let catalog = cachedCatalog;
  if (catalog.length === 0) {
    try {
      catalog = await fetchTraeCatalog(credential);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const kind = classifyTraeError(0, msg);
      return { ok: false, status: 502, model: "", kind, message: msg };
    }
  }
  const candidate = catalog.find((m) => m.isDefault) ?? catalog[0];
  if (!candidate) {
    return {
      ok: false,
      status: 502,
      model: "",
      kind: "not_found",
      message: "No models returned by Trae catalog",
    };
  }

  const outcome = await traeChatCompletions(
    credential,
    candidate,
    {
      model: candidate.id,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 16,
    },
    signal,
  );
  if (outcome.ok) {
    await outcome.response.body?.cancel().catch(() => undefined);
    return { ok: true, status: 200, model: candidate.id, kind: "", message: "OK" };
  }
  return {
    ok: false,
    status: outcome.status,
    model: candidate.id,
    kind: outcome.kind,
    message: outcome.message,
  };
}
