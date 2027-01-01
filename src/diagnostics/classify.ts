import type { FailureClass } from '../agent/recovery';
import { clampString, MAX_MESSAGE_CHARS, MAX_STACK_CHARS, redactText } from './redact';
import { classifyRecovery, type RecoveryContext } from './recovery';
import type { ErrorCategory, ErrorCauseNode, NormalizedError, ToolStage } from './types';

export interface ClassificationSignals {
  failureClass?: FailureClass;
  httpStatus?: number;
  aborted?: boolean;
  timedOut?: boolean;
  abortReason?: string;
  branch?: string;
  toolStage?: ToolStage;
  error?: unknown;
  message?: string;
}

const FAILURE_CLASS_TO_CATEGORY: Record<FailureClass, ErrorCategory> = {
  PROTOCOL_ERROR: 'protocol',
  FORMAT_ERROR: 'protocol',
  OUTPUT_SCHEMA_DRIFT: 'protocol',
  SCHEMA_ERROR: 'validation',
  MISSING_ARGUMENT: 'validation',
  SEMANTIC_ARGUMENT_ERROR: 'validation',
  WRONG_TOOL: 'validation',
  PRECONDITION_MISSING: 'planning',
  CAPABILITY_MISSING: 'permission',
  PERMISSION_DENIED: 'permission',
  AUTHENTICATION_ERROR: 'permission',
  CONFIGURATION_DRIFT: 'runtime',
  DEPENDENCY_ERROR: 'tool',
  NETWORK_TRANSIENT: 'network',
  RATE_LIMIT: 'network',
  EXECUTION_FAILURE: 'tool',
  TOOL_IMPLEMENTATION_DEFECT: 'tool',
  TIMEOUT: 'network',
  UNKNOWN_EXTERNAL_OUTCOME: 'tool',
  MODEL_LIMITATION: 'model',
  VERIFICATION_FAILURE: 'verification',
  RESOURCE_LIMIT: 'runtime',
  SECURITY_OR_INJECTION_SUSPECTED: 'permission',
};

const BRANCH_TO_CATEGORY: Record<string, ErrorCategory> = {
  model: 'model',
  stream: 'model',
  provider: 'provider',
  parser: 'protocol',
  protocol: 'protocol',
  validator: 'validation',
  validation: 'validation',
  auth: 'permission',
  authorize: 'permission',
  approval: 'permission',
  permission: 'permission',
  dispatch: 'tool',
  tool: 'tool',
  persistence: 'persistence',
  storage: 'persistence',
  checkpoint: 'checkpoint',
  db: 'persistence',
  context: 'context',
  compaction: 'context',
  memory: 'context',
  plan: 'planning',
  planning: 'planning',
  verify: 'verification',
  verification: 'verification',
  synthesis: 'synthesis',
  search: 'search',
  source: 'search',
  document: 'extraction',
  extraction: 'extraction',
  evidence: 'evidence',
  claim: 'verification',
  citation: 'verification',
  continuation: 'continuation',
  recovery: 'recovery',
  concurrency: 'concurrency',
  deadlock: 'deadlock',
  scheduler: 'scheduler',
  worker: 'worker_execution',
  'worker.init': 'worker_initialization',
  cancellation: 'cancellation',
  lock: 'concurrency',
  lease: 'concurrency',
  network: 'network',
  runtime: 'runtime',
};

export const IMMUTABLE_MUTATION_RE =
  /Cannot assign to read only property|Cannot add property|object is not extensible|not extensible|read[- ]?only property/i;

/**
 * Deterministic error taxonomy mapping.
 * Uses FailureClass, HTTP status, abort/timeout, and runtime branch before
 * falling back to message pattern matching as a last resort.
 */
export function classifyErrorCategory(signals: ClassificationSignals): ErrorCategory {
  const text = extractMessage(signals.error, signals.message);
  if (text && IMMUTABLE_MUTATION_RE.test(text)) return 'immutable_mutation';

  if (signals.failureClass) {
    if (signals.failureClass === 'TIMEOUT' && (signals.branch === 'tool' || signals.toolStage)) {
      return 'tool';
    }
    return FAILURE_CLASS_TO_CATEGORY[signals.failureClass] ?? 'unknown';
  }

  if (signals.branch) {
    const normalized = signals.branch.toLowerCase();
    if (normalized in BRANCH_TO_CATEGORY) {
      return BRANCH_TO_CATEGORY[normalized];
    }
  }

  if (signals.toolStage) {
    switch (signals.toolStage) {
      case 'detected':
      case 'parsed':
        return 'protocol';
      case 'resolved':
      case 'validated':
        return 'validation';
      case 'authorized':
        return 'permission';
      case 'persisted':
        return 'persistence';
      case 'added_to_context':
        return 'context';
      case 'continuation_started':
        return 'continuation';
      case 'dispatched':
      case 'started':
      case 'completed':
      case 'failed':
        return 'tool';
    }
  }

  if (signals.aborted) {
    if (signals.abortReason && /timeout|stall/i.test(signals.abortReason)) return 'network';
    return 'cancellation';
  }
  if (signals.timedOut) {
    return 'network';
  }

  if (signals.httpStatus !== undefined) {
    if (signals.httpStatus === 401 || signals.httpStatus === 403) return 'permission';
    if (signals.httpStatus === 400 || signals.httpStatus === 422) return 'validation';
    if (
      signals.httpStatus === 408 ||
      signals.httpStatus === 429 ||
      signals.httpStatus === 502 ||
      signals.httpStatus === 503 ||
      signals.httpStatus === 504
    ) {
      return 'network';
    }
    if (signals.httpStatus >= 500) return 'model';
  }

  if (!text) return 'unknown';

  if (/unauthori[sz]ed|forbidden|permission denied|not approved|api key/i.test(text)) return 'permission';
  if (/econnreset|etimedout|eai_again|network|fetch failed|rate limit|429|socket hang up/i.test(text)) return 'network';
  if (/indexeddb|sqlite|quota|persistence|storage/i.test(text)) return 'persistence';
  if (/checkpoint/i.test(text)) return 'checkpoint';
  if (/deadlock/i.test(text)) return 'deadlock';
  if (/cancel(?:led|ed|ation)/i.test(text)) return 'cancellation';
  if (/validation|schema|missing required|invalid argument|unknown tool/i.test(text)) return 'validation';
  if (/invalid json|unexpected token|parse|protocol|malformed/i.test(text)) return 'protocol';
  if (/context window|token limit|compaction/i.test(text)) return 'context';
  if (/continuation|missing tool result/i.test(text)) return 'continuation';
  if (/concurrency|lease|fencing/i.test(text)) return 'concurrency';
  if (/synthesis/i.test(text)) return 'synthesis';
  if (/verification|verify/i.test(text)) return 'verification';
  if (/search provider|search backend|search failed/i.test(text)) return 'search';
  if (/extract|parse document|page extraction/i.test(text)) return 'extraction';
  if (/plan|verification/i.test(text)) return 'planning';
  if (/recovery/i.test(text)) return 'recovery';
  if (/model|stream|provider/i.test(text)) return 'model';
  if (/tool/i.test(text)) return 'tool';

  return 'unknown';
}

function extractMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error) return error.message || fallback || '';
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return fallback ?? '';
}

function readNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readNested(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function collectCauseChain(error: unknown, maxDepth = 8): ErrorCauseNode[] {
  const chain: ErrorCauseNode[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;
  while (current !== undefined && current !== null && depth < maxDepth) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
    }
    const record = typeof current === 'object' ? current as Record<string, unknown> : null;
    if (current instanceof Error || record) {
      const name = current instanceof Error
        ? current.name || 'Error'
        : typeof record?.name === 'string' && record.name ? record.name : 'Error';
      const message = current instanceof Error
        ? current.message
        : typeof record?.message === 'string'
          ? record.message
          : String(current);
      const stack = current instanceof Error
        ? current.stack
        : typeof record?.stack === 'string' ? record.stack : undefined;
      const code = current instanceof Error
        ? typeof (current as Error & { code?: unknown }).code === 'string'
          ? (current as Error & { code?: string }).code
          : undefined
        : typeof record?.code === 'string' ? record.code : undefined;
      chain.push({
        name: clampString(redactText(name), 120),
        message: clampString(redactText(message || 'Unknown error'), MAX_MESSAGE_CHARS),
        ...(code ? { code: clampString(redactText(code), 80) } : {}),
        ...(stack ? { stack: clampString(redactText(stack), MAX_STACK_CHARS) } : {}),
      });
      if (record && Array.isArray(record.errors)) {
        for (const aggregate of record.errors.slice(0, 12)) {
          const nested = collectCauseChain(aggregate, maxDepth - depth - 1);
          chain.push(...nested.filter((item) => !chain.some((existing) => existing.message === item.message && existing.name === item.name)));
        }
      }
      current = record?.cause;
    } else {
      chain.push({ name: 'Thrown', message: clampString(redactText(String(current)), MAX_MESSAGE_CHARS) });
      break;
    }
    depth += 1;
  }
  return chain.slice(0, 16);
}

export function normalizeError(
  error: unknown,
  extras: {
    message?: string;
    code?: string;
    providerCode?: string;
    httpStatus?: number;
    failureClass?: FailureClass;
    component?: string;
    operation?: string;
    stage?: string;
    details?: Record<string, unknown>;
    branch?: string;
    recoveryContext?: RecoveryContext;
  } = {},
): NormalizedError {
  let name = 'Error';
  let code = extras.code;
  let providerCode = extras.providerCode;
  let rawMessage = extras.message ?? '';
  let stack: string | undefined;
  let cause: string | undefined;
  let httpStatus = extras.httpStatus;
  let retryAfterMs: number | undefined;

  if (error instanceof Error) {
    name = error.name || 'Error';
    rawMessage = rawMessage || error.message || 'Unknown error';
    stack = typeof error.stack === 'string' ? error.stack : undefined;
    const candidate = error as Error & {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      httpStatus?: unknown;
      errorType?: unknown;
      providerCode?: unknown;
      retryAfterMs?: unknown;
      cause?: unknown;
      response?: { status?: unknown; statusCode?: unknown };
      classified?: { retryAfterMs?: unknown; type?: unknown; providerCode?: unknown };
    };
    if (!code && typeof candidate.code === 'string') code = candidate.code;
    if (httpStatus === undefined) {
      const status = readNumber(candidate as unknown as Record<string, unknown>, ['httpStatus', 'status', 'statusCode'])
        ?? (candidate.response ? readNumber(candidate.response as Record<string, unknown>, ['status', 'statusCode']) : undefined);
      if (status !== undefined) httpStatus = status;
    }
    if (!providerCode) {
      if (typeof candidate.providerCode === 'string') providerCode = candidate.providerCode;
      else if (typeof candidate.errorType === 'string') providerCode = candidate.errorType;
      else if (candidate.classified && typeof candidate.classified.providerCode === 'string') providerCode = candidate.classified.providerCode;
      else if (candidate.classified && typeof candidate.classified.type === 'string') providerCode = candidate.classified.type;
    }
    retryAfterMs = readNumber(candidate as unknown as Record<string, unknown>, ['retryAfterMs', 'retryAfter'])
      ?? (candidate.classified ? readNumber(candidate.classified as Record<string, unknown>, ['retryAfterMs', 'retryAfter']) : undefined);
    if (candidate.cause !== undefined) {
      cause = candidate.cause instanceof Error ? candidate.cause.message : String(candidate.cause);
    }
  } else if (typeof error === 'string') {
    rawMessage = rawMessage || error;
  } else if (error && typeof error === 'object') {
    const candidate = error as Record<string, unknown>;
    if (typeof candidate.name === 'string' && candidate.name) name = candidate.name;
    if (!code && typeof candidate.code === 'string') code = candidate.code;
    if (!providerCode) {
      const nested = readNested(candidate, ['providerCode', 'errorType']);
      if (typeof nested === 'string') providerCode = nested;
      else if (candidate.classified && typeof candidate.classified === 'object') {
        const classified = candidate.classified as Record<string, unknown>;
        if (typeof classified.type === 'string') providerCode = classified.type;
      }
    }
    if (httpStatus === undefined) {
      httpStatus = readNumber(candidate, ['httpStatus', 'status', 'statusCode']);
    }
    retryAfterMs = readNumber(candidate, ['retryAfterMs', 'retryAfter']);
    if (!rawMessage) {
      if (typeof candidate.message === 'string' && candidate.message.trim()) {
        rawMessage = candidate.message;
      } else {
        try {
          rawMessage = JSON.stringify(error);
        } catch {
          rawMessage = String(error);
        }
      }
    }
    if (typeof candidate.stack === 'string') stack = candidate.stack;
    if (candidate.cause !== undefined) {
      cause = candidate.cause instanceof Error ? candidate.cause.message : String(candidate.cause);
    }
  } else if (error !== undefined && error !== null) {
    rawMessage = rawMessage || String(error);
  }

  const original = extractMessage(error, rawMessage) || 'Unknown error';
  const safeMessage = clampString(redactText(rawMessage || original), MAX_MESSAGE_CHARS);
  const safeOriginal = clampString(redactText(original), MAX_MESSAGE_CHARS);
  const causeChain = collectCauseChain(error);
  const category = classifyErrorCategory({ error, httpStatus, failureClass: extras.failureClass, branch: extras.branch, timedOut: /timeout|timed out|stalled/i.test(safeMessage) });
  const recovery = classifyRecovery(error, {
    category,
    httpStatus,
    failureClass: extras.failureClass,
    timedOut: /timeout|timed out|stalled|deadline exceeded/i.test(safeMessage),
    retryAfterMs,
    ...extras.recoveryContext,
  });

  return {
    name: clampString(redactText(name), 120),
    ...(code ? { code: clampString(redactText(code), 80) } : {}),
    ...(providerCode ? { providerCode: clampString(redactText(providerCode), 80) } : {}),
    message: safeMessage,
    ...(stack ? { stack: clampString(redactText(stack), MAX_STACK_CHARS) } : {}),
    ...(cause ? { cause: clampString(redactText(cause), MAX_MESSAGE_CHARS) } : {}),
    ...(causeChain.length > 0 ? { causeChain } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(extras.failureClass ? { failureClass: extras.failureClass } : {}),
    category,
    ...(typeof extras.details?.provider === 'string' ? { provider: clampString(redactText(extras.details.provider), 80) } : {}),
    ...(typeof extras.details?.model === 'string' ? { model: clampString(redactText(extras.details.model), 120) } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    retryable: recovery.retryable,
    recovery,
    ...(extras.component ? { component: extras.component } : {}),
    ...(extras.operation ? { operation: extras.operation } : {}),
    ...(extras.stage ? { stage: extras.stage } : {}),
    ...(extras.details ? { details: extras.details } : {}),
    original: safeOriginal,
  };
}
