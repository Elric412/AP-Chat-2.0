import { stableHash } from '../execution/graph';
import type { DiagnosticRecord, IncidentRecord, NormalizedError, PayloadSummary, SpanRecord } from './types';

export const MAX_MESSAGE_CHARS = 2_000;
export const MAX_STACK_CHARS = 4_000;
export const MAX_METADATA_KEYS = 24;
export const MAX_METADATA_VALUE_CHARS = 1_000;
export const MAX_METADATA_DEPTH = 4;
const MAX_EXCERPT_CHARS = 200;

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|x[-_]?api[-_]?key|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer[-_]?token|token|password|passwd|passphrase|secret|client[-_]?secret|private[-_]?key|credential|credentials|cookie|set[-_]?cookie|session[-_]?id|sessionid)$/i;

const SENSITIVE_KEY_FRAGMENT_RE =
  /(?:api[-_]?key|secret|password|passwd|private[-_]?key|access[-_]?token|refresh[-_]?token|authorization|cookie|credential)/i;

const EXTENDED_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(sk-ant-[A-Za-z0-9_-]{8,})/g, 'sk-ant-***'],
  [/\b(sk-proj-[A-Za-z0-9_-]{8,})/g, 'sk-proj-***'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '$1-***'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, 'gh_***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic ***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, 'eyJ***.***'],
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|secret|password|auth)=)[^&\s]+/gi, '$1***'],
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie)\b\s*[:=]\s*["']?[^\s"',}&;]{4,}/gi,
    '$1=***',
  ],
];

export function redactText(text: string): string {
  if (!text) return text;
  let next = text;
  for (const [pattern, replacement] of EXTENDED_SECRET_PATTERNS) {
    next = next.replace(pattern, replacement);
  }
  return next;
}

export function clampString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_FRAGMENT_RE.test(key);
}

export function redactValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return clampString(redactText(value), MAX_METADATA_VALUE_CHARS);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return `[${typeof value}]`;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: clampString(redactText(value.message), MAX_METADATA_VALUE_CHARS),
    };
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    if (depth >= MAX_METADATA_DEPTH) return '[Truncated]';
    seen.add(value);

    if (Array.isArray(value)) {
      return value.slice(0, MAX_METADATA_KEYS).map((item) => redactValue(item, depth + 1, seen));
    }

    const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_METADATA_KEYS);
    const out: Record<string, unknown> = {};
    for (const [key, child] of entries) {
      if (child === undefined) continue;
      if (isSensitiveKey(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(child, depth + 1, seen);
      }
    }
    return out;
  }
  return clampString(redactText(String(value)), MAX_METADATA_VALUE_CHARS);
}

export function redactMetadata(
  metadata: Record<string, unknown> | undefined | null,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const redacted = redactValue(metadata, 0) as Record<string, unknown>;
  return Object.keys(redacted).length > 0 ? redacted : undefined;
}

export function redactNormalizedError(error: NormalizedError | null | undefined): NormalizedError | null {
  if (!error) return null;
  const details = error.details ? redactMetadata(error.details) : undefined;
  const causeChain = error.causeChain?.slice(0, 16).map((node) => ({
    name: clampString(redactText(node.name || 'Error'), 120),
    message: clampString(redactText(node.message || 'Unknown error'), MAX_MESSAGE_CHARS),
    ...(node.code ? { code: clampString(redactText(node.code), 80) } : {}),
    ...(node.stack ? { stack: clampString(redactText(node.stack), MAX_STACK_CHARS) } : {}),
  }));
  return {
    name: clampString(redactText(error.name || 'Error'), 120),
    ...(error.code ? { code: clampString(redactText(error.code), 80) } : {}),
    ...(error.providerCode ? { providerCode: clampString(redactText(error.providerCode), 80) } : {}),
    message: clampString(redactText(error.message || 'Unknown error'), MAX_MESSAGE_CHARS),
    ...(error.stack ? { stack: clampString(redactText(error.stack), MAX_STACK_CHARS) } : {}),
    ...(error.cause ? { cause: clampString(redactText(error.cause), MAX_MESSAGE_CHARS) } : {}),
    ...(causeChain && causeChain.length > 0 ? { causeChain } : {}),
    ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
    ...(error.failureClass ? { failureClass: error.failureClass } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.recovery ? {
      recovery: {
        ...error.recovery,
        reason: clampString(redactText(error.recovery.reason || ''), MAX_MESSAGE_CHARS),
      },
    } : {}),
    ...(error.component ? { component: clampString(redactText(error.component), 120) } : {}),
    ...(error.operation ? { operation: clampString(redactText(error.operation), 120) } : {}),
    ...(error.stage ? { stage: clampString(redactText(error.stage), 120) } : {}),
    ...(details ? { details } : {}),
    ...(error.original ? { original: clampString(redactText(error.original), MAX_MESSAGE_CHARS) } : {}),
  };
}

/** Summarize prompts/payloads by size, hash, and bounded redacted excerpt so full text is never stored. */
export function summarizePayload(text: string): PayloadSummary {
  const safe = redactText(text);
  return {
    chars: text.length,
    hash: stableHash(text),
    excerpt: clampString(safe.replace(/\s+/g, ' ').trim(), MAX_EXCERPT_CHARS),
  };
}

export function redactRecord(record: DiagnosticRecord): DiagnosticRecord {
  const metadata = redactMetadata(record.metadata);
  const error = redactNormalizedError(record.error);
  return {
    ...record,
    message: clampString(redactText(record.message || ''), MAX_MESSAGE_CHARS),
    ...(error ? { error } : record.error === null ? { error: null } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function redactSpan(span: SpanRecord): SpanRecord {
  const attributes = redactMetadata(span.attributes);
  return {
    ...span,
    name: clampString(redactText(span.name), 200),
    ...(attributes ? { attributes } : {}),
  };
}

export function redactIncident(incident: IncidentRecord): IncidentRecord {
  const sampleError = redactNormalizedError(incident.sampleError);
  return {
    ...incident,
    title: clampString(redactText(incident.title), 300),
    sampleMessage: clampString(redactText(incident.sampleMessage), MAX_MESSAGE_CHARS),
    ...(incident.sampleStack ? { sampleStack: clampString(redactText(incident.sampleStack), MAX_STACK_CHARS) } : {}),
    ...(sampleError ? { sampleError } : incident.sampleError === null ? { sampleError: null } : {}),
    ...(incident.developerNotes !== undefined
      ? { developerNotes: clampString(redactText(incident.developerNotes), MAX_MESSAGE_CHARS) }
      : {}),
    linkedRecoveryAttempts: incident.linkedRecoveryAttempts.map((attempt) => ({
      ...attempt,
      ...(attempt.reason ? { reason: clampString(redactText(attempt.reason), 500) } : {}),
    })),
  };
}

export function redactExportBundle<T>(bundle: T): T {
  return redactValue(bundle, 0) as T;
}
