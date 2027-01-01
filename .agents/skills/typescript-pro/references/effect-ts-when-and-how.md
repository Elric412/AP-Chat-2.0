# Effect-TS — When, Why, and How

Effect is the most ambitious TypeScript ecosystem of the last few years. It's also the steepest onramp. The skill's default is **not** Effect — but for the right codebase, it's the senior-grade choice.

> **Heuristic:** If your codebase has fewer than ~20k lines and minimal async/concurrent complexity, Effect is overkill. If it has 50k+ lines, lots of fallible async, complex resource management, or already-painful try/catch ladders, Effect pays for itself.

---

## What Effect actually gives you

| Capability | Plain TS | Effect |
|------------|----------|--------|
| Track failure in the type signature | `Result<T, E>` | `Effect<T, E, R>` (R = required services) |
| Compose async operations | `await` + try/catch ladder | `pipe(eff1, andThen(eff2), catchTag(...))` |
| Cancel mid-flight operations | Manual `AbortController` everywhere | Built-in interruption |
| Retry with backoff, timeout, race | Library + glue code | Composable combinators |
| Dependency injection at the type level | Constructor injection | `Effect<A, E, Service>` — service is a *type* |
| Resource management | `try/finally` or `using` | `Scope` and `acquireRelease` |
| Structured concurrency | `Promise.all` (no cancellation) | `Effect.all` with cancellation, fiber model |

The single biggest selling point: **dependencies are tracked in the type signature**. `Effect<User, NotFound, UserRepo>` means "produces a User, may fail with NotFound, requires a UserRepo to run."

---

## When to reach for Effect

| Signal | Reach for Effect? |
|--------|-------------------|
| Long async pipelines with 3+ fallible operations | ✅ |
| Need cancellation across nested async calls | ✅ |
| Complex resource management (transactions, locks, streams) | ✅ |
| Heavy use of retry/backoff/timeout | ✅ |
| Streaming data processing | ✅ (Effect Stream is excellent) |
| Team is comfortable with functional patterns | ✅ |
| Small CRUD app, simple async, few fallible paths | ❌ |
| Team unfamiliar with FP, tight deadline | ❌ |
| Library author (Effect locks consumers in) | ❌ unless Effect is your audience |
| Want to share types with non-TS clients | ❌ |

---

## A taste of Effect

```ts
import { Effect, pipe } from 'effect';

const getUser = (id: UserId) =>
  pipe(
    db.users.findById(id),
    Effect.flatMap(u => u
      ? Effect.succeed(u)
      : Effect.fail({ _tag: 'NotFound' as const })),
    Effect.timeout('5 seconds'),
    Effect.retry({ times: 3, schedule: Effect.exponential('100 millis') }),
  );

// Run it
const result = await Effect.runPromise(getUser(userId));
```

Compare to the imperative version: same behavior would need a `try/catch` for the not-found, a manual `Promise.race` for the timeout, and a hand-rolled retry loop. The Effect version composes those concerns.

---

## The migration strategy

If you're going to adopt Effect on an existing codebase, do it incrementally:

1. **Start with one module** — typically the one with the most painful try/catch ladders.
2. **Define the service interfaces** — Effect's `Context.Tag` system lets you describe dependencies as types.
3. **Convert one fallible function at a time** — wrap existing async functions with `Effect.tryPromise`.
4. **Don't try to convert the world.** A mixed Effect / non-Effect codebase is fine; the conversion at the boundary is one `Effect.runPromise` call.

---

## What it costs

- **Onboarding time.** A new engineer needs ~2-4 weeks to be productive. Plan for it.
- **Reading curve.** Type errors in deep pipelines can be hard to parse.
- **Lock-in.** Once a module is Effect, downstream callers either run it via `runPromise` (giving up the type-level dependency tracking) or also become Effect.
- **Bundle size.** ~50–150 KB depending on which combinators you import. Tree-shakes well; still a real cost on the edge.

---

## Effect Schema vs Zod

Effect ships its own schema validator. If you're already on Effect, use Effect Schema — same ecosystem, native integration. If you're not, Zod's the default per `references/library-decision-matrix.md`.

```ts
// Effect Schema
import * as S from '@effect/schema/Schema';
const User = S.Struct({ id: S.UUID, email: S.String });
type User = S.Schema.Type<typeof User>;
```

Same shape as Zod conceptually; ergonomics differ.

---

## When the user asks "should we adopt Effect?"

Don't sell it. Ask:

> "Two questions: (1) Do you have async error-handling pain you'd describe as 'real'? (2) Are you ready to invest a couple of weeks per engineer for the team to get fluent?"

If both yes → suggest piloting it on one module.
If either no → recommend `Result<T, E>` + neverthrow as the cheaper alternative.

This is one of the rare cases where the wow-default is *restraint*: don't add Effect just because it's interesting. The user is better served by the right defaults at the right scale.
