---
title: Logger takes a typed `LogContext`
impact: MEDIUM
impactDescription: Free-form log fields drift in name and shape, making aggregation and alerting unreliable.
domain: backend
tags: observability, logging, structured-logs, context
---

## Logger takes a typed `LogContext`

Logs are read by humans during incidents and by aggregators always. Both depend on consistent field names. A typed log context turns "let's hope everyone uses `userId`, not `user_id` or `uid`" into a compiler-checked invariant.

**Incorrect (drift one log line at a time):**

```typescript
log.info('order created', { user: req.user.id, orderId: o.id, total: o.total });
log.info('payment ok',    { uid: req.user.id, oid: o.id, amount: o.total });
log.info('shipped',       { userId: u, order_id: o.id });
```

The aggregator sees three different schemas. Alerts that filter on `userId` miss two of the three.

**Correct (the context type *is* the schema):**

```typescript
// src/logging.ts
export type LogContext = {
  // request-scoped (set by middleware, propagated automatically)
  requestId:   string;
  service:     string;
  version:     string;
  // optional domain-scoped
  userId?:     UserId;
  orgId?:      OrgId;
  // optional event-scoped
  event?:      string;
  durationMs?: number;
};

export interface Logger {
  trace(msg: string, ctx?: Partial<LogContext>): void;
  debug(msg: string, ctx?: Partial<LogContext>): void;
  info (msg: string, ctx?: Partial<LogContext>): void;
  warn (msg: string, ctx?: Partial<LogContext>): void;
  error(msg: string, ctx?: Partial<LogContext> & { err?: unknown }): void;
}
```

In handlers / services, the request-scoped fields are pre-bound (e.g. via `pino`'s child loggers or `AsyncLocalStorage`):

```typescript
log.info('order created', { event: 'order.created', userId: u.id });
// emitted: { ts, level, msg, requestId, service, version, event, userId }
```

**Reinforcing rules:**

- **No PII / secrets** in `LogContext`. Brand-typed `Email` should serialize as a hash or be omitted; tokens never go to logs.
- **Log levels carry meaning**: `error` = a human should look; `warn` = unusual but recovered; `info` = state change you care about; `debug` = volume you can afford only in dev; `trace` = mostly silent.
- **Don't log inside loops** without rate limiting. Cardinality explosions are a real bill.
- **Bound the dimensions** in metrics labels too — see `references/zod-recipes.md` for an example pattern that uses Zod to enforce a closed set of label values.

When an incident hits, the team grep-greps for one field name across every service. This rule makes that grep work.
