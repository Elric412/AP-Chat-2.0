---
title: Custom error classes carry a discriminant code
impact: MEDIUM-HIGH
impactDescription: Generic `Error` thrown across a boundary loses all routing information; a discriminant lets HTTP/UI layers respond exhaustively.
domain: shared
tags: error-handling, errors, discriminated-union, classes
---

## Custom error classes carry a discriminant code

If you must throw (see `val-result-types.md` for when to *not*), throw a typed class with a literal `code` discriminant. The HTTP layer (or UI) can then route exhaustively, with `assertNever` catching unhandled cases at compile time.

**Incorrect (everything is `Error`):**

```typescript
throw new Error('User not found');
throw new Error('Forbidden');
throw new Error('Validation failed');

// in the global handler
catch (e: any) {
  res.status(500).send(e.message); // or some grim string-match logic
}
```

**Correct (typed hierarchy with codes):**

```typescript
// src/errors.ts
export type ErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'VALIDATION_FAILED'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'INTERNAL';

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

export const NotFound       = (msg = 'Not found') =>
  new AppError({ code: 'NOT_FOUND', statusCode: 404, message: msg });
export const Forbidden      = (msg = 'Forbidden') =>
  new AppError({ code: 'FORBIDDEN', statusCode: 403, message: msg });
export const ValidationFail = (details: Record<string, unknown>) =>
  new AppError({ code: 'VALIDATION_FAILED', statusCode: 400, message: 'Validation failed', details });
```

```typescript
// global error handler — exhaustive routing
function errorHandler(err: unknown, req: Request, res: Response) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: err.code,
      message: err.message,
      details: err.details,
    });
  }
  log.error('Unhandled exception', { err });
  res.status(500).json({ error: 'INTERNAL', message: 'Internal Server Error' });
}
```

**Two reinforcing details:**

1. **Always pass `cause`** when wrapping a lower-level error. This preserves the chain for logs without leaking it to the response.
2. **Never put PII in `details` that might end up in a response.** Treat `details` as client-visible. Anything sensitive belongs only in logs.

**Pair with Result types where it shines:**

- Throw `AppError` only from infrastructure-level failures or programmer-error paths.
- Use `Result<T, AppError>` (or a more specific error union) for service-layer outcomes. The two patterns coexist — they're not in conflict.
