/**
 * Restricted UI contribution bridge.
 *
 * UI extensions never receive the application store, credentials, the kernel,
 * or execution authority. They declare typed contributions, and the host hands
 * them a small read-only API. A command runs only when:
 *
 *   1. it is declared by the same plugin instance,
 *   2. the caller holds `ui.contribute` in the current scope,
 *   3. the host explicitly invokes it.
 *
 * This is an interaction boundary, not a sandbox. A *native* UI extension is
 * application code and shares the app's origin; the bridge keeps its authority
 * narrow, but it does not claim isolation it does not have. Rendering untrusted
 * UI in an iframe would be the next step where the application supports it.
 */

import { permissionAtScope } from './scope-check';
import type { PermissionGrant, UiContribution, UiContributionEntry } from './types';

export interface UiHostApi {
  /** Resolved, validated configuration only. */
  config(): Record<string, unknown>;
  /** Capability invocation goes through the governed host path, never direct. */
  invokeCapability(capabilityId: string, input: Record<string, unknown>): Promise<unknown>;
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

export type UiCommandHandler = (args: Record<string, unknown>, host: UiHostApi) => Promise<unknown> | unknown;

export interface UiBridgeContext {
  instanceId: string;
  scopePath: string;
  grants: readonly PermissionGrant[];
  now: number;
}

export class ApxUiBridge {
  private readonly contributions = new Map<string, UiContributionEntry[]>();
  private readonly commands = new Map<string, { instanceId: string; handler: UiCommandHandler }>();

  register(instanceId: string, pluginId: string, contributions: readonly UiContribution[]): void {
    const seen = new Set<string>();
    for (const contribution of contributions) {
      if (seen.has(contribution.id)) {
        throw new Error(`plugin ${pluginId} declares UI contribution ${contribution.id} twice`);
      }
      seen.add(contribution.id);
    }
    this.contributions.set(
      instanceId,
      contributions.map((contribution) => ({ ...contribution, instanceId, pluginId })),
    );
  }

  registerCommand(instanceId: string, commandId: string, handler: UiCommandHandler): void {
    const declared = [...this.contributions.values()]
      .flat()
      .some((contribution) => contribution.instanceId === instanceId && contribution.commandId === commandId);
    if (!declared) {
      throw new Error(`command ${commandId} is not declared by instance ${instanceId}`);
    }
    this.commands.set(`${instanceId}\u0000${commandId}`, { instanceId, handler });
  }

  unregister(instanceId: string): void {
    this.contributions.delete(instanceId);
    for (const [key, entry] of this.commands) {
      if (entry.instanceId === instanceId) this.commands.delete(key);
    }
  }

  /** Display list, filtered by the caller's live UI grant. */
  list(context: UiBridgeContext): UiContributionEntry[] {
    if (!permissionAtScope(context.grants, context.instanceId, 'ui.contribute', context.scopePath, context.now)) {
      return [];
    }
    return (this.contributions.get(context.instanceId) ?? []).map((entry) => ({ ...entry }));
  }

  allDeclared(): UiContributionEntry[] {
    return [...this.contributions.values()].flat().map((entry) => ({ ...entry }));
  }

  async invokeCommand(
    commandId: string,
    args: Record<string, unknown>,
    context: UiBridgeContext,
    host: UiHostApi,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    if (!permissionAtScope(context.grants, context.instanceId, 'ui.contribute', context.scopePath, context.now)) {
      return { ok: false, error: 'ui.contribute is not granted in this scope' };
    }
    const entry = this.commands.get(`${context.instanceId}\u0000${commandId}`);
    if (!entry) {
      return { ok: false, error: `command ${commandId} is not declared by this plugin instance` };
    }
    try {
      return { ok: true, result: await entry.handler(args, host) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  hasCommand(instanceId: string, commandId: string): boolean {
    return this.commands.has(`${instanceId}\u0000${commandId}`);
  }
}
