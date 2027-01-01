# Library Decision Matrix

When the user (or you) needs to pick between alternatives, this is the table. Defaults are biased toward "the safest choice for someone who hasn't profiled yet."

---

## Schema validation

| Need | Pick | Reasoning |
|------|------|-----------|
| Default | **Zod 4** | Mainstream, schema-first, ecosystem, perf parity with most alternatives |
| Edge runtime / bundle-sensitive | Valibot or `@zod/mini` | 60–90% bundle reduction |
| Already on Effect-TS | Effect Schema | Native integration |
| Profiling shows parser as #1 hot path | ArkType | Often the fastest at runtime |
| OpenAPI-driven | TypeBox or Zod + `@asteasolutions/zod-to-openapi` | Schema → OpenAPI generation |
| Form validation only | Zod (with `@hookform/resolvers`) | RHF integration |

## ORM / query layer

| Need | Pick | Reasoning |
|------|------|-----------|
| Default for new Postgres apps | **Drizzle** | TS-first, SQL-like, low-magic, fast |
| Schema-driven, multiple DBs, big team | Prisma | Mature ecosystem, good DX, slower cold start |
| Hand-written SQL is the priority | Kysely | Type-safe query builder, minimal abstraction |
| Edge runtime (Workers, Vercel Edge) | Drizzle (with HTTP driver) | Smallest bundle, edge-compatible |
| Document store | Mongoose (TS) or MikroORM | Mature MongoDB integration |
| Read-heavy, analytics | Direct `pg` + Zod parse | Lowest overhead |

## RPC / API style

| Need | Pick | Reasoning |
|------|------|-----------|
| Internal app, one team owns both ends | **tRPC** | End-to-end types, fastest dev loop |
| Public REST API | OpenAPI + Zod (via `zod-to-openapi`) | Industry standard, polyglot clients |
| Multiple clients incl. third-parties | Plain REST with shared `@app/contracts` | Network-as-seam isolation |
| Real-time / streams | Sockets via `socket.io` (typed events) or SSE | Native browser support |
| Performance-critical service-to-service | gRPC (`@bufbuild/protobuf-es`) | Binary protocol, tooling |
| Hate boilerplate, want types-only | tRPC or oRPC | Same idea, modern alternative |

## Error handling style

| Need | Pick | Reasoning |
|------|------|-----------|
| Default | **Hand-rolled `Result<T, E>`** + typed `AppError` for throws | Zero deps, plays with everything |
| Long async pipelines, lots of fallible ops | `neverthrow` | Chainable, ergonomic |
| Significant async/concurrent complexity | `Effect-TS` | Algebraic effects; pays off above ~50 KLOC |
| Just one or two retries needed | `p-retry` for retries; native try/catch otherwise | Don't reach for Effect for a 3-line problem |

## Server framework

| Need | Pick | Reasoning |
|------|------|-----------|
| Default Node.js | **Hono** or **Fastify** | Hono for portability (Node + Edge), Fastify for raw Node perf |
| Decorator-heavy / Java/.NET background | NestJS | Familiar architecture, batteries included |
| Familiarity, ecosystem | Express + Zod middleware | Vast middleware ecosystem |
| Bun-native | Elysia | Fastest on Bun, type-driven |
| Edge runtime (Workers, Vercel Edge) | Hono | Designed for it |

## Testing

| Need | Pick | Reasoning |
|------|------|-----------|
| Default | **Vitest** | Fast, ESM-native, Jest-compatible API, type-check mode built in |
| React component testing | Vitest + React Testing Library | Idiomatic |
| E2E | Playwright | Best-in-class browser automation |
| Type-level tests | `expect-type` (in vitest) or `tsd` | Catches contract drift in CI |
| Property-based | `fast-check` | The only mature option |

## State management (frontend)

| Need | Pick | Reasoning |
|------|------|-----------|
| Default | **TanStack Query for server state + Zustand for client state** | Right tool per dimension |
| Heavy global state | Redux Toolkit | Mature; sometimes the right tool |
| Reactive primitives | Jotai or Valtio | Atom/proxy models |
| RSC-first app | Server-side state + minimal client state | Lean into the framework |
| Forms | React Hook Form + Zod | The combo |

---

## Anti-patterns when picking

- **Choosing by GitHub stars.** Stars don't survive a profiler.
- **Mixing two libraries in the same role.** Two ORMs in one codebase = confusion in every PR.
- **Not benchmarking your hot path.** "ArkType is 100× faster" doesn't matter if validation is 0.1% of your CPU. Profile first.
- **Locking into a framework before knowing the deployment target.** "It's Express" then deploy to Vercel Edge → rewrite.

---

## When the user says "what should I use?"

Don't dump this matrix on them. Ask **one experience-level question** (per `references/intent-capture-playbook.md`), pick the answer, mention the alternatives in one sentence:

> "I'll use Zod for validation — it's the right default. (If you ever care about bundle size on the edge, ask me about Valibot.)"

---

## Zod 3 → Zod 4 migration notes

Since Zod 3.25.0, both Zod 3 and Zod 4 ship in the same package. The breaking changes that matter most:

| Change | Impact | Migration |
|--------|--------|-----------|
| Unified error API | `error.errors` → `error.issues`; `error.flatten()` shape changed slightly | Update error handling code |
| `z.coerce.*` tightened | Some loose coercion now fails | Audit `z.coerce.boolean()` usages — `z.string().transform(s => s === 'true')` is often safer |
| `@zod/mini` for size | Optional smaller distribution | Switch import path; API mostly identical |
| Better narrowing | Often a *positive* change — your types may get tighter | Run `tsc` and fix tightened errors |
| `.default()` and optional interaction | Subtle shape change in inferred types | Check inferred types of any schema using both |

For most app codebases, the migration is mechanical and takes a few hours. For library codebases, audit consumers' Zod versions before bumping.
