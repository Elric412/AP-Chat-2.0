---
title: Type external inputs as `unknown` until validated
impact: CRITICAL
impactDescription: Default to distrust at every system boundary; the compiler can't see past them.
domain: shared
tags: type-safety, boundaries, unknown, validation
---

## Type external inputs as `unknown` until validated

Anything that crosses a system boundary — HTTP request, DB row, env var, file read, queue message, third-party SDK return value, `localStorage`, `URL.searchParams` — should land in your code as `unknown`. Then narrow it with a Zod schema (or a hand-written type guard) before use.

This single discipline closes most "production crash" classes at compile time.

**Incorrect (boundary types lying):**

```typescript
app.post('/orders', (req: Request, res: Response) => {
  const body: CreateOrderDto = req.body; // ← lie. req.body is actually any
  await orderService.create(body); // crashes when client sends garbage
});
```

**Correct (validate, then narrow):**

```typescript
app.post('/orders', async (req, res) => {
  const parsed = CreateOrderSchema.safeParse(req.body); // body is `unknown`
  if (!parsed.success) {
    return res.status(400).json({ errors: parsed.error.flatten() });
  }
  await orderService.create(parsed.data); // genuinely typed
  res.status(201).end();
});
```

A reusable middleware version is in `rules/be-typed-middleware.md`.

**Boundary checklist** — every one of these needs a Zod schema:
- HTTP request body / query / params / headers you read
- Response body from external APIs (yes, even "trusted" partners)
- Database rows that came from raw SQL (ORMs that emit types are usually fine, but raw queries are a boundary)
- Environment variables (`process.env`)
- Message queue payloads (Kafka, SQS, BullMQ)
- File contents (especially JSON config or user uploads)
- `localStorage` / `sessionStorage` reads (schemas drift between deploys)
- URL `searchParams`
- Form data before submit

If a value originated outside your TypeScript build, it's `unknown` until proven otherwise.
