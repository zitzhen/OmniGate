import type { D1Database } from "@cloudflare/workers-types";

const SETTINGS_KEY_ENCRYPTION = "encryption_key";

/** Reads an arbitrary settings value. */
export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

/**
 * Returns the key material used to encrypt upstream credentials.
 *
 * Prefer the `SECRET` binding. When it is absent (quick local start) a random
 * key is generated once and kept in the `settings` table, so credentials are
 * never written in plain text even if the secret was not configured.
 */
export async function resolveEncryptionSecret(
  db: D1Database,
  configured: string | undefined,
): Promise<string> {
  if (configured && configured.length >= 16) return configured;
  const stored = await getSetting(db, SETTINGS_KEY_ENCRYPTION);
  if (stored) return stored;
  const generated = crypto.randomUUID() + crypto.randomUUID();
  await setSetting(db, SETTINGS_KEY_ENCRYPTION, generated);
  return generated;
}
