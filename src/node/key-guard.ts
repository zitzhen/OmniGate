import type { DurableId, KeyGuardNamespace, KeyGuardStub } from "../types";
import { KeyGuardCore } from "../lib/key-guard-core";

export class LocalKeyGuardNamespace implements KeyGuardNamespace {
  private readonly guards = new Map<string, KeyGuardCore>();

  idFromName(name: string): DurableId {
    return name;
  }

  get(id: DurableId): KeyGuardStub {
    const key = String(id);
    let guard = this.guards.get(key);
    if (!guard) {
      guard = new KeyGuardCore();
      this.guards.set(key, guard);
    }
    return guard;
  }
}
