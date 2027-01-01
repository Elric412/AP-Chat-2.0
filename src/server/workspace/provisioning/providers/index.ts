import { BunProvider } from './bun';
import { GoProvider } from './go';
import { NodeProvider } from './node';
import { createPnpmProvider, createYarnProvider } from './package-manager';
import { PythonProvider, UvProvider } from './python';
import { RustProvider } from './rust';
import type { RuntimeProvider } from './types';
import type { ProvisioningRuntimeName } from '../types';

export interface ProviderRegistry {
  get(runtime: ProvisioningRuntimeName): RuntimeProvider | null;
  all(): readonly RuntimeProvider[];
  forExecutable(name: string): RuntimeProvider | null;
}

export function createProviderRegistry(overrides: readonly RuntimeProvider[] = []): ProviderRegistry {
  const list: RuntimeProvider[] = [
    new NodeProvider(),
    new BunProvider(),
    createPnpmProvider(),
    createYarnProvider(),
    new PythonProvider(),
    new UvProvider(),
    new RustProvider(),
    new GoProvider(),
    ...overrides,
  ];
  const byRuntime = new Map<ProvisioningRuntimeName, RuntimeProvider>();
  for (const provider of list) {
    if (!byRuntime.has(provider.runtime)) byRuntime.set(provider.runtime, provider);
  }
  return {
    get: (runtime) => byRuntime.get(runtime) ?? null,
    all: () => [...byRuntime.values()],
    forExecutable: (name) => list.find((provider) => provider.provides.includes(name)) ?? null,
  };
}

export { BunProvider, GoProvider, NodeProvider, PythonProvider, RustProvider, UvProvider };
export { createPnpmProvider, createYarnProvider };
export type { RuntimeProvider };
