import { describe, expect, it } from "vitest";
import { jsonCall, registerAdmin, testEnv } from "./helpers";

describe("registration", () => {
  it("reports setupRequired until the first account exists", async () => {
    const before = await jsonCall<{ setupRequired: boolean; signupOpen: boolean }>("/api/auth/config");
    expect(before.body.setupRequired).toBe(true);
    expect(before.body.signupOpen).toBe(true);

    await registerAdmin();

    const after = await jsonCall<{ setupRequired: boolean }>("/api/auth/config");
    expect(after.body.setupRequired).toBe(false);
  });

  it("makes the first account an administrator and later ones plain users", async () => {
    const cookie = await registerAdmin();
    const me = await jsonCall<{ user: { role: string; email: string } }>("/api/auth/me", { cookie });
    expect(me.body.user.role).toBe("admin");
    expect(me.body.user.email).toBe("admin@example.com");

    const second = await jsonCall<{ user: { role: string }; firstUser: boolean }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "second@example.com", password: "another-good-password" }),
    });
    expect(second.status).toBe(201);
    expect(second.body.user.role).toBe("user");
    expect(second.body.firstUser).toBe(false);
  });

  it("rejects duplicate emails, invalid addresses and weak passwords", async () => {
    await registerAdmin();

    const duplicate = await jsonCall<{ error: { code: string } }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "ADMIN@example.com", password: "another-good-password" }),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("email_taken");

    const invalid = await jsonCall("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "not-an-email", password: "another-good-password" }),
    });
    expect(invalid.status).toBe(400);

    const weak = await jsonCall("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email: "weak@example.com", password: "short" }),
    });
    expect(weak.status).toBe(400);
  });

  it("stores passwords as PBKDF2 hashes, never in plaintext", async () => {
    await registerAdmin("hash@example.com", "super-secret-password");
    const row = await testEnv.DB.prepare("SELECT password_hash FROM users WHERE email = ?")
      .bind("hash@example.com")
      .first<{ password_hash: string }>();
    expect(row?.password_hash).toMatch(/^pbkdf2-sha256\$\d+\$/u);
    expect(row?.password_hash).not.toContain("super-secret-password");
  });

  it("closes registration when ALLOW_SIGNUP is false", async () => {
    const closed = { ALLOW_SIGNUP: "false" };

    const config = await jsonCall<{ signupOpen: boolean }>("/api/auth/config", { env: closed });
    expect(config.body.signupOpen).toBe(false);

    const attempt = await jsonCall<{ error: { code: string } }>("/api/auth/register", {
      method: "POST",
      env: closed,
      body: JSON.stringify({ email: "closed@example.com", password: "correct-horse-battery" }),
    });
    expect(attempt.status).toBe(403);
    expect(attempt.body.error.code).toBe("signup_closed");
  });
});

describe("login", () => {
  it("issues a session cookie for valid credentials", async () => {
    await registerAdmin("login@example.com", "correct-horse-battery");
    const { response, status, body } = await jsonCall<{ user: { email: string } }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "login@example.com", password: "correct-horse-battery" }),
    });
    expect(status).toBe(200);
    expect(body.user.email).toBe("login@example.com");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("og_session=");
    expect(cookie.toLowerCase()).toContain("httponly");
  });

  it("rejects a wrong password without revealing which field failed", async () => {
    await registerAdmin("login@example.com", "correct-horse-battery");
    const wrong = await jsonCall<{ error: { code: string } }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "login@example.com", password: "wrong-password" }),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("invalid_credentials");

    const missing = await jsonCall<{ error: { code: string } }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
    });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe("invalid_credentials");
  });

  it("blocks disabled accounts", async () => {
    const cookie = await registerAdmin();
    const me = await jsonCall<{ user: { id: string } }>("/api/auth/me", { cookie });
    await testEnv.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(me.body.user.id).run();

    const attempt = await jsonCall<{ error: { code: string } }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "admin@example.com", password: "correct-horse-battery" }),
    });
    expect(attempt.status).toBe(403);
    expect(attempt.body.error.code).toBe("account_disabled");
  });
});

describe("sessions", () => {
  it("signs out by deleting the server-side session", async () => {
    const cookie = await registerAdmin();
    const out = await jsonCall("/api/auth/logout", { method: "POST", cookie });
    expect(out.status).toBe(200);

    const me = await jsonCall<{ user: null }>("/api/auth/me", { cookie });
    expect(me.body.user).toBeNull();
  });

  it("changes the password and signs other sessions out", async () => {
    const cookie = await registerAdmin();
    const second = await jsonCall<{ user: unknown }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "admin@example.com", password: "correct-horse-battery" }),
    });
    const otherCookie = (second.response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    expect(otherCookie).not.toBe(cookie);

    const changed = await jsonCall("/api/auth/password", {
      method: "POST",
      cookie,
      body: JSON.stringify({ currentPassword: "correct-horse-battery", newPassword: "brand-new-password" }),
    });
    expect(changed.status).toBe(200);

    const stillIn = await jsonCall<{ user: { email: string } | null }>("/api/auth/me", { cookie });
    expect(stillIn.body.user?.email).toBe("admin@example.com");

    const kicked = await jsonCall<{ user: unknown }>("/api/auth/me", { cookie: otherCookie });
    expect(kicked.body.user).toBeNull();

    const oldPassword = await jsonCall("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "admin@example.com", password: "correct-horse-battery" }),
    });
    expect(oldPassword.status).toBe(401);
  });
});
