import { useEffect, useSyncExternalStore } from 'react';
import type { BuiltinEnablementState } from '../builtins/types';
import {
  getBuiltinEnablementState,
  subscribeBuiltinEnablement,
  syncBuiltinEnablementFromServer,
} from '../lib/builtin-plugin-state';

/** Live user-scoped enablement overlay for built-in plugin packages. */
export function useBuiltinPluginState(): BuiltinEnablementState {
  const state = useSyncExternalStore(
    subscribeBuiltinEnablement,
    getBuiltinEnablementState,
    getBuiltinEnablementState,
  );
  useEffect(() => {
    void syncBuiltinEnablementFromServer();
  }, []);
  return state;
}
