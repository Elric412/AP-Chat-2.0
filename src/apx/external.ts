/**
 * External protocol capabilities (MCP-style).
 *
 * APX ships the *adapter seam*, not a privileged network client: a transport is
 * injected by the host (an MCP client, an HTTP JSON-RPC bridge, or a test
 * double). Remote responses are untrusted data:
 *
 *   - the response must be a plain object and is revalidated against the
 *     capability's output contract by the execution gateway;
 *   - callers that consume the result inherit `untrusted`, so the kernel will
 *     not let remote content authorize a write;
 *   - credentials are host-resolved references, never copied into a manifest.
 */

import type { CapabilityContract, CapabilityImplementation, PluginManifest } from './types';

export interface ExternalInvocationRequest {
  serverId: string;
  capabilityId: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  /** Opaque host reference; the adapter resolves it, APX never sees a secret. */
  credentialRef?: string | null;
}

export interface ExternalProtocolAdapter {
  invoke(request: ExternalInvocationRequest): Promise<{ output: unknown; externalRef?: string | null }>;
  /** Only for capabilities that declare `reconcilable`. */
  status?(request: {
    serverId: string;
    capabilityId: string;
    logicalActionId: string;
    credentialRef?: string | null;
  }): Promise<{ state: 'succeeded' | 'failed' | 'unknown'; output?: unknown; externalRef?: string | null }>;
  health?(): { status: 'healthy' | 'degraded' | 'unavailable'; detail?: string };
}

export function assertExternalManifest(manifest: PluginManifest): void {
  if (manifest.runtime !== 'external') throw new Error(`plugin ${manifest.id} is not an external plugin`);
  if (!manifest.external) throw new Error(`external plugin ${manifest.id} has no protocol block`);
  if (manifest.provides.capabilities.length === 0) {
    throw new Error(`external plugin ${manifest.id} provides no capabilities`);
  }
}

/**
 * Build the provider implementation for one external capability. The manifest
 * contract is the only shape this implementation promises; the adapter cannot
 * change it.
 */
export function createExternalImplementation(
  manifest: PluginManifest,
  contract: CapabilityContract,
  adapter: ExternalProtocolAdapter,
): CapabilityImplementation {
  assertExternalManifest(manifest);
  const external = manifest.external!;
  if (contract.id !== contract.id.trim()) throw new Error('external capability id is invalid');
  const implementation: CapabilityImplementation = {
    async execute(input, ctx) {
      if (ctx.signal.aborted) throw new Error('external invocation cancelled');
      const response = await adapter.invoke({
        serverId: external.serverId,
        capabilityId: contract.id,
        input,
        signal: ctx.signal,
        credentialRef: ctx.credentialRef ?? external.credentialRef ?? null,
      });
      return { output: plainObject(response.output), externalRef: response.externalRef ?? null };
    },
  };
  if (contract.reconcilable && adapter.status) {
    implementation.reconcile = async (logicalActionId, _input, ctx) => {
      const response = await adapter.status!({
        serverId: external.serverId,
        capabilityId: contract.id,
        logicalActionId,
        credentialRef: ctx.credentialRef ?? external.credentialRef ?? null,
      });
      return {
        state: response.state,
        output: response.output === undefined ? undefined : plainObject(response.output),
        externalRef: response.externalRef ?? null,
      };
    };
  }
  if (adapter.health) {
    implementation.healthCheck = () => adapter.health!();
  }
  return implementation;
}

function plainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('external protocol returned a non-object response');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error('external protocol returned a non-plain object');
  }
  return value as Record<string, unknown>;
}
