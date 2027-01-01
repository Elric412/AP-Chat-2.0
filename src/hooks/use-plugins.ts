import { useSyncExternalStore } from 'react';
import { getPluginSnapshot, subscribePlugins, type PluginRuntimeSnapshot } from '../plugin/runtime';

/** Live view of installed plugins; the snapshot is stable between mutations. */
export function usePluginRuntime(): PluginRuntimeSnapshot {
  return useSyncExternalStore(subscribePlugins, getPluginSnapshot, getPluginSnapshot);
}
