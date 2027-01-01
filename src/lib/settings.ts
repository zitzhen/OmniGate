import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../types";

export interface RuntimeSettings {
  logConversations: boolean;
  logRetentionEnabled: boolean;
  logRetentionDays: number;
  compactTokenUnits: boolean;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true" || lowered === "1") return true;
  if (lowered === "false" || lowered === "0") return false;
  return fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

export async function getRuntimeSettings(db: D1Database, env: Env): Promise<RuntimeSettings> {
  const rows = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  const map = new Map<string, string>();
  for (const row of rows.results ?? []) {
    map.set(row.key, row.value);
  }
  return {
    logConversations: parseBool(map.get("log_conversations") ?? env.LOG_CONVERSATIONS, true),
    logRetentionEnabled: parseBool(map.get("log_retention_enabled") ?? env.LOG_RETENTION_ENABLED, true),
    logRetentionDays: parsePositiveInt(map.get("log_retention_days") ?? env.LOG_RETENTION_DAYS, 30),
    compactTokenUnits: parseBool(map.get("compact_token_units"), true),
  };
}

export async function updateRuntimeSettings(
  db: D1Database,
  env: Env,
  patch: Partial<RuntimeSettings>,
): Promise<RuntimeSettings> {
  const now = new Date().toISOString();
  const entries: [string, string][] = [];
  if (typeof patch.logConversations === "boolean") {
    entries.push(["log_conversations", String(patch.logConversations)]);
  }
  if (typeof patch.logRetentionEnabled === "boolean") {
    entries.push(["log_retention_enabled", String(patch.logRetentionEnabled)]);
  }
  if (typeof patch.logRetentionDays === "number" && Number.isFinite(patch.logRetentionDays)) {
    const days = Math.max(1, Math.min(3650, Math.floor(patch.logRetentionDays)));
    entries.push(["log_retention_days", String(days)]);
  }
  if (typeof patch.compactTokenUnits === "boolean") {
    entries.push(["compact_token_units", String(patch.compactTokenUnits)]);
  }

  for (const [key, value] of entries) {
    await db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, value, now)
      .run();
  }

  return getRuntimeSettings(db, env);
}
