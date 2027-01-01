---
title: Keep `tsc` fast — project references, skipLibCheck, incremental
impact: MEDIUM
impactDescription: A 30-second type check on every save is a productivity tax that compounds across a team. Sub-second is achievable with three flags.
domain: shared
tags: performance, tsc, project-references, incremental
---

## Keep `tsc` fast — project references, skipLibCheck, incremental

TypeScript scales well, but only with deliberate configuration. A 50 KLOC monorepo can type-check in seconds with project references — or in 90 seconds without. The difference is three flags and a `tsconfig.json` topology.

**Incorrect (one giant tsconfig — every change retypechecks the world):**

```jsonc
// tsconfig.json (single, root-level)
{
  "compilerOptions": { /* ... */ },
  "include": ["apps/**/*", "packages/**/*"]
}
```

`tsc --noEmit` rebuilds the whole graph on every change.

**Correct (one tsconfig per package, with `composite` and `references`):**

```jsonc
// packages/contracts/tsconfig.json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "composite": true,        // ← REQUIRED for project references
    "declaration": true,
    "declarationMap": true,
    "rootDir": "./src",
    "outDir": "./dist"
  },
  "include": ["src/**/*"]
}

// apps/web/tsconfig.json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { /* app-specific */ },
  "references": [
    { "path": "../../packages/contracts" }
  ]
}

// tsconfig.json (root, just orchestrates)
{
  "files": [],
  "references": [
    { "path": "./apps/web" },
    { "path": "./apps/api" },
    { "path": "./packages/contracts" }
  ]
}
```

Now `tsc --build` only rebuilds packages whose inputs changed. A 1-line change in `apps/web` doesn't retypecheck `apps/api`.

**The three flags everyone should know:**

| Flag | Effect | When to use |
|------|--------|-------------|
| `composite: true` | Enables a package as a project-reference target (forces `declaration: true`) | Every package in a monorepo |
| `incremental: true` | Caches type-check state in `.tsbuildinfo` | Always, in any project |
| `skipLibCheck: true` | Skip type-checking `.d.ts` files of dependencies | Always — third-party `.d.ts` errors aren't yours to fix |

The skill's `tsconfig.*.json` presets already set `incremental: true` and `skipLibCheck: true`. Add `composite: true` whenever the package is referenced from another.

**Diagnose a slow `tsc`:**

```bash
# Show where time is going
npx tsc --noEmit --extendedDiagnostics

# Show generic instantiation costs
npx tsc --noEmit --generateTrace ./trace
# Open ./trace/trace.json in chrome://tracing
```

Look for:
- **High file count** → narrow `include`, exclude tests/build output.
- **Massive `Check Time`** → too many generic instantiations (often from huge utility-type chains).
- **Slow `Resolve Modules`** → check `paths` aliases; use the workspace package name, not deep relative paths.

**Common type-checker performance bugs:**

1. **Recursive types over deep structures** — `DeepPartial<T>` on a 500-key type can generate millions of instantiations. Cap recursion depth or use a runtime approach.
2. **Conditional types over giant unions** — distributive conditionals over a 200-member union do 200 instantiations. Wrap with `[T] extends [U]` to make non-distributive when appropriate.
3. **Re-exporting everything from a barrel** — every consumer rechecks the whole barrel. Use direct imports.
4. **Missing `skipLibCheck`** — type-checking every `.d.ts` in `node_modules` is rarely productive.

**The `--noCheck` escape hatch (TS 5.6+):**

```bash
# Skip type-checking in dev builds for faster iteration
tsc --noCheck
```

CI still runs full `tsc --noEmit`. Use sparingly; type errors should still be visible during dev (rely on the IDE's language server in this case).

**Where the rule does NOT apply:**

- **Tiny projects** (under ~50 files) — simpler config wins.
- **Single-package apps** — project references add ceremony; `incremental: true` alone is enough.

**Reinforcing tooling:**

- Turbo / Nx for cross-package caching that combines with project references.
- `tsc --build --watch` for incremental dev type-checking.
- `tsserver`'s memory cap (`TSS_MAX_OLD_SPACE_SIZE`) for huge monorepos.

**Wow factor:** when scaffolding a new monorepo, set up project references from day one. Refactoring later is doable but tedious; doing it right at the start is free.

**Pair with `arch-shared-types-package.md`** for the monorepo layout and `references/monorepo-type-sharing.md` for the full setup.
