/**
 * Server-side persistence and resolver for the global Memory & Learning switch.
 *
 * The durable store is the source of truth for each tenant. Installing the
 * resolver here lets the shared capability module answer dynamic per-user
 * checks from any service, executor, job or background maintenance pass.
 */

import { durableStore, type UserMemoryCapability } from './storage/durable-store';
import {
  notifyMemoryCapabilityChanged,
  setMemoryCapabilityResolver,
} from '../memory/capability';

let installed = false;

function readCapability(userId: string): UserMemoryCapability {
  // Test doubles and older store mocks may omit the capability methods; the
  // safe default is enabled, and real durable stores are always consulted.
  if (typeof durableStore.getMemoryCapability !== 'function') {
    return { enabled: true, updatedAt: 0 };
  }
  return durableStore.getMemoryCapability(userId);
}

export function installServerMemoryCapabilityResolver(): void {
  if (installed) return;
  installed = true;
  setMemoryCapabilityResolver((userId) => {
    if (!userId) return undefined;
    return readCapability(userId).enabled;
  });
}

export function getServerMemoryCapability(userId: string): UserMemoryCapability {
  installServerMemoryCapabilityResolver();
  return readCapability(userId);
}

export function isServerMemoryLearningEnabled(userId: string): boolean {
  installServerMemoryCapabilityResolver();
  return readCapability(userId).enabled !== false;
}

export function setServerMemoryLearningEnabled(
  userId: string,
  enabled: boolean,
): UserMemoryCapability {
  installServerMemoryCapabilityResolver();
  if (typeof durableStore.putMemoryCapability !== 'function') {
    const fallback = { enabled, updatedAt: Date.now() };
    notifyMemoryCapabilityChanged(enabled, userId);
    return fallback;
  }
  const saved = durableStore.putMemoryCapability(userId, enabled);
  notifyMemoryCapabilityChanged(saved.enabled, userId);
  return saved;
}

/** Test seam for isolated server suites. */
export function resetServerMemoryCapabilityForTests(): void {
  installed = false;
  setMemoryCapabilityResolver(null);
}

installServerMemoryCapabilityResolver();
