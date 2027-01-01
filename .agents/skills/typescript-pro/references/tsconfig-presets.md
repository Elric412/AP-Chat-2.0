# tsconfig Presets — Annotated

Three production-grade presets for the most common TypeScript project shapes. All three share the same strictness baseline; they differ in module/target/JSX settings.

The actual files live in `assets/tsconfig.backend.json`, `assets/tsconfig.frontend.json`, `assets/tsconfig.lib.json`.

---

## The non-negotiable strictness baseline

Every preset starts with this. **Always.** Even for hello-world. Even for "just a script."

```jsonc
{
  "compilerOptions": {
    /* — strictness — */
    "strict": true,                          // turns on all the Big Nine
    "noUncheckedIndexedAccess": true,        // arr[i] is T | undefined, not T
    "exactOptionalPropertyTypes": true,      // distinguishes absent from undefined
    "noImplicitOverride": true,              // require `override` keyword
    "noFallthroughCasesInSwitch": true,      // fall-through requires explicit comment
    "noImplicitReturns": true,               // every code path returns
    "useUnknownInCatchVariables": true,      // catch (e: unknown), not any

    /* — module hygiene — */
    "verbatimModuleSyntax": true,            // forces import/import-type discipline
    "isolatedModules": true,                 // each file transpilable alone
    "esModuleInterop": true,                 // CommonJS interop
    "forceConsistentCasingInFileNames": true,// macOS vs Linux filename gotcha
    "skipLibCheck": true                     // don't lint third-party d.ts files
  }
}
```

### Why these matter

- **`noUncheckedIndexedAccess`** — without this, `process.env.X` looks like a `string` but is actually `string | undefined`. With it, the type tells the truth and you're forced to handle absence.
- **`exactOptionalPropertyTypes`** — distinguishes `{ x: undefined }` from `{}`. Critical for PATCH semantics where `undefined` may mean "don't change."
- **`verbatimModuleSyntax`** — makes `import { Foo }` always a value import; types must use `import type`. Catches type-only imports being accidentally bundled.
- **`useUnknownInCatchVariables`** — catch clauses get `unknown`, not `any`. Forces explicit narrowing of errors.

---

## Backend preset (Node.js, Deno-via-NodeNext, Bun)

```jsonc
// assets/tsconfig.backend.json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],

    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "resolveJsonModule": true,

    "outDir": "./dist",
    "rootDir": "./src",
    "declaration": false,
    "sourceMap": true,
    "incremental": true,

    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitReturns": true,
    "useUnknownInCatchVariables": true,

    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,

    "paths": {
      "@/*": ["./src/*"]
    }
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "**/*.test.ts"]
}
```

**Notes:**

- `module: "NodeNext"` requires explicit `.js` extensions in import specifiers (yes, even when importing `.ts` source). This is the modern, no-surprise mode.
- `target: "ES2023"` is fine for Node 20+; bump to `ES2024` once Node 22 is your floor.
- For runtime tools that don't need a build step (`tsx`, `bun run`, `deno`), keep this config but use the runtime's built-in transpilation in dev. The config still drives type-checking via `tsc --noEmit`.

---

## Frontend preset (React + Vite or Next.js)

```jsonc
// assets/tsconfig.frontend.json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],

    "module": "ESNext",
    "moduleResolution": "Bundler",          // Vite, esbuild, Next.js
    "resolveJsonModule": true,
    "allowImportingTsExtensions": false,    // keep `.js` in specifiers for clarity

    "jsx": "preserve",                      // Next.js / Vite handle the transform
    "noEmit": true,                         // bundler builds; tsc only typechecks

    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitReturns": true,
    "useUnknownInCatchVariables": true,

    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,

    "paths": {
      "@/*": ["./src/*"]
    }
  },
  "include": ["src/**/*", "next-env.d.ts", ".next/types/**/*.ts"],
  "exclude": ["node_modules", ".next", "dist"]
}
```

**Notes:**

- `moduleResolution: "Bundler"` matches what Vite / Next.js / esbuild actually do at build time.
- `jsx: "preserve"` lets the bundler do the JSX transform (React 17+ runtime). For a non-bundler setup, use `"react-jsx"`.
- `noEmit: true` because the bundler emits; `tsc` is only for type-checking and CI gating.
- For Next.js App Router, also add `"plugins": [{ "name": "next" }]` to enable the official type plugin.

---

## Library preset (publishable packages)

```jsonc
// assets/tsconfig.lib.json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023"],

    "module": "NodeNext",
    "moduleResolution": "NodeNext",

    "outDir": "./dist",
    "rootDir": "./src",
    "declaration": true,                    // yes — emit .d.ts for consumers
    "declarationMap": true,                 // map types back to source
    "sourceMap": true,
    "composite": true,                      // enable project references
    "incremental": true,
    "stripInternal": true,                  // hide @internal exports from .d.ts

    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitReturns": true,
    "useUnknownInCatchVariables": true,

    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "**/*.test.ts"]
}
```

**Notes:**

- `declaration: true` + `declarationMap: true` ships `.d.ts` and source-map-aware type navigation to consumers.
- `composite: true` makes this package usable as a TypeScript project reference (pnpm workspace + `tsconfig.json` `references` array elsewhere).
- `stripInternal: true` removes JSDoc-`@internal`-flagged symbols from emitted `.d.ts`. Pair with the `@internal` JSDoc tag on framework-integration helpers you don't want to be public API.

---

## Common adjustments by situation

| If you... | Adjust... |
|-----------|-----------|
| ...build with Babel-only (no `tsc`) | Stick with `isolatedModules: true`; you're already there |
| ...need Node decorators | Add `"experimentalDecorators": true, "emitDecoratorMetadata": true` (NestJS, TypeORM) |
| ...want stricter | Add `"noPropertyAccessFromIndexSignature": true` and `"noUnusedLocals": true` |
| ...ship to old browsers | Lower `target` and add the relevant `lib` polyfills |
| ...use path aliases | Pair `"paths"` with bundler config (Vite `resolve.alias`, Webpack `resolve.alias`, `tsconfig-paths` for Node) |

---

## A doctor's note on `strictNullChecks`

It's part of `strict: true`. Don't disable it. Don't try to "ease into it" by turning it off. The code you write with `strictNullChecks: false` is **not the same code** as the strict version — it's a different language with different invariants. Migrating later is a large refactor. Starting strict and never looking back is the only option a senior team takes.
