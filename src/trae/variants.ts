/**
 * Trae CN variant configuration and reserved alias helpers.
 * Protocol constants adapted from dsh-trae-api (MIT).
 */

export type TraeEdition = "cn";

export interface TraeVariant {
  edition: TraeEdition;
  alias: "trae-cn";
  displayName: string;
  chatBase: string;
  authHost: string;
  clientVersion: string;
  clientVersionCode: string;
  appId: string;
  oauthClientId: string;
}

export const TRAE_CN: TraeVariant = {
  edition: "cn",
  alias: "trae-cn",
  displayName: "Trae (CN)",
  chatBase: "https://trae-api-cn.mchost.guru",
  authHost: "https://api.trae.cn",
  clientVersion: "0.1.69",
  clientVersionCode: "20260917",
  appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  oauthClientId: "ono9krqynydwx5",
};

export const TRAE_VARIANTS: readonly TraeVariant[] = [TRAE_CN];

export const RESERVED_TRAE_ALIASES = new Set<string>(["trae-cn"]);

export function variantForTraeEdition(_edition: TraeEdition): TraeVariant {
  return TRAE_CN;
}

export function traeEditionForAlias(alias: string): TraeEdition | null {
  if (alias === "trae-cn") return "cn";
  return null;
}
