/**
 * Provider availability, derived from the vault's stored key records.
 *
 * `keyRecords` is populated before any decryption (it holds provider ids and
 * health, never plaintext), so availability costs no extra storage or network
 * call and updates the moment a key is added or removed.
 */

import { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../store';
import { getServerCapabilities } from '../adapters/provider-fetch';
import { providersWithKeys, type AvailableProviders } from '../lib/model-availability';

export function useServerGeminiConfigured(): boolean {
  const [configured, setConfigured] = useState(false);

  useEffect(() => {
    let active = true;
    const probe = typeof getServerCapabilities === 'function'
      ? getServerCapabilities()
      : null;
    if (!probe) return;
    void probe
      .then((caps) => {
        if (active) setConfigured(Boolean(caps?.api && caps?.geminiConfigured));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return configured;
}

export function useAvailableProviders(): AvailableProviders {
  const keyRecords = useAppStore((state) => state.keyRecords);
  const vaultLoading = useAppStore((state) => state.vaultLoading);
  const vaultStatus = useAppStore((state) => state.vaultStatus);
  const serverGeminiConfigured = useServerGeminiConfigured();

  return useMemo(() => {
    // Keep null until vault settles so stored non-Google model choices are not overwritten on startup.
    if (vaultLoading || vaultStatus === 'uninitialized') {
      return null;
    }
    const available = new Set(providersWithKeys(keyRecords));
    if (serverGeminiConfigured) {
      available.add('google');
    }
    return available;
  }, [keyRecords, vaultLoading, vaultStatus, serverGeminiConfigured]);
}
