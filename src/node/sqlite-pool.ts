import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  DurableId,
  PoolNamespace,
  PoolStub,
  SqlValue,
  SyncSqlCursor,
  SyncSqlStorage,
  TraePoolNamespace,
  TraePoolStub,
} from "../types";
import { TraePoolCore } from "../trae/pool-core";
import { AccountPoolCore } from "../workbuddy/pool-core";
import { normalizeSqlParam, openSqliteDatabase } from "./sqlite-d1";

class SqliteSyncStorage implements SyncSqlStorage {
  constructor(private readonly db: DatabaseSync) {}

  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): SyncSqlCursor<T> {
    const trimmed = query.trim().replace(/;+\s*$/u, "");
    if (bindings.length === 0 && trimmed.includes(";")) {
      this.db.exec(query);
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Expected one row from multi-statement exec");
        },
      };
    }

    const params = bindings.map((v) => normalizeSqlParam(v));
    const stmt = this.db.prepare(query);
    if (stmt.columns().length > 0) {
      const rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) => ({ ...r }) as T);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length === 0) throw new Error("Expected one row, got none");
          return rows[0]!;
        },
      };
    }

    stmt.run(...params);
    return {
      toArray: () => [],
      one: () => {
        throw new Error("Expected one row from non-returning SQL statement");
      },
    };
  }
}

function sanitizeRegionName(name: string): string {
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9_-]/gu, "");
  return cleaned || "default";
}

export class LocalPoolNamespace implements PoolNamespace {
  private readonly pools = new Map<string, { db: DatabaseSync; core: AccountPoolCore }>();

  constructor(
    private readonly dataDir: string,
    private readonly secret: string,
  ) {}

  idFromName(name: string): DurableId {
    return sanitizeRegionName(name);
  }

  get(id: DurableId): PoolStub {
    const key = sanitizeRegionName(String(id));
    let entry = this.pools.get(key);
    if (!entry) {
      const dbPath = path.join(this.dataDir, `pool-${key}.db`);
      const db = openSqliteDatabase(dbPath);
      const core = new AccountPoolCore(new SqliteSyncStorage(db), this.secret);
      entry = { db, core };
      this.pools.set(key, entry);
    }
    return entry.core;
  }

  close(): void {
    for (const { db } of this.pools.values()) {
      db.close();
    }
    this.pools.clear();
  }
}

export class LocalTraePoolNamespace implements TraePoolNamespace {
  private readonly pools = new Map<string, { db: DatabaseSync; core: TraePoolCore }>();

  constructor(
    private readonly dataDir: string,
    private readonly secret: string,
  ) {}

  idFromName(name: string): DurableId {
    return sanitizeRegionName(name);
  }

  get(id: DurableId): TraePoolStub {
    const key = sanitizeRegionName(String(id));
    let entry = this.pools.get(key);
    if (!entry) {
      const dbPath = path.join(this.dataDir, `trae-pool-${key}.db`);
      const db = openSqliteDatabase(dbPath);
      const core = new TraePoolCore(new SqliteSyncStorage(db), this.secret);
      entry = { db, core };
      this.pools.set(key, entry);
    }
    return entry.core;
  }

  close(): void {
    for (const { db } of this.pools.values()) {
      db.close();
    }
    this.pools.clear();
  }
}
