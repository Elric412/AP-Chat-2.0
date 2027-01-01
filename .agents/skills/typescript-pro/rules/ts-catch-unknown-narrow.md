---
title: Catch as `unknown` and narrow with `instanceof`
impact: HIGH
impactDescription: `catch (e: any)` re-introduces the disease this skill exists to cure. `unknown` forces a deliberate narrowing.
domain: shared
tags: error-handling, catch, unknown, narrowing
---

## Catch as `unknown` and narrow with `instanceof`

With `useUnknownInCatchVariables: true` (in the skill's tsconfig presets), every `catch` clause receives `unknown`. This is on purpose: a thrown value can be *anything* — an `Error`, a `string`, a Zod issue, a Stripe error class, `null`, even a number. Treating it as `any` silently propagates that anything-ness everywhere.

**Incorrect (the lazy assertion):**

```typescript
try {
  await saveOrder(dto);
} catch (e: any) {                    // ❌ disabled type checking from here on
  log.error('save failed', { msg: e.message }); // crashes if e is a string
}
```

**Correct (narrow before use):**

```typescript
try {
  await saveOrder(dto);
} catch (e: unknown) {
  if (e instanceof AppError) {
    return res.status(e.statusCode).json({ error: e.code, message: e.message });
  }
  if (e instanceof ZodError) {
    return res.status(400).json({ error: 'VALIDATION_FAILED', fields: e.flatten().fieldErrors });
  }
  if (e instanceof Stripe.errors.StripeCardError) {
    return res.status(402).json({ error: 'CARD_DECLINED', message: e.message });
  }
  // unknown — log full detail (incl. cause), return generic message
  log.error('Unhandled exception', { err: serializeUnknown(e) });
  return res.status(500).json({ error: 'INTERNAL', message: 'Internal Server Error' });
}
```

**The serializer pattern** — extract whatever's safe from an unknown thrown value:

```typescript
export function serializeUnknown(e: unknown): Record<string, unknown> {
  if (e instanceof Error) {
    return {
      name: e.name,
      message: e.message,
      stack: e.stack,
      cause: e.cause ? serializeUnknown(e.cause) : undefined,
    };
  }
  if (typeof e === 'object' && e !== null) {
    try { return JSON.parse(JSON.stringify(e)) as Record<string, unknown>; }
    catch { return { repr: String(e) }; }
  }
  return { repr: String(e) };
}
```

Put this in `src/utils/serialize-unknown.ts` once. Use it everywhere a logger needs to ingest an `unknown` error.

**The "hierarchy first" rule:** narrow from most-specific to least-specific. Specific error classes (`AppError`, `ZodError`, `StripeCardError`) before `Error`, before `unknown`. The generic catch is the last branch, not the first.

**Where this rule does NOT apply:**

- Top-level `process.on('uncaughtException', ...)` and `process.on('unhandledRejection', ...)` — narrowing there is for logging only; the process will (and should) terminate.
- `AbortError` from `fetch` — separate handling, expected.
