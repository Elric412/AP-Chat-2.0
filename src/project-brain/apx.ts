/**
 * Project Brain as APX capabilities.
 *
 * Project Brain is a **native APX plugin**. Its tools are ordinary capability
 * contracts: the resolver applies scope, profile, grants and health exactly like
 * any other provider, and every invocation runs inside the execution kernel.
 *
 * The plugin instance is created per user (the supervisor activation is scoped
 * to that user's workspace), and the implementations close over `ownerId`, so a
 * capability cannot read a project that belongs to somebody else even if a
 * model supplies a foreign project id.
 */

import type { ApxPluginApi, ApxPluginModule } from '../apx/supervisor';
import type { CapabilityContract } from '../apx/types';
import { APX_API_VERSION } from '../apx/types';
import type { ProjectBrainService } from './service';
import type { SemanticRetrievalService } from './semantic/service';
import type { LspManager } from '../lsp/manager';
import { projectContextFor } from './lsp-adapter';
import { formatDiagnosticsForModel, formatLocationsForModel } from '../lsp/formatting';

const OBJECT_OUTPUT = {
  type: 'object',
  properties: { result: {} },
  required: ['result'],
} as const;

const PROJECT_ID = { type: 'string', description: 'Project id from project_list.', minLength: 1 };

function contract(id: string, description: string, input: Record<string, unknown>, options: {
  required?: string[];
  sideEffect?: CapabilityContract['sideEffect'];
  requiredPermissions?: CapabilityContract['requiredPermissions'];
  timeoutMs?: number;
} = {}): CapabilityContract {
  return {
    id,
    version: '1.0.0',
    description,
    input: {
      type: 'object',
      properties: input,
      required: options.required ?? ['projectId'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    sideEffect: options.sideEffect ?? 'read_only',
    requiredPermissions: options.requiredPermissions ?? ['capability.invoke', 'fs.read', 'workspace.access'],
    profiles: ['agent', 'research', 'swarm', 'developer'],
    timeoutMs: options.timeoutMs ?? 20_000,
    maxConcurrency: 4,
    maxOutputChars: 40_000,
    idempotent: true,
    reconcilable: false,
  };
}

export const PROJECT_BRAIN_CAPABILITIES: readonly CapabilityContract[] = [
  contract('project.search', 'Deterministic structural search over the indexed project: declarations, paths and identifiers. Use this for a known name. Use project.semantic_search when the wording or the location is unknown.', {
    projectId: PROJECT_ID,
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 50 },
  }, { required: ['projectId', 'query'] }),
  contract('project.symbol_lookup', 'Look up a declaration by name and return its file and line range.', {
    projectId: PROJECT_ID,
    name: { type: 'string', minLength: 1 },
  }, { required: ['projectId', 'name'] }),
  contract('project.find_references', 'Find files that reference a symbol (heuristic, evidence attached).', {
    projectId: PROJECT_ID,
    symbol: { type: 'string', minLength: 1 },
  }, { required: ['projectId', 'symbol'] }),
  contract('project.related_tests', 'Find tests related to a file through imports.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
  }, { required: ['projectId', 'path'] }),
  contract('project.impact_analysis', 'Report dependents, references, tests and public interfaces affected by a change.', {
    projectId: PROJECT_ID,
    ref: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: ['file', 'symbol'] },
  }, { required: ['projectId', 'ref', 'kind'] }),
  contract('project.read_file', 'Read a bounded line range from an indexed file, with the revision it came from.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    start: { type: 'number', minimum: 1 },
    end: { type: 'number', minimum: 1 },
  }, { required: ['projectId', 'path'] }),
  contract('project.architecture', 'Return the deterministic module map, entry points and test coverage counters.', {
    projectId: PROJECT_ID,
  }),
  contract('project.context_package', 'Build a compact, cited context package for a coding query. It combines structural evidence with approved semantic evidence and verifies cited ranges.', {
    projectId: PROJECT_ID,
    query: { type: 'string', minLength: 1 },
    maxFiles: { type: 'number', minimum: 1, maximum: 20 },
  }, { required: ['projectId', 'query'] }),
  contract('project.semantic_search', 'Hybrid workspace retrieval for a request whose wording or location is unknown. It routes exact, semantic or mixed, fuses structural and semantic evidence, and verifies cited ranges. It never creates an index and never approves remote embedding.', {
    projectId: PROJECT_ID,
    query: { type: 'string', minLength: 1 },
    mode: { type: 'string', enum: ['auto', 'exact', 'semantic', 'mixed'] },
    limit: { type: 'number', minimum: 1, maximum: 20 },
  }, { required: ['projectId', 'query'] }),
  contract('project.semantic_status', 'Report whether semantic retrieval is available for this project and the state of its index and consent.', {
    projectId: PROJECT_ID,
  }),
  contract('project.workspace_search', 'Ranked workspace discovery through the first-party search engine: routes by intent, fuses path, lexical, symbol and relationship candidates, verifies evidence and reports freshness. Requires a local server workspace.', {
    projectId: PROJECT_ID,
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 100 },
    freshness: { type: 'string', enum: ['wait', 'background', 'off'] },
  }, { required: ['projectId', 'query'] }),
  contract('project.workspace_code_navigation', 'Structural code navigation through the first-party search engine: definitions, references, callers, callees, imports, exports, inheritance, related tests, dependencies, trace and impact analysis. Requires a local server workspace.', {
    projectId: PROJECT_ID,
    action: { type: 'string', enum: ['definition', 'references', 'implementation', 'callers', 'callees', 'imports', 'exports', 'inheritance', 'related_tests', 'dependencies', 'trace', 'impact', 'symbols'] },
    symbol: { type: 'string' },
    path: { type: 'string' },
    line: { type: 'number', minimum: 1 },
    limit: { type: 'number', minimum: 1, maximum: 200 },
    maxDepth: { type: 'number', minimum: 1, maximum: 5 },
  }, { required: ['projectId', 'action'] }),
  contract('project.status', 'Return project identity, index revision and freshness.', {
    projectId: PROJECT_ID,
  }),
  contract('project.lsp_status', 'Report language-server status for a local project without starting any server.', {
    projectId: PROJECT_ID,
  }),
  contract('project.lsp_diagnostics', 'Get language-server diagnostics for a file. Returns an explicit state; timed out or unavailable is not clean.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    waitMs: { type: 'number', minimum: 0, maximum: 30000 },
  }, { required: ['projectId', 'path'], timeoutMs: 35_000 }),
  contract('project.lsp_hover', 'Get hover text from the language server at a position.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
  }, { required: ['projectId', 'path', 'line', 'character'] }),
  contract('project.lsp_definition', 'Find definitions at a position through the language server.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
  }, { required: ['projectId', 'path', 'line', 'character'] }),
  contract('project.lsp_references', 'Find references at a position through the language server.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
    includeDeclaration: { type: 'boolean' },
  }, { required: ['projectId', 'path', 'line', 'character'] }),
  contract('project.lsp_implementation', 'Find implementations at a position through the language server.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
  }, { required: ['projectId', 'path', 'line', 'character'] }),
  contract('project.lsp_type_definition', 'Find type definitions at a position through the language server.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
  }, { required: ['projectId', 'path', 'line', 'character'] }),
  contract('project.lsp_document_symbols', 'List document symbols from the language server.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
  }, { required: ['projectId', 'path'] }),
  contract('project.lsp_workspace_symbols', 'Search workspace symbols through the language server.', {
    projectId: PROJECT_ID,
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 200 },
  }, { required: ['projectId', 'query'] }),
  contract('project.lsp_call_hierarchy', 'Get incoming or outgoing call hierarchy at a position.', {
    projectId: PROJECT_ID,
    path: { type: 'string', minLength: 1 },
    line: { type: 'number', minimum: 0 },
    character: { type: 'number', minimum: 0 },
    direction: { type: 'string', enum: ['incoming', 'outgoing'] },
  }, { required: ['projectId', 'path', 'line', 'character', 'direction'] }),
  contract(
    'project.refresh_index',
    'Re-index the project incrementally and return the new revision.',
    { projectId: PROJECT_ID },
    { required: ['projectId'], sideEffect: 'idempotent_write', requiredPermissions: ['capability.invoke', 'fs.read', 'workspace.access', 'storage.namespace'], timeoutMs: 120_000 },
  ),
];

export interface ProjectBrainModuleOptions {
  service: ProjectBrainService;
  ownerId: string;
  version?: string;
  lspManager?: LspManager;
  allowedRoots?: readonly string[];
  semantic?: SemanticRetrievalService;
}

/** Build the native APX module for one project owner. */
export function createProjectBrainModule(options: ProjectBrainModuleOptions): ApxPluginModule {
  const { service, ownerId, lspManager, allowedRoots = [], semantic } = options;
  const manifest = {
    id: 'project-brain',
    version: options.version ?? '1.0.0',
    publisher: 'host',
    apiVersion: APX_API_VERSION,
    runtime: 'native' as const,
    description: 'Revision-aware project intelligence: index, navigate, trace dependencies and assess change impact.',
    requires: { plugins: [], services: [], capabilities: [] },
    activation: { profiles: ['agent', 'research', 'swarm', 'developer'] as const },
    provides: { services: [], capabilities: [...PROJECT_BRAIN_CAPABILITIES], ui: [] },
    permissions: [
      { permission: 'capability.invoke' as const, reason: 'invoke project intelligence through the kernel', required: true },
      { permission: 'fs.read' as const, reason: 'read indexed workspace files', required: true },
      { permission: 'workspace.access' as const, reason: 'inspect the project workspace', required: true },
      { permission: 'storage.namespace' as const, reason: 'persist index revisions under the project namespace', required: true },
    ],
    config: {},
    integrity: { algorithm: 'sha256' as const, digest: '' },
    provenance: { source: 'builtin' as const, sourceRef: 'project-brain', createdBy: 'host' },
  };

  const apply = (api: ApxPluginApi): void => {
    const implementations: Record<string, (input: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
      'project.search': async (input) => {
        const projectId = String(input.projectId);
        return { result: service.search(projectId, ownerId, String(input.query), Number(input.limit) || 20) };
      },
      'project.symbol_lookup': async (input) => ({
        result: service.definitions(String(input.projectId), ownerId, String(input.name)),
      }),
      'project.find_references': async (input) => ({
        result: service.references(String(input.projectId), ownerId, String(input.symbol)),
      }),
      'project.related_tests': async (input) => ({
        result: service.importers(String(input.projectId), ownerId, String(input.path)),
      }),
      'project.impact_analysis': async (input) => ({
        result: service.impact(String(input.projectId), ownerId, {
          kind: input.kind === 'symbol' ? 'symbol' : 'file',
          ref: String(input.ref),
        }),
      }),
      'project.read_file': async (input) => ({
        result: await service.readFile(String(input.projectId), ownerId, String(input.path), {
          start: Number(input.start) || undefined,
          end: Number(input.end) || undefined,
        } as { start: number; end: number }),
      }),
      'project.architecture': async (input) => ({
        result: service.architecture(String(input.projectId), ownerId),
      }),
      'project.context_package': async (input) => ({
        result: await service.contextPackage(String(input.projectId), ownerId, String(input.query), {
          maxFiles: Number(input.maxFiles) || undefined,
        }),
      }),
      'project.semantic_search': async (input) => {
        if (!semantic) {
          return { result: { state: 'unavailable', reason: 'semantic retrieval is not configured on this host', evidence: [], notes: [] } };
        }
        const mode = input.mode === 'exact' || input.mode === 'semantic' || input.mode === 'mixed' ? input.mode : undefined;
        const result = await semantic.search(String(input.projectId), ownerId, String(input.query), {
          ...(mode ? { mode } : {}),
          limit: Number(input.limit) || undefined,
        });
        return {
          result: {
            state: 'ok',
            mode: result.mode,
            freshness: result.freshness,
            verification: result.verification,
            evidence: result.evidence.slice(0, 10).map((entry) => ({
              path: entry.path,
              line: entry.line,
              endLine: entry.endLine,
              name: entry.name,
              kind: entry.kind,
              routes: entry.routes,
              reason: entry.reason,
              excerpt: entry.excerpt === null ? null : entry.excerpt.slice(0, 1_500),
              freshness: entry.freshness,
            })),
            notes: result.notes.slice(0, 10),
            indexPhase: result.index.phase,
          },
        };
      },
      'project.workspace_search': async (input) => {
        const freshness = input.freshness === 'wait' || input.freshness === 'background' || input.freshness === 'off' ? input.freshness : undefined;
        const response = await service.intelligentSearch(String(input.projectId), ownerId, String(input.query), {
          limit: Number(input.limit) || undefined,
          ...(freshness ? { freshness } : {}),
        });
        if (!response) {
          return { result: { state: 'unavailable', reason: 'ranked workspace search requires a local server workspace and a configured retrieval engine', results: [], abstained: true } };
        }
        return { result: response };
      },
      'project.workspace_code_navigation': async (input) => {
        const action = String(input.action);
        const allowed = ['definition', 'references', 'implementation', 'callers', 'callees', 'imports', 'exports', 'inheritance', 'related_tests', 'dependencies', 'trace', 'impact', 'symbols'];
        if (!allowed.includes(action)) return { result: { state: 'invalid_input', reason: `unsupported action ${action}` } };
        const response = await service.workspaceCodeNavigation(String(input.projectId), ownerId, {
          action: action as Parameters<typeof service.workspaceCodeNavigation>[2]['action'],
          ...(input.symbol !== undefined ? { symbol: String(input.symbol) } : {}),
          ...(input.path !== undefined ? { path: String(input.path) } : {}),
          ...(input.line !== undefined ? { line: Number(input.line) } : {}),
          ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
          ...(input.maxDepth !== undefined ? { maxDepth: Number(input.maxDepth) } : {}),
        });
        if (!response) {
          return { result: { state: 'unavailable', reason: 'code navigation requires a local server workspace and a configured retrieval engine' } };
        }
        return { result: response };
      },
      'project.semantic_status': async (input) => {
        if (!semantic) return { result: { state: 'unavailable', reason: 'semantic retrieval is not configured on this host' } };
        const status = await semantic.status(String(input.projectId), ownerId);
        return {
          result: {
            state: status.runtime.availability,
            supported: status.supported,
            unsupportedReason: status.unsupportedReason,
            runtime: status.runtime,
            index: status.index,
            consistency: status.consistency,
          },
        };
      },
      'project.status': async (input) => {
        const status = service.status(String(input.projectId), ownerId);
        return { result: { project: status.project, index: status.index, freshness: status.freshness } };
      },
      'project.lsp_status': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', servers: [], reason: 'language servers are not configured on this host' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        if (ctx.sourceKind !== 'server') return { result: { state: 'unsupported', servers: [], reason: `language servers need a local workspace (source is ${ctx.sourceKind})` } };
        return { result: { state: 'ok', servers: lspManager.statusForProject(ctx), reason: null } };
      },
      'project.lsp_diagnostics': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', diagnostics: [], text: 'LSP diagnostics: unavailable (not configured).' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        const result = await lspManager.diagnostics(ctx, String(input.path), { waitMs: input.waitMs === undefined ? undefined : Number(input.waitMs) });
        return { result: { ...result, text: formatDiagnosticsForModel(result) } };
      },
      'project.lsp_hover': async (input) => {
        if (!lspManager) return { result: null };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        return { result: await lspManager.hover(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) }) };
      },
      'project.lsp_definition': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', locations: [], text: 'LSP definition: unavailable.' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        const result = await lspManager.definition(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) });
        return { result: { ...result, text: formatLocationsForModel('Definition', result.locations.map((l) => ({ path: l.path, range: l.range })), 8000, result.omittedCount) } };
      },
      'project.lsp_references': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', locations: [], text: 'LSP references: unavailable.' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        const result = await lspManager.references(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) }, input.includeDeclaration !== false);
        return { result: { ...result, text: formatLocationsForModel('References', result.locations.map((l) => ({ path: l.path, range: l.range })), 8000, result.omittedCount) } };
      },
      'project.lsp_implementation': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', locations: [], text: 'LSP implementation: unavailable.' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        const result = await lspManager.implementation(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) });
        return { result: { ...result, text: formatLocationsForModel('Implementation', result.locations.map((l) => ({ path: l.path, range: l.range })), 8000, result.omittedCount) } };
      },
      'project.lsp_type_definition': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', locations: [], text: 'LSP type definition: unavailable.' } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        const result = await lspManager.typeDefinition(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) });
        return { result: { ...result, text: formatLocationsForModel('Type definition', result.locations.map((l) => ({ path: l.path, range: l.range })), 8000, result.omittedCount) } };
      },
      'project.lsp_document_symbols': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', symbols: [] } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        return { result: await lspManager.documentSymbols(ctx, String(input.path)) };
      },
      'project.lsp_workspace_symbols': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', symbols: [] } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        return { result: await lspManager.workspaceSymbols(ctx, String(input.query), { limit: input.limit === undefined ? undefined : Number(input.limit) }) };
      },
      'project.lsp_call_hierarchy': async (input) => {
        if (!lspManager) return { result: { state: 'unavailable', items: [] } };
        const { ctx } = projectContextFor(service, String(input.projectId), ownerId, allowedRoots);
        return { result: await lspManager.callHierarchy(ctx, String(input.path), { line: Number(input.line), character: Number(input.character) }, input.direction === 'outgoing' ? 'outgoing' : 'incoming') };
      },
      'project.refresh_index': async (input) => {
        const result = await service.index(String(input.projectId), ownerId, {});
        return { result };
      },
    };

    for (const capability of PROJECT_BRAIN_CAPABILITIES) {
      const handler = implementations[capability.id];
      api.provideCapability(capability, {
        async execute(input) {
          const output = await handler(input);
          return { output };
        },
        healthCheck: () => ({ status: 'healthy' as const }),
      });
    }
  };

  return { manifest, apply };
}
