import type { ApiKeyRow, SqlDatabase, TraeEdition, UpstreamRow, WorkBuddyRegion } from "../types";
import { decryptText, encryptText } from "../lib/crypto";
import { ApiError } from "../lib/http";
import { RESERVED_TRAE_ALIASES, traeEditionForAlias } from "../trae/variants";
import { regionForAlias, RESERVED_WORKBUDDY_ALIASES } from "../workbuddy/variants";

export type ResolvedTarget =
  | {
      kind: "workbuddy";
      region: WorkBuddyRegion;
      alias: "wb-cn" | "wb-ai";
      requestedModel: string;
      upstreamModel: string;
    }
  | {
      kind: "trae";
      edition: TraeEdition;
      alias: "trae-cn";
      requestedModel: string;
      upstreamModel: string;
      allowDefaultFallback: boolean;
    }
  | {
      kind: "generic";
      upstream: UpstreamRow;
      alias: string;
      requestedModel: string;
      upstreamModel: string;
    };

export function splitModelRoute(model: string): { alias: string | null; bareModel: string } {
  const idx = model.indexOf("/");
  if (idx <= 0 || idx === model.length - 1) return { alias: null, bareModel: model };
  return { alias: model.slice(0, idx), bareModel: model.slice(idx + 1) };
}

export async function listUpstreams(db: SqlDatabase): Promise<UpstreamRow[]> {
  const res = await db
    .prepare("SELECT * FROM upstreams ORDER BY is_default DESC, created_at ASC")
    .all<UpstreamRow>();
  return res.results ?? [];
}

export async function upstreamByAlias(db: SqlDatabase, alias: string): Promise<UpstreamRow | null> {
  return db
    .prepare("SELECT * FROM upstreams WHERE alias = ? AND enabled = 1")
    .bind(alias)
    .first<UpstreamRow>();
}

export async function defaultUpstream(db: SqlDatabase): Promise<UpstreamRow | null> {
  const preferred = await db
    .prepare("SELECT * FROM upstreams WHERE enabled = 1 AND is_default = 1 LIMIT 1")
    .first<UpstreamRow>();
  if (preferred) return preferred;
  return db
    .prepare("SELECT * FROM upstreams WHERE enabled = 1 ORDER BY created_at ASC LIMIT 1")
    .first<UpstreamRow>();
}

export async function createUpstream(
  db: SqlDatabase,
  secret: string,
  input: {
    alias: string;
    baseUrl: string;
    apiKey?: string | null;
    streamUsage?: boolean;
    isDefault?: boolean;
  },
): Promise<UpstreamRow> {
  const alias = input.alias.trim().toLowerCase();
  if (!alias || !/^[a-z0-9][a-z0-9_-]{0,48}$/u.test(alias)) {
    throw new ApiError(400, "Upstream alias must match ^[a-z0-9][a-z0-9_-]{0,48}$");
  }
  if (RESERVED_WORKBUDDY_ALIASES.has(alias) || RESERVED_TRAE_ALIASES.has(alias)) {
    throw new ApiError(400, `Alias '${alias}' is reserved for built-in provider routing`);
  }
  const baseUrl = input.baseUrl.trim().replace(/\/+$/u, "");
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("bad protocol");
    }
  } catch {
    throw new ApiError(400, "base_url must be a valid http(s) URL");
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const apiKeyTrimmed = input.apiKey?.trim() ?? "";
  const apiKeyEnc = apiKeyTrimmed ? await encryptText(apiKeyTrimmed, secret) : null;
  const streamUsage = input.streamUsage === false ? 0 : 1;
  const isDefault = input.isDefault === true ? 1 : 0;

  if (isDefault === 1) {
    await db.prepare("UPDATE upstreams SET is_default = 0").run();
  }

  try {
    await db
      .prepare(
        `INSERT INTO upstreams (id, alias, base_url, api_key_enc, stream_usage, enabled, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(id, alias, baseUrl, apiKeyEnc, streamUsage, isDefault, now, now)
      .run();
  } catch (error: unknown) {
    if (String(error).includes("UNIQUE")) {
      throw new ApiError(409, `Upstream alias '${alias}' already exists`);
    }
    throw error;
  }

  return (await db.prepare("SELECT * FROM upstreams WHERE id = ?").bind(id).first<UpstreamRow>())!;
}

export async function updateUpstream(
  db: SqlDatabase,
  secret: string,
  id: string,
  patch: {
    baseUrl?: string;
    apiKey?: string | null;
    streamUsage?: boolean;
    enabled?: boolean;
    isDefault?: boolean;
  },
): Promise<UpstreamRow | null> {
  const existing = await db.prepare("SELECT * FROM upstreams WHERE id = ?").bind(id).first<UpstreamRow>();
  if (!existing) return null;

  let baseUrl = existing.base_url;
  if (patch.baseUrl !== undefined) {
    baseUrl = patch.baseUrl.trim().replace(/\/+$/u, "");
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    } catch {
      throw new ApiError(400, "base_url must be a valid http(s) URL");
    }
  }

  let apiKeyEnc = existing.api_key_enc;
  if (patch.apiKey !== undefined) {
    apiKeyEnc = patch.apiKey && patch.apiKey.trim() !== ""
      ? await encryptText(patch.apiKey.trim(), secret)
      : null;
  }

  const streamUsage = patch.streamUsage !== undefined ? (patch.streamUsage ? 1 : 0) : existing.stream_usage;
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const isDefault = patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : existing.is_default;
  const now = new Date().toISOString();

  if (isDefault === 1) {
    await db.prepare("UPDATE upstreams SET is_default = 0 WHERE id != ?").bind(id).run();
  }

  await db
    .prepare(
      `UPDATE upstreams
       SET base_url = ?, api_key_enc = ?, stream_usage = ?, enabled = ?, is_default = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(baseUrl, apiKeyEnc, streamUsage, enabled, isDefault, now, id)
    .run();

  return db.prepare("SELECT * FROM upstreams WHERE id = ?").bind(id).first<UpstreamRow>();
}

export async function deleteUpstream(db: SqlDatabase, id: string): Promise<boolean> {
  const res = await db.prepare("DELETE FROM upstreams WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function decryptUpstreamKey(upstream: UpstreamRow, secret: string): Promise<string | null> {
  if (!upstream.api_key_enc) return null;
  return decryptText(upstream.api_key_enc, secret);
}

/**
 * Resolves the target backend for a request:
 * 1. Explicit `wb-cn/<model>`, `wb-ai/<model>`, or `trae-cn/<model>` prefix
 * 2. Explicit `<alias>/<model>` where `<alias>` exists in enabled generic upstreams
 * 3. API key's pinned `upstream_alias` (`wb-cn`, `wb-ai`, `trae-cn`, or a generic upstream alias)
 * 4. Default enabled generic upstream
 */
export async function resolveRoute(
  db: SqlDatabase,
  apiKey: ApiKeyRow,
  requestedModel: string,
): Promise<ResolvedTarget> {
  const model = requestedModel.trim();
  const { alias, bareModel } = splitModelRoute(model);

  if (alias) {
    const wbRegion = regionForAlias(alias);
    if (wbRegion) {
      return {
        kind: "workbuddy",
        region: wbRegion,
        alias: wbRegion === "global" ? "wb-ai" : "wb-cn",
        requestedModel: model,
        upstreamModel: bareModel,
      };
    }
    const traeEdition = traeEditionForAlias(alias);
    if (traeEdition) {
      return {
        kind: "trae",
        edition: traeEdition,
        alias: "trae-cn",
        requestedModel: model,
        upstreamModel: bareModel,
        allowDefaultFallback: false,
      };
    }
    const generic = await upstreamByAlias(db, alias);
    if (generic) {
      return {
        kind: "generic",
        upstream: generic,
        alias: generic.alias,
        requestedModel: model,
        upstreamModel: bareModel,
      };
    }
  }

  if (apiKey.upstream_alias) {
    const pinnedRegion = regionForAlias(apiKey.upstream_alias);
    if (pinnedRegion) {
      return {
        kind: "workbuddy",
        region: pinnedRegion,
        alias: pinnedRegion === "global" ? "wb-ai" : "wb-cn",
        requestedModel: model,
        upstreamModel: model,
      };
    }
    const pinnedTrae = traeEditionForAlias(apiKey.upstream_alias);
    if (pinnedTrae) {
      return {
        kind: "trae",
        edition: pinnedTrae,
        alias: "trae-cn",
        requestedModel: model,
        upstreamModel: model,
        allowDefaultFallback: alias === null,
      };
    }
    const pinnedGeneric = await upstreamByAlias(db, apiKey.upstream_alias);
    if (pinnedGeneric) {
      return {
        kind: "generic",
        upstream: pinnedGeneric,
        alias: pinnedGeneric.alias,
        requestedModel: model,
        upstreamModel: model,
      };
    }
  }

  const fallback = await defaultUpstream(db);
  if (fallback) {
    return {
      kind: "generic",
      upstream: fallback,
      alias: fallback.alias,
      requestedModel: model,
      upstreamModel: model,
    };
  }

  throw new ApiError(
    503,
    "No upstream resolved. Use a `wb-cn/<model>`, `wb-ai/<model>`, or `trae-cn/<model>` prefix, or configure a default upstream in the admin panel.",
    "configuration_error",
    "no_upstream",
  );
}
