/**
 * Job creation: server-side validation and record construction.
 *
 * Everything a client sends is untrusted. Validation and normalization happen
 * here, once, so a route handler cannot forget a bound and so the same rules are
 * exercisable without an HTTP server.
 *
 * Credentials are refused by construction: `JobExecutionConfig` has no field for
 * a key, and a request that carries one is rejected rather than silently dropped.
 * That way a client cannot believe its key was stored with the job.
 */

import { PROVIDER_IDS, type ProviderId } from '../types/models';
import {
  DEFAULT_JOB_BUDGET,
  DEFAULT_ROUTING_POLICY,
  INITIAL_PROGRESS,
  EMPTY_JOB_USAGE,
  isRoutingMode,
  type BackgroundJob,
  type CreateBackgroundJobInput,
  type JobBudget,
  type JobExecutionConfig,
  type JobExecutionSurface,
  type JobRoutingPolicy,
  type JobSource,
  type JobValidation,
} from './types';
import { uuidv7 } from '../lib/uuid';

/** The config a job runs with when the client omits a field. */
export const DEFAULT_EXECUTION_CONFIG: JobExecutionConfig = {
  modelId: null,
  providerId: null,
  parameters: {},
  sandboxEnabled: true,
  webSearchEnabled: true,
  memoryEnabled: true,
  agentMode: true,
  systemPrompt: null,
  maxIterations: 30,
};

/**
 * Merge a partial patch over defaults without letting an explicit `undefined`
 * erase a default. `{ ...defaults, ...patch }` does exactly that erase, which is
 * how a missing field becomes a runtime `undefined` in a typed record.
 */
function withDefaults<T extends object>(defaults: T, patch?: Partial<T>): T {
  const merged = { ...defaults } as T;
  if (!patch) return merged;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

const MAX_TITLE = 200;
const MAX_OBJECTIVE = 20_000;
const MAX_IDEMPOTENCY_KEY = 200;

const VALID_SOURCES: readonly JobSource[] = ['agent', 'chat', 'research', 'swarm'];

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_IDS, value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function providerList(value: unknown, problems: string[], field: string): ProviderId[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(`${field} must be an array of provider ids`);
    return [];
  }
  const ids: ProviderId[] = [];
  for (const entry of value) {
    if (!isProviderId(entry)) {
      problems.push(`${field} contains an unknown provider: ${String(entry)}`);
      continue;
    }
    ids.push(entry);
  }
  return [...new Set(ids)];
}

function modelList(value: unknown, problems: string[], field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(`${field} must be an array of model ids`);
    return [];
  }
  return [...new Set(
    value
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim()),
  )].slice(0, 64);
}

export function parseBudget(raw: unknown, problems: string[]): JobBudget {
  const input = asRecord(raw);
  return {
    maxRuntimeMs: clampInt(input.maxRuntimeMs, 30_000, 12 * 60 * 60 * 1000, DEFAULT_JOB_BUDGET.maxRuntimeMs),
    maxModelTurns: clampInt(input.maxModelTurns, 1, 500, DEFAULT_JOB_BUDGET.maxModelTurns),
    maxToolCalls: clampInt(input.maxToolCalls, 0, 2_000, DEFAULT_JOB_BUDGET.maxToolCalls),
    maxTotalTokens: clampInt(input.maxTotalTokens, 1_000, 50_000_000, DEFAULT_JOB_BUDGET.maxTotalTokens),
    maxCostUsd: clampNumber(input.maxCostUsd, 0, 1_000, DEFAULT_JOB_BUDGET.maxCostUsd),
    maxRecoveries: clampInt(input.maxRecoveries, 0, 20, DEFAULT_JOB_BUDGET.maxRecoveries),
  };
}

export function parseRoutingPolicy(raw: unknown, problems: string[]): JobRoutingPolicy {
  const input = asRecord(raw);
  const mode = isRoutingMode(input.mode) ? input.mode : DEFAULT_ROUTING_POLICY.mode;
  const requiredCapabilities = Array.isArray(input.requiredCapabilities)
    ? input.requiredCapabilities
      .filter((entry): entry is string => typeof entry === 'string')
      .slice(0, 12)
    : [];
  return {
    ...DEFAULT_ROUTING_POLICY,
    mode,
    allowedProviders: providerList(input.allowedProviders, problems, 'routing.allowedProviders'),
    excludedProviders: providerList(input.excludedProviders, problems, 'routing.excludedProviders'),
    allowedModels: modelList(input.allowedModels, problems, 'routing.allowedModels'),
    excludedModels: modelList(input.excludedModels, problems, 'routing.excludedModels'),
    maxEstimatedCostUsd:
      input.maxEstimatedCostUsd === null || input.maxEstimatedCostUsd === undefined
        ? null
        : clampNumber(input.maxEstimatedCostUsd, 0, 1_000, 0),
    targetLatencyMs:
      input.targetLatencyMs === null || input.targetLatencyMs === undefined
        ? null
        : clampInt(input.targetLatencyMs, 100, 600_000, 10_000),
    minEvidenceSamples: clampInt(input.minEvidenceSamples, 0, 200, DEFAULT_ROUTING_POLICY.minEvidenceSamples),
    requiredCapabilities,
    allowFallback: input.allowFallback !== false,
    allowEscalation: input.allowEscalation === true,
    legacyAlias: typeof input.legacyAlias === 'string' ? input.legacyAlias.slice(0, 40) : null,
  };
}

export function parseExecutionConfig(raw: unknown, problems: string[]): JobExecutionConfig {
  const input = asRecord(raw);
  const modelId = typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim() : null;
  let providerId: ProviderId | null = null;
  if (input.providerId !== undefined && input.providerId !== null) {
    if (!isProviderId(input.providerId)) problems.push('config.providerId is not a known provider');
    else providerId = input.providerId;
  }
  if (modelId && !providerId) problems.push('config.providerId is required when config.modelId is set');
  return {
    modelId,
    providerId,
    parameters: asRecord(input.parameters),
    sandboxEnabled: input.sandboxEnabled !== false,
    webSearchEnabled: input.webSearchEnabled !== false,
    memoryEnabled: input.memoryEnabled !== false,
    agentMode: input.agentMode !== false,
    systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt.slice(0, 20_000) : null,
    maxIterations: clampInt(input.maxIterations, 1, 100, 30),
  };
}

export interface ValidationContext {
  userId: string;
  executionSurface?: JobExecutionSurface;
}

/**
 * Validate and normalize a create request.
 *
 * `executionSurface` is decided by the caller from the deployment's real
 * capabilities, never by the client: a stateless deployment must not be told a
 * job will survive the tab closing.
 */
export function validateCreateJobInput(raw: unknown, context: ValidationContext): JobValidation {
  const problems: string[] = [];
  const input = asRecord(raw);

  if (input.apiKey !== undefined || input.credentials !== undefined || input.credential !== undefined) {
    problems.push('Credentials are not accepted on a job; the runtime resolves them from the credential store.');
  }

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const objective = typeof input.objective === 'string' ? input.objective.trim() : '';
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';

  if (!title) problems.push('title is required');
  else if (title.length > MAX_TITLE) problems.push(`title is limited to ${MAX_TITLE} characters`);

  if (!objective) problems.push('objective is required');
  else if (objective.length < 3) problems.push('objective is too short to be actionable');
  else if (objective.length > MAX_OBJECTIVE) problems.push(`objective is limited to ${MAX_OBJECTIVE} characters`);

  if (!conversationId) problems.push('conversationId is required');
  if (!idempotencyKey) problems.push('idempotencyKey is required');
  else if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY) {
    problems.push(`idempotencyKey is limited to ${MAX_IDEMPOTENCY_KEY} characters`);
  }

  const source = VALID_SOURCES.includes(input.source as JobSource) ? (input.source as JobSource) : 'agent';
  const config = parseExecutionConfig(input.config, problems);
  const routing = parseRoutingPolicy(input.routing, problems);
  const budget = parseBudget(input.budget, problems);

  // A manual policy with no pinned model cannot select anything, and saying so at
  // creation is far kinder than failing the first attempt.
  if (routing.mode === 'manual' && (!config.modelId || !config.providerId)) {
    problems.push('A manual routing policy needs config.modelId and config.providerId, or choose an Auto policy.');
  }
  if (routing.allowedProviders.length > 0 && routing.allowedProviders.every((id) => routing.excludedProviders.includes(id))) {
    problems.push('routing.allowedProviders and routing.excludedProviders exclude every provider');
  }

  if (problems.length > 0) return { ok: false, problems, value: null };

  const value: CreateBackgroundJobInput = {
    userId: context.userId,
    conversationId,
    title: title.slice(0, MAX_TITLE),
    objective: objective.slice(0, MAX_OBJECTIVE),
    source,
    config,
    routing,
    budget,
    idempotencyKey,
    executionSurface: context.executionSurface ?? 'persistent_host',
  };
  return { ok: true, problems: [], value };
}

/** Build the durable record. The store decides whether it already exists. */
export function buildBackgroundJob(input: CreateBackgroundJobInput, now = Date.now()): BackgroundJob {
  return {
    id: uuidv7(),
    userId: input.userId,
    conversationId: input.conversationId,
    title: input.title,
    objective: input.objective,
    status: 'queued',
    currentAttemptId: null,
    attemptCount: 0,
    executionMode: 'background',
    executionSurface: input.executionSurface ?? 'persistent_host',
    source: input.source ?? 'agent',
    config: withDefaults(DEFAULT_EXECUTION_CONFIG, input.config),
    routing: withDefaults(DEFAULT_ROUTING_POLICY, input.routing),
    budget: withDefaults(DEFAULT_JOB_BUDGET, input.budget),
    progress: { ...INITIAL_PROGRESS },
    usage: { ...EMPTY_JOB_USAGE },
    result: null,
    attention: null,
    errorCode: null,
    errorMessage: null,
    idempotencyKey: input.idempotencyKey,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    archivedAt: null,
    retainUntil: null,
    version: 1,
  };
}
