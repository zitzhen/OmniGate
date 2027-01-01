import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";

const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;

export type AcquireSlotResult =
  | { ok: true; leaseId: string; active: number }
  | { ok: false; active: number; limit: number };

/**
 * Per-API-key Durable Object enforcing strongly consistent concurrency leases.
 * Leases carry a TTL so abnormal disconnects or Worker crashes never leak slots.
 */
export class KeyGuardDO extends DurableObject<Env> {
  private readonly leases = new Map<string, number>();

  private pruneExpired(now: number): void {
    for (const [id, expiresAt] of this.leases.entries()) {
      if (expiresAt <= now) this.leases.delete(id);
    }
  }

  async acquire(maxConcurrency: number, ttlMs = DEFAULT_LEASE_TTL_MS): Promise<AcquireSlotResult> {
    const now = Date.now();
    this.pruneExpired(now);
    if (maxConcurrency > 0 && this.leases.size >= maxConcurrency) {
      return { ok: false, active: this.leases.size, limit: maxConcurrency };
    }
    const leaseId = crypto.randomUUID();
    this.leases.set(leaseId, now + Math.max(5_000, ttlMs));
    return { ok: true, leaseId, active: this.leases.size };
  }

  async release(leaseId: string): Promise<{ active: number }> {
    this.leases.delete(leaseId);
    this.pruneExpired(Date.now());
    return { active: this.leases.size };
  }

  async status(): Promise<{ active: number }> {
    this.pruneExpired(Date.now());
    return { active: this.leases.size };
  }
}

export function keyGuardStub(env: Env, keyId: string) {
  return env.KEY_GUARD.get(env.KEY_GUARD.idFromName(keyId));
}
