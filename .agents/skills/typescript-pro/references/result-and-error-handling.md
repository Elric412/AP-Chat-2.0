# Result Types & Error Handling

The two-track approach used by senior TypeScript teams:

1. **Throw** for *programmer errors* (broken invariants, "this should never happen") — caught by a global handler, logged, surfaced as 500-class failures.
2. **Return `Result<T, E>`** for *expected failures* (not-found, validation, third-party rejection, conflict) — handled exhaustively at the call site.

Mixing these is fine. Conflating them is the bug.

---

## 1. The minimal `Result` type

```ts
// src/result.ts
export type Result<T, E> =
  | { ok: true;  value: T }
  | { ok: false; error: E };

export const ok  = <T>(value: T): Result<T, never> => ({ ok: true,  value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export const isOk  = <T, E>(r: Result<T, E>): r is { ok: true;  value: T } => r.ok;
export const isErr = <T, E>(r: Result<T, E>): r is { ok: false; error: E } => !r.ok;
```

Use this verbatim, or import `neverthrow` if you want the chainable `.map`/`.andThen`/`.mapErr` style.

---

## 2. Defining typed error unions per service

```ts
type GetUserError =
  | { kind: 'not_found' }
  | { kind: 'banned'; userId: UserId }
  | { kind: 'rate_limited'; retryAfterMs: number };

async function getUser(id: UserId): Promise<Result<User, GetUserError>> {
  const user = await db.users.findById(id);
  if (!user)        return err({ kind: 'not_found' });
  if (user.banned)  return err({ kind: 'banned', userId: id });
  return ok(user);
}
```

Each service owns its own error sum type. The HTTP layer maps each variant to a status code via `assertNever`-checked exhaustive switches.

---

## 3. Composing fallible operations

Without a library:

```ts
const userRes = await getUser(id);
if (!userRes.ok) return userRes;
const user = userRes.value;

const ordersRes = await listOrders(user.id);
if (!ordersRes.ok) return ordersRes;
return ok({ user, orders: ordersRes.value });
```

With `neverthrow`:

```ts
import { ResultAsync } from 'neverthrow';

const flow = ResultAsync.fromPromise(getUser(id), e => mapToInfraError(e))
  .andThen(user => listOrders(user.id).map(orders => ({ user, orders })));
```

The chain stops at the first `err`, propagating it through. This is "railway-oriented programming" — short for "branch on failure, otherwise stay on the success rail."

---

## 4. Throwing safely with typed error classes

When a `throw` is the right call (boot failures, library boundaries that demand exceptions), use a typed class hierarchy:

```ts
// src/errors.ts
export type ErrorCode =
  | 'NOT_FOUND' | 'FORBIDDEN' | 'VALIDATION_FAILED'
  | 'CONFLICT'  | 'RATE_LIMITED' | 'INTERNAL';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(opts: {
    code: ErrorCode;
    statusCode: number;
    message: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = 'AppError';
    this.code = opts.code;
    this.statusCode = opts.statusCode;
    this.details = opts.details ? Object.freeze({ ...opts.details }) : undefined;
  }
}

export const NotFound      = (msg = 'Not found')                            => new AppError({ code: 'NOT_FOUND', statusCode: 404, message: msg });
export const Forbidden     = (msg = 'Forbidden')                            => new AppError({ code: 'FORBIDDEN', statusCode: 403, message: msg });
export const Validation    = (details: Record<string, unknown>)             => new AppError({ code: 'VALIDATION_FAILED', statusCode: 400, message: 'Validation failed', details });
export const Conflict      = (msg = 'Conflict')                             => new AppError({ code: 'CONFLICT', statusCode: 409, message: msg });
export const RateLimited   = (retryAfterMs: number)                         => new AppError({ code: 'RATE_LIMITED', statusCode: 429, message: 'Too many requests', details: { retryAfterMs } });
export const Internal      = (msg = 'Internal Server Error', cause?: unknown) => new AppError({ code: 'INTERNAL', statusCode: 500, message: msg, cause });
```

---

## 5. The global error handler

```ts
import { ZodError } from 'zod';

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      details: err.details,
    });
  }
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: 'VALIDATION_FAILED',
      message: 'Validation failed',
      fields: err.flatten().fieldErrors,
    });
  }
  // unknown error — log full detail (incl. stack), return generic message
  log.error('Unhandled exception', { err, requestId: req.id });
  res.status(500).json({ error: 'INTERNAL', message: 'Internal Server Error' });
}
```

Note the asymmetry: server logs get *everything*, the client response gets a sanitized subset.

---

## 6. Exhaustive error-to-HTTP mapping

When you return `Result<T, E>` and need to map `E` to an HTTP status, do it exhaustively:

```ts
function mapGetUserError(e: GetUserError, res: Response): Response {
  switch (e.kind) {
    case 'not_found':    return res.status(404).json({ error: 'NOT_FOUND' });
    case 'banned':       return res.status(403).json({ error: 'FORBIDDEN', message: 'Account banned' });
    case 'rate_limited': return res.status(429).set('Retry-After', String(e.retryAfterMs / 1000)).end();
    default:             return assertNever(e);
  }
}
```

Adding a new variant to `GetUserError` breaks compilation here — the only place that must update.

---

## 7. The "wrap a throwing API" recipe

A lot of libraries throw. Wrap them at the boundary so your domain code can stay in `Result` land:

```ts
async function safeStripeCharge(args: ChargeArgs): Promise<Result<Charge, StripeError>> {
  try {
    return ok(await stripe.charges.create(args));
  } catch (e) {
    if (e instanceof Stripe.errors.StripeCardError) {
      return err({ kind: 'card_declined', message: e.message });
    }
    if (e instanceof Stripe.errors.StripeRateLimitError) {
      return err({ kind: 'rate_limited' });
    }
    throw e; // unknown — propagate to global handler
  }
}
```

Three rules in this recipe: catch only the errors you understand; convert known errors to typed `Result`s; let truly unknown errors throw so they reach the global handler.

---

## 8. Avoiding common pitfalls

- **Don't `throw new Error('Not found')` then `catch` and string-match the message.** That's a runtime stringly-typed protocol. Use a class.
- **Don't return `null` to mean "error".** It collapses three failure modes into one and forces the caller to invent reasons.
- **Don't catch `any` and rethrow.** Use `unknown` and narrow with `instanceof`.
- **Don't put PII in `details`.** It travels to the client. Anything sensitive belongs only in logs.
- **Don't forget `cause`.** When wrapping a low-level error in an `AppError`, pass it as `cause` so the chain survives in logs.
