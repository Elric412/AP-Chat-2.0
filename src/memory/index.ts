/**
 * Browser-safe memory entry point.
 *
 * `server-backend` is intentionally not re-exported: it imports Node storage
 * and must only be reached from server code.
 */

export {
  MemoryEngine,
  DEFAULT_RECALL_SCOPES,
  formatMemoryBlock,
  isMemoryKind,
  isMemoryScope,
  memoryTagFor,
  recallMemoryBlock,
} from './engine';
export type {
  MemoryBackend,
  RecallOptions,
  RememberInput,
  MemoryUsageReport,
  MemoryScopeUsage,
  PruneOptions,
  PruneResult,
  MemoryEvent,
  MemoryEventType,
  MemoryListener,
} from './engine';
export { chatMemory } from './browser-backend';
export { executeMemoryTool } from './tools';
export type { MemoryToolResult } from './tools';

// Palimpsest — the verifiable memory engine. Browser-only entry points live in
// `./palimpsest/browser`; the engine itself is surface-neutral.
export { Palimpsest } from './palimpsest/engine';
export { palimpsestFor, resetPalimpsestEngines } from './palimpsest/browser';
