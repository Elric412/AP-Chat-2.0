/**
 * Result<T, E> — make failure a value, not an exception.
 *
 * Reserve `throw` for *programmer errors* (invariant violations).
 * For *expected failures* (not-found, validation, third-party rejection),
 * return a Result so the failure is visible in the type signature.
 */

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export const isOk = <T, E>(r: Result<T, E>): r is { ok: true; value: T } => r.ok;
export const isErr = <T, E>(r: Result<T, E>): r is { ok: false; error: E } => !r.ok;

/**
 * Map the success value of a Result without unwrapping the failure case.
 */
export function mapResult<T, U, E>(r: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return r.ok ? ok(fn(r.value)) : r;
}

/**
 * Chain a Result-returning function on the success of another.
 */
export function andThen<T, U, E1, E2>(
  r: Result<T, E1>,
  fn: (value: T) => Result<U, E2>,
): Result<U, E1 | E2> {
  return r.ok ? fn(r.value) : r;
}

/**
 * Map the error of a Result while preserving success.
 */
export function mapErr<T, E1, E2>(r: Result<T, E1>, fn: (error: E1) => E2): Result<T, E2> {
  return r.ok ? r : err(fn(r.error));
}

/**
 * Wrap a throwing async function as a Result-returning one.
 * Use when you must integrate with a library that throws.
 */
export async function tryAsync<T, E = Error>(
  fn: () => Promise<T>,
  onError: (cause: unknown) => E = (cause) => cause as E,
): Promise<Result<T, E>> {
  try {
    return ok(await fn());
  } catch (cause) {
    return err(onError(cause));
  }
}

/**
 * Wrap a throwing sync function as a Result-returning one.
 */
export function trySync<T, E = Error>(
  fn: () => T,
  onError: (cause: unknown) => E = (cause) => cause as E,
): Result<T, E> {
  try {
    return ok(fn());
  } catch (cause) {
    return err(onError(cause));
  }
}
