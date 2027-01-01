---
title: Propagate request context via AsyncLocalStorage
impact: HIGH
impactDescription: Threading `requestId` and `userId` through every function signature is a maintenance disaster; AsyncLocalStorage carries them implicitly with type safety.
domain: backend
tags: observability, async-local-storage, request-context, tracing
---

## Propagate request context via AsyncLocalStorage

Every log line, every metric, every traced call, every error report should carry the request ID, user ID, and service name automatically. Threading those values through 15 layers of function arguments is unmaintainable. `AsyncLocalStorage` (Node 14+) is the right primitive — and it deserves a typed wrapper.

**Incorrect (context threaded by hand, missed everywhere):**

```typescript
async function createOrder(ctx: { requestId: string; userId: UserId }, dto: CreateOrderDto) {
  log.info('creating order', { requestId: ctx.requestId, userId: ctx.userId });
  const item = await fetchItem(ctx, dto.itemId);  // every call needs ctx
  // ...
}
```

Anyone who forgets to thread `ctx` writes a log line with no request ID. The aggregator can't correlate.

**Correct (typed AsyncLocalStorage, set once per request):**

```typescript
// src/context.ts
import { AsyncLocalStorage } from 'node:async_hooks';
import type { UserId } from './ids';

export interface RequestContext {
  readonly requestId: string;
  readonly service:   string;
  readonly version:   string;
  readonly userId?:   UserId;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const runWithContext = <T>(ctx: RequestContext, fn: () => Promise<T>): Promise<T> =>
  storage.run(ctx, fn);

export const getContext = (): RequestContext => {
  const ctx = storage.getStore();
  if (!ctx) throw new Error('No request context — did you forget runWithContext?');
  return ctx;
};

export const tryGetContext = (): RequestContext | undefined => storage.getStore();

export const updateContext = (patch: Partial<RequestContext>): void => {
  const current = getContext();
  Object.assign(current, patch);  // safe: same scope, fresh object every request
};
```

**Use at the request boundary:**

```typescript
// middleware
app.use((req, _res, next) => {
  const ctx: RequestContext = {
    requestId: req.headers['x-request-id'] ?? crypto.randomUUID(),
    service:   env.SERVICE_NAME,
    version:   env.APP_VERSION,
  };
  runWithContext(ctx, () => { next(); return Promise.resolve(); });
});

// inside auth middleware, after verifying token
updateContext({ userId: session.userId });
```

**Use deep in the stack — no threading needed:**

```typescript
async function createOrder(dto: CreateOrderDto): Promise<Order> {
  const { requestId, userId } = getContext();
  log.info('creating order', { requestId, userId });
  // ...
}
```

**Logger integration:** make the logger's child binding pick up the context automatically.

```typescript
// src/logger.ts (Pino)
import pino from 'pino';
import { tryGetContext } from './context';

const base = pino({ level: env.LOG_LEVEL });

export const log = new Proxy(base, {
  get(target, prop, receiver) {
    const fn = Reflect.get(target, prop, receiver);
    if (typeof fn !== 'function') return fn;
    return (msg: string, extra?: Record<string, unknown>) =>
      fn.call(target, { ...tryGetContext(), ...extra }, msg);
  },
});
```

Now `log.info('order created', { orderId })` automatically includes `requestId`, `userId`, `service`, `version` — no caller plumbing.

**Where this rule does NOT apply:**

- Worker scripts and CLI tools where there's no concept of a "request" — use a single global context object instead.
- Code paths that intentionally span requests (background queue consumers) — start a new context per job, never inherit from the producer.
- Performance-critical hot loops where the `getStore()` call is measurably expensive (rare; ALS is cheap).

**Two failure modes to avoid:**

1. **Reading context outside any `runWithContext`** — throws or returns undefined. Always wrap entry points.
2. **Capturing the context in a long-lived closure** — the closure sees a snapshot, not the live store. If you need the *current* context across awaits, call `getContext()` inside the async work, not at the top.

**Pair with `be-typed-logging-context.md`** — the typed `LogContext` schema *is* the `RequestContext` schema; reuse the type.
