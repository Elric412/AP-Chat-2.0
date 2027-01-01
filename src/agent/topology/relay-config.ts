/**
 * Persistence for the Tier 1 relay connection.
 *
 * Endpoint, enablement and timeout live in localStorage. The bearer token is
 * kept in sessionStorage only: it is a credential for a host that executes
 * code, so it does not survive the tab and is never written into the Zustand
 * store (which is exposed to devtools in development).
 */

import { normalizeRelayEndpoint, syncRemoteRelay } from './http-relay';
import { getLocalStorage, getSessionStorage } from '../../lib/safe-storage';

const ENABLED_KEY = 'byok-remote-relay-enabled';
const ENDPOINT_KEY = 'byok-remote-relay-endpoint';
const TIMEOUT_KEY = 'byok-remote-relay-timeout';
const TOKEN_KEY = 'byok-remote-relay-token';

export interface StoredRelayConfig {
  enabled: boolean;
  endpoint: string;
  token: string;
  timeoutMs: number;
}

function storageFor(kind: 'local' | 'session'): Storage | null {
  return kind === 'local' ? getLocalStorage() : getSessionStorage();
}

function readStorage(kind: 'local' | 'session', key: string): string | null {
  try {
    return storageFor(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(kind: 'local' | 'session', key: string, value: string): void {
  try {
    storageFor(kind)?.setItem(key, value);
  } catch {
    // Storage may be unavailable (private mode); the in-memory config still works.
  }
}

export function loadRelayConfig(): StoredRelayConfig {
  const timeout = Number(readStorage('local', TIMEOUT_KEY));
  return {
    enabled: readStorage('local', ENABLED_KEY) === 'true',
    endpoint: readStorage('local', ENDPOINT_KEY) ?? '',
    token: readStorage('session', TOKEN_KEY) ?? '',
    timeoutMs: Number.isFinite(timeout) && timeout >= 5_000 ? timeout : 120_000,
  };
}

/** Persist and register. Throws on an invalid endpoint so the UI can show why. */
export function saveRelayConfig(config: StoredRelayConfig): void {
  const endpoint = config.endpoint.trim() ? normalizeRelayEndpoint(config.endpoint) : '';
  const saved: StoredRelayConfig = { ...config, endpoint };

  writeStorage('local', ENABLED_KEY, String(saved.enabled));
  writeStorage('local', ENDPOINT_KEY, saved.endpoint);
  writeStorage('local', TIMEOUT_KEY, String(saved.timeoutMs));
  writeStorage('session', TOKEN_KEY, saved.token);

  syncRemoteRelay(saved.enabled ? saved : null);
}

/** Apply stored settings at startup. */
export function initRemoteRelay(): void {
  const config = loadRelayConfig();
  if (!config.enabled || !config.endpoint) {
    syncRemoteRelay(null);
    return;
  }
  try {
    normalizeRelayEndpoint(config.endpoint);
    syncRemoteRelay(config);
  } catch {
    syncRemoteRelay(null);
  }
}
