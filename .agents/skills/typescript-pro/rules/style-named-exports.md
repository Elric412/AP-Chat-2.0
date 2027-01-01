---
title: Prefer named exports over default exports
impact: MEDIUM
impactDescription: Default exports break IDE renames, find-references, and tree-shaking heuristics — every default export is a small tax on every refactor.
domain: shared
tags: style, exports, named-exports, refactoring
---

## Prefer named exports over default exports

Default exports look ergonomic but degrade tooling. The importing file picks the local name, so an IDE rename has to find every importer and update each independently. Default exports also silently allow typos: `import Buton from './Button'` succeeds; the renderer crashes at runtime.

**Incorrect (default export — unstable identity across the codebase):**

```typescript
// Button.tsx
export default function Button(props: ButtonProps) { /* ... */ }

// elsewhere
import Buton from './Button';        // typo — compiles fine
import MyBtn from './Button';        // local renaming — find-refs broken
```

**Correct (named export — one identity, no surprises):**

```typescript
// Button.tsx
export function Button(props: ButtonProps): JSX.Element { /* ... */ }

// elsewhere
import { Button } from './Button';   // typo here is a compile error
```

**Why named exports are better:**

| Concern | Default export | Named export |
|---------|----------------|--------------|
| IDE rename (`Button` → `IconButton`) | Manual at each call site | One operation, all references update |
| Find references | Limited — relies on import binding name | Exact across the project |
| Typos in import name | Silent (caller picks the name) | Compile error |
| Tree-shaking | Most bundlers handle, but heuristics differ | Universal |
| Re-exports | `export { default as Button } from './Button'` (verbose) | `export { Button } from './Button'` |
| Multiple exports per file | Always one default + named | Just named — no asymmetry |

**Where default exports earn their keep:**

- **React.lazy / dynamic imports** that the framework expects: `React.lazy(() => import('./Foo'))` works only with default exports.
- **CLI entry points** where the file *is* the export.
- **Single-purpose modules with one obvious export** in some library traditions (rare in app code).

For the React.lazy case, you can wrap a named export in a tiny default-export shim:

```typescript
// Foo.tsx
export function Foo() { /* ... */ }
export default Foo;

// or, in the consumer
const Foo = lazy(() => import('./Foo').then(m => ({ default: m.Foo })));
```

**Match the file name to the export:**

```typescript
// Button.tsx
export function Button() { /* ... */ }   // ✅ file name matches export

// useUser.ts
export function useUser() { /* ... */ }  // ✅
```

This makes the import statement self-documenting: `import { Button } from './Button'` carries no surprise.

**Where the rule does NOT apply:**

- Codebases with a strict prevailing convention — match it.
- Frameworks that *require* default exports (Next.js page components, some React.lazy patterns) — comply.

**Reinforcing ESLint rule:**

```js
'import/no-default-export': 'error',
// override per framework:
{ files: ['app/**/page.tsx', 'app/**/layout.tsx', 'app/**/loading.tsx', 'app/**/error.tsx'],
  rules: { 'import/no-default-export': 'off' } },
```
