# Anti-Pattern Catalog — Quick Lookup

For **review mode**: scan a codebase, spot the smells, report them by impact. This is the single-file lookup table; cross-references point to the full rule.

> Read this file in full when entering review/audit mode. Don't read it during greenfield generation — the rules already cover it.

---

## Tier 1 — CRITICAL (will cause production incidents)

| Smell (what to grep for) | Why it bites | Fix | Rule |
|--------------------------|--------------|-----|------|
| `: any` (type annotation) | Silently disables type checking everywhere downstream | `unknown` + Zod schema or guard | `ts-no-any.md` |
| `as Foo` on `JSON.parse`, `req.body`, `await res.json()` | No runtime check; the lie crashes 3 calls deeper | Replace with Zod schema parse | `ts-no-as-on-external-data.md` |
| `process.env.X!` or `process.env.X as string` | Crashes per-request at 3am, no validation | Centralized `src/env.ts` with Zod | `val-env-validation.md` |
| Unawaited promise (`saveUser(...)` without `await` and not `void`-prefixed) | Silent rejection, possibly process termination | `await` it or `void p.catch(...)` | `ts-no-floating-promises.md` |
| HTTP handler reading `req.body` without validation | Runtime crash on bad client input; potential injection | Zod middleware on every endpoint | `val-validate-at-boundaries.md` |
| Server action reading `formData.get('x') as string` | Same as above; server actions are public endpoints | Zod parse the FormData | `fe-server-action-validation.md` |
| Sequential `await fetchA(); await fetchB();` for independent ops | 2× wall-clock latency for nothing | `Promise.all` | `ts-async-promise-all.md` |
| `for (...) await foo(item)` over independent items | N× round trips | `await Promise.all(items.map(foo))` (with `p-limit` if needed) | `ts-async-promise-all.md` |
| `'use client'` not at the top of a file (or imported into a server component without one) | Server modules leak to the client; potential secret leak | Restructure file boundaries; use `import 'server-only'` | `fe-rsc-boundary.md` |
| Module-level `let currentUser` or similar per-request data | Cross-request data leak under concurrency | AsyncLocalStorage | `be-no-shared-module-state.md` |
| Barrel import in client (`import { X } from '@/ui'` for a single icon) | Pulls thousands of unused modules | Direct import or `optimizePackageImports` | `perf-bundle-barrel-imports.md` |

## Tier 2 — HIGH (real bugs and noticeable user impact)

| Smell | Why it bites | Fix | Rule |
|-------|--------------|-----|------|
| `value!` (non-null assertion) | Crashes at runtime with worse stack trace than a guard | Optional chaining + `??` fallback or guard | `ts-no-non-null-assertion.md` |
| `catch (e: any)` (or `catch (e)` without `useUnknownInCatchVariables`) | All downstream code in the catch block is unsafe | `catch (e: unknown)` + `instanceof` narrowing | `ts-catch-unknown-narrow.md` |
| State as `{ data?, error?, loading? }` (bag of optionals) | Allows `{ data, error }` simultaneously; UI consumers defensive everywhere | Discriminated union with `status` literal | `ts-discriminated-unions.md` |
| `switch (kind)` over a union with no `default: assertNever` | Adding a new variant silently falls through | Add `default: return assertNever(x)` | `ts-never-exhaustiveness.md` |
| `function getUser(id: string)` instead of `id: UserId` | A `PostId` can be passed; data leak waiting to happen | Branded types (`UserId`, etc.) | `ts-branded-types.md` |
| `enum Foo { A = 'a' }` | Emits runtime code, breaks tree-shaking, structural-vs-nominal quirks | `as const` object + derived type | `ts-const-objects-over-enums.md` |
| Mirroring props into state via `useEffect` | Lags one render, causes effect cascades | Derive during render | `fe-derived-state-no-effect.md` |
| Service locator pattern (`container.get<T>('UserService')`) | Hides dependencies; tests must boot the container | Constructor injection | `be-deps-via-constructor.md` |
| `{ success: true, data: ..., code: 200 }` envelope on every response | Restates HTTP; allows contradictory states | Return resource directly; HTTP status carries success | `be-no-redundant-envelopes.md` |
| Component defined inside another component | Remounts on every parent render; loses state | Hoist to module scope | `fe-no-component-in-component.md` |
| Sequential `await` chains in server components / loaders | Page blocked on the slowest call | `Promise.all` or per-island Suspense | `fe-promise-all-data-loading.md` |
| Persistent payload (localStorage, cache, queue) without a version | Next deploy that changes shape silently corrupts users | Discriminated `v: 1 \| 2` schema + migration | `val-version-storage-schemas.md` |
| Server with no SIGTERM handler | Every deploy drops in-flight requests | Graceful shutdown with deadline | `be-graceful-shutdown.md` |
| Webhook / payment handler with no idempotency key | Provider retry → duplicate charge | Typed idempotency-key store | `be-idempotency-keys.md` |

## Tier 3 — MEDIUM-HIGH (code that compiles but isn't senior-grade)

| Smell | Why it bites | Fix | Rule |
|-------|--------------|-----|------|
| Public exported function with inferred return type | Implementation refactor silently changes the public contract | Add explicit return type annotation | `ts-explicit-return-types-public.md` |
| `as Config` on a literal object | Literal types lost; `routes.foo.method` becomes `string` | `as const satisfies Config` | `ts-satisfies-over-as.md` |
| `import { Button } from '@/ui'` (barrel) in client code | Pulls 50 modules to use 1 | Direct import from `@/ui/Button` | `fe-no-barrel-in-client.md` |
| `import { ServerlessFn } from '@/lib/server'` for a type only | Bundler may bundle the runtime side | `import type { ... }` | `fe-type-only-imports.md` |
| `(): string => ...` for builder return type | Loses literal types of the staged builder | `<const T>` or `as const satisfies` | `ts-const-type-parameters.md` |
| `default export` everywhere | IDE rename, find-references, refactor tooling all degrade | Named exports (`export function X` / `export const X`) | `style-named-exports.md` |
| `function f(items, sortFn, multiplier, debug, log)` (5 positional args) | Call site is a riddle | Options object | `style-options-object.md` |
| By-layer folder structure (`controllers/`, `services/`, `models/`) | Every feature scattered across folders | By-feature folders | `arch-feature-folders.md` |

## Tier 4 — MEDIUM (polish, but the team will thank you)

| Smell | Fix | Rule |
|-------|-----|------|
| `function f(x = [])` shared mutable default | `function f(x?: T[]) { x ??= [] }` | `ts-no-mutable-default-params.md` |
| `function f(arr: string[])` when `f` doesn't mutate | `function f(arr: ReadonlyArray<string>)` | `ts-readonly-array-params.md` |
| Hand-written `(x): x is T => x != null` (TS ≥ 5.5) | Drop the predicate; inference handles it | `ts-inferred-type-predicates.md` |
| `try { ... } finally { release() }` for resource cleanup | `using resource = ...` | `ts-using-disposable.md` |
| Generic `<T>` named `T`/`K`/`V` in domain code | `TEntity`, `TId`, `TError` | `style-naming-conventions.md` |
| No JSDoc on public exports | Add `@param`, `@returns`, `@throws` | `style-jsdoc-public-api.md` |

---

## How to scan a codebase (review mode)

1. Run `npx tsc --noEmit` first. Fix Tier 1 / Tier 2 issues the compiler surfaces.
2. Run `eslint . --max-warnings=0` with the skill's config. Fix Tier 1 / Tier 2.
3. Grep for Tier 1 patterns:
   ```
   rg ': any\b'
   rg ' as [A-Z]\w+;' src/      # type assertions on lines ending in ';'
   rg 'process\.env\.\w+!'
   ```
4. Run `madge --circular src/`. Fix any cycles before anything else.
5. Manually scan handlers for missing `validateBody` / `safeParse`.
6. Report by tier. Don't list every Tier 4 issue if Tier 1 issues exist — fix in priority order.

The output of review mode is a *prioritized report*, not a code patch. Patch only when the user asks.
