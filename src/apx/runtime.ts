/**
 * APX runtime composition root.
 *
 * One supervisor, one host and one registry per execution host. The runtime is
 * created lazily by the server so Chat-only traffic never pays for the extension
 * ecosystem: nothing here runs until a profile that uses APX asks for it.
 */

import path from 'node:path';
import type { ExecutionKernel } from '../execution/kernel';
import { ApxHost } from './host';
import { ApxSupervisor, type ApxPluginModule } from './supervisor';
import { FileApxStore, MemoryApxStore, type ApxStore } from './store';

export interface ApxRuntimeOptions {
  kernel: ExecutionKernel;
  store?: ApxStore;
  dataDir?: string;
  now?: () => number;
  /** When true, inventory lives in memory (tests, ephemeral previews). */
  ephemeral?: boolean;
}

export interface ApxRuntime {
  supervisor: ApxSupervisor;
  host: ApxHost;
  registerModule(module: ApxPluginModule): { artifactId: string };
  recover(): Promise<{ ok: boolean; recovered: number; failed: number; reasons: string[] }>;
  store: ApxStore;
}

export function createApxRuntime(options: ApxRuntimeOptions): ApxRuntime {
  const defaultDataDir =
    process.env.DATA_DIR?.trim() ||
    (process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
      ? '/tmp/byok-data'
      : path.join(process.cwd(), 'data'));
  const store =
    options.store ??
    (options.ephemeral
      ? new MemoryApxStore()
      : new FileApxStore(
          path.join(options.dataDir ?? defaultDataDir, 'apx', 'state.json'),
        ));
  const supervisor = new ApxSupervisor({
    kernel: options.kernel,
    store,
    now: options.now,
  });
  const host = new ApxHost({
    supervisor,
    kernel: options.kernel,
    now: options.now,
  });
  return {
    supervisor,
    host,
    store,
    registerModule(module) {
      return supervisor.registerModule(module);
    },
    recover() {
      return supervisor.recover();
    },
  };
}
