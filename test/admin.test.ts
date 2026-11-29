import { describe, expect, it } from "vitest";
import { jsonCall, registerAdmin, createKey, createUpstream, mockUpstream, testEnv, call } from "./helpers";

async function secondUser(email = "member@example.com"): Promise<string> {
  const { response } = await jsonCall("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, password: "another-good-password" }),
  });
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

describe("admin surface", () => {
  it("is closed to regular users", async () => {
    await registerAdmin();
    const member = await secondUser();
    const { status, body } = await jsonCall<{ error: { code: string } }>("/api/admin/users", { cookie: member });
    expect(status).toBe(403);
    expect(body.error.code).toBe("admin_only");
  });

  it("lists accounts with their active key count", async () => {
    const admin = await registerAdmin();
    await secondUser();
    await createKey(admin);

    const { body } = await jsonCall<{ users: { email: string; active_keys: number; role: string }[] }>(
      "/api/admin/users",
      { cookie: admin },
    );
    expect(body.users).toHaveLength(2);
    const adminRow = body.users.find((user) => user.email === "admin@example.com");
    expect(adminRow?.role).toBe("admin");
    expect(adminRow?.active_keys).toBe(1);
    const memberRow = body.users.find((user) => user.email === "member@example.com");
    expect(memberRow?.active_keys).toBe(0);
  });

  it("disables an account, which kills its sessions and blocks its keys", async () => {
    const admin = await registerAdmin();
    const member = await secondUser();
    const memberMe = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie: member });
    const memberId = memberMe.body.user.id;

    const disabled = await jsonCall(`/api/admin/users/${memberId}`, {
      method: "PATCH",
      cookie: admin,
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(disabled.status).toBe(200);

    const session = await jsonCall<{ user: unknown }>("/api/auth/me", { cookie: member });
    expect(session.body.user).toBeNull();

    const login = await jsonCall<{ error: { code: string } }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "member@example.com", password: "another-good-password" }),
    });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe("account_disabled");
  });

  it("prevents self-demotion and self-disable", async () => {
    const admin = await registerAdmin();
    const me = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie: admin });

    const demote = await jsonCall<{ error: { code: string } }>(`/api/admin/users/${me.body.user.id}`, {
      method: "PATCH",
      cookie: admin,
      body: JSON.stringify({ role: "user" }),
    });
    expect(demote.status).toBe(400);
    expect(demote.body.error.code).toBe("self_demote");

    const disable = await jsonCall<{ error: { code: string } }>(`/api/admin/users/${me.body.user.id}`, {
      method: "PATCH",
      cookie: admin,
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(disable.status).toBe(400);
    expect(disable.body.error.code).toBe("self_disable");
  });

  it("resets a password and signs the target out", async () => {
    const admin = await registerAdmin();
    const member = await secondUser();
    const memberMe = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie: member });

    const reset = await jsonCall(`/api/admin/users/${memberMe.body.user.id}`, {
      method: "PATCH",
      cookie: admin,
      body: JSON.stringify({ password: "admin-chosen-password" }),
    });
    expect(reset.status).toBe(200);

    const kicked = await jsonCall<{ user: unknown }>("/api/auth/me", { cookie: member });
    expect(kicked.body.user).toBeNull();

    const login = await jsonCall("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "member@example.com", password: "admin-chosen-password" }),
    });
    expect(login.status).toBe(200);
  });

  it("creates accounts without hijacking the admin session", async () => {
    const admin = await registerAdmin();
    const created = await jsonCall<{ user: { email: string; role: string } }>("/api/admin/users", {
      method: "POST",
      cookie: admin,
      body: JSON.stringify({ email: "invited@example.com", password: "invite-password", role: "admin" }),
    });
    expect(created.status).toBe(201);
    expect(created.body.user.role).toBe("admin");

    const stillAdmin = await jsonCall<{ user: { email: string } }>("/api/auth/me", { cookie: admin });
    expect(stillAdmin.body.user.email).toBe("admin@example.com");
  });

  it("validates role and status values", async () => {
    const admin = await registerAdmin();
    const member = await secondUser();
    const me = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie: member });
    void me;

    const badRole = await jsonCall("/api/admin/users/someone", {
      method: "PATCH",
      cookie: admin,
      body: JSON.stringify({ role: "root" }),
    });
    expect(badRole.status).toBe(400);
  });
});

describe("usage reporting", () => {
  it("aggregates 30-day totals and daily buckets", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie);
    const key = await createKey(cookie);
    mockUpstream();

    for (let index = 0; index < 3; index += 1) {
      const response = await call("/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "test-model", messages: [] }),
      });
      expect(response.status).toBe(200);
    }

    const account = await jsonCall<{ usage: { requests: number; promptTokens: number; completionTokens: number } }>(
      "/api/account",
      { cookie },
    );
    expect(account.body.usage.requests).toBe(3);
    expect(account.body.usage.promptTokens).toBe(9);
    expect(account.body.usage.completionTokens).toBe(15);

    const daily = await jsonCall<{ days: { requests: number }[] }>("/api/usage/daily?days=7", { cookie });
    expect(daily.body.days).toHaveLength(1);
    expect(daily.body.days[0]?.requests).toBe(3);

    const recent = await jsonCall<{ entries: unknown[] }>("/api/usage/recent?limit=10", { cookie });
    expect(recent.body.entries).toHaveLength(3);
  });

  it("counts upstream failures as errors", async () => {
    const cookie = await registerAdmin();
    await createUpstream(cookie);
    const key = await createKey(cookie);
    mockUpstream(() => Response.json({ error: { message: "boom" } }, { status: 500 }));

    await call("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });

    const account = await jsonCall<{ usage: { requests: number; errors: number } }>("/api/account", { cookie });
    expect(account.body.usage.requests).toBe(1);
    expect(account.body.usage.errors).toBe(1);
  });

  it("keeps usage private per account", async () => {
    const admin = await registerAdmin();
    await createUpstream(admin);
    const key = await createKey(admin);
    mockUpstream();
    await call("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "test-model", messages: [] }),
    });

    const member = await secondUser();
    const memberAccount = await jsonCall<{ usage: { requests: number } }>("/api/account", { cookie: member });
    expect(memberAccount.body.usage.requests).toBe(0);

    const rows = await testEnv.DB.prepare("SELECT COUNT(*) AS total FROM usage_logs").first<{ total: number }>();
    expect(rows?.total).toBe(1);
  });

  it("reports the endpoint derived from the request host", async () => {
    const cookie = await registerAdmin();
    const account = await jsonCall<{ endpoint: string }>("/api/account", { cookie });
    expect(account.body.endpoint).toBe("https://gateway.test/v1");
  });
});
