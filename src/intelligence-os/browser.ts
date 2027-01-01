/**
 * Browser composition for the Intelligence OS workspace.
 *
 * The local store is durable in localStorage. The sandbox and experiment
 * runner are deliberately honest: this build has no OS-enforced isolation in
 * the page, so capability validation and experiments report that they are
 * unavailable instead of pretending to run. Mission and environment state are
 * real and persist across reloads.
 */

import { IntelligenceOS } from './orchestrator';
import { LocalStorageIntelligenceStore, type KeyValueStorage } from './store';
import { createPorts } from './util';
import type { SandboxRunner } from './capability';
import type { ExperimentRunner } from './evolution';

export const LOCAL_IDENTITY = Object.freeze({ ownerId: 'local-owner', tenantId: 'local-tenant' });

function browserStorage(): KeyValueStorage {
  if (typeof window === 'undefined' || !window.localStorage) {
    throw new Error('the Intelligence OS workspace needs localStorage');
  }
  return window.localStorage;
}

const unavailableSandbox: SandboxRunner = {
  isolation: () => ({
    isolated: false,
    detail: 'the browser page has no OS-enforced sandbox; use the server runtime',
  }),
  run: async () => {
    throw new Error('sandbox execution is unavailable in the browser page');
  },
};

const unavailableRunner: ExperimentRunner = {
  run: async () => {
    throw new Error('experiment evaluation requires the server runtime');
  },
};

let cached: BrowserIntelligence | null = null;

export interface BrowserIntelligence {
  readonly os: IntelligenceOS;
  readonly store: LocalStorageIntelligenceStore;
}

export function createBrowserIntelligence(): BrowserIntelligence {
  const store = new LocalStorageIntelligenceStore(browserStorage());
  const ports = createPorts();
  const os = new IntelligenceOS({
    store,
    ports,
    // The workspace does not dispatch consequential actions. Deny by default so
    // a future caller cannot accidentally treat the page as an authority.
    authorizer: { authorize: () => ({ allowed: false, reason: 'the browser workspace does not dispatch actions' }) },
    sandbox: unavailableSandbox,
    experimentRunner: unavailableRunner,
    evaluatorDigest: 'browser-workspace/1',
  });
  return { os, store };
}

export function browserIntelligence(): BrowserIntelligence {
  if (cached === null) cached = createBrowserIntelligence();
  return cached;
}

export function resetBrowserIntelligence(): void {
  cached = null;
}
