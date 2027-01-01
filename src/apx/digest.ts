/**
 * Artifact digests.
 *
 * SHA-256 is used deliberately: an artifact digest is a supply-chain integrity
 * check, not a cache key. This module is host-side only (`node:crypto`); the
 * browser reads digests as strings and never computes them.
 */

import { createHash } from 'node:crypto';
import { stableStringify } from '../execution/graph';

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Canonical JSON hash: identical meaning produces an identical digest. */
export function digestOf(value: unknown): string {
  return sha256(stableStringify(value));
}
