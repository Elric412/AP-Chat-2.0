/**
 * Hierarchical intelligence allocation.
 *
 * A mission owns one budget. Objectives, child agents, rehearsals, capability
 * validation and experiments reserve from it through their parent scope. A
 * reservation is atomic against the whole ancestor chain, so two siblings can
 * never both believe the last unit is theirs. Consumption is reconciled: the
 * unused part of a reservation returns to the pool.
 */

import type { BudgetDimension, BudgetLimits, BudgetReservation } from './types';
import { BUDGET_DIMENSIONS, ZERO_BUDGET, budget } from './types';

export type AllocatorResult =
  | { readonly ok: true; readonly reservation: BudgetReservation }
  | { readonly ok: false; readonly code: string; readonly detail: string };

interface ScopeNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly limit: BudgetLimits;
  reserved: BudgetLimits;
  consumed: BudgetLimits;
}

export interface AllocationSnapshot {
  readonly scopes: readonly {
    readonly id: string;
    readonly parentId: string | null;
    readonly limit: BudgetLimits;
    readonly reserved: BudgetLimits;
    readonly consumed: BudgetLimits;
    readonly available: BudgetLimits;
  }[];
  readonly reservations: readonly BudgetReservation[];
}

function add(a: BudgetLimits, b: Partial<BudgetLimits>): BudgetLimits {
  const out: Record<BudgetDimension, number> = { ...a };
  for (const dim of BUDGET_DIMENSIONS) out[dim] = a[dim] + (b[dim] ?? 0);
  return budget(out);
}

function subtract(a: BudgetLimits, b: Partial<BudgetLimits>): BudgetLimits {
  const out: Record<BudgetDimension, number> = { ...a };
  for (const dim of BUDGET_DIMENSIONS) out[dim] = Math.max(0, a[dim] - (b[dim] ?? 0));
  return budget(out);
}

function fits(request: BudgetLimits, available: BudgetLimits): BudgetDimension | null {
  for (const dim of BUDGET_DIMENSIONS) {
    if (request[dim] > available[dim]) return dim;
  }
  return null;
}

export class BudgetAllocator {
  private readonly scopes = new Map<string, ScopeNode>();
  private readonly reservations = new Map<string, BudgetReservation>();
  private readonly reservationOwner = new Map<string, string>();

  constructor(
    readonly rootId: string,
    limit: BudgetLimits,
    private readonly nextId: (prefix: string) => string,
    private readonly now: () => number,
  ) {
    this.scopes.set(rootId, { id: rootId, parentId: null, limit, reserved: ZERO_BUDGET, consumed: ZERO_BUDGET });
  }

  /** Create a child scope whose ceiling cannot exceed its parent's availability. */
  defineScope(id: string, parentId: string, limit: BudgetLimits): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly detail: string } {
    if (this.scopes.has(id)) return { ok: false, code: 'scope_exists', detail: `scope ${id} already exists` };
    const parent = this.scopes.get(parentId);
    if (!parent) return { ok: false, code: 'no_parent', detail: `parent scope ${parentId} does not exist` };
    const overflow = fits(limit, this.available(parentId));
    if (overflow) {
      return { ok: false, code: 'exceeds_parent', detail: `child ceiling ${overflow} exceeds parent availability` };
    }
    this.scopes.set(id, { id, parentId, limit, reserved: ZERO_BUDGET, consumed: ZERO_BUDGET });
    return { ok: true };
  }

  available(scopeId: string): BudgetLimits {
    const scope = this.scopes.get(scopeId);
    if (!scope) return ZERO_BUDGET;
    return subtract(scope.limit, add(scope.reserved, scope.consumed));
  }

  reserve(scopeId: string, request: Partial<BudgetLimits>): AllocatorResult {
    const scope = this.scopes.get(scopeId);
    if (!scope) return { ok: false, code: 'unknown_scope', detail: `scope ${scopeId} does not exist` };
    const wanted = budget(request);
    // Check this scope and every ancestor: a child reservation consumes the
    // parent's headroom too, otherwise siblings over-commit the mission.
    let cursor: ScopeNode | undefined = scope;
    while (cursor) {
      const overflow = fits(wanted, this.available(cursor.id));
      if (overflow) {
        return {
          ok: false,
          code: 'insufficient_budget',
          detail: `${overflow} requested ${wanted[overflow]} but ${cursor.id} has ${this.available(cursor.id)[overflow]}`,
        };
      }
      cursor = cursor.parentId ? this.scopes.get(cursor.parentId) : undefined;
    }
    const reservation: BudgetReservation = {
      id: this.nextId('res'),
      scopeId,
      limits: wanted,
      createdAt: this.now(),
    };
    this.reservations.set(reservation.id, reservation);
    this.reservationOwner.set(reservation.id, scopeId);
    let chain: ScopeNode | undefined = scope;
    while (chain) {
      chain.reserved = add(chain.reserved, wanted);
      chain = chain.parentId ? this.scopes.get(chain.parentId) : undefined;
    }
    this.scopes.set(scopeId, scope);
    return { ok: true, reservation };
  }

  /** Charge the actual usage and return the remainder of the reservation. */
  consume(reservationId: string, actual: Partial<BudgetLimits>): { readonly ok: true; readonly charged: BudgetLimits } | { readonly ok: false; readonly code: string; readonly detail: string } {
    const reservation = this.reservations.get(reservationId);
    const owner = this.reservationOwner.get(reservationId);
    if (!reservation || !owner) return { ok: false, code: 'unknown_reservation', detail: reservationId };
    const charged = budget(actual);
    const scope = this.scopes.get(owner);
    if (!scope) return { ok: false, code: 'unknown_scope', detail: owner };
    this.releaseChain(owner, reservation.limits);
    let chain: ScopeNode | undefined = scope;
    while (chain) {
      chain.consumed = add(chain.consumed, charged);
      chain = chain.parentId ? this.scopes.get(chain.parentId) : undefined;
    }
    this.reservations.delete(reservationId);
    this.reservationOwner.delete(reservationId);
    return { ok: true, charged };
  }

  release(reservationId: string): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly detail: string } {
    const reservation = this.reservations.get(reservationId);
    const owner = this.reservationOwner.get(reservationId);
    if (!reservation || !owner) return { ok: false, code: 'unknown_reservation', detail: reservationId };
    this.releaseChain(owner, reservation.limits);
    this.reservations.delete(reservationId);
    this.reservationOwner.delete(reservationId);
    return { ok: true };
  }

  private releaseChain(scopeId: string, amount: BudgetLimits): void {
    let chain: ScopeNode | undefined = this.scopes.get(scopeId);
    while (chain) {
      chain.reserved = subtract(chain.reserved, amount);
      chain = chain.parentId ? this.scopes.get(chain.parentId) : undefined;
    }
  }

  /** Restore a persisted allocation tree so recovery keeps the same ceilings. */
  static hydrate(snapshot: AllocationSnapshot, nextId: (prefix: string) => string, now: () => number): BudgetAllocator {
    const root = snapshot.scopes.find((scope) => scope.parentId === null);
    if (!root) throw new Error('allocation snapshot has no root scope');
    const allocator = new BudgetAllocator(root.id, root.limit, nextId, now);
    allocator.scopes.clear();
    for (const scope of snapshot.scopes) {
      allocator.scopes.set(scope.id, {
        id: scope.id,
        parentId: scope.parentId,
        limit: scope.limit,
        reserved: scope.reserved,
        consumed: scope.consumed,
      });
    }
    for (const reservation of snapshot.reservations) {
      allocator.reservations.set(reservation.id, reservation);
      allocator.reservationOwner.set(reservation.id, reservation.scopeId);
    }
    return allocator;
  }

  snapshot(): AllocationSnapshot {
    return {
      scopes: Array.from(this.scopes.values())
        .sort((a, b) => (a.parentId ?? '').localeCompare(b.parentId ?? '') || a.id.localeCompare(b.id))
        .map((scope) => ({
          id: scope.id,
          parentId: scope.parentId,
          limit: scope.limit,
          reserved: scope.reserved,
          consumed: scope.consumed,
          available: this.available(scope.id),
        })),
      reservations: Array.from(this.reservations.values()),
    };
  }

  /** True when the scope's remaining budget cannot cover a further attempt. */
  exhausted(scopeId: string): boolean {
    const available = this.available(scopeId);
    return BUDGET_DIMENSIONS.every((dim) => available[dim] <= 0);
  }
}
