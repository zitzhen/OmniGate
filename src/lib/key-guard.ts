import { DurableObject } from "cloudflare:workers";
import type { Env } from "../types";
import { KeyGuardCore, keyGuardStub, type AcquireSlotResult } from "./key-guard-core";

export { keyGuardStub, type AcquireSlotResult };

/**
 * Per-API-key Durable Object enforcing strongly consistent concurrency leases.
 * Delegates core lease logic to KeyGuardCore so Node/Docker can share the exact same behavior.
 */
export class KeyGuardDO extends DurableObject<Env> {
  private readonly core = new KeyGuardCore();

  acquire(maxConcurrency: number, ttlMs?: number): Promise<AcquireSlotResult> {
    return this.core.acquire(maxConcurrency, ttlMs);
  }

  release(leaseId: string): Promise<{ active: number }> {
    return this.core.release(leaseId);
  }

  status(): Promise<{ active: number }> {
    return this.core.status();
  }
}
