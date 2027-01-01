/**
 * One log seam for fail-soft paths.
 *
 * Before this module, a failure that did not end the turn was reported with a
 * bare `console.warn` — 141 call sites across the app, no level control, no
 * redaction, and nothing durable. Errors that reach the user's session now go
 * through here: dev keeps the familiar console output, and a warning/error is
 * also written to the durable error log (which already deduplicates, bounds and
 * redacts) so a reload does not erase the evidence.
 *
 * Deliberately small: this is a seam, not a logging framework. There is no
 * transport, no sampling and no remote sink — the product's privacy promise
 * (nothing leaves the machine) still holds.
 */

import { recordError, redactSecrets } from './error-log';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

function threshold(): number {
  const raw =
    typeof process !== 'undefined' && process.env ? process.env.LOG_LEVEL : undefined;
  const level = raw && raw in LEVELS ? (raw as LogLevel) : 'warn';
  return LEVELS[level];
}

export function log(
  level: LogLevel,
  scope: string,
  message: string,
  error?: unknown,
  context?: Record<string, unknown>,
  /** `record: false` keeps an expected warning out of the user-facing error log. */
  options?: { record?: boolean },
): void {
  if (LEVELS[level] < threshold()) return;

  const text = `[${scope}] ${redactSecrets(message)}`;
  const sink =
    level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  if (error === undefined) sink(text);
  else sink(text, error);

  if ((level === 'warn' || level === 'error') && typeof window !== 'undefined' && options?.record !== false) {
    recordError({
      error,
      source: 'manual',
      severity: level === 'error' ? 'error' : 'warning',
      message: text,
      context: { scope, ...context },
    });
  }
}
