import type { CreateRunRequest, DurableArtifact, DurableRun, RunEvent } from '../server/types';
import type { Conversation } from '../types/conversations';
import type { MessageNode } from '../types/messages';
import type { ProviderId } from '../types/models';
import type { ResearchInspection, ResearchProject, ResearchRunState } from '../research/types';
import type { IntelligenceStateSummary } from '../intelligence/state';
import type { DiagnosticDigest } from '../intelligence/rsi/analyzer';
import type { RsiRunReport } from '../intelligence/rsi/engine';
import type { ImprovementArtifact, ActivationRecord } from '../intelligence/rsi/artifacts';
import type { ImprovementEffectRecord } from '../intelligence/rsi/ledger';
import type { ExperimentQueueItem, TriggerStateRecord, MaintenanceResult } from '../intelligence/rsi/triggers';
import type { RsiAutonomyMode } from '../intelligence/settings';
import type { HarnessEntry } from '../intelligence/harness/types';
import type {
  ExperimentRecord,
  HarnessPolicy,
  ImprovementCandidate,
  Lesson,
  PolicyVersionRecord,
  Procedure,
  RunExperience,
  SemanticFact,
  Weakness,
} from '../intelligence/types';
import { isServerApiAvailable } from '../adapters/provider-fetch';

let browserExecutionRuntimePromise: Promise<typeof import('../execution/browser-runtime')['browserExecutionRuntime']> | null = null;
function loadBrowserExecutionRuntime() {
  if (!browserExecutionRuntimePromise) {
    browserExecutionRuntimePromise = import('../execution/browser-runtime').then(
      (module) => module.browserExecutionRuntime,
    );
  }
  return browserExecutionRuntimePromise;
}
import type {
  CreateExecutionRunInput,
  ExecutionRunSummary,
  ExecutionSimulation,
  ExecutionSnapshot,
  ExecutionTrace,
} from '../types/execution-studio';
import type {
  ChangeSetView,
  ContextRequestManifestView,
  DiagnosisPatternsView,
  ManifestDifferenceView,
  PromotionOutcomeView,
  RollbackOutcomeView,
  StoredContextRequestView,
  StoredOperationalDiagnosis,
} from '../types/operational-intelligence';
import { recordError, type ErrorSeverity } from './error-log';

export class ApiEndpointUnavailableError extends Error {
  public readonly isEndpointUnavailable = true;
  constructor(message = 'Execution API endpoint is not available on this host.') {
    super(message);
    this.name = 'ApiEndpointUnavailableError';
  }
}

export function isEndpointUnavailableError(error: unknown): boolean {
  if (error instanceof ApiEndpointUnavailableError) return true;
  if (error instanceof TypeError) return true;
  if (error && typeof error === 'object' && (error as { isEndpointUnavailable?: unknown }).isEndpointUnavailable === true) {
    return true;
  }
  return false;
}

const PROXY_FALLBACK_HTML_STATUSES = new Set([200, 403, 404, 405, 501, 502, 503, 504]);

export interface RunSubscriptionOptions {
  since?: number;
  onEvent: (event: RunEvent) => void;
  onError?: (err: unknown) => void;
  onComplete?: () => void;
}

/** The server accepts only ids matching `sess_[A-Za-z0-9-]{16,122}`. */
const SESSION_ID_PATTERN = /^sess_[A-Za-z0-9-]{16,122}$/;

/**
 * Mint a session id the server will accept.
 *
 * `Math.random().toString(36).slice(2)` produced about eleven characters, which
 * the server rejects; the turn then fell back to an anonymous per-IP tenant and
 * the user's conversations and stored keys appeared to vanish.
 */
function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `sess_${crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return `sess_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export class ApiClient {
  public getSessionId(): string {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('byok_session_id');
      if (stored && SESSION_ID_PATTERN.test(stored)) return stored;
      // Regenerate an absent or unusable id (including one minted by the old
      // fallback), so a stale value cannot pin the client to an invalid tenant.
      const sessionId = createSessionId();
      localStorage.setItem('byok_session_id', sessionId);
      return sessionId;
    }
    return 'default-user';
  }

  public getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (typeof window !== 'undefined') {
      const sessionId = this.getSessionId();
      headers['x-session-id'] = sessionId;
      const customUser = localStorage.getItem('byok_user_id');
      if (customUser) {
        headers['x-user-id'] = customUser;
      }
    }
    return headers;
  }

  /**
   * One funnel for HTTP failures: record it once with its endpoint and status,
   * then throw exactly as before. Missing endpoints are warnings — static
   * hosting is expected to 404 the server API and fall back to the browser.
   */
  private recordApiFailure(
    message: string,
    res: Response,
    fallbackContext: string,
    severity: ErrorSeverity = 'error',
  ): void {
    recordError({
      source: 'api',
      severity,
      message,
      context: { status: res.status, endpoint: fallbackContext },
    });
  }

  private async parseJsonResponse<T>(
    res: Response,
    fallbackContext: string,
    options?: { quietUnavailable?: boolean },
  ): Promise<T> {
    const quiet = options?.quietUnavailable === true;
    const rawText = await res.text().catch(() => '');
    const trimmed = rawText.trim();
    if (trimmed.startsWith('<!doctype') || trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html')) {
      if (res.status === 404 || res.status === 200) {
        const message = `API endpoint unavailable for ${fallbackContext} (HTTP ${res.status}).`;
        if (!quiet) this.recordApiFailure(message, res, fallbackContext, 'warning');
        throw new ApiEndpointUnavailableError(message);
      }
      const message = `Server returned HTML error page (${res.status}) instead of JSON for ${fallbackContext}.`;
      if (PROXY_FALLBACK_HTML_STATUSES.has(res.status)) {
        if (!quiet) this.recordApiFailure(message, res, fallbackContext, 'warning');
        throw new ApiEndpointUnavailableError(message);
      }
      this.recordApiFailure(message, res, fallbackContext);
      throw new Error(message);
    }

    if (!res.ok) {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      if (parsed) {
        const errField = parsed.error as { message?: string; code?: string } | string | undefined;
        if (res.status === 404 && errField === 'API endpoint not found') {
          const message = `API endpoint not found for ${fallbackContext}.`;
          if (!quiet) this.recordApiFailure(message, res, fallbackContext, 'warning');
          throw new ApiEndpointUnavailableError(message);
        }
        if (
          res.status === 501
          && typeof errField === 'object'
          && errField !== null
          && errField.code === 'DURABLE_RUNS_UNAVAILABLE'
        ) {
          const message = errField.message || `Durable runs unavailable for ${fallbackContext}.`;
          if (!quiet) this.recordApiFailure(message, res, fallbackContext, 'warning');
          throw new ApiEndpointUnavailableError(message);
        }
        const message =
          (typeof errField === 'object' && errField !== null ? errField.message : undefined) ||
          (typeof errField === 'string' ? errField : undefined) ||
          (typeof parsed.message === 'string' ? parsed.message : undefined) ||
          `HTTP ${res.status}`;
        if (!(quiet && res.status === 404)) {
          this.recordApiFailure(message, res, fallbackContext);
        }
        throw new Error(message);
      }

      if (res.status === 404 || trimmed.includes('NOT_FOUND')) {
        const message = `API endpoint unavailable for ${fallbackContext} (HTTP ${res.status}).`;
        if (!quiet) this.recordApiFailure(message, res, fallbackContext, 'warning');
        throw new ApiEndpointUnavailableError(message);
      }
      const message = rawText.slice(0, 120) || `HTTP ${res.status} error`;
      this.recordApiFailure(message, res, fallbackContext);
      throw new Error(message);
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      const message = `Failed to parse JSON response (${res.status}) for ${fallbackContext}.`;
      this.recordApiFailure(message, res, fallbackContext);
      throw new Error(message);
    }
  }

  public async createRun(req: CreateRunRequest): Promise<{ runId: string; status: string; createdAt: number }> {
    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify(req),
    });
    return this.parseJsonResponse<{ runId: string; status: string; createdAt: number }>(res, 'createRun');
  }

  public async getRun(runId: string): Promise<DurableRun> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`, {
      headers: this.getAuthHeaders(),
    });
    const data = await this.parseJsonResponse<{ run: DurableRun }>(res, `getRun(${runId})`);
    return data.run;
  }

  public async listRuns(filters?: {
    conversationId?: string;
    status?: string;
    limit?: number;
  }): Promise<DurableRun[]> {
    const params = new URLSearchParams();
    if (filters?.conversationId) params.set('conversationId', filters.conversationId);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.limit) params.set('limit', String(filters.limit));

    const res = await fetch(`/api/runs?${params.toString()}`, {
      headers: this.getAuthHeaders(),
    });
    const data = await this.parseJsonResponse<{ runs?: DurableRun[] }>(res, 'listRuns');
    return data.runs || [];
  }

  public async cancelRun(runId: string): Promise<boolean> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      headers: this.getAuthHeaders(),
    });
    return res.ok;
  }

  public async pauseRun(runId: string): Promise<boolean> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/pause`, {
      method: 'POST',
      headers: this.getAuthHeaders(),
    });
    return res.ok;
  }

  public async resumeRun(runId: string): Promise<boolean> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST',
      headers: this.getAuthHeaders(),
    });
    return res.ok;
  }

  public async resolveApproval(runId: string, toolCallId: string, approved: boolean): Promise<boolean> {
    const res = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(toolCallId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify({ approved }),
      },
    );
    return res.ok;
  }

  public async steerRun(
    runId: string,
    body: { id?: string; kind: 'steer' | 'follow-up'; text: string },
  ): Promise<{ ok: boolean; item?: unknown }> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/steer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return { ok: false };
    const data = await res.json().catch(() => ({}));
    return { ok: true, item: data.item };
  }

  public async cancelRunSteering(runId: string, itemId: string): Promise<boolean> {
    const res = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/steer/${encodeURIComponent(itemId)}/cancel`,
      {
        method: 'POST',
        headers: this.getAuthHeaders(),
      },
    );
    return res.ok;
  }

  public async getEvents(runId: string, since = 0): Promise<RunEvent[]> {
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/events?since=${since}`, {
      headers: this.getAuthHeaders(),
    });
    const data = await this.parseJsonResponse<{ events?: RunEvent[] }>(res, `getEvents(${runId})`);
    return data.events || [];
  }

  public subscribeRun(runId: string, opts: RunSubscriptionOptions): () => void {
    let active = true;
    let lastSeenSequence = opts.since || 0;
    let eventSource: EventSource | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;
    const MAX_RETRIES = 5;

    const connect = () => {
      if (!active) return;

      const sessionId = encodeURIComponent(this.getSessionId());
      const url = `/api/runs/${encodeURIComponent(runId)}/stream?since=${lastSeenSequence}&sessionId=${sessionId}`;
      eventSource = new EventSource(url);

      eventSource.onopen = () => {
        retryCount = 0; // Reset retry counter on successful connection
      };

      eventSource.onmessage = (event) => {
        if (!active) return;
        if (event.data === '[DONE]') {
          active = false;
          eventSource?.close();
          opts.onComplete?.();
          return;
        }

        // The server sends `id: <sequence>` on every frame. Advancing the
        // cursor from it keeps a resume correct even when a body fails to
        // parse, instead of re-requesting that frame forever.
        const frameSequence = Number(event.lastEventId);
        if (Number.isInteger(frameSequence) && frameSequence > lastSeenSequence) {
          lastSeenSequence = frameSequence;
        }

        try {
          const runEvent: RunEvent = JSON.parse(event.data);
          if (runEvent.sequence > lastSeenSequence) {
            lastSeenSequence = runEvent.sequence;
          }
          opts.onEvent(runEvent);

          if (
            runEvent.type === 'run_completed' ||
            runEvent.type === 'run_failed' ||
            runEvent.type === 'run_cancelled' ||
            runEvent.type === 'run_paused'
          ) {
            active = false;
            eventSource?.close();
            opts.onComplete?.();
          }
        } catch (err) {
          console.warn('[ApiClient] Failed to parse event stream chunk:', err);
        }
      };

      eventSource.onerror = (err) => {
        if (!active) return;
        eventSource?.close();

        retryCount++;
        if (retryCount <= MAX_RETRIES) {
          const delay = Math.min(1000 * Math.pow(1.5, retryCount), 8000);
          reconnectTimeout = setTimeout(() => {
            if (active) connect();
          }, delay);
        } else {
          // Out of retries: this is a failure, not a finished run. Reporting it
          // as completion persisted a truncated answer as if it were complete.
          active = false;
          opts.onError?.(err);
        }
      };
    };

    connect();

    return () => {
      active = false;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      if (eventSource) eventSource.close();
    };
  }

  public async saveCredential(providerId: ProviderId, apiKey: string): Promise<void> {
    await fetch('/api/credentials', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify({ providerId, apiKey }),
    }).catch(() => {/* ignore */});
  }

  public async deleteCredential(providerId: ProviderId): Promise<void> {
    await fetch(`/api/credentials/${encodeURIComponent(providerId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders(),
    }).catch(() => {/* ignore */});
  }

  public async getConversations(): Promise<Conversation[]> {
    const res = await fetch('/api/conversations', {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return data.conversations || [];
  }

  public async saveConversation(conv: Conversation): Promise<void> {
    await fetch('/api/conversations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify(conv),
    }).catch(() => {/* ignore */});
  }

  public async getMessages(conversationId: string): Promise<MessageNode[]> {
    const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return data.messages || [];
  }

  public async saveMessages(messages: MessageNode[]): Promise<void> {
    const conversationId = messages[0]?.conversationId;
    if (!conversationId) return;
    await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify(messages),
    }).catch(() => {/* ignore */});
  }

  /**
   * Server-side intelligence state for the Settings surface.
   *
   * A browser-only deployment has no server runtime to report. That is a
   * normal state, not an error, so it is returned as `available: false` with a
   * reason the UI can show instead of a warning per page visit.
   */
  public async getIntelligenceState(): Promise<{
    available: boolean;
    reason?: string;
    state?: IntelligenceStateSummary;
  }> {
    const serverUp = await isServerApiAvailable().catch(() => false);
    if (!serverUp) {
      return {
        available: false,
        reason: 'This deployment runs without a server runtime, so intelligence state is kept in this browser.',
      };
    }
    try {
      return await this.requestJson<{
        available: boolean;
        reason?: string;
        state?: IntelligenceStateSummary;
      }>('/api/intelligence/state', { quietUnavailable: true });
    } catch (error) {
      if (isEndpointUnavailableError(error)) {
        return {
          available: false,
          reason: 'This deployment runs without a server runtime, so intelligence state is kept in this browser.',
        };
      }
      return {
        available: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async getServerIntelligenceDetails(): Promise<{
    scope: string;
    experiences: RunExperience[];
    lessons: Lesson[];
    procedures: Procedure[];
    facts: SemanticFact[];
    candidates: ImprovementCandidate[];
    versions: PolicyVersionRecord[];
    harnessEntries: HarnessEntry[];
    experiments: ExperimentRecord[];
    weaknesses: Weakness[];
    effectivePolicy: HarnessPolicy;
    digest: DiagnosticDigest;
    autonomyMode?: RsiAutonomyMode;
    artifacts?: ImprovementArtifact[];
    activations?: ActivationRecord[];
    activeArtifacts?: ImprovementArtifact[];
    ledger?: ImprovementEffectRecord[];
    ledgerSummary?: {
      total: number;
      byState: Record<string, number>;
      activatedNotProven: number;
      proven: number;
      regressed: number;
      rolledBack: number;
    };
    queue?: ExperimentQueueItem[];
    triggers?: TriggerStateRecord[];
  }> {
    return this.requestJson('/api/intelligence/rsi/details', { quietUnavailable: true });
  }

  public async diagnoseServerRsi(): Promise<{ weaknesses: Weakness[] }> {
    return this.requestJson('/api/intelligence/rsi/diagnose', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  public async runServerRsiCycle(autonomyMode?: RsiAutonomyMode): Promise<{
    report: RsiRunReport;
    candidates: ImprovementCandidate[];
    effectivePolicy: HarnessPolicy;
  }> {
    return this.requestJson('/api/intelligence/rsi/run', {
      method: 'POST',
      body: JSON.stringify(autonomyMode ? { autonomyMode } : {}),
    });
  }

  public async runServerRsiFullCycle(autonomyMode: RsiAutonomyMode): Promise<{
    report: RsiRunReport;
    autonomyMode: RsiAutonomyMode;
    candidates: ImprovementCandidate[];
    effectivePolicy: HarnessPolicy;
    artifacts: ImprovementArtifact[];
    ledger: ImprovementEffectRecord[];
    ledgerSummary: {
      total: number;
      byState: Record<string, number>;
      activatedNotProven: number;
      proven: number;
      regressed: number;
      rolledBack: number;
    };
  }> {
    return this.requestJson('/api/intelligence/rsi/x/cycle', {
      method: 'POST',
      body: JSON.stringify({ autonomyMode }),
    });
  }

  public async runServerRsiMaintenance(autonomyMode: RsiAutonomyMode): Promise<{
    maintenance: MaintenanceResult;
    queued: { item: ExperimentQueueItem; report: RsiRunReport | null } | null;
    autonomyMode: RsiAutonomyMode;
  }> {
    return this.requestJson('/api/intelligence/rsi/x/maintenance', {
      method: 'POST',
      body: JSON.stringify({ autonomyMode }),
    });
  }

  public async getServerRsiArtifacts(): Promise<{
    artifacts: ImprovementArtifact[];
    activations: ActivationRecord[];
    active: ImprovementArtifact[];
    ledger: ImprovementEffectRecord[];
    summary: {
      total: number;
      byState: Record<string, number>;
      activatedNotProven: number;
      proven: number;
      regressed: number;
      rolledBack: number;
    };
  }> {
    return this.requestJson('/api/intelligence/rsi/x/artifacts', { quietUnavailable: true });
  }

  public async activateServerArtifact(
    artifactId: string,
    autonomyMode?: RsiAutonomyMode,
  ): Promise<{
    artifact: ImprovementArtifact;
    previous: ImprovementArtifact | null;
    activation: ActivationRecord;
    idempotent: boolean;
    ledger: ImprovementEffectRecord;
  }> {
    return this.requestJson(`/api/intelligence/rsi/artifacts/${encodeURIComponent(artifactId)}/activate`, {
      method: 'POST',
      body: JSON.stringify(autonomyMode ? { autonomyMode } : {}),
    });
  }

  public async rollbackServerArtifact(
    artifactId: string,
    reason?: string,
  ): Promise<{
    artifact: ImprovementArtifact;
    restored: ImprovementArtifact | null;
    activation: ActivationRecord;
    ledger: ImprovementEffectRecord;
  }> {
    return this.requestJson(`/api/intelligence/rsi/artifacts/${encodeURIComponent(artifactId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    });
  }

  public async actOnServerCandidate(
    candidateId: string,
    action: 'evaluate' | 'approve' | 'promote' | 'reject' | 'rollback',
  ): Promise<{ candidate: ImprovementCandidate; effectivePolicy: HarnessPolicy }> {
    return this.requestJson(
      `/api/intelligence/rsi/candidates/${encodeURIComponent(candidateId)}/${action}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  public async actOnServerHarness(
    entryId: string,
    action: 'activate' | 'retire' | 'rollback',
  ): Promise<{ entry: HarnessEntry }> {
    return this.requestJson(
      `/api/intelligence/harness/${encodeURIComponent(entryId)}/${action}`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  public async removeServerIntelligenceItem(
    collection: 'lessons' | 'procedures' | 'facts',
    id: string,
  ): Promise<{ deleted: boolean }> {
    return this.requestJson(
      `/api/intelligence/items/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  public async clearServerExperiences(): Promise<{ cleared: number }> {
    return this.requestJson('/api/intelligence/experiences/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /**
   * Resolve a stored artifact by the id a message references. Used when a
   * conversation is reopened and this client has no local copy of the file.
   */
  public async getArtifact(artifactId: string): Promise<DurableArtifact> {
    const serverUp = await isServerApiAvailable().catch(() => false);
    if (!serverUp) {
      throw new ApiEndpointUnavailableError('Artifact endpoint is unavailable without a server runtime.');
    }
    const data = await this.requestJson<{ artifact?: DurableArtifact }>(
      `/api/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: this.getAuthHeaders(), quietUnavailable: true },
    );
    if (!data?.artifact) throw new Error('Artifact not found');
    return data.artifact;
  }

  // ── Durable execution (Studio) ──────────────────────────────────────

  private async withExecutionFallback<T>(
    remoteCall: () => Promise<T>,
    localCall: () => T | Promise<T>,
  ): Promise<T> {
    const serverUp = await isServerApiAvailable().catch(() => false);
    if (!serverUp) {
      return await localCall();
    }
    try {
      return await remoteCall();
    } catch (error) {
      if (isEndpointUnavailableError(error)) {
        return await localCall();
      }
      throw error;
    }
  }

  /**
   * Endpoint families this host has already refused. A static deployment 404s
   * every server API, and probing each one on every call both wastes requests
   * and repeats the same warning in the error log. One refusal per family is
   * enough: later calls go straight to the local runtime. A successful call
   * clears the entry, so a server that comes back is used again.
   */
  private readonly unavailableEndpointFamilies = new Set<string>();

  private static endpointFamily(path: string): string {
    const segments = path.split('?')[0].split('/').filter(Boolean);
    return `/${segments.slice(0, 2).join('/')}`;
  }

  private async requestJson<T>(
    path: string,
    init?: RequestInit & { quietUnavailable?: boolean },
  ): Promise<T> {
    const family = ApiClient.endpointFamily(path);
    if (this.unavailableEndpointFamilies.has(family)) {
      throw new ApiEndpointUnavailableError(
        `API endpoint unavailable for ${path}; using the local runtime.`,
      );
    }
    const { quietUnavailable, ...fetchInit } = init ?? {};
    const res = await fetch(path, {
      ...fetchInit,
      headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders(), ...(fetchInit.headers ?? {}) },
    });
    try {
      const data = await this.parseJsonResponse<T>(res, path, { quietUnavailable });
      this.unavailableEndpointFamilies.delete(family);
      return data;
    } catch (error) {
      if (isEndpointUnavailableError(error)) this.unavailableEndpointFamilies.add(family);
      throw error;
    }
  }

  private async executionRequest<T>(path: string, init?: RequestInit): Promise<T> {
    return this.requestJson<T>(path, { ...init, quietUnavailable: true });
  }

  public async listExecutionRuns(limit = 50): Promise<ExecutionRunSummary[]> {
    return this.withExecutionFallback(
      async () => {
        const data = await this.executionRequest<{ runs?: ExecutionRunSummary[] }>(`/api/execution/runs?limit=${limit}`);
        return data.runs ?? [];
      },
      async () => (await loadBrowserExecutionRuntime()).listRuns(this.getSessionId(), limit),
    );
  }

  public async getExecutionSnapshot(runId: string): Promise<ExecutionSnapshot> {
    return this.withExecutionFallback(
      async () => {
        const data = await this.executionRequest<{ snapshot: ExecutionSnapshot }>(
          `/api/execution/runs/${encodeURIComponent(runId)}`,
        );
        return data.snapshot;
      },
      async () => (await loadBrowserExecutionRuntime()).getSnapshot(this.getSessionId(), runId),
    );
  }

  // ── Operational Intelligence: diagnosis, context, reversible changes ──

  public async getRunDiagnosis(runId: string): Promise<{
    runId: string;
    taxonomyVersion: string;
    latest: StoredOperationalDiagnosis | null;
    diagnoses: StoredOperationalDiagnosis[];
  }> {
    return this.executionRequest(
      `/api/execution/runs/${encodeURIComponent(runId)}/diagnosis`,
    );
  }

  public async confirmRunDiagnosis(
    runId: string,
    diagnosisId: string,
    input: { confirmed: boolean; correctedPrimaryCategory?: string | null; note?: string; recordExperience?: boolean },
  ): Promise<{ diagnosis: StoredOperationalDiagnosis; learning: Record<string, unknown> }> {
    return this.executionRequest(
      `/api/execution/runs/${encodeURIComponent(runId)}/diagnosis/${encodeURIComponent(diagnosisId)}/confirm`,
      { method: 'POST', body: JSON.stringify(input) },
    );
  }

  public async getRunContextRequests(
    runId: string,
    compareRequestId?: string,
  ): Promise<{
    runId: string;
    requests: StoredContextRequestView[];
    compare: ManifestDifferenceView | null;
  }> {
    const query = compareRequestId ? `?compare=${encodeURIComponent(compareRequestId)}` : '';
    return this.executionRequest(
      `/api/execution/runs/${encodeURIComponent(runId)}/context-requests${query}`,
    );
  }

  public async getConversationContextRequests(conversationId: string): Promise<{
    conversationId: string;
    requests: StoredContextRequestView[];
  }> {
    return this.executionRequest(
      `/api/execution/conversations/${encodeURIComponent(conversationId)}/context-requests`,
    );
  }

  public async getRunChangeSets(runId: string): Promise<{ runId: string; changeSets: ChangeSetView[] }> {
    return this.executionRequest(`/api/execution/runs/${encodeURIComponent(runId)}/change-sets`);
  }

  public async getConversationChangeSets(conversationId: string): Promise<{
    conversationId: string;
    changeSets: ChangeSetView[];
  }> {
    return this.executionRequest(
      `/api/execution/conversations/${encodeURIComponent(conversationId)}/change-sets`,
    );
  }

  public async getChangeSet(changeSetId: string): Promise<ChangeSetView> {
    return this.executionRequest(`/api/execution/change-sets/${encodeURIComponent(changeSetId)}`);
  }

  public async verifyChangeSet(
    changeSetId: string,
    verification: { build: 'passed' | 'failed' | 'not_run'; tests: 'passed' | 'failed' | 'not_run'; mandatoryPassed: boolean },
  ): Promise<ChangeSetView> {
    return this.executionRequest(`/api/execution/change-sets/${encodeURIComponent(changeSetId)}/verify`, {
      method: 'POST',
      body: JSON.stringify(verification),
    });
  }

  public async promoteChangeSet(
    changeSetId: string,
    policy?: 'require_verification' | 'immediate_staged' | 'manual_approved',
  ): Promise<PromotionOutcomeView> {
    return this.executionRequest(`/api/execution/change-sets/${encodeURIComponent(changeSetId)}/promote`, {
      method: 'POST',
      body: JSON.stringify(policy ? { policy } : {}),
    });
  }

  public async rollbackChangeSet(
    changeSetId: string,
    allowThreeWayMerge = true,
  ): Promise<RollbackOutcomeView> {
    return this.executionRequest(`/api/execution/change-sets/${encodeURIComponent(changeSetId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ allowThreeWayMerge }),
    });
  }

  public async getDiagnosisPatterns(): Promise<DiagnosisPatternsView> {
    return this.executionRequest('/api/execution/diagnosis/patterns');
  }

  public async getDiagnosisTaxonomy(): Promise<{
    version: string;
    categories: { id: string; domain: string; label: string; description: string }[];
  }> {
    return this.executionRequest('/api/execution/diagnosis/taxonomy');
  }

  public async getExecutionTrace(runId: string): Promise<ExecutionTrace> {
    return this.withExecutionFallback(
      () => this.executionRequest<ExecutionTrace>(`/api/execution/runs/${encodeURIComponent(runId)}/trace`),
      async () => (await loadBrowserExecutionRuntime()).getTrace(this.getSessionId(), runId),
    );
  }

  public async createExecutionRun(
    input: CreateExecutionRunInput,
  ): Promise<{
    runId?: string;
    snapshot?: ExecutionSnapshot;
    status?: string;
    questions?: string[];
    warnings?: string[];
  }> {
    return this.withExecutionFallback(
      async () => {
        const res = await fetch('/api/execution/runs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...this.getAuthHeaders() },
          body: JSON.stringify(input),
        });
        const raw = await res.text();
        const trimmed = raw.trim();
        if (
          res.status === 404 &&
          (trimmed.startsWith('<!doctype') || trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.includes('NOT_FOUND'))
        ) {
          throw new ApiEndpointUnavailableError('Execution API unavailable.');
        }
        let data: {
          runId?: string;
          snapshot?: ExecutionSnapshot;
          status?: string;
          questions?: string[];
          warnings?: string[];
          error?: { message?: string } | string;
        } = {};
        try {
          data = raw ? (JSON.parse(raw) as typeof data) : {};
        } catch {
          if (res.status === 404 || trimmed.includes('NOT_FOUND')) {
            throw new ApiEndpointUnavailableError('Execution API unavailable.');
          }
          throw new Error(`The compiler returned an unreadable response (HTTP ${res.status}).`);
        }
        if (res.status === 404 && data.error === 'API endpoint not found') {
          throw new ApiEndpointUnavailableError('Execution API unavailable.');
        }
        // 409 is a clarification contract, not a transport failure: the questions
        // are the useful result and must reach the form.
        if (res.ok || res.status === 409) return data;
        const message = typeof data.error === 'object' && data.error !== null ? data.error.message : typeof data.error === 'string' ? data.error : undefined;
        throw new Error(message ?? `HTTP ${res.status}`);
      },
      async () => (await loadBrowserExecutionRuntime()).createRun(this.getSessionId(), input),
    );
  }

  public async executionAction<T = { snapshot: ExecutionSnapshot }>(
    runId: string,
    action: 'advance' | 'pause' | 'resume' | 'cancel' | 'reconcile',
  ): Promise<T> {
    return this.withExecutionFallback(
      () =>
        this.executionRequest<T>(`/api/execution/runs/${encodeURIComponent(runId)}/${action}`, {
          method: 'POST',
          body: JSON.stringify({}),
        }),
      async () => (await loadBrowserExecutionRuntime()).action(this.getSessionId(), runId, action) as unknown as T,
    );
  }

  public async simulateExecutionRun(runId: string): Promise<ExecutionSimulation> {
    return this.withExecutionFallback(
      async () => {
        const data = await this.executionRequest<{ simulation: ExecutionSimulation | null }>(
          `/api/execution/runs/${encodeURIComponent(runId)}/simulate`,
          { method: 'POST', body: JSON.stringify({}) },
        );
        if (!data.simulation) throw new Error('This run has no history to simulate.');
        return data.simulation;
      },
      async () => (await loadBrowserExecutionRuntime()).simulate(this.getSessionId(), runId),
    );
  }

  public async forkExecutionRun(runId: string, reason: string): Promise<{ fork: { runId: string } }> {
    return this.withExecutionFallback(
      () =>
        this.executionRequest(`/api/execution/runs/${encodeURIComponent(runId)}/fork`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }),
      async () => (await loadBrowserExecutionRuntime()).fork(this.getSessionId(), runId, reason),
    );
  }

  public async decideExecutionApproval(
    runId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
  ): Promise<{ ok: boolean; reason: string | null; snapshot: ExecutionSnapshot | null }> {
    return this.withExecutionFallback(
      () =>
        this.executionRequest(
          `/api/execution/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`,
          {
            method: 'POST',
            body: JSON.stringify({ decision }),
          },
        ),
      async () => (await loadBrowserExecutionRuntime()).decideApproval(this.getSessionId(), runId, approvalId, decision),
    );
  }

  public async listResearchProjects(): Promise<ResearchProject[]> {
    const res = await fetch('/api/research/projects', {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to list research projects: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { projects?: ResearchProject[] };
    return data.projects || [];
  }

  public async getResearchProject(projectId: string): Promise<ResearchProject | null> {
    const res = await fetch(`/api/research/projects/${encodeURIComponent(projectId)}`, {
      headers: this.getAuthHeaders(),
    });
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`Failed to get research project: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { project?: ResearchProject };
    return data.project || null;
  }

  public async getResearchInspection(runIdOrProjectId: string): Promise<ResearchInspection | null> {
    const isProjectId = runIdOrProjectId.startsWith('rp_');
    const primaryUrl = isProjectId
      ? `/api/research/projects/${encodeURIComponent(runIdOrProjectId)}/inspection`
      : `/api/runs/${encodeURIComponent(runIdOrProjectId)}/research`;

    let res = await fetch(primaryUrl, {
      headers: this.getAuthHeaders(),
    });

    if (res.status === 404 && !isProjectId) {
      res = await fetch(`/api/research/projects/${encodeURIComponent(runIdOrProjectId)}/inspection`, {
        headers: this.getAuthHeaders(),
      });
    }

    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`Failed to load research inspection: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { state?: ResearchRunState; inspection?: ResearchInspection };
    if (data.inspection) return data.inspection;
    if (data.state) {
      const run = data.state;
      return {
        runId: run.runId,
        projectId: run.projectId,
        ...(run.conversationId ? { conversationId: run.conversationId } : {}),
        stage: run.stage,
        profile: run.profile,
        contract: run.contract,
        investigation: run.investigation,
        claims: run.evidence?.claims ?? [],
        sources: run.evidence?.sources ?? [],
        contradictions: run.evidence?.contradictions ?? [],
        challenges: run.challenges ?? [],
        ...(run.dossier ? { dossier: run.dossier } : {}),
        events: run.events ?? [],
        usage: run.usage,
        budget: run.contract.budget,
        warnings: run.warnings ?? [],
        updatedAt: run.updatedAt,
        version: run.version,
      };
    }
    return null;
  }

  public async continueResearchProject(
    projectId: string,
    objective?: string,
  ): Promise<{ runId: string; projectId: string; status: string; conversationId?: string }> {
    const res = await fetch(`/api/research/projects/${encodeURIComponent(projectId)}/continue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.getAuthHeaders(),
      },
      body: JSON.stringify({ objective }),
    });
    return this.parseJsonResponse<{ runId: string; projectId: string; status: string; conversationId?: string }>(
      res,
      `continueResearchProject(${projectId})`,
    );
  }
}

export const apiClient = new ApiClient();
