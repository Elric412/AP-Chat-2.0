import type { VaultStatus } from '../types/vault';

export type VaultLifecycleState =
  | 'uninitialized'
  | 'initializing'
  | 'setup_required'
  | 'locked'
  | 'unlocking'
  | 'unlocked'
  | 'error';

export const VALID_VAULT_TRANSITIONS: Record<
  VaultLifecycleState,
  readonly VaultLifecycleState[]
> = {
  uninitialized: ['initializing', 'locked', 'error'],
  initializing: ['unlocked', 'locked', 'setup_required', 'error'],
  setup_required: ['initializing', 'unlocked', 'locked', 'error'],
  locked: ['unlocking', 'error'],
  unlocking: ['unlocked', 'locked', 'error'],
  unlocked: ['locked', 'error'],
  error: ['initializing', 'setup_required', 'unlocking', 'locked', 'uninitialized'],
};

export function canTransitionVault(
  from: VaultLifecycleState,
  to: VaultLifecycleState,
): boolean {
  if (from === to) return true;
  const allowed = VALID_VAULT_TRANSITIONS[from];
  return allowed ? allowed.includes(to) : false;
}

export function deriveVaultLifecycleState(options: {
  vaultStatus: VaultStatus;
  vaultLoading: boolean;
  vaultError: string | null;
  hasEnvelope?: boolean;
}): VaultLifecycleState {
  if (options.vaultError) {
    return 'error';
  }
  if (options.vaultLoading) {
    if (options.vaultStatus === 'uninitialized') return 'initializing';
    if (options.vaultStatus === 'locked') return 'unlocking';
    return 'initializing';
  }
  if (options.vaultStatus === 'unlocked') {
    return 'unlocked';
  }
  if (options.vaultStatus === 'locked') {
    return 'locked';
  }
  return options.hasEnvelope ? 'locked' : 'setup_required';
}
