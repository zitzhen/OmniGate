import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  SqlAllResult,
  SqlDatabase,
  SqlPreparedStatement,
  SqlRunResult,
} from "../types";

export function normalizeSqlParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    return value;
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return String(value);
}

function toPlainObject<T>(row: Record<string, unknown>): T {
  return { ...row } as T;
}

export function openSqliteDatabase(filePath: string): DatabaseSync {
  const db = new DatabaseSync(filePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  return db;
}

function splitMigrationStatements(sql: string): string[] {
  const withoutComments = sql
    .split(/\r?\n/u)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(/;\s*(?:\r?\n|$)/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function applySqliteMigrations(db: DatabaseSync, migrationsDir: string): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _omnigate_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT name FROM _omnigate_migrations")
    .all() as { name: string }[];
  const applied = new Set(appliedRows.map((r) => r.name));

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const newlyApplied: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    const statements = splitMigrationStatements(sql);

    db.exec("BEGIN");
    try {
      for (const stmt of statements) {
        try {
          db.exec(stmt);
        } catch (error: unknown) {
          if (!String(error).includes("duplicate column")) throw error;
        }
      }
      db.prepare("INSERT INTO _omnigate_migrations (name, applied_at) VALUES (?, ?)").run(
        file,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      newlyApplied.push(file);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return newlyApplied;
}

class SqlitePreparedStatement implements SqlPreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly query: string,
    private readonly params: readonly SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]): SqlPreparedStatement {
    return new SqlitePreparedStatement(
      this.db,
      this.query,
      values.map((v) => normalizeSqlParam(v)),
    );
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T>(colName?: string): Promise<T | null> {
    const row = this.db.prepare(this.query).get(...this.params) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] ?? null) as T | null;
    }
    return toPlainObject<T>(row);
  }

  async all<T = Record<string, unknown>>(): Promise<SqlAllResult<T>> {
    const rows = this.db.prepare(this.query).all(...this.params) as Record<string, unknown>[];
    return { results: rows.map((row) => toPlainObject<T>(row)) };
  }

  async run(): Promise<SqlRunResult> {
    const result = this.db.prepare(this.query).run(...this.params);
    return { meta: { changes: Number(result.changes) } };
  }
}

export class SqliteD1Adapter implements SqlDatabase {
  constructor(private readonly db: DatabaseSync) {}

  prepare(query: string): SqlPreparedStatement {
    return new SqlitePreparedStatement(this.db, query);
  }
}
