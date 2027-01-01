/**
 * Server-owned APX fabric.
 *
 * It shares the execution kernel with `ExecutionRuntime`: APX contributes
 * providers to that kernel and never creates a second scheduler, journal or
 * tool registry. The inventory lives in `data/apx/state.json`, separate from
 * the authoritative execution journal in SQLite.
 */

import type { ExecutionKernel } from '../../execution/kernel';
import { createApxRuntime, type ApxRuntime } from '../../apx/runtime';
import { resolveApxDataDir } from '../storage/paths';

export function createServerApx(kernel: ExecutionKernel): ApxRuntime {
  return createApxRuntime({
    kernel,
    dataDir: resolveApxDataDir(),
  });
}
