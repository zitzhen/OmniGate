import { describe, expect, it } from "vitest";
import { jsonCall, registerAdmin, testEnv, createUpstream, createKey, mockUpstream } from "./helpers";
import { KEY_PREFIX } from "../src/lib/keys";

describe("api keys", () => {
  it("returns the plaintext key exactly once and stores only a hash", async () => {
    const cookie = await registerAdmin();
    const { status, body } = await jsonCall<{ key: string; apiKey: { hint: string; name: string } }>("/api/keys", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "Laptop" }),
    });
    expect(status).toBe(201);
    expect(body.key.startsWith(KEY_PREFIX)).toBe(true);
    expect(body.apiKey.hint).toContain("…");

    const row = await testEnv.DB.prepare("SELECT key_hash, key_hint FROM api_keys").first<{
      key_hash: string;
      key_hint: string;
    }>();
    expect(row?.key_hash).not.toBe(body.key);
    expect(row?.key_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(row?.key_hint).toBe(body.apiKey.hint);

    const listed = await jsonCall<{ keys: { hint: string }[] }>("/api/keys", { cookie });
    expect(listed.body.keys).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(body.key);
  });

  it("revokes a key so it stops authenticating immediately", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie);
    const key = await createKey(cookie);

    const before = await jsonCall("/v1/models", { headers: { authorization: `Bearer ${key}` } });
    expect(before.status).toBe(200);

    const { body: created } = await jsonCall<{ keys: { id: string }[] }>("/api/keys", { cookie });
    const id = created.keys[0]?.id as string;
    const revoked = await jsonCall(`/api/keys/${id}/revoke`, { method: "POST", cookie });
    expect(revoked.status).toBe(200);

    const after = await jsonCall<{ error: { code: string } }>("/v1/models", {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("api_key_revoked");
  });

  it("requires revocation before deletion", async () => {
    const cookie = await registerAdmin();
    await createKey(cookie);
    const { body } = await jsonCall<{ keys: { id: string }[] }>("/api/keys", { cookie });
    const id = body.keys[0]?.id as string;

    const blocked = await jsonCall<{ error: { code: string } }>(`/api/keys/${id}`, { method: "DELETE", cookie });
    expect(blocked.status).toBe(409);

    await jsonCall(`/api/keys/${id}/revoke`, { method: "POST", cookie });
    const deleted = await jsonCall(`/api/keys/${id}`, { method: "DELETE", cookie });
    expect(deleted.status).toBe(200);

    const listed = await jsonCall<{ keys: unknown[] }>("/api/keys", { cookie });
    expect(listed.body.keys).toHaveLength(0);
  });

  it("never lets a user see or revoke someone else's key", async () => {
    const adminCookie = await registerAdmin();
    await createKey(adminCookie);
    const { body } = await jsonCall<{ keys: { id: string }[] }>("/api/keys", { cookie: adminCookie });
    const adminKeyId = body.keys[0]?.id as string;

    const other = await jsonCall<{ user: { id: string } }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "other@example.com", password: "another-good-password" }),
    });
    const otherCookie = (other.response.headers.get("set-cookie") ?? "").split(";")[0] as string;

    const listed = await jsonCall<{ keys: unknown[] }>("/api/keys", { cookie: otherCookie });
    expect(listed.body.keys).toHaveLength(0);

    const attempt = await jsonCall(`/api/keys/${adminKeyId}/revoke`, { method: "POST", cookie: otherCookie });
    expect(attempt.status).toBe(404);
  });

  it("enforces an optional daily request limit on proxied calls", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie);
    const key = await createKey(cookie, { dailyLimit: 1 });
    const headers = { authorization: `Bearer ${key}` };
    mockUpstream();

    const first = await jsonCall("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(first.status).toBe(200);

    const second = await jsonCall<{ error: { code: string } }>("/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(second.status).toBe(429);
    expect(second.body.error.code).toBe("daily_limit_exceeded");
  });

  it("rejects invalid limits and unknown upstreams", async () => {
    const cookie = await registerAdmin();
    const badLimit = await jsonCall("/api/keys", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "x", dailyLimit: -3 }),
    });
    expect(badLimit.status).toBe(400);

    const badUpstream = await jsonCall("/api/keys", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "x", upstreamId: "does-not-exist" }),
    });
    expect(badUpstream.status).toBe(404);
  });
});
