/**
 * A failure the UI can act on.
 *
 * Silent degradation is how a research run ended up "succeeding" with no model
 * and a template report: the key was missing, and the executor simply omitted
 * the model. A typed error lets the worker pause the run, store the code, and
 * tell the user exactly what to fix.
 */
export type RunErrorCode =
  | 'CREDENTIALS_MISSING'
  | 'PROVIDER_UNAVAILABLE'
  | 'BUDGET_EXCEEDED'
  | 'NO_SOURCES';

export class RunError extends Error {
  constructor(readonly code: RunErrorCode, message: string) {
    super(message);
    this.name = 'RunError';
  }
}
