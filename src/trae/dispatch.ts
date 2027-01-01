/**
 * Multi-account Trae CN chat dispatcher with session affinity,
 * single in-place ExchangeToken retry on 401/session_dead, and failover with cooldown.
 */

import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Env } from "../types";
import type { UpstreamErrorKind } from "../workbuddy/protocol";
import type { WorkBuddyDispatchResult } from "../workbuddy/dispatch";
import type { TraeCatalogModel } from "./protocol";
import type { AcquiredTraeAccount } from "./pool-core";
import { traeChatCompletions } from "./upstream";
import type { TraeEdition } from "./variants";

const KIND_STATUS: Readonly<Record<UpstreamErrorKind, ContentfulStatusCode>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  not_found: 502,
  server: 502,
  intercepted: 429,
  client: 400,
};

const FAILOVER_KINDS = new Set<UpstreamErrorKind>([
  "hard_credit",
  "soft_rate",
  "session_dead",
  "server",
]);

const COOLDOWN_KINDS = new Set<UpstreamErrorKind>([
  "hard_credit",
  "soft_rate",
  "session_dead",
  "server",
]);

const MAX_ATTEMPTS = 16;

export type TraeDispatchResult = WorkBuddyDispatchResult;

export function traePoolStub(env: Env, edition: TraeEdition = "cn") {
  return env.TRAE_POOL.get(env.TRAE_POOL.idFromName(edition));
}

function resolveCatalogModel(
  catalog: readonly TraeCatalogModel[],
  requestedModel: string,
  allowDefaultFallback: boolean,
): TraeCatalogModel | null {
  const exact = catalog.find((m) => m.id === requestedModel);
  if (exact) return exact;
  const lowered = requestedModel.toLowerCase();
  const ci = catalog.find((m) => m.id.toLowerCase() === lowered);
  if (ci) return ci;
  if (allowDefaultFallback) {
    return catalog.find((m) => m.isDefault) ?? catalog[0] ?? null;
  }
  return null;
}

/**
 * Dispatches a Trae CN chat-completions request across the account pool:
 * - Resolves model against cached Trae fusion catalog
 * - Session affinity + LRU failover + exponential backoff cooldown
 * - Single in-place ExchangeToken refresh retry on `session_dead`
 */
export async function dispatchTraeChat(
  env: Env,
  edition: TraeEdition,
  body: Record<string, unknown>,
  options: { sessionKey: string; allowDefaultFallback: boolean },
  signal?: AbortSignal,
): Promise<TraeDispatchResult> {
  const stub = traePoolStub(env, edition);
  const available = await stub.availableCount();
  if (available <= 0) {
    return {
      ok: false,
      status: 503,
      kind: "no_account",
      message: `No available Trae (${edition}) accounts. Import one in the admin panel.`,
      accountId: null,
    };
  }

  const requestedModel = typeof body["model"] === "string" ? body["model"].trim() : "";
  const catalog = await stub.getCatalog(false);
  const catalogEntry = resolveCatalogModel(catalog, requestedModel, options.allowDefaultFallback);
  if (!catalogEntry) {
    return {
      ok: false,
      status: 400,
      kind: "client",
      message:
        catalog.length === 0
          ? `Trae (${edition}) model catalog is empty. Refresh catalog or check account credentials.`
          : `Model '${requestedModel}' not found in trae-${edition} catalog.`,
      accountId: null,
    };
  }

  const tried: string[] = [];
  const refreshedInPlace = new Set<string>();
  let retrySame: AcquiredTraeAccount | null = null;
  let lastError: {
    status: number;
    kind: UpstreamErrorKind;
    message: string;
    accountId: string;
  } | null = null;

  const limit = Math.min(available, MAX_ATTEMPTS);
  for (let attempt = 0; attempt < limit; attempt++) {
    if (signal?.aborted) break;

    const picked: AcquiredTraeAccount | null =
      retrySame ?? (await stub.acquire(options.sessionKey, tried));
    retrySame = null;
    if (!picked) break;

    if (!tried.includes(picked.id)) tried.push(picked.id);

    const result = await traeChatCompletions(picked.credential, catalogEntry, body, signal);
    if (result.ok) {
      await stub.reportSuccess(picked.id, options.sessionKey);
      return { ok: true, response: result.response, accountId: picked.id };
    }

    lastError = {
      status: result.status,
      kind: result.kind,
      message: result.message,
      accountId: picked.id,
    };

    // On 401/session_dead, attempt one serialized ExchangeToken refresh in place before cooling down
    if (
      result.kind === "session_dead" &&
      !refreshedInPlace.has(picked.id) &&
      picked.credential.refreshToken !== "" &&
      !signal?.aborted
    ) {
      refreshedInPlace.add(picked.id);
      const refreshed = await stub.refreshAccount(picked.id);
      if (refreshed) {
        retrySame = { id: picked.id, credential: refreshed };
        attempt -= 1;
        continue;
      }
    }

    await stub.reportFailure(
      picked.id,
      `${result.kind}: ${result.message}`,
      COOLDOWN_KINDS.has(result.kind),
    );

    if (!FAILOVER_KINDS.has(result.kind)) break;
  }

  if (!lastError) {
    return {
      ok: false,
      status: 503,
      kind: "no_account",
      message: `No available Trae (${edition}) accounts.`,
      accountId: null,
    };
  }

  const scope =
    tried.length >= available
      ? "All accounts failed"
      : `Tried ${tried.length}/${available} account(s)`;
  return {
    ok: false,
    status: KIND_STATUS[lastError.kind],
    kind: lastError.kind,
    message: `${scope}. Last error: ${lastError.message}`,
    accountId: lastError.accountId,
  };
}
