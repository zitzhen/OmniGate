import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { app, runScheduledTasks } from "../app";
import type { Env } from "../types";
import { createStaticAssetsFetcher } from "./assets";
import { LocalKeyGuardNamespace } from "./key-guard";
import { applySqliteMigrations, openSqliteDatabase, SqliteD1Adapter } from "./sqlite-d1";
import { LocalPoolNamespace, LocalTraePoolNamespace } from "./sqlite-pool";

export interface NodeRuntimeOptions {
  dataDir: string;
  migrationsDir: string;
  publicDir?: string;
  adminKey: string;
  secret: string;
  logConversations?: string;
  logRetentionEnabled?: string;
  logRetentionDays?: string;
  cronIntervalMs?: number;
}

export interface NodeExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface NodeRuntime {
  readonly env: Env;
  readonly executionCtx: NodeExecutionContext;
  readonly appliedMigrations: string[];
  fetch(request: Request): Response | Promise<Response>;
  runCron(): Promise<void>;
  startCron(): void;
  flushBackground(timeoutMs?: number): Promise<void>;
  close(flushTimeoutMs?: number): Promise<void>;
}

const DEFAULT_CRON_INTERVAL_MS = 15 * 60 * 1000;

export function createNodeRuntime(options: NodeRuntimeOptions): NodeRuntime {
  const dataDir = path.resolve(options.dataDir);
  mkdirSync(dataDir, { recursive: true });

  const mainDb: DatabaseSync = openSqliteDatabase(path.join(dataDir, "omnigate.db"));
  const appliedMigrations = applySqliteMigrations(mainDb, path.resolve(options.migrationsDir));
  const poolNamespace = new LocalPoolNamespace(dataDir, options.secret);
  const traePoolNamespace = new LocalTraePoolNamespace(dataDir, options.secret);
  const keyGuardNamespace = new LocalKeyGuardNamespace();

  const env: Env = {
    DB: new SqliteD1Adapter(mainDb),
    POOL: poolNamespace,
    TRAE_POOL: traePoolNamespace,
    KEY_GUARD: keyGuardNamespace,
    ...(options.publicDir ? { ASSETS: createStaticAssetsFetcher(options.publicDir) } : {}),
    ADMIN_KEY: options.adminKey,
    SECRET: options.secret,
    LOG_CONVERSATIONS: options.logConversations ?? "true",
    LOG_RETENTION_ENABLED: options.logRetentionEnabled ?? "true",
    LOG_RETENTION_DAYS: options.logRetentionDays ?? "30",
  };

  const inFlight = new Set<Promise<unknown>>();
  const executionCtx: NodeExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      const tracked = Promise.resolve(promise)
        .catch((err) => {
          console.error("OmniGate background task failed:", err);
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
    },
    passThroughOnException() {
      // No-op in Node runtime
    },
  };

  let cronTimer: ReturnType<typeof setInterval> | null = null;
  let cronRunning = false;
  let closed = false;
  const cronIntervalMs = options.cronIntervalMs ?? DEFAULT_CRON_INTERVAL_MS;

  const runCron = async (): Promise<void> => {
    if (cronRunning || closed) return;
    cronRunning = true;
    try {
      await runScheduledTasks(env);
    } catch (error) {
      console.error("OmniGate scheduled task error:", error);
    } finally {
      cronRunning = false;
    }
  };

  const startCron = (): void => {
    if (cronTimer !== null || cronIntervalMs <= 0) return;
    cronTimer = setInterval(() => {
      void runCron();
    }, cronIntervalMs);
    cronTimer.unref();
  };

  const flushBackground = async (timeoutMs = 5_000): Promise<void> => {
    if (inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const close = async (flushTimeoutMs = 5_000): Promise<void> => {
    if (closed) return;
    closed = true;
    if (cronTimer !== null) {
      clearInterval(cronTimer);
      cronTimer = null;
    }
    await flushBackground(flushTimeoutMs);
    poolNamespace.close();
    traePoolNamespace.close();
    mainDb.close();
  };

  return {
    env,
    executionCtx,
    appliedMigrations,
    fetch(request: Request) {
      return app.fetch(request, env, executionCtx as never);
    },
    runCron,
    startCron,
    flushBackground,
    close,
  };
}
