---
title: Use `const` type parameters to preserve literal types
impact: MEDIUM
impactDescription: Without `const`, generic inference widens `'a' | 'b'` to `string` — losing exactly the precision the type system was supposed to give.
domain: shared
tags: typescript-5.0, generics, const-type-parameter, inference
---

## Use `const` type parameters to preserve literal types

`<const T>` (TS 5.0+) tells the compiler "infer this as if the caller had written `as const`." It's the difference between `string[]` and `readonly ['draft', 'published']`.

**Incorrect (literal types lost):**

```typescript
function defineStates<T extends string>(states: T[]) {
  return states;
}

const result = defineStates(['draft', 'published']);
//    ^? string[]   ← lost the literals
```

**Correct (literals preserved):**

```typescript
function defineStates<const T extends string>(states: readonly T[]) {
  return states;
}

const result = defineStates(['draft', 'published']);
//    ^? readonly ['draft', 'published']   ← exactly what you wrote
```

Now downstream code can switch on the result with full narrowing.

**Where it earns its place:**

- DSL-like builder APIs (route definitions, state machine descriptors, schema builders).
- Functions returning a value type derived from input literals.
- Test factories where you want `as const` ergonomics without typing it.

**Comparison with `as const satisfies`:**

```typescript
// Caller-side
const states = ['draft', 'published'] as const satisfies string[];
defineStates(states);

// Or, with const type parameter, the call site is clean:
defineStates(['draft', 'published']);
```

When you control the function signature, prefer `const T` so callers don't need ceremony. When you don't (third-party API), use `as const satisfies`.

**Where the rule does NOT apply:**

- TS < 5.0 — fall back to `as const` at the call site.
- When the wider inference is the desired behavior (collecting heterogeneous values).
- Performance-sensitive type-level code — `const` parameters can slow tsc on huge unions; profile.
