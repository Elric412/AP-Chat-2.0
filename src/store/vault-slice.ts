import type { StateCreator } from 'zustand';
import type { VaultStatus, EncryptedKeyRecord, ModelKeyRecord, SearchKeyRecord } from '../types/vault';
import type { ProviderId } from '../types/models';
import { isSearchProviderId, type SearchProviderId } from '../types/credentials';
import * as vaultManager from '../vault/vault-manager';
import {
  canTransitionVault,
  deriveVaultLifecycleState,
  type VaultLifecycleState,
} from '../vault/vault-state-machine';

export interface VaultSlice {
  vaultStatus: VaultStatus;
  lifecycleState: VaultLifecycleState;
  keyRecords: ModelKeyRecord[];
  /** Search-provider keys. Kept apart so model routing never sees them. */
  searchKeyRecords: SearchKeyRecord[];
  vaultLoading: boolean;
  vaultError: string | null;
  verifyingKey: ProviderId | null;
  /** When true, force-show the vault setup/unlock modal even if auto-prompt is disabled. */
  forceVaultPrompt: boolean;

  initVault: () => Promise<void>;
  setupVault: (password: string) => Promise<void>;
  unlockVault: (password: string) => Promise<boolean>;
  lockVault: () => void;
  addKey: (providerId: ProviderId, rawKey: string) => Promise<ModelKeyRecord>;
  addSearchKey: (providerId: SearchProviderId, rawKey: string) => Promise<SearchKeyRecord>;
  removeSearchKey: (providerId: SearchProviderId) => Promise<void>;
  removeKey: (providerId: ProviderId) => Promise<void>;
  refreshKeyRecords: () => Promise<void>;
  verifyKey: (providerId: ProviderId) => Promise<'healthy' | 'invalid'>;
  requestVaultPrompt: () => void;
  dismissVaultPrompt: () => void;
}

function applyVaultState(
  state: Pick<VaultSlice, 'vaultStatus' | 'vaultLoading' | 'vaultError' | 'lifecycleState'>,
  hasEnvelope?: boolean,
): void {
  const next = deriveVaultLifecycleState({
    vaultStatus: state.vaultStatus,
    vaultLoading: state.vaultLoading,
    vaultError: state.vaultError,
    hasEnvelope,
  });
  if (canTransitionVault(state.lifecycleState, next)) {
    state.lifecycleState = next;
  } else {
    console.warn(`[vault] ignored invalid transition ${state.lifecycleState} -> ${next}`);
  }
}

function splitRecords(records: EncryptedKeyRecord[]): {
  model: ModelKeyRecord[];
  search: SearchKeyRecord[];
} {
  const model: ModelKeyRecord[] = [];
  const search: SearchKeyRecord[] = [];
  for (const record of records) {
    // The guard is the only place the union is narrowed; every consumer then
    // sees the record kind it is actually allowed to handle.
    if (isSearchProviderId(record.providerId)) search.push(record as SearchKeyRecord);
    else model.push(record as ModelKeyRecord);
  }
  return { model, search };
}

export const createVaultSlice: StateCreator<VaultSlice, [['zustand/immer', never]], [], VaultSlice> = (set, get) => ({
  vaultStatus: 'uninitialized',
  lifecycleState: 'uninitialized',
  keyRecords: [],
  searchKeyRecords: [],
  vaultLoading: false,
  vaultError: null,
  verifyingKey: null,
  forceVaultPrompt: false,

  requestVaultPrompt: () => {
    set((state) => { state.forceVaultPrompt = true; });
  },
  dismissVaultPrompt: () => {
    set((state) => { state.forceVaultPrompt = false; });
  },

  initVault: async () => {
    set((state) => {
      state.vaultLoading = true;
      state.vaultError = null;
      applyVaultState(state);
    });
    let needsUnlockPrompt = false;
    try {
      let status = await vaultManager.getVaultStatus();

      // First run: auto-create a passwordless vault so keys can be saved
      // immediately without any prompt.
      if (status === 'uninitialized') {
        await vaultManager.setupVaultAuto();
        status = 'unlocked';
      } else if (status === 'locked') {
        // Passwordless envelopes auto-unlock silently.
        const unlocked = await vaultManager.tryAutoUnlock();
        if (unlocked) {
          status = 'unlocked';
        } else {
          // A password-protected envelope stays locked and asks for its
          // password. Replacing it here wiped the user's stored keys without
          // warning, so that must never happen implicitly.
          needsUnlockPrompt = true;
        }
      }

      const records = status === 'unlocked' ? await vaultManager.getAllKeyRecords() : [];
      const split = splitRecords(records);
      set((state) => {
        state.vaultStatus = status;
        state.keyRecords = split.model;
        state.searchKeyRecords = split.search;
        state.vaultLoading = false;
        state.vaultError = null;
        applyVaultState(state, status === 'locked');
        if (needsUnlockPrompt) state.forceVaultPrompt = true;
      });
    } catch {
      set((state) => {
        state.vaultLoading = false;
        state.vaultError = 'Failed to initialize vault';
        applyVaultState(state);
      });
    }
  },

  setupVault: async (password) => {
    set((state) => {
      state.vaultLoading = true;
      state.vaultError = null;
      applyVaultState(state);
    });
    try {
      await vaultManager.setupVault(password);
      set((state) => {
        state.vaultStatus = 'unlocked';
        state.vaultLoading = false;
        state.vaultError = null;
        state.forceVaultPrompt = false;
        applyVaultState(state);
      });
    } catch (err) {
      set((state) => {
        state.vaultError = err instanceof Error ? err.message : 'Setup failed';
        state.vaultLoading = false;
        applyVaultState(state);
      });
    }
  },

  unlockVault: async (password) => {
    set((state) => {
      state.vaultLoading = true;
      state.vaultError = null;
      applyVaultState(state, true);
    });
    try {
      const success = await vaultManager.unlockVault(password);
      if (success) {
        const records = await vaultManager.getAllKeyRecords();
        const split = splitRecords(records);
        set((state) => {
          state.vaultStatus = 'unlocked';
          state.keyRecords = split.model;
          state.searchKeyRecords = split.search;
          state.vaultLoading = false;
          state.vaultError = null;
          state.forceVaultPrompt = false;
          applyVaultState(state, true);
        });
      } else {
        set((state) => {
          state.vaultError = 'Incorrect password';
          state.vaultLoading = false;
          applyVaultState(state, true);
        });
      }
      return success;
    } catch {
      set((state) => {
        state.vaultError = 'Unlock failed';
        state.vaultLoading = false;
        applyVaultState(state, true);
      });
      return false;
    }
  },

  lockVault: () => {
    vaultManager.lock();
    set((state) => {
      state.vaultStatus = 'locked';
      state.keyRecords = [];
      state.searchKeyRecords = [];
      state.vaultLoading = false;
      state.vaultError = null;
      applyVaultState(state, true);
    });
  },

  addKey: async (providerId, rawKey) => {
    const record = (await vaultManager.addKey(providerId, rawKey, () => {
      get().lockVault();
    })) as ModelKeyRecord;
    // Sync to server credentials in background
    try {
      const { apiClient } = await import('../lib/api-client');
      apiClient.saveCredential(providerId, rawKey).catch(() => {});
    } catch {
      // Ignore background sync errors
    }
    set((state) => {
      const idx = state.keyRecords.findIndex((r) => r.providerId === providerId);
      if (idx >= 0) {
        state.keyRecords[idx] = record;
      } else {
        state.keyRecords.push(record);
      }
    });
    return record;
  },

  addSearchKey: async (providerId, rawKey) => {
    const record = (await vaultManager.addKey(providerId, rawKey, () => {
      get().lockVault();
    })) as SearchKeyRecord;
    // Search keys stay on this device: the run server has no search-credential
    // concept and must never receive a key it cannot scope to one user.
    set((state) => {
      const idx = state.searchKeyRecords.findIndex((r) => r.providerId === providerId);
      if (idx >= 0) state.searchKeyRecords[idx] = record;
      else state.searchKeyRecords.push(record);
    });
    return record;
  },

  removeSearchKey: async (providerId) => {
    await vaultManager.removeKey(providerId);
    set((state) => {
      state.searchKeyRecords = state.searchKeyRecords.filter((r) => r.providerId !== providerId);
    });
  },

  removeKey: async (providerId) => {
    await vaultManager.removeKey(providerId);
    try {
      const { apiClient } = await import('../lib/api-client');
      apiClient.deleteCredential(providerId).catch(() => {});
    } catch {
      // Ignore background sync errors
    }
    set((state) => {
      state.keyRecords = state.keyRecords.filter((r) => r.providerId !== providerId);
    });
  },

  refreshKeyRecords: async () => {
    const records = await vaultManager.getAllKeyRecords();
    const split = splitRecords(records);
    set((state) => {
      state.keyRecords = split.model;
      state.searchKeyRecords = split.search;
    });
  },

  verifyKey: async (providerId) => {
    set((state) => { state.verifyingKey = providerId; });
    try {
      const decryptedKey = await vaultManager.getDecryptedKey(providerId);
      if (!decryptedKey && providerId !== 'ollama') {
        await vaultManager.updateKeyHealth(providerId, 'invalid');
        await get().refreshKeyRecords();
        return 'invalid';
      }

      let isValid = false;
      try {
        const res = await fetch('/api/keys/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId, apiKey: decryptedKey || '' }),
        });
        if (res.ok) {
          const data = await res.json();
          isValid = Boolean(data.valid);
        } else {
          const { getAdapter } = await import('../adapters/registry');
          const adapter = getAdapter(providerId);
          isValid = await adapter.validateKey(decryptedKey || '');
        }
      } catch {
        const { getAdapter } = await import('../adapters/registry');
        const adapter = getAdapter(providerId);
        isValid = await adapter.validateKey(decryptedKey || '');
      }

      const status = isValid ? 'healthy' : 'invalid';

      await vaultManager.updateKeyHealth(providerId, status);
      await get().refreshKeyRecords();
      return status;
    } catch {
      await vaultManager.updateKeyHealth(providerId, 'invalid');
      await get().refreshKeyRecords();
      return 'invalid';
    } finally {
      set((state) => { state.verifyingKey = null; });
    }
  },
});
