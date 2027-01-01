/**
 * Browser composition for APNI-X.
 *
 * One engine per workspace, backed by localStorage. The instance is created
 * lazily so importing a page does not touch storage at module load, and it is
 * recreated if the storage snapshot is cleared from another tab.
 */

import { ApniEngine } from './engine';
import { LocalStorageApniStore, type KeyValueStorage } from './store';

export const APNI_LOCAL_IDENTITY = Object.freeze({
  userId: 'local-user',
  tenantId: 'local-tenant',
});

function browserStorage(): KeyValueStorage {
  if (typeof window === 'undefined' || !window.localStorage) {
    throw new Error('APNI-X needs localStorage in the browser');
  }
  return window.localStorage;
}

let cached: { engine: ApniEngine; store: LocalStorageApniStore } | null = null;

export interface BrowserApni {
  readonly engine: ApniEngine;
  readonly store: LocalStorageApniStore;
}

export function createBrowserApni(): BrowserApni {
  const store = new LocalStorageApniStore(browserStorage());
  const engine = new ApniEngine({ store });
  return { engine, store };
}

/** The shared instance the chat runner and the Control Center both use. */
export function browserApni(): BrowserApni {
  if (cached === null) cached = createBrowserApni();
  return cached;
}

/** Used by tests and by a reset control; the next call recreates the instance. */
export function resetBrowserApni(): void {
  if (cached !== null) cached.store.clear();
  cached = null;
}
