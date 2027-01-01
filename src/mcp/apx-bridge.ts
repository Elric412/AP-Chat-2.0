/**
 * MCP → APX bridge.
 *
 * A connected MCP server becomes an **external APX plugin**: one manifest whose
 * capabilities are the server's approved tools, and one transport adapter that
 * routes an invocation back through the live MCP client.
 *
 * This is the only path by which a remote tool becomes executable. The bridge
 * never registers a kernel tool itself — it hands a module to the APX
 * supervisor, which validates the manifest, seals the artifact, creates a
 * provider runtime and publishes a new immutable generation. Grants, scope and
 * approval are therefore exactly the same as for a first-party provider.
 *
 * Resources and prompts are deliberately *not* capabilities: they have no side
 * effect and no execution contract, so they are served as bounded data through
 * the hub API instead of being turned into tools.
 */

import { digestOf } from '../apx/digest';
import type { ExternalProtocolAdapter } from '../apx/external';
import type { ApxPluginModule } from '../apx/supervisor';
import type { CapabilityContract, JsonSchema, PermissionId, PluginManifest } from '../apx/types';
import { APX_API_VERSION } from '../apx/types';
import { boundText, sideEffectFromTool } from './normalize';
import { classifyMcpFailure, normalizeMcpToolResult } from './result-contract';
import { ToolError } from '../execution/tools';
import type { McpClient } from './client';
import type { McpServerConfig, McpToolDescriptor } from './types';

export interface McpPluginIdentity {
  pluginId: string;
  /** Semver derived from the approved snapshot, so a change is a new version. */
  version: string;
  capabilityIdFor: (tool: McpToolDescriptor) => string;
}

export function mcpPluginId(serverId: string): string {
  return `mcp.${serverId}`;
}

/**
 * Derive a stable, monotonically meaningful version from the tool surface.
 *
 * The same approved snapshot always yields the same version, and a changed
 * snapshot yields a different one — which is what makes an APX artifact
 * upgrade rather than an in-place mutation.
 */
export function mcpPluginVersion(tools: readonly McpToolDescriptor[]): string {
  const digest = digestOf(
    tools
      .map((tool) => ({ name: tool.remoteName, fingerprint: tool.fingerprint }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  const build = Number.parseInt(digest.slice(0, 8), 16) % 100_000;
  return `1.0.${build}`;
}

export function mcpCapabilityId(serverId: string, remoteName: string): string {
  const safe = remoteName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return `mcp.${serverId}.${safe || 'tool'}`.slice(0, 120);
}

/**
 * A local output contract. MCP output schemas are advisory and may describe a
 * non-object; APX requires an object, so the envelope is declared here and the
 * remote schema is preserved as documentation, never as a promise.
 */
const OUTPUT_CONTRACT: JsonSchema = {
  type: 'object',
  properties: {
    content: { type: 'array' },
    structuredContent: { type: ['object', 'null'] },
    untrusted: { type: 'boolean' },
    serverId: { type: 'string' },
    toolName: { type: 'string' },
  },
  required: ['content', 'untrusted'],
  additionalProperties: false,
};

export function contractForTool(serverId: string, serverName: string, tool: McpToolDescriptor): CapabilityContract {
  const description = boundText(
    `[MCP ${serverName}] ${tool.description || tool.title || tool.remoteName}`,
    2_000,
  ).text;
  const requiredPermissions: PermissionId[] = ['capability.invoke', 'network.access', 'external.integration'];
  const sideEffect = sideEffectFromTool(tool);
  const contract: CapabilityContract = {
    id: mcpCapabilityId(serverId, tool.remoteName),
    version: '1.0.0',
    description,
    // The remote input schema is passed through unchanged. If it is too
    // permissive that is the server's declaration; we never *relax* a
    // constraint, and the gateway validates against it before dispatch.
    input: tool.inputSchema,
    output: OUTPUT_CONTRACT,
    sideEffect,
    requiredPermissions,
    profiles: ['agent', 'research', 'swarm', 'developer'],
    timeoutMs: 60_000,
    maxConcurrency: 1,
    maxOutputChars: 40_000,
    idempotent: tool.annotations.idempotentHint === true || sideEffect === 'read_only',
    reconcilable: false,
    requiresApproval: sideEffect === 'destructive' || sideEffect === 'non_idempotent_write',
  };
  return contract;
}

export interface McpPluginBuild {
  module: ApxPluginModule;
  manifest: PluginManifest;
  capabilityCount: number;
  skipped: Array<{ tool: string; reason: string }>;
}

/**
 * Build the APX module for one server. The adapter resolves the client lazily
 * through `resolveClient`, so reconnecting the MCP session does not require a
 * new registry generation.
 */
export function buildMcpPluginModule(options: {
  config: McpServerConfig;
  snapshotServerName: string | null;
  tools: readonly McpToolDescriptor[];
  resolveClient: (serverId: string) => McpClient | null;
}): McpPluginBuild {
  const pluginId = mcpPluginId(options.config.id);
  const displayName = options.snapshotServerName ?? options.config.name;
  const contracts: CapabilityContract[] = [];
  const skipped: Array<{ tool: string; reason: string }> = [];
  const seen = new Set<string>();
  for (const tool of options.tools) {
    const contract = contractForTool(options.config.id, displayName, tool);
    if (seen.has(contract.id)) {
      skipped.push({ tool: tool.remoteName, reason: `capability id ${contract.id} collides with another tool` });
      continue;
    }
    seen.add(contract.id);
    contracts.push(contract);
  }
  if (contracts.length === 0) {
    throw new Error(`server ${options.config.id} exposes no tools that can be wrapped as capabilities`);
  }
  const remoteByName = new Map(contracts.map((contract, index) => [contract.id, options.tools[index]]));
  const permissions: PluginManifest['permissions'] = [
    { permission: 'capability.invoke', reason: 'invoke MCP tools through the execution kernel', required: true },
    { permission: 'network.access', reason: 'call the remote MCP endpoint', required: true },
    { permission: 'external.integration', reason: 'invoke an external MCP server', required: true },
  ];
  if (options.config.transport === 'stdio') {
    permissions.push({ permission: 'process.exec', reason: 'run the configured local MCP server process', required: true });
    for (const contract of contracts) {
      if (!contract.requiredPermissions.includes('process.exec')) contract.requiredPermissions.push('process.exec');
    }
  }

  const adapter: ExternalProtocolAdapter = {
    async invoke({ capabilityId, input: args, signal }) {
      const client = options.resolveClient(options.config.id);
      if (!client) throw new Error(`MCP server ${options.config.id} is not connected`);
      const tool = remoteByName.get(capabilityId);
      if (!tool) throw new Error(`MCP capability ${capabilityId} is not part of this generation`);
      // Annotations are the only authority on whether a repeat is safe.
      const idempotent = (tool.annotations as { idempotentHint?: boolean }).idempotentHint === true;
      let result;
      try {
        result = await client.callTool(tool.remoteName, args, { signal });
      } catch (error) {
        // The request left the host, so a protocol failure may still have run
        // the tool. The outcome says which; the failure class carries it to the
        // kernel instead of every failure looking like a permanent one.
        const outcome = classifyMcpFailure(error, { idempotent, dispatched: true });
        throw new ToolError(outcome.text, outcome.uncertain ? 'timeout' : outcome.retrySafe ? 'transient' : 'permanent');
      }
      const outcome = normalizeMcpToolResult(result, { idempotent });
      if (outcome.kind === 'tool_error') {
        throw new ToolError(`MCP tool ${tool.remoteName} reported an error: ${outcome.text}`, 'permanent');
      }
      return {
        output: {
          content: result.content,
          structuredContent: result.structuredContent,
          text: outcome.text,
          outcome: outcome.kind,
          retrySafe: outcome.retrySafe,
          uncertain: outcome.uncertain,
          untrusted: true,
          serverId: options.config.id,
          toolName: tool.remoteName,
        },
        externalRef: `${options.config.id}/${tool.remoteName}`,
      };
    },
    health() {
      const client = options.resolveClient(options.config.id);
      return client ? { status: 'healthy' as const } : { status: 'unavailable' as const, detail: 'MCP server is not connected' };
    },
  };

  const manifest: PluginManifest = {
    id: pluginId,
    version: mcpPluginVersion(options.tools),
    publisher: options.config.publisher || 'mcp',
    apiVersion: APX_API_VERSION,
    runtime: 'external',
    description: `MCP capabilities from ${displayName}`,
    requires: { plugins: [], services: [], capabilities: [] },
    activation: { profiles: ['agent', 'research', 'swarm', 'developer'] },
    provides: { services: [], capabilities: contracts, ui: [] },
    permissions,
    config: {},
    external: {
      protocol: 'mcp',
      serverId: options.config.id,
      credentialRef: options.config.http?.credentialRef ?? undefined,
    },
    integrity: { algorithm: 'sha256', digest: '' },
    provenance: { source: 'remote', sourceRef: `mcp:${options.config.id}`, createdBy: 'mcp-hub' },
  };

  return {
    module: { manifest, adapter },
    manifest,
    capabilityCount: contracts.length,
    skipped,
  };
}

/** Names of the resources/prompts a server exposes, for the hub browser. */
export function capabilitySummary(tools: readonly McpToolDescriptor[]): { readOnly: number; writes: number; destructive: number } {
  let readOnly = 0;
  let writes = 0;
  let destructive = 0;
  for (const tool of tools) {
    const sideEffect = sideEffectFromTool(tool);
    if (sideEffect === 'read_only') readOnly += 1;
    else if (sideEffect === 'destructive') destructive += 1;
    else writes += 1;
  }
  return { readOnly, writes, destructive };
}
