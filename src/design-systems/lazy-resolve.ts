import type { ResolveDesignOptions, ResolvedDesignContext } from './browser-repository';

let repoPromise: Promise<typeof import('./browser-repository')> | null = null;

function loadBrowserRepository(): Promise<typeof import('./browser-repository')> {
  if (!repoPromise) {
    repoPromise = import('./browser-repository');
  }
  return repoPromise;
}

/**
 * Dynamically loads the design-system manifest (800 KB) only when a turn
 * actually resolves design constraints, keeping it off the initial chat bundle.
 */
export async function resolveDesignSystemsForTaskLazy(
  task: string,
  conversationId: string,
  options?: ResolveDesignOptions,
): Promise<ResolvedDesignContext> {
  const { resolveDesignSystemsForTask } = await loadBrowserRepository();
  return resolveDesignSystemsForTask(task, conversationId, options);
}
