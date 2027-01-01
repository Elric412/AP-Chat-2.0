---
title: Never leave a promise unawaited
impact: CRITICAL
impactDescription: An unhandled promise rejection silently terminates Node processes; in a request handler, it becomes an unhandled error with no stack trace pointing at the cause.
domain: shared
tags: async, promises, error-handling, floating-promise
---

## Never leave a promise unawaited

Every `Promise` you create has exactly two destinies: it's `await`ed (or `.then/.catch`ed), or its rejection is lost. There is no third option. A "fire and forget" call that the team thinks is harmless is one transient error away from a silent crash.

**Incorrect (the silent rejection):**

```typescript
app.post('/users', async (req, res) => {
  saveUser(req.body);              // 💥 promise dropped on the floor
  res.status(201).end();
});

// elsewhere
analytics.track('signup', { userId }); // top-level fire-and-forget
```

If `saveUser` rejects, the response has already been sent, the rejection is unhandled, and (depending on Node's setting) the process may terminate. The HTTP request appears to succeed.

**Correct (every promise is consumed):**

```typescript
app.post('/users', async (req, res) => {
  await saveUser(req.body);
  res.status(201).end();
});

// genuinely fire-and-forget — but with explicit error handling
void analytics.track('signup', { userId }).catch((err) => {
  log.error('analytics dropped', { err });
});
```

Two patterns for "I really do want fire-and-forget":

1. **`void promise.catch(handler)`** — explicit. The `void` operator makes the intent obvious and silences the lint rule.
2. **`queueMicrotask(() => promise.catch(handler))`** — for after-response work in an HTTP handler.
3. **Better still on Next.js / Vercel**: `import { after } from 'next/server'; after(() => analytics.track(...))` — runs *after* the response is sent.

**ESLint rule that enforces this:**

```js
'@typescript-eslint/no-floating-promises': 'error',
'@typescript-eslint/no-misused-promises': 'error',  // catches `if (asyncFn())` etc.
```

Already on in the skill's `assets/eslint.config.mjs`. If you write code without ESLint set up, apply the rule from memory.

**Common floating-promise traps:**

| Trap | Fix |
|------|-----|
| `array.forEach(async item => await save(item))` | `await Promise.all(array.map(item => save(item)))` |
| `if (await checkAndUpdate())` where `checkAndUpdate` returns a promise of side-effect | Same as above — make the async-ness visible |
| `setInterval(async () => { ... })` swallows rejections | Wrap with `try/catch` inside the callback |
| Constructor doing `this.init()` that returns a promise | Constructors can't be async; expose an `async create()` factory |

If you reach for `// eslint-disable-next-line @typescript-eslint/no-floating-promises` more than once a month, your service has an async-discipline problem, not a lint-rule problem.
