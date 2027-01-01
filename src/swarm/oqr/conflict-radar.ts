import type { ConflictEvent, ConflictResource } from '../../types/swarm/oqr';

export class ConflictRadar {
  private readonly active = new Map<string, Set<string>>();
  private readonly lease = new Map<string, string>();

  observe(branchId: string, resource: ConflictResource, _sunkWork = 0): ConflictEvent | null {
    const key = resourceKey(resource);
    const branches = this.active.get(key) ?? new Set<string>();
    branches.add(branchId);
    this.active.set(key, branches);

    if (!this.lease.has(key)) this.lease.set(key, branchId);
    if (branches.size < 2) return null;

    return {
      resource,
      branches: Array.from(branches),
      leaseHolder: this.lease.get(key)!,
    };
  }

  release(branchId: string, resource?: ConflictResource): void {
    if (resource) {
      this.releaseKey(branchId, resourceKey(resource));
      return;
    }
    for (const key of Array.from(this.active.keys())) this.releaseKey(branchId, key);
  }

  leaseHolder(resource: ConflictResource): string | null {
    return this.lease.get(resourceKey(resource)) ?? null;
  }

  private releaseKey(branchId: string, key: string): void {
    const branches = this.active.get(key);
    if (!branches) return;
    branches.delete(branchId);
    if (branches.size === 0) {
      this.active.delete(key);
      this.lease.delete(key);
    }
  }
}

function resourceKey(resource: ConflictResource): string {
  return `${resource.kind}:${resource.key}`;
}
