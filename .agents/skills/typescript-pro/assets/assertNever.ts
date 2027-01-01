/**
 * assertNever — compile-time exhaustiveness check for discriminated unions.
 *
 * Place at the `default` of every switch over a union. If a new variant is added,
 * `x` is no longer `never`, and the call fails to compile — pointing at the exact
 * line that needs updating.
 *
 * Runtime behavior: throws with a stringified payload. The throw is a safety net;
 * the value of this function is the *compile-time* guarantee.
 */

export function assertNever(x: never, message = 'Unhandled union variant'): never {
  let payload: string;
  try {
    payload = JSON.stringify(x);
  } catch {
    payload = String(x);
  }
  throw new Error(`${message}: ${payload}`);
}
