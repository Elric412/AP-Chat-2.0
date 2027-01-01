/**
 * Server-owned semantic retrieval.
 *
 * One managed native process is shared by every eligible project on this host.
 * The provider is optional: when the executable is missing, the platform is
 * serverless, or the operator has not enabled local process execution, the
 * adapter reports that state and Project Brain keeps working on structure.
 */

import path from 'node:path';
import { NativeSemanticProvider } from '../../project-brain/semantic/native-provider';
import { SemanticRetrievalService } from '../../project-brain/semantic/service';
import { FileSemanticIndexStore, MemorySemanticIndexStore } from '../../project-brain/semantic/store';
import type { ProjectBrainService } from '../../project-brain/service';
import type { SemanticRuntimeInfo } from '../../project-brain/semantic/types';

export interface SemanticRuntime {
  service: SemanticRetrievalService;
  provider: NativeSemanticProvider;
}

export function createSemanticRuntime(input: {
  brain: ProjectBrainService;
  allowedRoots: readonly string[];
  dataDir: string;
  /** Tests inject an executable and a fixed clock. */
  binPath?: string | null;
  now?: () => number;
  persistent?: boolean;
}): SemanticRuntime {
  const launchCwd = input.allowedRoots[0] ?? process.cwd();
  const provider = new NativeSemanticProvider({
    allowedRoots: input.allowedRoots,
    launchCwd,
    ...(input.binPath ? { binPath: input.binPath } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  const store = input.persistent === false
    ? new MemorySemanticIndexStore()
    : new FileSemanticIndexStore(path.join(input.dataDir, 'project-brain', 'semantic'));
  const service = new SemanticRetrievalService({
    brain: input.brain,
    provider,
    store,
    ...(input.now ? { now: input.now } : {}),
  });
  return { service, provider };
}

export type { SemanticRuntimeInfo };
