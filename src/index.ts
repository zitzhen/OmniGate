import { Hono } from "hono";
import { cors } from "hono/cors";
import type { ScheduledController } from "@cloudflare/workers-types";
import type { AppEnv, Env } from "./types";
import { adminRoutes } from "./admin/routes";
import { pruneExpiredConversations } from "./conversations";
import { ApiError, errorBody } from "./lib/http";
import { KeyGuardDO } from "./lib/key-guard";
import { openaiRoutes } from "./openai/routes";
import { poolStub } from "./workbuddy/dispatch";
import { AccountPoolDO } from "./workbuddy/pool";

export { AccountPoolDO, KeyGuardDO };

const app = new Hono<AppEnv>();

app.use(
  "*",
  cors({
    origin: "*",
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "x-api-key",
      "x-admin-key",
      "anthropic-version",
      "anthropic-beta",
      "x-request-id",
      "x-session-id",
      "session_id",
      "x-session-affinity",
      "x-client-request-id",
    ],
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    exposeHeaders: ["x-request-id", "x-omnigate-upstream"],
    maxAge: 86400,
  }),
);

app.get("/healthz", (c) => c.json({ ok: true, service: "omnigate", version: "0.2.0" }));

app.route("/v1", openaiRoutes);
app.route("/admin/api", adminRoutes);

app.get("*", async (c) => {
  const { pathname } = new URL(c.req.url);
  if (pathname.startsWith("/v1/") || pathname.startsWith("/admin/api/")) {
    return c.json(errorBody("Not found", "invalid_request_error", "not_found"), 404);
  }
  if (!c.env.ASSETS) {
    return c.text("OmniGate is running. Admin panel assets were not bundled.", 200);
  }
  return (await c.env.ASSETS.fetch(c.req.raw as never)) as unknown as Response;
});

app.notFound((c) => c.json(errorBody("Not found", "invalid_request_error", "not_found"), 404));

app.onError((error, c) => {
  if (error instanceof ApiError) {
    return c.json(errorBody(error.message, error.type, error.code), error.status);
  }
  console.error("OmniGate unhandled error:", error);
  const message = error instanceof Error ? error.message : "Unexpected server error";
  return c.json(errorBody(message, "server_error", "internal_error"), 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      Promise.allSettled([
        poolStub(env, "cn").refreshDueTokens(),
        poolStub(env, "global").refreshDueTokens(),
        pruneExpiredConversations(env),
        env.DB.prepare("DELETE FROM workbuddy_logins WHERE expires_at <= ?")
          .bind(new Date().toISOString())
          .run(),
      ]),
    );
  },
};
