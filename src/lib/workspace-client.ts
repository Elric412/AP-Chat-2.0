import { apiClient } from './api-client';
import type { ExecutionPlan } from '../capability-fabric/types';
import type {
  WorkspaceCommandResult,
  WorkspaceEvent,
  WorkspaceFileEntry,
  WorkspaceFileWrite,
  WorkspaceGitResult,
  WorkspaceHealth,
  WorkspaceIsolationReport,
  WorkspaceLspRequest,
  WorkspaceLspResult,
  WorkspacePackageManager,
  WorkspacePreview,
  WorkspaceProcess,
  WorkspaceProcessLog,
  WorkspaceProjectProfile,
  WorkspaceReadResult,
  WorkspaceRecord,
  WorkspaceSearchResult,
  WorkspaceSnapshot,
} from '../workspace/types';

export interface WorkspaceToolRecordView {
  id: string;
  name: string;
  description: string;
  runtime: 'python' | 'node';
  implementationPath: string;
  version: number;
  enabled: boolean;
  capabilities: string[];
  inputSchema: Record<string, unknown>;
  output: { type: 'json' | 'text' };
  executionPolicy: { timeoutMs: number };
  tests: { name: string; input: Record<string, unknown> }[];
  provenance: { createdAt: number; updatedAt: number; createdBy: string };
}

export interface WorkspaceToolTestView {
  toolId: string;
  version: number;
  passed: boolean;
  results: { name: string; passed: boolean; exitCode: number | null; durationMs: number; detail: string }[];
}

export interface WorkspaceToolRunView {
  toolId: string;
  name: string;
  version: number;
  status: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: unknown;
  parseError: string | null;
  durationMs: number;
  isolation: string;
  errorKind?: string;
}

export interface CapabilityOverviewWorkflow {
  skillId: string;
  skillName: string;
  workflowId: string;
  title: string;
  intent: string;
  source: string;
  optional: boolean;
  maturity: string;
  declaredVerification: number;
}

export interface CapabilityOverview {
  generatedAt: string;
  stats: Record<string, number>;
  totals: {
    skills: number;
    validSkills: number;
    invalidSkills: number;
    workflows: number;
    scripts: number;
    brokenReferences: number;
    requirementsInferred: number;
    workflowsWithSmokeTest: number;
    workflowsWithVerification: number;
  };
  packages: number;
  usableSkills: number;
  tools: { total: number; byKind: Record<string, number> };
  environment: {
    platform: string;
    arch: string;
    osRelease?: string;
    runtimes: string[];
    packageManagers: string[];
    sandbox: { adapter: string; enforced: boolean; filesystemIsolation: boolean; networkIsolation: boolean; processContainment: boolean; detail: string };
    gpus: { vendor: string; model: string; memoryMb?: number }[];
    memoryTotalMb?: number;
    cpuCount?: number;
    networkEgressVerified: boolean;
  };
  workflows: CapabilityOverviewWorkflow[];
  findingsBySeverity: Record<string, number>;
  libraryErrors: number;
}

export interface CapabilityPlanPolicyInput {
  allowDependencyInstall?: boolean;
  allowNetwork?: boolean;
  allowSystemPackages?: boolean;
  authorizedCredentials?: string[];
}

export class WorkspaceApiError extends Error {
  constructor(message: string, readonly status: number, readonly kind?: string) {
    super(message);
    this.name = 'WorkspaceApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...apiClient.getAuthHeaders(), ...(init.headers as Record<string, string> | undefined) };
  const method = (init.method ?? 'GET').toUpperCase();
  if (init.body !== undefined && !headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`/api${path}`, { ...init, method, headers });
  const text = await res.text().catch(() => '');
  let parsed: unknown = null;
  if (text.trim()) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  if (!res.ok) {
    const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    const nestedError = record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>).message
      : undefined;
    const rawSnippet = text.trim().slice(0, 200);
    const isHostNotFound = res.status === 404 && parsed === null && (/not_found|page could not be found/i.test(rawSnippet) || !rawSnippet);
    if (isHostNotFound) {
      throw new WorkspaceApiError(
        'Workspace API endpoint is unavailable on this deployment (HTTP 404). Ensure /api routes are deployed and routed to the serverless handler.',
        res.status,
        'api_unavailable',
      );
    }
    const message = typeof record.error === 'string'
      ? record.error
      : typeof nestedError === 'string'
        ? nestedError
        : rawSnippet || `HTTP ${res.status}`;
    throw new WorkspaceApiError(message, res.status, typeof record.errorKind === 'string' ? record.errorKind : undefined);
  }
  if (parsed === null) throw new WorkspaceApiError('Server returned a non-JSON response.', res.status);
  return parsed as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value ?? {});
}

const id = encodeURIComponent;

export const workspaceApi = {
  list: () => request<{ workspaces: WorkspaceRecord[] }>('/workspaces'),
  create: (input: { name?: string; conversationId?: string; projectId?: string }) =>
    request<{ workspace: WorkspaceRecord }>('/workspaces', { method: 'POST', body: jsonBody(input) }),
  get: (workspaceId: string) =>
    request<{ workspace: WorkspaceRecord; health: WorkspaceHealth; isolation: WorkspaceIsolationReport; previews: WorkspacePreview[] }>(`/workspaces/${id(workspaceId)}`),
  update: (workspaceId: string, input: Record<string, unknown>) =>
    request<{ workspace: WorkspaceRecord }>(`/workspaces/${id(workspaceId)}`, { method: 'PATCH', body: jsonBody(input) }),
  deleteWorkspace: (workspaceId: string) =>
    request<{ deleted: boolean }>(`/workspaces/${id(workspaceId)}`, { method: 'DELETE' }),
  attach: (workspaceId: string, conversationId: string) =>
    request<{ workspace: WorkspaceRecord }>(`/workspaces/${id(workspaceId)}/attach`, { method: 'POST', body: jsonBody({ conversationId }) }),
  suspend: (workspaceId: string) =>
    request<{ workspace: WorkspaceRecord }>(`/workspaces/${id(workspaceId)}/suspend`, { method: 'POST', body: jsonBody({}) }),
  resume: (workspaceId: string) =>
    request<{ workspace: WorkspaceRecord }>(`/workspaces/${id(workspaceId)}/resume`, { method: 'POST', body: jsonBody({}) }),

  listFiles: (workspaceId: string, path = '') =>
    request<{ path: string; entries: WorkspaceFileEntry[] }>(`/workspaces/${id(workspaceId)}/files?path=${id(path)}`),
  stat: (workspaceId: string, path: string) =>
    request<{ stat: { path: string; kind: string; size: number; mtimeMs: number; binary: boolean } }>(`/workspaces/${id(workspaceId)}/stat?path=${id(path)}`),
  readFile: (workspaceId: string, path: string, offset?: number, limit?: number) => {
    const query = new URLSearchParams({ path });
    if (offset !== undefined) query.set('offset', String(offset));
    if (limit !== undefined) query.set('limit', String(limit));
    return request<{ file: WorkspaceReadResult }>(`/workspaces/${id(workspaceId)}/file?${query.toString()}`);
  },
  writeFile: (workspaceId: string, path: string, content: string, expectedRevision?: string) =>
    request<{ file: WorkspaceFileWrite }>(`/workspaces/${id(workspaceId)}/file`, {
      method: 'PUT',
      body: jsonBody({ path, content, ...(expectedRevision ? { expectedRevision } : {}) }),
    }),
  mkdir: (workspaceId: string, path: string) =>
    request<{ ok: boolean }>(`/workspaces/${id(workspaceId)}/mkdir`, { method: 'POST', body: jsonBody({ path, recursive: true }) }),
  rename: (workspaceId: string, from: string, to: string) =>
    request<{ ok: boolean }>(`/workspaces/${id(workspaceId)}/rename`, { method: 'POST', body: jsonBody({ from, to }) }),
  deleteFile: (workspaceId: string, path: string, recursive = false) =>
    request<{ ok: boolean }>(`/workspaces/${id(workspaceId)}/file?path=${id(path)}&recursive=${recursive ? '1' : '0'}`, { method: 'DELETE' }),
  search: (workspaceId: string, query: string, caseSensitive = false) =>
    request<{ search: WorkspaceSearchResult }>(`/workspaces/${id(workspaceId)}/search?q=${id(query)}&caseSensitive=${caseSensitive ? '1' : '0'}`),
  readRawBytes: async (workspaceId: string, path: string): Promise<Blob> => {
    const res = await fetch(`/api/workspaces/${id(workspaceId)}/file/raw?path=${id(path)}`, { headers: apiClient.getAuthHeaders() });
    if (!res.ok) throw new WorkspaceApiError(`Could not read ${path} (HTTP ${res.status}).`, res.status);
    return res.blob();
  },

  exec: (workspaceId: string, command: string, cwd?: string, timeoutMs?: number) =>
    request<{ result: WorkspaceCommandResult }>(`/workspaces/${id(workspaceId)}/exec`, {
      method: 'POST',
      body: jsonBody({ command, ...(cwd ? { cwd } : {}), ...(timeoutMs ? { timeoutMs } : {}) }),
    }),
  listProcesses: (workspaceId: string) =>
    request<{ processes: WorkspaceProcess[]; previews: WorkspacePreview[] }>(`/workspaces/${id(workspaceId)}/processes`),
  startProcess: (workspaceId: string, input: { command?: string; cwd?: string; timeoutMs?: number }) =>
    request<{ process: WorkspaceProcess }>(`/workspaces/${id(workspaceId)}/processes`, { method: 'POST', body: jsonBody(input) }),
  startTerminal: (workspaceId: string, cols = 110, rows = 30) =>
    request<{ process: WorkspaceProcess }>(`/workspaces/${id(workspaceId)}/terminals`, { method: 'POST', body: jsonBody({ cols, rows }) }),
  readLog: (workspaceId: string, processId: string, offset = 0, limit = 16000) =>
    request<{ log: WorkspaceProcessLog }>(`/workspaces/${id(workspaceId)}/processes/${id(processId)}/log?offset=${offset}&limit=${limit}&stream=combined`),
  /** SSE URL for a process's live output. EventSource cannot set headers, so the session rides in the query. */
  processLogStreamUrl: (workspaceId: string, processId: string, offset = 0) =>
    `/api/workspaces/${id(workspaceId)}/processes/${id(processId)}/log/stream?offset=${Math.max(0, Math.trunc(offset))}&stream=combined&sessionId=${id(apiClient.getSessionId())}`,
  sendInput: (workspaceId: string, processId: string, data: string) =>
    request<{ process: WorkspaceProcess }>(`/workspaces/${id(workspaceId)}/processes/${id(processId)}/input`, { method: 'POST', body: jsonBody({ data }) }),
  resizeProcess: (workspaceId: string, processId: string, cols: number, rows: number) =>
    request<{ process: WorkspaceProcess }>(`/workspaces/${id(workspaceId)}/processes/${id(processId)}/resize`, { method: 'POST', body: jsonBody({ cols, rows }) }),
  stopProcess: (workspaceId: string, processId: string) =>
    request<{ process: WorkspaceProcess }>(`/workspaces/${id(workspaceId)}/processes/${id(processId)}/stop`, { method: 'POST', body: jsonBody({}) }),

  project: (workspaceId: string) =>
    request<{ project: WorkspaceProjectProfile }>(`/workspaces/${id(workspaceId)}/project`),
  install: (workspaceId: string, input: { manager?: WorkspacePackageManager; packages?: string[] } = {}) =>
    request<{ result: WorkspaceCommandResult }>(`/workspaces/${id(workspaceId)}/install`, { method: 'POST', body: jsonBody(input) }),
  runTask: (workspaceId: string, task: 'build' | 'test' | 'lint' | 'format') =>
    request<{ result: WorkspaceCommandResult }>(`/workspaces/${id(workspaceId)}/tasks/${task}`, { method: 'POST', body: jsonBody({}) }),
  lsp: (workspaceId: string, body: WorkspaceLspRequest) =>
    request<{ lsp: WorkspaceLspResult }>(`/workspaces/${id(workspaceId)}/lsp`, { method: 'POST', body: jsonBody(body) }),
  git: (workspaceId: string, action: 'status' | 'diff' | 'branch' | 'log', path?: string) =>
    request<{ git: WorkspaceGitResult }>(`/workspaces/${id(workspaceId)}/git?action=${action}${path ? `&path=${id(path)}` : ''}`),
  commit: (workspaceId: string, message: string) =>
    request<{ git: WorkspaceGitResult }>(`/workspaces/${id(workspaceId)}/git/commit`, { method: 'POST', body: jsonBody({ message }) }),
  exposePreview: (workspaceId: string, port: number, exposed: boolean) =>
    request<{ preview: WorkspacePreview }>(`/workspaces/${id(workspaceId)}/previews/${port}/expose`, { method: 'POST', body: jsonBody({ exposed }) }),

  listEvents: (workspaceId: string, limit = 120) =>
    request<{ events: WorkspaceEvent[] }>(`/workspaces/${id(workspaceId)}/events?limit=${limit}`),
  listSnapshots: (workspaceId: string) =>
    request<{ snapshots: WorkspaceSnapshot[] }>(`/workspaces/${id(workspaceId)}/snapshots`),
  snapshot: (workspaceId: string, label?: string) =>
    request<{ snapshot: WorkspaceSnapshot }>(`/workspaces/${id(workspaceId)}/snapshot`, { method: 'POST', body: jsonBody({ ...(label ? { label } : {}) }) }),
  restore: (workspaceId: string, snapshotId: string) =>
    request<{ restored: string }>(`/workspaces/${id(workspaceId)}/restore`, { method: 'POST', body: jsonBody({ snapshotId }) }),
  fork: (workspaceId: string, name?: string) =>
    request<{ workspace: WorkspaceRecord }>(`/workspaces/${id(workspaceId)}/fork`, { method: 'POST', body: jsonBody({ ...(name ? { name } : {}) }) }),

  listTools: (workspaceId: string) =>
    request<{ tools: WorkspaceToolRecordView[] }>(`/workspaces/${id(workspaceId)}/tools`),
  createTool: (workspaceId: string, input: Record<string, unknown>) =>
    request<{ tool: WorkspaceToolRecordView }>(`/workspaces/${id(workspaceId)}/tools`, { method: 'POST', body: jsonBody(input) }),
  testTool: (workspaceId: string, toolId: string) =>
    request<{ report: WorkspaceToolTestView }>(`/workspaces/${id(workspaceId)}/tools/${id(toolId)}/test`, { method: 'POST', body: jsonBody({}) }),
  runTool: (workspaceId: string, toolId: string, input: Record<string, unknown>) =>
    request<{ result: WorkspaceToolRunView }>(`/workspaces/${id(workspaceId)}/tools/${id(toolId)}/run`, { method: 'POST', body: jsonBody({ input }) }),
  setToolEnabled: (workspaceId: string, toolId: string, enabled: boolean) =>
    request<{ tool: WorkspaceToolRecordView }>(`/workspaces/${id(workspaceId)}/tools/${id(toolId)}/enable`, { method: 'POST', body: jsonBody({ enabled }) }),
  rollbackTool: (workspaceId: string, toolId: string, version: number) =>
    request<{ tool: WorkspaceToolRecordView }>(`/workspaces/${id(workspaceId)}/tools/${id(toolId)}/rollback`, { method: 'POST', body: jsonBody({ version }) }),
  deleteTool: (workspaceId: string, toolId: string) =>
    request<{ removed: boolean }>(`/workspaces/${id(workspaceId)}/tools/${id(toolId)}`, { method: 'DELETE' }),

  capabilityOverview: (refresh = false) =>
    request<CapabilityOverview>(`/capability-fabric/overview${refresh ? '?refresh=1' : ''}`),
  capabilityPlan: (input: {
    task: string;
    skill?: string;
    workflow?: string;
    policy?: CapabilityPlanPolicyInput;
  }) =>
    request<{ plan: ExecutionPlan }>('/capability-fabric/plan', { method: 'POST', body: jsonBody(input) }),
};
