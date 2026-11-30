import { env, applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, afterEach, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/types";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}

interface D1Migration {
  name: string;
  queries: string[];
}

export const testEnv = env as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
export { app };

beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

beforeEach(async () => {
  for (const table of [
    "sessions",
    "api_keys",
    "upstreams",
    "usage_logs",
    "usage_counters",
    "settings",
    "users",
    "workbuddy_accounts",
    "workbuddy_logins",
  ]) {
    await testEnv.DB.prepare(`DELETE FROM ${table}`).run();
  }
  vi.stubGlobal("fetch", () => {
    throw new Error("Unexpected outbound fetch in a test without a stub");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

export interface Sent {
  response: Response;
  /** Background work the worker scheduled through `waitUntil`. */
  tasks: Promise<unknown>[];
}

/**
 * Dispatches a request and hands back the scheduled background work so tests
 * can await usage recording deterministically.
 */
export async function send(
  path: string,
  init: RequestInit & { cookie?: string; env?: Partial<Env> } = {},
): Promise<Sent> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (init.cookie) headers.set("cookie", init.cookie);
  const request = new Request(`https://gateway.test${path}`, { ...init, headers });
  const tasks: Promise<unknown>[] = [];
  const bindings = { ...(testEnv as Env), ...(init.env ?? {}) };
  const response = await app.fetch(request, bindings, {
    waitUntil: (task: Promise<unknown>) => tasks.push(task),
    passThroughOnException: () => undefined,
  } as never);
  return { response, tasks };
}

/** Like `send`, but also waits for every scheduled `waitUntil` task. */
export async function call(
  path: string,
  init: RequestInit & { cookie?: string; env?: Partial<Env> } = {},
): Promise<Response> {
  const { response, tasks } = await send(path, init);
  await Promise.all(tasks);
  return response;
}

export async function jsonCall<T = unknown>(
  path: string,
  init: RequestInit & { cookie?: string; env?: Partial<Env> } = {},
): Promise<{ status: number; body: T; response: Response }> {
  const response = await call(path, init);
  const text = await response.text();
  return { status: response.status, body: (text === "" ? null : JSON.parse(text)) as T, response };
}

export async function registerAdmin(
  email = "admin@example.com",
  password = "correct-horse-battery",
): Promise<string> {
  const { response, status } = await jsonCall("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  if (status !== 201) throw new Error(`registration failed: ${status}`);
  const cookie = response.headers.get("set-cookie");
  if (!cookie) throw new Error("registration did not set a session cookie");
  return cookie.split(";")[0] as string;
}

export async function createUpstream(
  cookie: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; alias: string }> {
  const { body, status } = await jsonCall<{ upstream: { id: string; alias: string } }>("/api/upstreams", {
    method: "POST",
    cookie,
    body: JSON.stringify({
      name: "Test upstream",
      alias: "test",
      baseUrl: "https://upstream.test",
      models: "test-model",
      isDefault: true,
      ...overrides,
    }),
  });
  if (status !== 201) throw new Error(`failed to create upstream fixture: ${status}`);
  return body.upstream;
}

export async function createKey(cookie: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const { body, status, response } = await jsonCall<{ key?: string }>("/api/keys", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: "Test key", ...overrides }),
  });
  if (status !== 201 || !body?.key) {
    throw new Error(`failed to create key fixture: ${status} ${await response.clone().text()}`);
  }
  return body.key;
}

export function mockUpstream(
  handler: (request: Request) => Response | Promise<Response> = () =>
    Response.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "test-model",
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    }),
): Request[] {
  const calls: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input as string, init);
    calls.push(request);
    return handler(request);
  });
  return calls;
}
