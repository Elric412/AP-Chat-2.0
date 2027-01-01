# Wow Defaults Catalog

The single canonical list of "things the user didn't ask for but obviously needs." Apply by default; mention in the summary so the user can object.

> **Source of the wow.** When a senior engineer adds these without being asked, the user feels: *"I didn't even mention it — it just knew."* That feeling is the product.

---

## Always-on defaults (every TS project)

| Default | Trigger | Add | Why (one sentence) |
|---------|---------|-----|--------------------|
| **Strict tsconfig** | Project has no tsconfig, or tsconfig lacks any strict flag | `assets/tsconfig.{backend,frontend,lib}.json` | Strict mode pays for itself within an hour of writing code. |
| **`noUncheckedIndexedAccess`** | tsconfig missing it | Add to `compilerOptions` | `arr[i]` becomes `T \| undefined` — tells the truth. |
| **`exactOptionalPropertyTypes`** | tsconfig missing it | Add to `compilerOptions` | Distinguishes "absent" from `undefined` — critical for PATCH. |
| **`useUnknownInCatchVariables`** | tsconfig missing it | Add to `compilerOptions` | Forces narrowing of caught values. |
| **`verbatimModuleSyntax`** | tsconfig missing it | Add to `compilerOptions` | Type-only imports become explicit, helping bundlers. |
| **ESLint flat config with `recommended-type-checked`** | No eslint config | `assets/eslint.config.mjs` | Catches floating promises, unsafe assignments, exhaustiveness. |
| **`assertNever` helper** | App has any switch on a discriminated union | `assets/assertNever.ts` → `src/utils/assertNever.ts` | Compile-time exhaustiveness check. |
| **JSDoc on every public export** | Exported function/class with no comment | One-line JSDoc minimum | Travels with the function; AIs and IDEs feed on it. |

## Backend wow defaults

| Default | Trigger | Add | Why |
|---------|---------|-----|-----|
| **Zod env validation** | Code reads `process.env.X` anywhere | Scaffolded `src/env.ts` | Crashes at boot, not at 3am in a request handler. |
| **`AppError` hierarchy** | Code throws `new Error(...)` or has any error path | `assets/errors.ts` → `src/errors.ts` | Typed errors route to HTTP statuses exhaustively. |
| **`Result<T, E>`** | Service has fallible operations | `assets/result.ts` → `src/result.ts` | Failure becomes visible in the type signature. |
| **Branded ID types** | Domain has any identifier (`UserId`, `OrderId`, ...) | `src/ids.ts` with `z.string().uuid().brand<...>()` | `getUser(postId)` becomes a compile error. |
| **Typed validator middleware** | Express/Fastify/Hono with any handler reading body/query/params | `validateBody`, `validateQuery`, `validateParams` factories | Single seam for all input validation. |
| **AsyncLocalStorage request context** | Anything bigger than a hello-world server | `requestId`/`userId` propagation via ALS | Every log line carries the request automatically. |
| **Graceful shutdown handler** | Server with persistent connections (DB, queue) | SIGTERM → drain → close → exit | Zero-downtime deploys, no orphaned connections. |
| **Structured logger** (Pino) with typed `LogContext` | Any non-trivial server | `pino` + `assets/log-context.ts` | Aggregators get one schema; alerts work. |
| **Health endpoint** | Server is deployed somewhere | `GET /healthz` returns 200 + version | Load balancers and observability tooling demand it. |

## Frontend wow defaults

| Default | Trigger | Add | Why |
|---------|---------|-----|-----|
| **Error boundary at app shell** | Any React app | `assets/error-boundary.tsx` → `src/components/ErrorBoundary.tsx` | A crash in a leaf doesn't blank the page. |
| **Suspense at app shell** | Any React app with async work | Wrap `<App />` with `<Suspense fallback={...}>` | Async fallbacks have a place to render. |
| **TanStack Query with Zod-parsed `queryFn`** | Any client-side data fetching | `useTypedQuery` wrapper | Cache holds *validated* data, not "trust me" data. |
| **Form: Zod schema + `zodResolver`** | Any form bigger than a single input | One Zod schema → `zodResolver` + types | Client and server validate against the same code. |
| **`server-only` / `client-only` markers** | Any Next.js / Remix RSC app | `assets/server-only.ts`, `assets/client-only.ts` | Bundler errors loudly when boundaries leak. |
| **Type-only imports for shared types** | Any client bundle | `import type` from shared modules | Erases the import; can't accidentally bundle server code. |
| **Direct imports (no client barrels)** | Any client bundle | Import from source path, not `index.ts` | 200–800 ms tree-shake savings. |
| **Parallel data loading** | Multiple fetches in a page/loader | `Promise.all` or component composition with Suspense | Eliminates the #1 perceived-performance bug. |

## Library / package wow defaults

| Default | Trigger | Add | Why |
|---------|---------|-----|-----|
| **`composite: true` + `declaration: true`** | Publishable library | `assets/tsconfig.lib.json` | Project references and consumers both work. |
| **`sideEffects: false` in package.json** | Pure library | Add field | Tree-shaking actually works. |
| **`stripInternal: true`** | Library has framework-integration helpers | Add to `compilerOptions` | `@internal`-tagged exports stay out of the public `.d.ts`. |
| **Type-level tests** | Library exports generic types | `tsd` or `expect-type` in tests | Contracts caught at CI, not by consumers. |

## Testing wow defaults

| Default | Trigger | Add | Why |
|---------|---------|-----|-----|
| **Vitest with `typecheck` enabled** | Any TS project bigger than a script | `assets/vitest.config.ts` | Type-level tests run alongside unit tests. |
| **One happy-path + one edge-case test per new function** | Any non-trivial function added | Author tests in same PR | The cheapest place to catch the bug. |

## Docs wow defaults

| Default | Trigger | Add | Why |
|---------|---------|-----|-----|
| **`README.md` with run + verify commands** | New project | One-screen README | The user comes back tomorrow and forgets how to start it. |
| **`CHANGELOG.md`** | Project has any user other than the author | Keep-a-Changelog format | Future maintainers (incl. the same model) need history. |

---

## How to use this catalog

1. After Phase 1 (Capture Intent), scan this list with the project shape in mind.
2. Mark every applicable default in your internal spec under "WOW DEFAULTS APPLIED".
3. In Phase 4, add them all.
4. In the Phase 5 summary, list them under "I also added (without you asking, because…)" with the one-sentence "Why".

**Override**: if the user says *"minimum viable, no extras"*, drop the wow defaults but mention them once with a short opt-back-in offer:

> "I kept this minimal as you asked. If you ever want it, the things I'd normally add are: a Zod-validated env file, a typed error boundary, and an `AppError` hierarchy. Say the word."
