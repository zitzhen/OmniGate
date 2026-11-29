import { describe, expect, it } from "vitest";
import { jsonCall, registerAdmin, createUpstream, mockUpstream, testEnv } from "./helpers";

describe("upstream management", () => {
  it("creates an upstream and encrypts its credential", async () => {
    const cookie = await registerAdmin();
    const { status, body } = await jsonCall<{
      upstream: { id: string; alias: string; hasCredential: boolean; models: string[]; isDefault: boolean };
    }>("/api/upstreams", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        name: "OpenAI",
        alias: "openai",
        baseUrl: "https://api.openai.com",
        apiKey: "sk-plaintext-upstream",
        models: "gpt-4o-mini, gpt-4o",
        isDefault: true,
      }),
    });

    expect(status).toBe(201);
    expect(body.upstream.alias).toBe("openai");
    expect(body.upstream.models).toEqual(["gpt-4o-mini", "gpt-4o"]);
    expect(body.upstream.hasCredential).toBe(true);
    expect(body.upstream.isDefault).toBe(true);

    const row = await testEnv.DB.prepare("SELECT api_key_enc FROM upstreams WHERE id = ?")
      .bind(body.upstream.id)
      .first<{ api_key_enc: string }>();
    expect(row?.api_key_enc).toBeTruthy();
    expect(row?.api_key_enc).not.toContain("sk-plaintext-upstream");

    // The encrypted value never reaches the client either.
    const listed = await jsonCall<{ upstreams: unknown[] }>("/api/upstreams", { cookie });
    expect(JSON.stringify(listed.body)).not.toContain("sk-plaintext-upstream");
    expect(JSON.stringify(listed.body)).not.toContain(row?.api_key_enc as string);
  });

  it("rejects aliases that shadow routes or are malformed", async () => {
    const cookie = await registerAdmin();
    for (const alias of ["models", "chat", "-dash", ""]) {
      const { status } = await jsonCall("/api/upstreams", {
        method: "POST",
        cookie,
        body: JSON.stringify({ name: "x", alias, baseUrl: "https://a.test" }),
      });
      expect(status, `alias ${JSON.stringify(alias)} should be rejected`).toBe(400);
    }
  });

  it("lower-cases aliases so routing stays case-insensitive", async () => {
    const cookie = await registerAdmin();
    const { status, body } = await jsonCall<{ upstream: { alias: string } }>("/api/upstreams", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "x", alias: "UPPER", baseUrl: "https://a.test" }),
    });
    expect(status).toBe(201);
    expect(body.upstream.alias).toBe("upper");
  });

  it("rejects non-http base URLs", async () => {
    const cookie = await registerAdmin();
    const { status } = await jsonCall("/api/upstreams", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "x", alias: "x", baseUrl: "file:///etc/passwd" }),
    });
    expect(status).toBe(400);
  });

  it("rejects duplicate aliases per account but allows them across accounts", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie, { alias: "dup" });

    const duplicate = await jsonCall<{ error: { code: string } }>("/api/upstreams", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "x", alias: "dup", baseUrl: "https://a.test" }),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("alias_taken");

    const other = await jsonCall("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "other@example.com", password: "another-good-password" }),
    });
    const otherCookie = (other.response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    const allowed = await jsonCall("/api/upstreams", {
      method: "POST",
      cookie: otherCookie,
      body: JSON.stringify({ name: "x", alias: "dup", baseUrl: "https://a.test" }),
    });
    expect(allowed.status).toBe(201);
  });

  it("keeps exactly one default per account", async () => {
    const cookie = await registerAdmin();
    const first = await createUpstream(cookie, { alias: "first", isDefault: true });
    const second = await createUpstream(cookie, { alias: "second", isDefault: true });

    const result = await testEnv.DB.prepare("SELECT id, is_default FROM upstreams ORDER BY alias")
      .all<{ id: string; is_default: number }>();
    const defaults = (result.results ?? []).filter((row) => row.is_default === 1);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.id).toBe(second.id);
    expect(first.id).not.toBe(second.id);
  });

  it("updates fields and can clear a stored credential", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie, { apiKey: "secret" });

    const updated = await jsonCall<{ upstream: { name: string; hasCredential: boolean } }>(
      `/api/upstreams/${upstream.id}`,
      { method: "PATCH", cookie, body: JSON.stringify({ name: "Renamed", apiKey: "" }) },
    );
    expect(updated.body.upstream.name).toBe("Renamed");
    expect(updated.body.upstream.hasCredential).toBe(false);
  });

  it("clears pinned API keys when an upstream is deleted", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie);
    await jsonCall("/api/keys", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "pinned", upstreamId: upstream.id }),
    });

    const deleted = await jsonCall(`/api/upstreams/${upstream.id}`, { method: "DELETE", cookie });
    expect(deleted.status).toBe(200);

    const key = await testEnv.DB.prepare("SELECT upstream_id FROM api_keys").first<{ upstream_id: string | null }>();
    expect(key?.upstream_id).toBeNull();
  });

  it("prevents access to another account's upstream", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie);

    const other = await jsonCall("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "other@example.com", password: "another-good-password" }),
    });
    const otherCookie = (other.response.headers.get("set-cookie") ?? "").split(";")[0] as string;

    const patched = await jsonCall(`/api/upstreams/${upstream.id}`, {
      method: "PATCH",
      cookie: otherCookie,
      body: JSON.stringify({ name: "hijack" }),
    });
    expect(patched.status).toBe(404);

    const removed = await jsonCall(`/api/upstreams/${upstream.id}`, { method: "DELETE", cookie: otherCookie });
    expect(removed.status).toBe(404);
  });
});

describe("upstream probe", () => {
  it("reports success with status and duration", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie, { models: "probe-model" });
    const calls = mockUpstream();

    const result = await jsonCall<{ ok: boolean; status: number; durationMs: number }>(
      `/api/upstreams/${upstream.id}/test`,
      { method: "POST", cookie },
    );
    expect(result.body.ok).toBe(true);
    expect(result.body.status).toBe(200);
    expect(typeof result.body.durationMs).toBe("number");

    const forwarded = calls[0] as Request;
    expect(forwarded.url).toBe("https://upstream.test/v1/chat/completions");
    const body = (await forwarded.json()) as { model: string; max_tokens: number };
    expect(body.model).toBe("probe-model");
    expect(body.max_tokens).toBe(1);
  });

  it("reports a failing upstream without throwing", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie, { models: "probe-model" });
    mockUpstream(() => new Response("bad key", { status: 401 }));

    const result = await jsonCall<{ ok: boolean; status: number; message: string }>(
      `/api/upstreams/${upstream.id}/test`,
      { method: "POST", cookie },
    );
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(false);
    expect(result.body.status).toBe(401);
    expect(result.body.message).toContain("bad key");
  });

  it("asks for a model when the upstream lists none", async () => {
    const cookie = await registerAdmin();
    const upstream = await createUpstream(cookie, { models: "" });
    const result = await jsonCall<{ error: { code: string } }>(`/api/upstreams/${upstream.id}/test`, {
      method: "POST",
      cookie,
    });
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe("no_models");
  });
});
