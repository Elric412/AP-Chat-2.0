---
title: Per-request data lives in async context, not module scope
impact: HIGH
impactDescription: Module-level mutable variables holding per-request data cause cross-request data leaks under concurrency — a bug class that's invisible in dev and devastating in production.
domain: backend
tags: concurrency, async-local-storage, module-state, data-leak
---

## Per-request data lives in async context, not module scope

A Node.js process serves many requests concurrently. Module-level variables are shared across all of them. Storing per-request data (current user, request ID, locale, tenant) on a module-level variable means request A can read request B's user — a *security* bug, not just a correctness one.

**Incorrect (the catastrophic shortcut):**

```typescript
// src/current-user.ts
export let currentUser: User | null = null; // 💥 shared across every concurrent request

// in middleware
export const authMiddleware = async (req, _res, next) => {
  currentUser = await verifyToken(req.headers.authorization);
  next();
};

// elsewhere
import { currentUser } from './current-user';
log.info('action by', { userId: currentUser?.id });
```

When request A awaits a slow DB call and request B's auth middleware runs in between, A's subsequent code sees B's user. Tests rarely catch this — it requires concurrent load.

**Correct (per-request data in `AsyncLocalStorage`):**

See `be-async-context-tracing.md` for the full pattern. The short version:

```typescript
import { runWithContext, getContext } from './context';

export const authMiddleware = async (req, _res, next) => {
  const user = await verifyToken(req.headers.authorization);
  runWithContext({ ...getContext(), userId: user.id }, () => { next(); return Promise.resolve(); });
};

// elsewhere — sees only this request's user
const { userId } = getContext();
```

**The rule of thumb:**

| Lives in module scope | Lives in async context |
|----------------------|------------------------|
| Configuration (loaded once at boot) | Current user, current org/tenant |
| Shared connection pools (DB, Redis) | Request ID, trace ID |
| Compiled regexes, caches | Locale / timezone for this request |
| Metric registries | Per-request feature-flag overrides |
| Singletons whose state is *stable* across requests | Anything that varies per request |

**Common offenders to look for:**

- `let currentUser: User | null = null` (or any `let` at module scope holding a request-derived value).
- `Map`/`Set` at module scope being read/written per request without keying by request ID.
- Class instances stored as singletons that hold per-request fields (`class RequestContext` with mutable instance state, registered once).
- Globals on `globalThis` for "convenience".

**The detection heuristic:** if you can't answer "what does request B see if it runs while request A is awaiting?" the answer is probably "request A's data."

**Where the rule does NOT apply:**

- Single-threaded background workers that genuinely process one item at a time.
- CLI scripts.
- Build-time tooling.
- Edge-runtime workers where each request is its own isolate (Cloudflare Workers, Vercel Edge) — module state genuinely is per-request there. (But the moment you move to Node.js, the assumption breaks.)

**Reinforcing ESLint rule:**

```js
// no perfect rule exists; lean on code review.
// `prefer-const` over `let` for module-level vars helps a little.
```

**Wow factor:** when a senior engineer joins a codebase and sees `runWithContext(...)` set up at the request boundary, they immediately know the team has thought about concurrency. The absence of module-level mutable state is a strong signal of mature backend code.

**Pair with `be-async-context-tracing.md`** — that rule shows the *how*; this rule shows the *why*.
