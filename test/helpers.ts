import { env, SELF } from "cloudflare:test";
import migrationSql from "../migrations/0001_init.sql?raw";

export async function applyMigrations(): Promise<void> {
  const withoutComments = migrationSql
    .split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements = withoutComments
    .split(/;\s*(?:\r?\n|$)/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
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
