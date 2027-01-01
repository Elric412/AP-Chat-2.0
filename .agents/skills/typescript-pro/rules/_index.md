# Rule Index

Rules are grouped by **prefix**. Within each section, sorted by impact (CRITICAL first), then alphabetically.

This index is the model's primary lookup table. Read individual rule files only when you actually need the full bad/good example. **Treat the index itself as enough cue to apply most rules from memory.**

---

## `ts-*` — Type System Discipline (always relevant)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `ts-no-any.md` | CRITICAL | `any` is a type-checking black hole. Use `unknown` and narrow. |
| `ts-no-as-on-external-data.md` | CRITICAL | `as` does no validation. On external data, use a Zod schema. |
| `ts-unknown-at-boundaries.md` | CRITICAL | Default external inputs to `unknown` and narrow only after validation. |
| `ts-no-floating-promises.md` | CRITICAL | A promise without `await` swallows rejections silently. |
| `ts-catch-unknown-narrow.md` | HIGH | `catch (e: unknown)` then narrow with `instanceof` — never `any`. |
| `ts-no-non-null-assertion.md` | HIGH | `!` is a runtime crash waiting to happen. Use guards or fallbacks. |
| `ts-discriminated-unions.md` | HIGH | Model multi-mode states with a literal-tagged union — never with optional fields. |
| `ts-never-exhaustiveness.md` | HIGH | Add an `assertNever` default in every switch over a union. |
| `ts-branded-types.md` | HIGH | Brand domain identifiers so a `UserId` cannot accidentally pass for a `PostId`. |
| `ts-async-promise-all.md` | HIGH | Independent `await`s should run in parallel via `Promise.all`. |
| `ts-await-deferred-until-needed.md` | HIGH | Move `await` into the branch that actually uses the result. |
| `ts-satisfies-over-as.md` | MEDIUM-HIGH | `satisfies` validates without widening; `as` lies. |
| `ts-const-objects-over-enums.md` | MEDIUM-HIGH | `as const` objects beat `enum` for tree-shaking and type clarity. |
| `ts-explicit-return-types-public.md` | MEDIUM-HIGH | Public exports get explicit return types so contracts don't drift. |
| `ts-readonly-array-params.md` | MEDIUM-HIGH | `ReadonlyArray<T>` in params signals "I won't mutate this". |
| `ts-noinfer-helper.md` | MEDIUM-HIGH | `NoInfer<T>` (TS 5.4+) anchors generic inference to the right position. |
| `ts-const-type-parameters.md` | MEDIUM | `<const T>` (TS 5.0+) preserves literal types through inference. |
| `ts-inferred-type-predicates.md` | MEDIUM | `array.filter(x => x != null)` now narrows in TS 5.5+ — lean on it. |
| `ts-using-disposable.md` | MEDIUM | `using` (TS 5.2+) for resources that need deterministic teardown. |
| `ts-readonly-by-default.md` | MEDIUM | Default to `readonly` for shared state, arrays, and config tuples. |
| `ts-template-literal-types.md` | MEDIUM | Template literals for route patterns, event names, key prefixes. |
| `ts-no-mutable-default-params.md` | MEDIUM | `function f(x = [])` shares one array across calls — reach for `?? []` inside. |

## `val-*` — Validation & Error Handling (always relevant when there is I/O)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `val-zod-schema-first.md` | CRITICAL | One Zod schema → both runtime validator and TS type via `z.infer`. |
| `val-validate-at-boundaries.md` | CRITICAL | Validate every HTTP body, query, params, queue payload, file read. |
| `val-env-validation.md` | CRITICAL | Validate `process.env` at startup and fail fast on bad config. |
| `val-result-types.md` | HIGH | Return `Result<T, E>` for fallible operations; reserve `throw` for invariants. |
| `val-error-class-discriminant.md` | MEDIUM-HIGH | Custom error classes carry a `code` discriminant for HTTP routing. |
| `val-validation-library-choice.md` | MEDIUM-HIGH | Default Zod 4. Reach for ArkType/Valibot/Effect Schema only on specific axes. |
| `val-version-storage-schemas.md` | MEDIUM | Persistent payloads (localStorage, cache, queue) carry a version literal. |

## `be-*` — Backend Patterns (Node/Deno/Bun, Express/Fastify/NestJS/Hono/Elysia)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `be-typed-middleware.md` | HIGH | Typed middleware narrows `req` shape so handlers receive validated data. |
| `be-deps-via-constructor.md` | HIGH | Constructor injection over service locators — dependencies must be visible. |
| `be-async-context-tracing.md` | HIGH | `AsyncLocalStorage` for `requestId` / `userId` — typed, propagated automatically. |
| `be-no-shared-module-state.md` | HIGH | Per-request data lives in async context, not module-level vars. |
| `be-graceful-shutdown.md` | MEDIUM-HIGH | SIGTERM → drain in-flight → close connections → exit. |
| `be-idempotency-keys.md` | MEDIUM-HIGH | Webhook/payment handlers dedupe with a typed idempotency-key store. |
| `be-no-redundant-envelopes.md` | MEDIUM-HIGH | Return the resource directly; HTTP status carries success/failure. |
| `be-repository-generic-pattern.md` | MEDIUM | Multi-parameter generics: `Repository<TEntity, TId, TCreate, TUpdate>`. |
| `be-typed-logging-context.md` | MEDIUM | Logger takes a typed `LogContext`; no ad-hoc fields. |

## `fe-*` — Frontend Patterns (React/Next/Remix/Vue/Svelte/Solid)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `fe-rsc-boundary.md` | CRITICAL | Keep `'use client'` / `'use server'` at file boundaries — never sprinkled. |
| `fe-server-action-validation.md` | CRITICAL | Server actions validate inputs with Zod; treat them as public endpoints. |
| `fe-promise-all-data-loading.md` | CRITICAL | Independent fetches go in `Promise.all`; never sequential `await` chains. |
| `fe-suspense-strategic.md` | HIGH | Suspense at the boundary that needs to stream — not the whole page. |
| `fe-discriminated-union-props.md` | HIGH | Component props with mutually exclusive modes use discriminated unions. |
| `fe-zod-rhf-forms.md` | HIGH | Forms: one Zod schema → `zodResolver` + types in a single source. |
| `fe-tanstack-query-typing.md` | HIGH | Parse `queryFn` results with Zod so cache holds validated data. |
| `fe-generic-components.md` | MEDIUM-HIGH | Polymorphic and generic components keep the call-site type-safe. |
| `fe-type-only-imports.md` | MEDIUM-HIGH | `import type` for types in client bundles; helps tree-shaking. |
| `fe-no-barrel-in-client.md` | MEDIUM-HIGH | Barrel files in the client graph bloat bundles; import directly. |
| `fe-no-component-in-component.md` | MEDIUM-HIGH | Defining a component inside another remounts on every render. |
| `fe-derived-state-no-effect.md` | MEDIUM | Derive during render; don't mirror props into state via `useEffect`. |
| `fe-error-boundary-typing.md` | MEDIUM | Ship typed error boundaries + Suspense at the app shell. |

## `arch-*` — Architecture (always relevant for non-trivial apps)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `arch-acyclic-modules.md` | HIGH | Module dependency graph must be a DAG — break cycles via shared types. |
| `arch-domain-boundaries.md` | HIGH | Domain → application → infrastructure dependencies; never the other direction. |
| `arch-feature-folders.md` | MEDIUM-HIGH | Organize by feature, not by layer-of-the-week. |
| `arch-shared-types-package.md` | MEDIUM-HIGH | Frontend and backend share types via a workspace package, not by copy-paste. |

## `perf-*` — Performance (always relevant on client / edge / type-checker)

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `perf-bundle-barrel-imports.md` | CRITICAL | Barrel imports pull thousands of unused modules; use direct imports or `optimizePackageImports`. |
| `perf-as-const-tree-shake.md` | MEDIUM-HIGH | `as const` objects tree-shake; `enum` doesn't. |
| `perf-tsc-fast.md` | MEDIUM | Project references + `skipLibCheck` + `incremental` keep the type-checker pleasant. |

## `style-*` — Writing Style

| Rule | Impact | One-liner |
|------|:-----:|-----------|
| `style-naming-conventions.md` | MEDIUM | PascalCase types, camelCase values, UPPER_SNAKE_CASE constants, descriptive generics. |
| `style-named-exports.md` | MEDIUM | Default exports break refactor tooling. Named exports always. |
| `style-options-object.md` | MEDIUM | Functions with >2 positional args take an options object. |
| `style-jsdoc-public-api.md` | LOW-MEDIUM | Public exports get JSDoc with `@param`, `@returns`, `@throws`. |

---

## How to use this index

1. From the user's task, decide what's in scope (backend / frontend / both / library / config-only / review / migration).
2. Read the row of every rule that matches and apply it from memory.
3. Open the actual `.md` file only if you need the full bad/good example or you're explaining the rule to the user.
4. Never paste a rule's full text into a user-facing reply — the rule shapes the *code*, not the message.
