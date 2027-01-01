/**
 * Read-before-write observation ledger.
 *
 * A revision on a read result is only useful if the runtime remembers what the
 * model actually saw. This ledger is that memory: per conversation and path, it
 * records each observation (revision, exact line window, whether anything was
 * clipped, whether the whole file was seen) so a later mutation can be checked
 * against it instead of trusting the model's claim that it read the file.
 *
 * It also owns read deduplication. A repeat read may return a stub only while
 * the original result is still visible; the second repeat returns the content
 * again, so a model can never be looped on a pointer it cannot resolve.
 *
 * Pure and process-local by design: the caller owns lifetime and can reset it
 * on compaction or a new conversation.
 */

export interface ReadObservation {
  path: string;
  revision: string;
  /** 1-based first line in the returned window. */
  startLine: number;
  /** 1-based last line in the returned window; 0 for an empty file. */
  endLine: number;
  totalLines: number;
  bytes: number;
  /** True when a single line was clipped by the per-line ceiling. */
  lineTruncated: boolean;
  /** True when `content` was the whole file with no clipping. */
  complete: boolean;
  mode: 'exact' | 'numbered';
  callId?: string;
  at: number;
}

export type MutationFailureCode = 'stale_revision' | 'unobserved_file' | 'partial_observation';

export type MutationDecision = { ok: true } | { ok: false; code: MutationFailureCode; message: string };

const MAX_OBSERVATIONS_PER_PATH = 20;

function keyFor(conversationId: string, path: string): string {
  return `${conversationId}\u0000${path}`;
}

export class ReadLedger {
  private observationsByPath = new Map<string, ReadObservation[]>();
  private readonly seenDedupKeys = new Set<string>();
  private readonly stubbedDedupKeys = new Set<string>();

  record(conversationId: string, observation: ReadObservation): void {
    const key = keyFor(conversationId, observation.path);
    const list = this.observationsByPath.get(key) ?? [];
    list.push(observation);
    if (list.length > MAX_OBSERVATIONS_PER_PATH) list.splice(0, list.length - MAX_OBSERVATIONS_PER_PATH);
    this.observationsByPath.set(key, list);
  }

  observations(conversationId: string, path: string): ReadObservation[] {
    return [...(this.observationsByPath.get(keyFor(conversationId, path)) ?? [])];
  }

  /** A write invalidates every earlier observation of that path. */
  invalidate(conversationId: string, path: string): void {
    this.observationsByPath.delete(keyFor(conversationId, path));
  }

  /** Drop everything: a new conversation, or a restored workspace. */
  reset(): void {
    this.observationsByPath.clear();
    this.seenDedupKeys.clear();
    this.stubbedDedupKeys.clear();
  }

  /**
   * Decide whether a mutation may proceed.
   *
   * An explicit expected revision is a promise; a mismatch is a conflict, never
   * a silent overwrite of somebody else's bytes. A blind full-file overwrite of
   * an existing non-empty file is refused unless the model observed the whole
   * current revision or explicitly asked to overwrite.
   */
  checkMutation(input: {
    conversationId: string;
    path: string;
    currentRevision: string;
    fileExists: boolean;
    existingIsEmpty: boolean;
    mode: 'write' | 'edit';
    expectedRevision?: unknown;
    overwrite?: unknown;
  }): MutationDecision {
    const expected = typeof input.expectedRevision === 'string' ? input.expectedRevision.trim() : '';
    if (!input.fileExists) {
      const normalized = expected.toLowerCase();
      if (!expected || normalized === '0' || normalized === 'absent' || normalized === 'none' || normalized === 'new' || normalized === 'null') {
        return { ok: true };
      }
      return {
        ok: false,
        code: 'stale_revision',
        message:
          `stale_revision: "${input.path}" does not exist (expected revision ${expected}). ` +
          'The file may have been deleted after you read it, so nothing was written. Omit expected_revision to create it as a new file.',
      };
    }
    if (expected && expected !== input.currentRevision) {
      const formatHint = /^\d+:[a-z0-9]+$/i.test(expected)
        ? ''
        : ` (expected_revision must be the exact token from read_file, e.g. "${input.currentRevision}", not a version number)`;
      return {
        ok: false,
        code: 'stale_revision',
        message:
          `stale_revision: "${input.path}" is at revision ${input.currentRevision}, not ${expected}${formatHint}. ` +
          'The file changed after you read it, so nothing was written. Read it again with read_file (the response carries the current revision), then retry.',
      };
    }
    if (input.mode === 'edit' || input.existingIsEmpty || input.overwrite === true) return { ok: true };
    if (expected && expected === input.currentRevision) return { ok: true };

    const observations = this.observations(input.conversationId, input.path).filter(
      (observation) => observation.revision === input.currentRevision,
    );
    const complete = observations.find((observation) => observation.complete);
    if (complete) return { ok: true };

    if (observations.length > 0) {
      const latest = observations[observations.length - 1]!;
      const clipped = latest.lineTruncated ? ' (some lines were clipped)' : '';
      return {
        ok: false,
        code: 'partial_observation',
        message:
          `partial_observation: you saw lines ${latest.startLine}-${latest.endLine} of ${latest.totalLines} in "${input.path}"${clipped}, ` +
          'so a full-file write could discard text you never read. Read the rest with read_file using the nextOffset from that result, ' +
          `or send {"path":"${input.path}","overwrite":true,"expected_revision":"${input.currentRevision}"} if you really mean to replace the whole file.`,
      };
    }

    return {
      ok: false,
      code: 'unobserved_file',
      message:
        `unobserved_file: "${input.path}" already exists (revision ${input.currentRevision}) and has not been read in this conversation, ` +
        'so a full-file write could destroy content you never saw. Read it first with read_file, or pass ' +
        `{"overwrite":true,"expected_revision":"${input.currentRevision}"} to replace it deliberately.`,
    };
  }

  /**
   * Consume-on-hit dedup. Returns true when the caller should return a stub.
   * The next identical request returns false, so retries always get content.
   */
  claimDedup(dedupKey: string): boolean {
    if (this.stubbedDedupKeys.has(dedupKey)) {
      this.stubbedDedupKeys.delete(dedupKey);
      return false;
    }
    if (this.seenDedupKeys.has(dedupKey)) {
      this.stubbedDedupKeys.add(dedupKey);
      return true;
    }
    this.seenDedupKeys.add(dedupKey);
    return false;
  }

  /** After compaction the model may no longer see earlier content. */
  markContextCompacted(): void {
    this.stubbedDedupKeys.clear();
    this.seenDedupKeys.clear();
  }
}

export function dedupKeyFor(input: {
  conversationId: string;
  path: string;
  revision: string;
  startLine: number;
  endLine: number;
  mode: 'exact' | 'numbered';
}): string {
  return [input.conversationId, input.path, input.revision, input.startLine, input.endLine, input.mode].join('\u0000');
}

/** One shared ledger for the browser surface; the server keeps its own. */
const browserLedger = new ReadLedger();

export function getReadLedger(): ReadLedger {
  return browserLedger;
}
