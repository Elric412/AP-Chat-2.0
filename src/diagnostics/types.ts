import type { FailureClass } from '../agent/recovery';
import type { RecoveryDirective } from './recovery';

export type DiagnosticLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export const DIAGNOSTIC_LEVEL_ORDER: Record<DiagnosticLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

export type ErrorCategory =
  | 'model'
  | 'protocol'
  | 'tool'
  | 'validation'
  | 'network'
  | 'persistence'
  | 'runtime'
  | 'context'
  | 'planning'
  | 'continuation'
  | 'recovery'
  | 'concurrency'
  | 'permission'
  | 'provider'
  | 'search'
  | 'extraction'
  | 'evidence'
  | 'verification'
  | 'synthesis'
  | 'immutable_mutation'
  | 'checkpoint'
  | 'deadlock'
  | 'cancellation'
  | 'scheduler'
  | 'worker_initialization'
  | 'worker_execution'
  | 'unknown';

export type SpanKind =
  | 'run'
  | 'context'
  | 'model'
  | 'stream'
  | 'tool'
  | 'parse'
  | 'validate'
  | 'authorize'
  | 'dispatch'
  | 'continuation'
  | 'plan'
  | 'verify'
  | 'recovery'
  | 'worker'
  | 'queue'
  | 'search'
  | 'source'
  | 'document'
  | 'evidence'
  | 'claim'
  | 'checkpoint'
  | 'synthesis'
  | 'citation'
  | 'delegation';

export type SpanStatus = 'ok' | 'error' | 'cancelled' | 'running' | 'timeout';

export type DiagnosticSource = 'browser' | 'server' | 'worker';

export type ToolStage =
  | 'detected'
  | 'assembling'
  | 'parsed'
  | 'resolved'
  | 'validated'
  | 'authorized'
  | 'dispatched'
  | 'started'
  | 'completed'
  | 'failed'
  | 'persisted'
  | 'added_to_context'
  | 'continuation_started';

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  stepId?: string | null;
  conversationId?: string | null;
  parentTraceId?: string | null;
  kernelRunId?: string | null;
  userId?: string | null;
  source?: DiagnosticSource;
}

export interface ErrorCauseNode {
  name: string;
  message: string;
  code?: string;
  stack?: string;
}

export interface NormalizedError {
  name: string;
  code?: string;
  providerCode?: string;
  message: string;
  stack?: string;
  cause?: string;
  causeChain?: ErrorCauseNode[];
  httpStatus?: number;
  failureClass?: FailureClass;
  category?: ErrorCategory;
  provider?: string;
  model?: string;
  retryAfterMs?: number;
  retryable?: boolean;
  recovery?: RecoveryDirective;
  component?: string;
  operation?: string;
  stage?: string;
  details?: Record<string, unknown>;
  original?: string;
}

export interface PayloadSummary {
  chars: number;
  hash: string;
  excerpt: string;
}

export interface DiagnosticRecord {
  id: string;
  seq: number;
  timestamp: number;
  level: DiagnosticLevel;
  category: ErrorCategory;
  event: string;
  message: string;
  traceId: string;
  spanId?: string | null;
  parentSpanId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  stepId?: string | null;
  conversationId?: string | null;
  parentTraceId?: string | null;
  kernelRunId?: string | null;
  userId?: string | null;
  source: DiagnosticSource;
  component: string;
  operation: string;
  provider?: string | null;
  model?: string | null;
  executionRoute?: string | null;
  toolName?: string | null;
  toolCallId?: string | null;
  toolStage?: ToolStage | null;
  agentId?: string | null;
  workerId?: string | null;
  executionMode?: string | null;
  executionPhase?: string | null;
  attempt?: number | null;
  queueWaitMs?: number | null;
  remainingBudgetMs?: number | null;
  safeState?: Record<string, unknown>;
  causeChain?: ErrorCauseNode[];
  durationMs?: number | null;
  fingerprint?: string | null;
  error?: NormalizedError | null;
  metadata?: Record<string, unknown>;
}

export interface SpanRecord {
  spanId: string;
  parentSpanId?: string | null;
  traceId: string;
  runId?: string | null;
  taskId?: string | null;
  stepId?: string | null;
  conversationId?: string | null;
  parentTraceId?: string | null;
  kernelRunId?: string | null;
  userId?: string | null;
  source: DiagnosticSource;
  kind: SpanKind;
  name: string;
  startTime: number;
  endTime?: number | null;
  durationMs?: number | null;
  status: SpanStatus;
  attributes?: Record<string, unknown>;
}

export type IncidentStatus = 'open' | 'acknowledged' | 'resolved';

export type RootCauseTier = 'confirmed' | 'supported' | 'hypothesis';

export interface RootCauseEvidenceItem {
  tier: RootCauseTier;
  summary: string;
  evidenceIds: string[];
  category: ErrorCategory;
  confidence: number;
}

export interface LinkedRecoveryAttempt {
  at: number;
  failureClass?: FailureClass;
  strategy: string;
  fingerprint?: string;
  outcome: 'recovered' | 'failed' | 'suspended' | 'stopped' | 'skipped';
  reason?: string;
}

export interface IncidentRecord {
  fingerprint: string;
  category: ErrorCategory;
  level: DiagnosticLevel;
  severityScore: number;
  title: string;
  component: string;
  operation: string;
  firstSeenAt: number;
  lastSeenAt: number;
  occurrenceCount: number;
  affectedRuns: string[];
  affectedTraces: string[];
  affectedComponents: string[];
  status: IncidentStatus;
  developerNotes?: string;
  sampleMessage: string;
  sampleStack?: string;
  sampleError?: NormalizedError | null;
  linkedRecoveryAttempts: LinkedRecoveryAttempt[];
  rootCauseTiers?: RootCauseEvidenceItem[];
  userId?: string | null;
  source: DiagnosticSource;
  resolvedAt?: number | null;
  verifiedRecovery?: boolean;
}

export type ProgressClassification =
  | 'slow_but_progressing'
  | 'waiting_model'
  | 'waiting_tool'
  | 'waiting_approval'
  | 'waiting_external'
  | 'repeating_operation'
  | 'deadlocked'
  | 'missing_continuation'
  | 'heartbeat_lost'
  | 'unknown';

export interface RunProgressRecord {
  runId: string;
  traceId: string;
  lastMeaningfulTransitionAt: number;
  lastMeaningfulTransition: string;
  lastSuccessfulToolOpAt: number | null;
  lastSuccessfulToolName: string | null;
  lastModelContinuationAt: number | null;
  currentActiveOperation: string | null;
  currentStage: string | null;
  heartbeats: number;
  deadlineAt: number | null;
  classification: ProgressClassification;
  evidence: string[];
  stalled: boolean;
  stalledAt?: number | null;
}

export interface DiagnosticQuery {
  userId?: string | null;
  level?: DiagnosticLevel | DiagnosticLevel[];
  minLevel?: DiagnosticLevel;
  category?: ErrorCategory | ErrorCategory[];
  component?: string;
  provider?: string;
  model?: string;
  runId?: string;
  traceId?: string;
  taskId?: string;
  conversationId?: string;
  toolName?: string;
  fingerprint?: string;
  from?: number;
  to?: number;
  search?: string;
  unresolvedOnly?: boolean;
  order?: 'asc' | 'desc';
  cursor?: string;
  limit?: number;
}

export interface SpanQuery {
  userId?: string | null;
  traceId?: string;
  runId?: string;
  kind?: SpanKind | SpanKind[];
  status?: SpanStatus | SpanStatus[];
  from?: number;
  to?: number;
  order?: 'asc' | 'desc';
  cursor?: string;
  limit?: number;
}

export interface IncidentQuery {
  userId?: string | null;
  status?: IncidentStatus | IncidentStatus[];
  category?: ErrorCategory | ErrorCategory[];
  component?: string;
  search?: string;
  minOccurrences?: number;
  cursor?: string;
  limit?: number;
}

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
  totalEstimate?: number;
}

export interface RetentionPolicy {
  maxAgeMs: number;
  maxRecords: number;
}

export interface ProviderReliabilityStat {
  provider: string;
  model: string;
  requests: number;
  failures: number;
  successRate: number;
  avgDurationMs: number;
}

export interface ToolReliabilityStat {
  toolName: string;
  attempts: number;
  failures: number;
  failureRate: number;
  avgDurationMs: number;
}

export interface DiagnosticMetrics {
  countsByLevel: Record<DiagnosticLevel, number>;
  countsByCategory: Partial<Record<ErrorCategory, number>>;
  openIncidents: number;
  stalledRuns: number;
  providerReliability: ProviderReliabilityStat[];
  toolFailureRate: number;
  toolStats: ToolReliabilityStat[];
  recoveryAttempts: number;
  recoverySuccesses: number;
  recoverySuccessRate: number;
  trendBuckets: Array<{ bucketStart: number; errors: number; total: number }>;
}

export interface RunSummary {
  runId: string;
  traceId: string;
  parentTraceId?: string | null;
  kernelRunId?: string | null;
  conversationId?: string | null;
  taskId?: string | null;
  source: DiagnosticSource;
  provider?: string | null;
  model?: string | null;
  startedAt: number;
  lastEventAt: number;
  recordCount: number;
  errorCount: number;
  stalled: boolean;
  status: 'ok' | 'error' | 'stalled' | 'running';
}

export interface DiagnosticStore {
  writeRecords(records: readonly DiagnosticRecord[]): Promise<void>;
  writeSpans(spans: readonly SpanRecord[]): Promise<void>;
  upsertIncident(incident: IncidentRecord): Promise<void>;
  queryRecords(query: DiagnosticQuery): Promise<PageResult<DiagnosticRecord>>;
  querySpans(query: SpanQuery): Promise<PageResult<SpanRecord>>;
  queryIncidents(query: IncidentQuery): Promise<PageResult<IncidentRecord>>;
  getIncident(fingerprint: string, userId?: string | null): Promise<IncidentRecord | null>;
  updateIncident(
    fingerprint: string,
    patch: Partial<Pick<IncidentRecord, 'status' | 'developerNotes' | 'resolvedAt' | 'verifiedRecovery' | 'rootCauseTiers'>>,
    userId?: string | null,
  ): Promise<IncidentRecord | null>;
  getMetrics(options?: { userId?: string | null; from?: number; to?: number }): Promise<DiagnosticMetrics>;
  listRuns(options?: { userId?: string | null; limit?: number; cursor?: string }): Promise<PageResult<RunSummary>>;
  sweepRetention(policy?: Partial<RetentionPolicy>): Promise<{ deletedRecords: number; deletedSpans: number }>;
  clear(userId?: string | null): Promise<void>;
}
