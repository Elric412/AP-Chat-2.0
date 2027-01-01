/**
 * Error log — one durable record of what broke in this browser.
 *
 * Before this module, failures went to three different places and none of them
 * survived a reload: `console.error` in the React boundary, a swallowed
 * `catch {}` in a repository, and a toast that disappeared after five seconds.
 * Nothing could answer "has this been failing all day?" or "what exactly did
 * the last failure say?".
 *
 * Rules this module enforces:
 *  - recording never throws, even when storage is full or unavailable;
 *  - identical failures collapse into one entry with a count, so a render loop
 *    or a polling endpoint cannot flood the log;
 *  - credentials never reach the log — provider keys and bearer tokens are
 *    redacted before the message, stack or context is stored;
 *  - the log is bounded in memory and on disk, and expires, so it cannot grow
 *    forever on a long-lived tab.
 *
 * Everything here is local-only. Nothing is uploaded.
 */

export type ErrorSeverity = 'warning' | 'error' | 'fatal';

/** Where the failure was observed. Kept coarse so entries stay comparable. */
export type ErrorSource =
  | 'render'
  | 'window'
  | 'promise'
  | 'api'
  | 'storage'
  | 'manual';

export interface ErrorLogEntry {
  id: string;
  /** Stable identity for "the same failure"; identical failures merge. */
  fingerprint: string;
  severity: ErrorSeverity;
  source: ErrorSource;
  name: string;
  message: string;
  stack?: string;
  context?: Record<string, unknown>;
  /** How many times this exact failure has been seen. */
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface ErrorLogInput {
  error?: unknown;
  source: ErrorSource;
  severity?: ErrorSeverity;
  /** Overrides the message derived from `error`. */
  message?: string;
  context?: Record<string, unknown>;
}

export interface ErrorLogSnapshot {
  entries: readonly ErrorLogEntry[];
  unique: number;
  total: number;
  /** Most recent failure, or null when the log is empty. */
  latest: ErrorLogEntry | null;
}

export const ERROR_LOG_STORAGE_KEY = 'byok_error_log_v1';
export const MAX_ERROR_LOG_ENTRIES = 200;
/** Fewer rows on disk than in memory: a reload still explains recent history. */
export const MAX_PERSISTED_ERROR_ENTRIES = 100;
export const ERROR_LOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_MESSAGE_CHARS = 2_000;
const MAX_STACK_CHARS = 4_000;
const MAX_CONTEXT_KEYS = 12;

let entries: ErrorLogEntry[] = [];
let snapshot: ErrorLogSnapshot = { entries, unique: 0, total: 0, latest: null };
let loaded = false;
let installed = false;
let sequence = 0;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

const listeners = new Set<() => void>();
let diagnosticMirror: ((entry: ErrorLogEntry, input: ErrorLogInput) => void) | null = null;

export function registerDiagnosticErrorMirror(
  mirror: ((entry: ErrorLogEntry, input: ErrorLogInput) => void) | null,
): void {
  diagnosticMirror = mirror;
}

/* ── Redaction ───────────────────────────────────────────────────────────── */

/**
 * Patterns for the shapes of secret this app actually handles: provider keys,
 * bearer headers, and credentials passed as query parameters.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '$1-***'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza***'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***'],
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|secret)=)[^&\s]+/gi, '$1***'],
  [
    /\b(api[_-]?key|access[_-]?token|token|secret|password|authorization)\b\s*[:=]\s*["']?[^\s"',}&]{6,}/gi,
    '$1=***',
  ],
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let next = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    next = next.replace(pattern, replacement);
  }
  return next;
}

/* ── Normalisation ───────────────────────────────────────────────────────── */

interface DescribedError {
  name: string;
  message: string;
  stack?: string;
}

/**
 * Turn anything thrown into a name/message/stack triple. A rejection can carry a
 * string, a plain object, or undefined; none of those may crash the logger.
 */
export function describeError(error: unknown): DescribedError {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || 'Unknown error',
      stack: typeof error.stack === 'string' ? error.stack : undefined,
    };
  }
  if (typeof error === 'string') {
    return { name: 'Error', message: error };
  }
  if (error && typeof error === 'object') {
    const candidate = error as { name?: unknown; message?: unknown; stack?: unknown };
    const message =
      typeof candidate.message === 'string' && candidate.message.trim()
        ? candidate.message
        : safeStringify(error);
    return {
      name: typeof candidate.name === 'string' && candidate.name ? candidate.name : 'Error',
      message,
      stack: typeof candidate.stack === 'string' ? candidate.stack : undefined,
    };
  }
  return { name: 'Error', message: String(error) };
}

function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** djb2 — identity only, not a security hash. */
function hash(value: string): string {
  let result = 5381;
  for (let index = 0; index < value.length; index += 1) {
    result = ((result << 5) + result + value.charCodeAt(index)) | 0;
  }
  return (result >>> 0).toString(36);
}

/**
 * Identity is the message, not the call site: a retry that fails twice in the
 * same place and the same failure surfacing from two places are equally noisy
 * to a reader, so both collapse into one counted entry. `source` still keeps a
 * render crash apart from an API failure that happens to share wording.
 */
export function fingerprintError(input: {
  source: ErrorSource;
  name: string;
  message: string;
}): string {
  return hash([input.source, input.name, input.message].join('|'));
}

/* ── Persistence ─────────────────────────────────────────────────────────── */

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    // Access itself throws in private-mode/blocked-storage contexts.
    return null;
  }
}

function isEntry(value: unknown): value is ErrorLogEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<ErrorLogEntry>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.fingerprint === 'string' &&
    typeof entry.message === 'string' &&
    typeof entry.name === 'string' &&
    typeof entry.count === 'number' &&
    typeof entry.firstSeenAt === 'number' &&
    typeof entry.lastSeenAt === 'number' &&
    (entry.severity === 'warning' || entry.severity === 'error' || entry.severity === 'fatal') &&
    typeof entry.source === 'string'
  );
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;

  const store = storage();
  if (!store) return;

  try {
    const raw = store.getItem(ERROR_LOG_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : (parsed as { entries?: unknown })?.entries;
    if (!Array.isArray(rows)) return;

    const cutoff = Date.now() - ERROR_LOG_TTL_MS;
    entries = rows
      .filter(isEntry)
      .filter((entry) => entry.lastSeenAt >= cutoff)
      .slice(0, MAX_ERROR_LOG_ENTRIES);
    recomputeSnapshot();
  } catch {
    // Corrupt payloads are dropped rather than allowed to break startup.
    entries = [];
    recomputeSnapshot();
  }
}

/**
 * Debounced so a burst of failures costs one write, and guarded so a quota
 * error can never escape into the error path itself.
 */
function schedulePersist(): void {
  if (persistTimer !== null) return;
  const write = () => {
    persistTimer = null;
    const store = storage();
    if (!store) return;
    try {
      if (entries.length === 0) {
        store.removeItem(ERROR_LOG_STORAGE_KEY);
        return;
      }
      const payload = JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        entries: entries.slice(0, MAX_PERSISTED_ERROR_ENTRIES),
      });
      store.setItem(ERROR_LOG_STORAGE_KEY, payload);
    } catch {
      // Full or disabled storage: memory still holds the log for this session.
    }
  };

  // `setTimeout` keeps this usable from a render error, where a microtask may
  // not run before the tree unmounts.
  persistTimer = setTimeout(write, 200);
}

/* ── Snapshot + subscription ─────────────────────────────────────────────── */

function recomputeSnapshot(): void {
  let total = 0;
  for (const entry of entries) total += entry.count;
  snapshot = {
    entries,
    unique: entries.length,
    total,
    latest: entries[0] ?? null,
  };
}

function notify(): void {
  recomputeSnapshot();
  schedulePersist();
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A broken subscriber must not stop the others from updating.
    }
  }
}

/** Stable reference until the log changes, as `useSyncExternalStore` requires. */
export function getErrorLogSnapshot(): ErrorLogSnapshot {
  ensureLoaded();
  return snapshot;
}

export function getErrorLog(): readonly ErrorLogEntry[] {
  return getErrorLogSnapshot().entries;
}

export function subscribeErrorLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/* ── Recording ───────────────────────────────────────────────────────────── */

function trimContext(context: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!context) return undefined;
  const keys = Object.keys(context).slice(0, MAX_CONTEXT_KEYS);
  if (keys.length === 0) return undefined;
  const trimmed: Record<string, unknown> = {};
  for (const key of keys) {
    const value = context[key];
    trimmed[key] = typeof value === 'string' ? redactSecrets(value).slice(0, 500) : value;
  }
  return trimmed;
}

/**
 * Record one failure. Returns the entry the failure was merged into, or null if
 * the input could not be represented (never throws).
 */
export function recordError(input: ErrorLogInput): ErrorLogEntry | null {
  try {
    ensureLoaded();

    const described = describeError(input.error);
    const rawMessage = input.message ?? described.message;
    const message = redactSecrets(rawMessage).slice(0, MAX_MESSAGE_CHARS) || 'Unknown error';
    const stack = described.stack
      ? redactSecrets(described.stack).slice(0, MAX_STACK_CHARS)
      : undefined;
    const severity = input.severity ?? 'error';
    const fingerprint = fingerprintError({
      source: input.source,
      name: described.name,
      message,
    });

    const now = Date.now();
    const existingIndex = entries.findIndex((entry) => entry.fingerprint === fingerprint);

    if (existingIndex >= 0) {
      const existing = entries[existingIndex];
      const merged: ErrorLogEntry = {
        ...existing,
        severity: severity === 'fatal' ? 'fatal' : existing.severity,
        message,
        stack: stack ?? existing.stack,
        context: trimContext(input.context) ?? existing.context,
        count: existing.count + 1,
        lastSeenAt: now,
      };
      entries = [merged, ...entries.slice(0, existingIndex), ...entries.slice(existingIndex + 1)];
      notify();
      try {
        diagnosticMirror?.(merged, input);
      } catch {
        // Mirror failure must never affect error-log recording.
      }
      return merged;
    }

    sequence += 1;
    const context = trimContext(input.context);
    const entry: ErrorLogEntry = {
      id: `err_${now.toString(36)}_${sequence.toString(36)}`,
      fingerprint,
      severity,
      source: input.source,
      name: described.name,
      message,
      ...(stack ? { stack } : {}),
      ...(context ? { context } : {}),
      count: 1,
      firstSeenAt: now,
      lastSeenAt: now,
    };

    entries = [entry, ...entries].slice(0, MAX_ERROR_LOG_ENTRIES);
    notify();
    try {
      diagnosticMirror?.(entry, input);
    } catch {
      // Mirror failure must never affect error-log recording.
    }
    return entry;
  } catch {
    return null;
  }
}

/** Remove one failure from the log. */
export function dismissErrorEntry(id: string): void {
  ensureLoaded();
  const next = entries.filter((entry) => entry.id !== id);
  if (next.length === entries.length) return;
  entries = next;
  notify();
}

/** Remove every failure. Storage is cleared too, not just memory. */
export function clearErrorLog(): void {
  ensureLoaded();
  entries = [];
  notify();
}

/** A copy-pasteable report. Redacted already; includes the environment. */
export function exportErrorLog(): string {
  ensureLoaded();
  const report = {
    exportedAt: new Date().toISOString(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
    unique: snapshot.unique,
    total: snapshot.total,
    entries: entries.map((entry) => ({
      ...entry,
      firstSeenAt: new Date(entry.firstSeenAt).toISOString(),
      lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
    })),
  };
  return JSON.stringify(report, null, 2);
}

/** Test seam: forget loaded state, listeners and memory. */
export function resetErrorLogForTests(): void {
  entries = [];
  loaded = false;
  installed = false;
  sequence = 0;
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  listeners.clear();
  recomputeSnapshot();
}

/* ── Global capture ──────────────────────────────────────────────────────── */

function onWindowError(event: ErrorEvent): void {
  // Resource load failures dispatch a plain Event, not an ErrorEvent; they are
  // not JavaScript failures and would drown the log.
  if (!(event instanceof ErrorEvent)) return;
  if (!event.message && !event.error) return;
  recordError({
    error: event.error ?? event.message,
    source: 'window',
    severity: 'error',
    context: {
      filename: event.filename || undefined,
      line: event.lineno || undefined,
      column: event.colno || undefined,
    },
  });
}

function onUnhandledRejection(event: PromiseRejectionEvent): void {
  const input: ErrorLogInput = { error: event.reason, source: 'promise', severity: 'error' };
  if (!(event.reason instanceof Error)) {
    // A rejected non-Error carries no useful shape on its own; name it as a
    // rejection so the log does not read like an uncaught throw.
    input.message = `Unhandled rejection: ${safeStringify(event.reason)}`;
  }
  recordError(input);
}

/**
 * Install the browser-wide listeners once. Idempotent, and a no-op outside a
 * browser so importing this module from a test or the server bundle is safe.
 */
export function installErrorLogging(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  ensureLoaded();
  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
}

export function uninstallErrorLogging(): void {
  if (typeof window === 'undefined') return;
  window.removeEventListener('error', onWindowError);
  window.removeEventListener('unhandledrejection', onUnhandledRejection);
  installed = false;
}
