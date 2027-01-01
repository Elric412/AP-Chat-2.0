import { stableHash } from '../execution/graph';
import type { FailureClass } from '../agent/recovery';
import type { ErrorCategory } from './types';

/** Strip run-specific IDs, timestamps, numbers, and volatile temp paths so identical defects group together. */
export function normalizeMessageForFingerprint(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{16,64}\b/gi, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<iso_ts>')
    .replace(/\/tmp\/[A-Za-z0-9._-]+/g, '/tmp/<dir>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|tokens|chars|bytes)\b/gi, '<n>')
    .replace(/:\d+:\d+\b/g, ':<line>:<col>')
    .replace(/\b\d{3,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface FingerprintInput {
  category: ErrorCategory;
  component: string;
  operation: string;
  errorName?: string;
  message: string;
  toolName?: string | null;
  failureClass?: FailureClass;
}

export function computeFingerprint(input: FingerprintInput): string {
  const normalized = normalizeMessageForFingerprint(input.message);
  const key = [
    input.category,
    input.component.toLowerCase(),
    input.operation.toLowerCase(),
    input.toolName?.toLowerCase() ?? '',
    input.failureClass ?? '',
    input.errorName?.toLowerCase() ?? '',
    normalized.slice(0, 240),
  ].join('|');
  return `fp_${stableHash(key)}`;
}
