import { serve } from "@hono/node-server";
import process from "node:process";
import { createNodeRuntime } from "./node/runtime";

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function parseNonNegInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

const secret = process.env["SECRET"]?.trim() ?? "";
if (!secret) {
  console.error("FATAL: SECRET environment variable is required for AES-256-GCM encryption.");
  process.exit(1);
}

const adminKey = process.env["ADMIN_KEY"]?.trim() ?? "";
if (!adminKey) {
  console.warn("WARN: ADMIN_KEY is not set; /admin/api/* endpoints will return 503.");
}

const port = parsePort(process.env["PORT"], 8787);
const hostname = process.env["HOST"]?.trim() || "0.0.0.0";
const dataDir = process.env["DATA_DIR"]?.trim() || "./data";
const publicDir = process.env["PUBLIC_DIR"]?.trim() || "./public";
const migrationsDir = process.env["MIGRATIONS_DIR"]?.trim() || "./migrations";
const cronIntervalMs = parseNonNegInt(process.env["CRON_INTERVAL_MS"], 15 * 60 * 1000);

const runtime = createNodeRuntime({
  dataDir,
  publicDir,
  migrationsDir,
  adminKey,
  secret,
  logConversations: process.env["LOG_CONVERSATIONS"],
  logRetentionEnabled: process.env["LOG_RETENTION_ENABLED"],
  logRetentionDays: process.env["LOG_RETENTION_DAYS"],
  cronIntervalMs,
});

if (runtime.appliedMigrations.length > 0) {
  console.log(`Applied SQLite migrations: ${runtime.appliedMigrations.join(", ")}`);
}

runtime.startCron();

const server = serve(
  {
    fetch: runtime.fetch,
    port,
    hostname,
  },
  (info) => {
    console.log(
      `OmniGate listening on http://${info.address}:${info.port} (dataDir=${dataDir}, cronMs=${cronIntervalMs})`,
    );
  },
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down OmniGate...`);
  await new Promise<void>((resolve) => {
    const forceTimer = setTimeout(resolve, 5_000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      resolve();
    });
    if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  });
  await runtime.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
