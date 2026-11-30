/**
 * WorkBuddy region definitions.
 *
 * WorkBuddy exposes no public OpenAI API — it speaks a private HTTP protocol
 * (`/v2/chat/completions`, `/v3/config`, `/v2/plugin/auth/*`) that is gated by
 * a full set of client-impersonation headers and only accepts streaming chat.
 * The CN and global instances live on different hosts with subtly different
 * header requirements.
 */

import type { WorkBuddyRegion } from "../../types";

export interface WorkBuddyVariant {
  id: WorkBuddyRegion;
  displayName: string;
  chatBase: string;
  billingBase: string;
  origin: string;
  /** User-Agent sent when initiating the OAuth device flow. */
  loginUa: string;
  /** Client version stamped into the impersonation headers. */
  defaultClientVersion: string;
  hasCheckin: boolean;
}

export const WORKBUDDY_VARIANTS: WorkBuddyVariant[] = [
  {
    id: "cn",
    displayName: "WorkBuddy",
    chatBase: "https://copilot.tencent.com",
    billingBase: "https://www.codebuddy.cn",
    origin: "https://www.codebuddy.cn",
    loginUa: "WorkBuddy/5.5.6",
    defaultClientVersion: "5.5.6",
    hasCheckin: true,
  },
  {
    id: "global",
    displayName: "WorkBuddy AI",
    chatBase: "https://www.workbuddy.ai",
    billingBase: "https://www.workbuddy.ai",
    origin: "https://www.workbuddy.ai",
    loginUa: "WorkBuddy/5.5.2",
    defaultClientVersion: "5.5.2",
    hasCheckin: false,
  },
];

export function variantFor(region: WorkBuddyRegion): WorkBuddyVariant {
  return WORKBUDDY_VARIANTS.find((variant) => variant.id === region) ?? WORKBUDDY_VARIANTS[0]!;
}

/** Infers the region from a domain (used when importing third-party tokens). */
export function regionOfDomain(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase();
  if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
  return "cn";
}

/**
 * The `User-Agent` the private chat endpoint expects. Global and CN are shaped
 * slightly differently (the plugin ships `WorkBuddy/${v} WorkBuddy AI/${v} …`
 * vs `WorkBuddy/${v} WorkBuddy/${v} …`).
 */
export function clientUserAgent(region: WorkBuddyRegion, clientVersion?: string): string {
  const variant = variantFor(region);
  const version = clientVersion ?? variant.defaultClientVersion;
  const product = region === "global" ? "WorkBuddy AI" : "WorkBuddy";
  return `WorkBuddy/${version} ${product}/${version} CLI/2.63.2`;
}
