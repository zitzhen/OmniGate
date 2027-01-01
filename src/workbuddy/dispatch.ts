import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Env, WorkBuddyRegion } from "../types";
import type { AcquiredAccount } from "./pool-core";
import type { UpstreamErrorKind } from "./protocol";
import { chatCompletions } from "./upstream";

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

const INTERCEPTED_RETRY_DELAY_MS = 1_200;
const MAX_ATTEMPTS = 16;

export type WorkBuddyDispatchResult =
  | { ok: true; response: Response; accountId: string }
  | {
      ok: false;
      status: ContentfulStatusCode;
      kind: UpstreamErrorKind | "no_account";
      message: string;
      accountId: string | null;
    };

export function poolStub(env: Env, region: WorkBuddyRegion) {
  return env.POOL.get(env.POOL.idFromName(region));
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Dispatches a WorkBuddy chat-completions request with:
 * - Session affinity
 * - Multi-account failover + exponential backoff cooldown
 * - Single in-place retry on transient `intercepted` responses
 */
export async function dispatchWorkBuddyChat(
  env: Env,
  region: WorkBuddyRegion,
  body: Record<string, unknown>,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<WorkBuddyDispatchResult> {
  const stub = poolStub(env, region);
  const available = await stub.availableCount();
  if (available <= 0) {
    return {
      ok: false,
      status: 503,
      kind: "no_account",
      message: `No available WorkBuddy (${region}) accounts. Add or enable one in the admin panel.`,
      accountId: null,
    };
  }

  const tried: string[] = [];
  let interceptedRetried = false;
  let lastError: { status: number; kind: UpstreamErrorKind; message: string; accountId: string } | null = null;
  let retrySame: AcquiredAccount | null = null;

  const limit = Math.min(available, MAX_ATTEMPTS);
  for (let attempt = 0; attempt < limit; attempt++) {
    if (signal?.aborted) break;

    const picked: AcquiredAccount | null = retrySame ?? (await stub.acquire(sessionKey, tried));
    retrySame = null;
    if (!picked) break;

    if (!tried.includes(picked.id)) tried.push(picked.id);

    const result = await chatCompletions(picked.credential, body, signal);
    if (result.ok) {
      await stub.reportSuccess(picked.id, sessionKey);
      return { ok: true, response: result.response, accountId: picked.id };
    }

    lastError = {
      status: result.status,
      kind: result.kind,
      message: result.message,
      accountId: picked.id,
    };

    await stub.reportFailure(
      picked.id,
      `${result.kind}: ${result.message}`,
      COOLDOWN_KINDS.has(result.kind),
    );

    if (result.kind === "intercepted" && !interceptedRetried && !signal?.aborted) {
      interceptedRetried = true;
      await delay(INTERCEPTED_RETRY_DELAY_MS, signal);
      if (signal?.aborted) break;
      retrySame = picked;
      attempt -= 1;
      continue;
    }

    if (!FAILOVER_KINDS.has(result.kind)) break;
  }

  if (!lastError) {
    return {
      ok: false,
      status: 503,
      kind: "no_account",
      message: `No available WorkBuddy (${region}) accounts.`,
      accountId: null,
    };
  }

  const scope = tried.length >= available ? "All accounts failed" : `Tried ${tried.length}/${available} account(s)`;
  return {
    ok: false,
    status: KIND_STATUS[lastError.kind],
    kind: lastError.kind,
    message: `${scope}. Last error: ${lastError.message}`,
    accountId: lastError.accountId,
  };
}
