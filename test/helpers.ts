import { env, SELF } from "cloudflare:test";
import migration0001 from "../migrations/0001_init.sql?raw";
import migration0002 from "../migrations/0002_key_limits.sql?raw";

function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(/;\s*(?:\r?\n|$)/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function applyMigrations(): Promise<void> {
  for (const stmt of splitStatements(migration0001)) {
    await env.DB.prepare(stmt).run();
  }
  for (const stmt of splitStatements(migration0002)) {
    try {
      await env.DB.prepare(stmt).run();
    } catch (error: unknown) {
      if (!String(error).includes("duplicate column")) throw error;
    }
  }
}

export async function resetDb(): Promise<void> {
  await applyMigrations();
  await env.DB.prepare("DELETE FROM conversations").run();
  await env.DB.prepare("DELETE FROM api_keys").run();
  await env.DB.prepare("DELETE FROM upstreams").run();
  await env.DB.prepare("DELETE FROM workbuddy_logins").run();
  await env.DB.prepare("DELETE FROM settings").run();
}

export function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer test-admin-secret");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return SELF.fetch(`https://omnigate.test/admin/api${path}`, { ...init, headers });
}

export function apiFetch(path: string, apiKey: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return SELF.fetch(`https://omnigate.test/v1${path}`, { ...init, headers });
}

export function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}
