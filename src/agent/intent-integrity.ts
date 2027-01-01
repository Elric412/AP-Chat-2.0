/**
 * Intent-to-execution correspondence (IEC).
 *
 * A call that validates is still not guaranteed to execute as written. Argument
 * serialization, alias normalization, shell parsing, path resolution and
 * runtime wrappers each sit between the model's call and the real operation. A
 * digest captured at the canonical boundary and re-checked at the executor
 * boundary makes an accidental mutation visible instead of silent.
 *
 * The envelope stores digests and lengths, never argument content: it can be
 * logged with the same privacy rules as the rest of the telemetry.
 */

export const INTENT_INTEGRITY_VERSION = 'intent/1';

/** Fields whose exact value is the operation. Any change here is a mismatch. */
const CONTENT_BEARING_FIELDS = new Set([
  'content', 'code', 'command', 'cmd', 'script', 'sql', 'prompt', 'body',
  'target', 'replacement', 'old_string', 'new_string', 'path', 'url', 'uri',
]);

/** Fields a declared, intentional transformation may rewrite (canonical paths). */
const NORMALIZABLE_FIELDS = new Set(['path', 'file', 'filepath', 'file_path', 'url', 'uri']);

export interface ArgumentDigest {
  kind: 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'undefined';
  digest: string;
  /** Code points for strings, else the JSON length. Detects drift on its own. */
  length: number;
}

export interface IntentEnvelope {
  version: string;
  toolName: string;
  argumentsDigest: string;
  arguments: Record<string, ArgumentDigest>;
  protectedFields: string[];
  capturedAt: number;
}

export type MismatchKind = 'tool_changed' | 'field_mutated' | 'field_added' | 'field_removed' | 'shape_changed';

export interface IntentMismatch {
  field: string;
  kind: MismatchKind;
}

export interface IntentVerification {
  ok: boolean;
  mismatches: IntentMismatch[];
  /** Actionable model-visible message when `ok` is false. */
  message?: string;
}

/** FNV-1a over UTF-16 code units. Stable across processes and cheap. */
export function digestValue(value: unknown): ArgumentDigest {
  if (value === undefined) return { kind: 'undefined', digest: 'undefined', length: 0 };
  if (value === null) return { kind: 'null', digest: 'null', length: 0 };
  if (typeof value === 'string') {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return { kind: 'string', digest: `s${(hash >>> 0).toString(36)}`, length: value.length };
  }
  const serialized = safeJson(value);
  let hash = 5381;
  for (let index = 0; index < serialized.length; index += 1) {
    hash = (Math.imul(hash, 33) ^ serialized.charCodeAt(index)) >>> 0;
  }
  const kind = Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : (typeof value as 'number' | 'boolean');
  return { kind, digest: `${kind[0]}${hash.toString(36)}`, length: serialized.length };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function combinedDigest(entries: Record<string, ArgumentDigest>): string {
  const text = Object.keys(entries)
    .sort()
    .map((key) => `${key}=${entries[key]!.digest}:${entries[key]!.length}`)
    .join('|');
  return digestValue(text).digest;
}

export function captureIntent(toolName: string, args: Record<string, unknown>): IntentEnvelope {
  const entries: Record<string, ArgumentDigest> = {};
  for (const [key, value] of Object.entries(args)) entries[key] = digestValue(value);
  return {
    version: INTENT_INTEGRITY_VERSION,
    toolName,
    argumentsDigest: combinedDigest(entries),
    arguments: entries,
    protectedFields: Object.keys(args).filter((key) => CONTENT_BEARING_FIELDS.has(key.toLowerCase())),
    capturedAt: Date.now(),
  };
}

export interface VerifyOptions {
  /**
   * Fields the adapter is permitted to rewrite on purpose (canonical path or
   * URL resolution). Every other change is a mismatch. A declared field is
   * still checked for presence, so a dropped path is not ignored.
   */
  declaredTransformations?: readonly string[];
}

/**
 * Compare the canonical call with the payload the executor is about to use.
 *
 * The check is deliberately conservative: an extra field, a missing field or a
 * changed shape is reported as well as a changed value. Refusing costs one clear
 * error; guessing costs a wrong operation.
 */
export function verifyIntent(
  envelope: IntentEnvelope,
  executed: { toolName: string; arguments: Record<string, unknown> },
  options: VerifyOptions = {},
): IntentVerification {
  const mismatches: IntentMismatch[] = [];
  if (envelope.toolName !== executed.toolName) mismatches.push({ field: 'tool', kind: 'tool_changed' });

  const declared = new Set((options.declaredTransformations ?? []).map((field) => field.toLowerCase()));
  const executedEntries: Record<string, ArgumentDigest> = {};
  for (const [key, value] of Object.entries(executed.arguments)) executedEntries[key] = digestValue(value);

  for (const [key, expected] of Object.entries(envelope.arguments)) {
    const actual = executedEntries[key];
    if (!actual) {
      mismatches.push({ field: key, kind: 'field_removed' });
      continue;
    }
    // A declared transformation is still checked for presence; its value is
    // intentionally allowed to change (for example a resolved sandbox path).
    if (declared.has(key.toLowerCase())) continue;
    if (actual.digest !== expected.digest || actual.length !== expected.length) {
      mismatches.push({ field: key, kind: CONTENT_BEARING_FIELDS.has(key.toLowerCase()) ? 'field_mutated' : 'shape_changed' });
    }
  }
  for (const key of Object.keys(executedEntries)) {
    if (!(key in envelope.arguments) && !declared.has(key.toLowerCase())) mismatches.push({ field: key, kind: 'field_added' });
  }

  if (mismatches.length === 0) return { ok: true, mismatches };
  const detail = mismatches
    .map((m) => `${m.field}: ${m.kind.replace(/_/g, ' ')}`)
    .join(', ');
  return {
    ok: false,
    mismatches,
    message:
      `intent_execution_mismatch: the payload this executor was about to run (${detail}) is not the operation that was validated. ` +
      'The call was refused before execution so nothing changed. Retry the call unchanged; if it repeats, report it as a harness defect.',
  };
}

/** True when a field's value is the operation and may never be rewritten. */
export function isContentBearingField(field: string): boolean {
  return CONTENT_BEARING_FIELDS.has(field.toLowerCase());
}

/** True when a declared canonical normalization may rewrite this field. */
export function isNormalizableField(field: string): boolean {
  return NORMALIZABLE_FIELDS.has(field.toLowerCase());
}
