/**
 * WorkBuddy request dispatch: picks an account, forwards the chat request
 * through the private protocol, records usage, and handles token refresh.
 *
 * This is the glue between the OpenAI-facing gateway and the WorkBuddy client.
 */

import type { Context } from "hono";
import type { AppEnv, GatewayContext, UpstreamRow, WorkBuddyAccountRow, WorkBuddyRegion } from "../../types";
import { ApiError } from "../../lib/http";
import { markKeyUsed, recordUsage } from "../../lib/usage";
import { workbuddyChat, refreshAccessToken, fetchCatalog } from "./client";
import { variantFor } from "./variants";
import {
  accountById,
  decryptAccount,
  enabledAccountsByRegion,
  isExpiringSoon,
  markAccountError,
  markAccountUsed,
  updateAccountTokens,
} from "./accounts";
import { tapSseUsage } from "../sse";

/**
 * A synthetic WorkBuddy upstream's `base_url` is ignored; the region is stored
 * in the alias so the adapter knows which host to talk to.
 */
function regionOfUpstream(upstream: UpstreamRow): WorkBuddyRegion {
  if (upstream.alias === "workbuddy-ai") return "global";
  return "cn";
}

/** Picks the least-recently-used enabled account for the region. */
async function pickAccount(
  c: Context<AppEnv>,
  userId: string,
  region: WorkBuddyRegion,
): Promise<WorkBuddyAccountRow | null> {
  const accounts = await enabledAccountsByRegion(c.env.DB, userId, region);
  if (accounts.length === 0) return null;
  accounts.sort((a, b) => (a.last_used_at ?? "").localeCompare(b.last_used_at ?? ""));
  return accounts[0] ?? null;
}

async function withRefreshedCredential(
  c: Context<AppEnv>,
  row: WorkBuddyAccountRow,
) {
  let credential = await decryptAccount(c.env.DB, row, c.env.SECRET);
  if (isExpiringSoon(credential) && credential.refreshToken !== "") {
    try {
      const refreshed = await refreshAccessToken(credential);
      const expiresAtMs =
        refreshed.expiresInSec !== undefined
          ? Date.now() + refreshed.expiresInSec * 1000
          : credential.expiresAtMs;
      await updateAccountTokens(c.env.DB, row, c.env.SECRET, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAtMs,
        domain: refreshed.domain,
      });
      credential = await decryptAccount(c.env.DB, row, c.env.SECRET);
    } catch (error) {
      // Refresh failing is not fatal; try the existing token and let the
      // upstream reject it if it's actually dead.
      void error;
    }
  }
  return credential;
}

export interface WorkBuddyRequest {
  model: string;
  body: unknown;
}

/** Handles one chat-completion request routed to a WorkBuddy upstream. */
export async function handleWorkBuddyRequest(
  c: Context<AppEnv>,
  gateway: GatewayContext,
  upstream: UpstreamRow,
  request: WorkBuddyRequest,
): Promise<Response> {
  const region = regionOfUpstream(upstream);
  const account = await pickAccount(c, gateway.user.id, region);
  if (!account) {
    throw new ApiError(
      503,
      `No ${variantFor(region).displayName} account is configured for this user. Add one in the console.`,
      "configuration_error",
      "no_workbuddy_account",
    );
  }

  const started = Date.now();
  const credential = await withRefreshedCredential(c, account);
  const result = await workbuddyChat(credential, request.body);

  if (!result.ok) {
    await markAccountError(c.env.DB, account.id, `${result.kind}: ${result.message}`);
    await recordUsage(c.env.DB, {
      userId: gateway.user.id,
      apiKeyId: gateway.key.id,
      upstreamId: upstream.id,
      model: request.model,
      status: result.status || 502,
      durationMs: Date.now() - started,
      promptTokens: 0,
      completionTokens: 0,
      stream: true,
      error: result.message.slice(0, 500),
    });
    await markKeyUsed(c.env.DB, gateway.key.id);
    const status = workbuddyStatus(result.kind, result.status);
    throw new ApiError(status, result.message, "upstream_error", result.kind);
  }

  await markAccountUsed(c.env.DB, account.id);
  const tapped = tapSseUsage(result.response.body as ReadableStream<Uint8Array>);
  const headers = new Headers();
  headers.set("content-type", "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-cache, no-transform");
  headers.set("x-accel-buffering", "no");
  c.executionCtx.waitUntil(
    tapped.done.then((usage) =>
      recordUsage(c.env.DB, {
        userId: gateway.user.id,
        apiKeyId: gateway.key.id,
        upstreamId: upstream.id,
        model: usage.model ?? request.model,
        status: 200,
        durationMs: Date.now() - started,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        stream: true,
      }).then(() => markKeyUsed(c.env.DB, gateway.key.id)),
    ),
  );
  return new Response(tapped.stream, { status: 200, headers });
}

function workbuddyStatus(kind: string, upstreamStatus: number): 400 | 401 | 402 | 429 | 502 {
  switch (kind) {
    case "hard_credit":
      return 402;
    case "soft_rate":
    case "intercepted":
      return 429;
    case "session_dead":
      return 401;
    case "server":
      return 502;
    default:
      return upstreamStatus >= 500 ? 502 : 400;
  }
}

/** Reads the model catalogue for one region using any enabled account. */
export async function workbuddyCatalog(
  c: Context<AppEnv>,
  userId: string,
  region: WorkBuddyRegion,
): Promise<{ id: string; name: string }[]> {
  const accounts = await enabledAccountsByRegion(c.env.DB, userId, region);
  if (accounts.length === 0) return [];
  const row = accounts[0] as WorkBuddyAccountRow;
  const credential = await decryptAccount(c.env.DB, row, c.env.SECRET);
  const models = await fetchCatalog(credential);
  return models.map((model) => ({ id: model.id, name: model.name }));
}

export { accountById };
