import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppEnv } from "./types";
import { ApiError, errorBody } from "./lib/http";
import { auth } from "./routes/auth";
import { purgeExpiredSessions } from "./lib/auth";
import { keys } from "./routes/keys";
import { api, admin } from "./routes/api";
import { workbuddy } from "./routes/workbuddy";
import { openai } from "./routes/openai";

const app = new Hono<AppEnv>();

/**
 * The gateway is meant to be called from browsers, CLIs and third-party apps,
 * so it is CORS-open. Auth is bearer-token based, never cookie-only, for `/v1`.
 */
app.use(
  "*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "x-api-key", "x-request-id"],
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["x-request-id", "x-ominigate-upstream"],
    maxAge: 86400,
  }),
);

/** Session housekeeping piggybacks on real traffic; no cron trigger required. */
app.use("/v1/*", async (c, next) => {
  await next();
  c.executionCtx.waitUntil(purgeExpiredSessions(c.env.DB).catch(() => undefined));
});

app.get("/healthz", (c) => c.json({ ok: true, service: "ominigate", version: "0.1.0" }));

app.route("/api/auth", auth);
app.route("/api/keys", keys);
app.route("/api/admin", admin);
app.route("/api/workbuddy", workbuddy);
app.route("/api", api);

/** The OpenAI-compatible surface every existing client already understands. */
app.route("/v1", openai);

app.notFound((c) => c.json(errorBody("Not found", "invalid_request_error", "not_found"), 404));

/**
 * Everything else is the single-page console.
 *
 * API-looking paths never fall through to the SPA: a client that mistypes an
 * endpoint should get a JSON 404, not an HTML page it cannot parse.
 */
app.get("*", async (c) => {
  const { pathname } = new URL(c.req.url);
  if (pathname.startsWith("/api/") || pathname.startsWith("/v1/")) {
    return c.json(errorBody("Not found", "invalid_request_error", "not_found"), 404);
  }
  if (!c.env.ASSETS) {
    return c.text("OmniGate is running. The console was not bundled with this deployment.", 200);
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

app.onError((error, c) => {
  if (error instanceof ApiError) {
    return c.json(errorBody(error.message, error.type, error.code), error.status);
  }
  console.error("unhandled error", error);
  const message = error instanceof Error ? error.message : "Unexpected server error";
  return c.json(errorBody(message, "server_error", "internal_error"), 500);
});

export default app;
