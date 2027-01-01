/**
 * Shared extension-platform observability and lifecycle guards.
 *
 * Events carry identities only — plugin, instance, capability, generation,
 * invocation — and never raw secrets or prompt bodies. The log is bounded and
 * in-memory; callers may subscribe a durable sink without changing the runtime.
 */

import { uuidv7 } from '../lib/uuid';
import type {
  PluginLifecycleState,
  PluginPlatformEvent,
  PluginPlatformEventType,
} from './types';

export const PLUGIN_PLATFORM_VERSION = 'workspace-plugin/2' as const;

const LIFECYCLE_TRANSITIONS: Record<PluginLifecycleState, readonly PluginLifecycleState[]> = {
  DISCOVERED: ['VALIDATING', 'QUARANTINED', 'REMOVED'],
  VALIDATING: ['STAGING', 'FAILED', 'QUARANTINED'],
  STAGING: ['DEPENDENCY_RESOLUTION', 'FAILED', 'QUARANTINED'],
  DEPENDENCY_RESOLUTION: ['PERMISSION_REVIEW', 'FAILED', 'QUARANTINED'],
  PERMISSION_REVIEW: ['PREPARING_ACTIVATION', 'FAILED', 'QUARANTINED'],
  PREPARING_ACTIVATION: ['ACTIVE', 'FAILED', 'DEGRADED', 'QUARANTINED'],
  ACTIVE: ['VALIDATING', 'DEGRADED', 'DRAINING', 'FAILED', 'QUARANTINED', 'DISABLED'],
  DEGRADED: ['VALIDATING', 'ACTIVE', 'DRAINING', 'FAILED', 'QUARANTINED', 'DISABLED'],
  DRAINING: ['VALIDATING', 'DISABLED', 'REMOVED', 'FAILED', 'ACTIVE'],
  DISABLED: ['VALIDATING', 'DEPENDENCY_RESOLUTION', 'PREPARING_ACTIVATION', 'REMOVED', 'FAILED', 'QUARANTINED'],
  FAILED: ['VALIDATING', 'DEPENDENCY_RESOLUTION', 'PREPARING_ACTIVATION', 'DISABLED', 'REMOVED', 'QUARANTINED'],
  QUARANTINED: ['VALIDATING', 'DEPENDENCY_RESOLUTION', 'PREPARING_ACTIVATION', 'DISABLED', 'REMOVED'],
  REMOVED: [],
};

export class PluginLifecycleError extends Error {
  constructor(
    readonly pluginId: string,
    readonly from: PluginLifecycleState,
    readonly to: PluginLifecycleState,
  ) {
    super(`plugin "${pluginId}" cannot move ${from} -> ${to}`);
    this.name = 'PluginLifecycleError';
  }
}

export function canTransitionPluginLifecycle(
  from: PluginLifecycleState,
  to: PluginLifecycleState,
): boolean {
  if (from === to) return true;
  return (LIFECYCLE_TRANSITIONS[from] ?? []).includes(to);
}

export function assertPluginLifecycleTransition(
  pluginId: string,
  from: PluginLifecycleState,
  to: PluginLifecycleState,
): void {
  if (!canTransitionPluginLifecycle(from, to)) {
    throw new PluginLifecycleError(pluginId, from, to);
  }
}

export function pluginInstanceId(pluginId: string): string {
  return `workspace:${pluginId}`;
}

const SECRET_KEY_RE = /(authorization|api[_-]?key|password|passwd|secret|token|credential(value)?|private[_-]?key|cookie)/i;
const SECRET_VALUE_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/;

export function redactPlatformDetail(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[bounded]';
  if (typeof value === 'string') {
    return SECRET_VALUE_RE.test(value) ? '[redacted]' : value.length > 400 ? `${value.slice(0, 400)}…` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 24).map((entry) => redactPlatformDetail(entry, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(key)) {
        result[key] = '[redacted]';
      } else {
        result[key] = redactPlatformDetail(entry, depth + 1);
      }
    }
    return result;
  }
  return value;
}

const MAX_EVENTS = 600;

export class PluginPlatformLog {
  private readonly events: PluginPlatformEvent[] = [];
  private readonly listeners = new Set<(event: PluginPlatformEvent) => void>();
  private externalSinks = new Set<(event: PluginPlatformEvent) => void>();

  emit(
    type: PluginPlatformEventType,
    fields: Omit<PluginPlatformEvent, 'id' | 'type' | 'at'> & { at?: number } = {},
  ): PluginPlatformEvent {
    const event: PluginPlatformEvent = {
      id: `pevt_${uuidv7()}`,
      type,
      at: fields.at ?? Date.now(),
      ...fields,
      ...(fields.detail ? { detail: redactPlatformDetail(fields.detail) as Record<string, unknown> } : {}),
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate observers; observability must never interrupt lifecycle.
      }
    }
    for (const sink of this.externalSinks) {
      try {
        sink(event);
      } catch {
        // External diagnostics failures are swallowed by design.
      }
    }
    return event;
  }

  list(filter: { pluginId?: string; type?: PluginPlatformEventType; limit?: number } = {}): PluginPlatformEvent[] {
    let result = this.events.filter((event) => {
      if (filter.pluginId && event.pluginId !== filter.pluginId) return false;
      if (filter.type && event.type !== filter.type) return false;
      return true;
    });
    if (filter.limit && result.length > filter.limit) result = result.slice(-filter.limit);
    return result.map((event) => ({ ...event }));
  }

  subscribe(listener: (event: PluginPlatformEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  addSink(sink: (event: PluginPlatformEvent) => void): () => void {
    this.externalSinks.add(sink);
    return () => this.externalSinks.delete(sink);
  }

  clear(): void {
    this.events.length = 0;
    this.listeners.clear();
    this.externalSinks.clear();
  }
}

export const pluginPlatformLog = new PluginPlatformLog();
