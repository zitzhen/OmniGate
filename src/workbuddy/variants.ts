/**
 * WorkBuddy CN / Global regional variants.
 * Protocol constants adapted from dsh-hyperworkbuddy (MIT).
 */

import type { WorkBuddyRegion } from "../types";

export interface WorkBuddyVariant {
  region: WorkBuddyRegion;
  alias: "wb-cn" | "wb-ai";
  displayName: string;
  chatBase: string;
  billingBase: string;
  origin: string;
  loginUa: string;
  hasCheckin: boolean;
  defaultClientVersion: string;
}

export const CN_VARIANT: WorkBuddyVariant = {
  region: "cn",
  alias: "wb-cn",
  displayName: "WorkBuddy (CN)",
  chatBase: "https://copilot.tencent.com",
  billingBase: "https://www.codebuddy.cn",
  origin: "https://www.codebuddy.cn",
  loginUa: "WorkBuddy/5.5.6",
  hasCheckin: true,
  defaultClientVersion: "5.5.6",
};

export const AI_VARIANT: WorkBuddyVariant = {
  region: "global",
  alias: "wb-ai",
  displayName: "WorkBuddy AI (Global)",
  chatBase: "https://www.workbuddy.ai",
  billingBase: "https://www.workbuddy.ai",
  origin: "https://www.workbuddy.ai",
  loginUa: "WorkBuddy/5.5.2",
  hasCheckin: false,
  defaultClientVersion: "5.5.2",
};

export const WORKBUDDY_VARIANTS: readonly WorkBuddyVariant[] = [CN_VARIANT, AI_VARIANT];

export const RESERVED_WORKBUDDY_ALIASES = new Set<string>(["wb-cn", "wb-ai"]);

export function variantForRegion(region: WorkBuddyRegion): WorkBuddyVariant {
  return region === "global" ? AI_VARIANT : CN_VARIANT;
}

export function regionForAlias(alias: string): WorkBuddyRegion | null {
  if (alias === "wb-cn") return "cn";
  if (alias === "wb-ai") return "global";
  return null;
}

export function regionOfDomain(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase();
  if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
  return "cn";
}
