import type { ScheduledController } from "@cloudflare/workers-types";
import type { Env } from "./types";
import { app, runScheduledTasks } from "./app";
import { KeyGuardDO } from "./lib/key-guard";
import { TraePoolDO } from "./trae/pool";
import { AccountPoolDO } from "./workbuddy/pool";

export { AccountPoolDO, KeyGuardDO, TraePoolDO };

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledTasks(env));
  },
};
