# TypeScript Versions Cheat Sheet (5.0 → 5.7)

Modern TypeScript moves fast. This is the practical reference for what arrived when, what to reach for, and what to enable.

> Set `"compilerOptions.target": "ES2023"` and a TS version >= 5.5 unless there's a reason not to.

---

## TypeScript 5.0 (March 2023)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **`const` type parameters** (`<const T>`) | Preserve literal types in inference | DSL-like APIs, builders, schema descriptors |
| **All decorators (Stage 3)** | ECMAScript decorators without flags | NestJS, TypeORM, MikroORM, Stencil |
| **Multiple `extends` configs** | `"extends": ["./base.json", "./other.json"]` | Monorepos sharing partial configs |
| **`--moduleResolution bundler`** | Match what Vite/esbuild do | Vite, Next.js, Remix |
| **Faster compiler** | ~20% smaller, ~10–25% faster build | Just upgrade |

## TypeScript 5.2 (August 2023)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **`using` / `await using`** | Deterministic resource teardown | DB connections, file handles, locks, observers, timers |
| **Symbol.dispose / Symbol.asyncDispose** | Build your own disposable | Custom resources |
| **Inline type-only imports** | `import { type T, useFoo } from './x'` | Type + value mix from one module |
| **Decorator metadata** | `Symbol.metadata` for decorators | Library authors |

## TypeScript 5.3 (November 2023)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **`import attributes`** | `import data from './x.json' with { type: 'json' }` | JSON / WASM modules with explicit types |
| **`switch (true)` narrowing** | Better narrowing in pattern-match-style switches | Style preference |

## TypeScript 5.4 (March 2024)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **`NoInfer<T>`** | Anchor inference to a single position | Generic functions where one argument shouldn't influence inference |
| **Preserved narrowing in closures** | `if (x !== null) { arr.map(() => x.foo) }` works | Working with closures over narrowed unions |
| **`Object.groupBy` types** | Ergonomic grouping | Data processing |

## TypeScript 5.5 (June 2024)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **Inferred type predicates** | `array.filter(x => x != null)` narrows automatically | Most filter calls — drop the manual `x is T` |
| **Control-flow narrowing on constant indexed accesses** | `obj[k]` narrows when `k` is a const | Lookup-tables-as-constants |
| **`--isolatedDeclarations`** | Enforce that every export has explicit types | Library authoring + parallel build pipelines |
| **JSDoc `@import`** | Type imports in plain `.js` projects | Mixed JS/TS migrations |

## TypeScript 5.6 (September 2024)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **Iterator helpers (`.map`, `.filter` on iterators)** | Lazy iterator pipelines | Large-collection processing where eager arrays are wasteful |
| **Disallowed nullable truthy expressions** (lint-style) | Catches `if (x)` where `x: object \| null` | Sharper boolean discipline |
| **`--noCheck` for fast dev cycles** | Skip type-checking in `--watch` | Hot iteration; CI still type-checks |

## TypeScript 5.7 (November 2024)

| Feature | What it gives you | Reach for it when... |
|---------|-------------------|----------------------|
| **Path rewriting in `--rewriteRelativeImportExtensions`** | `.ts` → `.js` rewriting at compile | Native ESM Node projects |
| **Checks for never-initialized variables** | Catches unused let | Tighter loop |
| **Stable `--isolatedDeclarations`** | Same as 5.5 but production-ready | Library + monorepo speed |

---

## Defaults the skill applies based on TS version

The skill's `assets/tsconfig.*.json` are written for TS 5.5+ (the floor where `verbatimModuleSyntax`, `useUnknownInCatchVariables`, and inferred type predicates all behave as documented). If the user is on an older TS, you have two choices:

1. **Suggest an upgrade.** TS upgrades are nearly free; document the change in the summary.
2. **Generate the older equivalent.** Mostly the same flags, with hand-written `(x): x is T` predicates instead of inferred ones.

If unsure, check `package.json`'s `typescript` devDep and pick.

---

## Reach-for shortcuts (one-liner reminders)

```
Resource cleanup?              `using` + Symbol.dispose
Generic inference too wide?    NoInfer<T>
Literal-type DSL?              <const T>
Filter for non-null?           array.filter(x => x != null)  // TS 5.5+ infers
Mixed type+value import?       import { type T, foo } from './x'
Library author?                --isolatedDeclarations
Many small modules?            project references + composite
Faster type-check in dev?      --noCheck (CI still checks)
```
