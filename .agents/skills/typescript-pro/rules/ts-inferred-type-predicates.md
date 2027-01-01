---
title: Lean on TS 5.5+ inferred type predicates
impact: MEDIUM
impactDescription: A common pattern that used to require a hand-written type guard now narrows automatically — reach for it instead of writing boilerplate.
domain: shared
tags: typescript-5.5, type-predicates, narrowing, filter
---

## Lean on TS 5.5+ inferred type predicates

Before TS 5.5, `array.filter(x => x != null)` returned `(T | null | undefined)[]` — useless. You had to write `array.filter((x): x is T => x != null)` by hand. In TS 5.5+, **the compiler infers** the predicate from the body of simple arrow functions.

**Incorrect (the old workaround that's no longer needed):**

```typescript
const onlyDefined = items.filter((x): x is Item => x != null); // TS 5.5+ doesn't need this
```

**Correct (TS 5.5+ inference does it for you):**

```typescript
const onlyDefined = items.filter(x => x != null);
//    ^? Item[]   ← narrowed automatically
```

**What patterns work:**

```typescript
// nullable filter
arr.filter(x => x !== null);                         // T[] from (T | null)[]
arr.filter(x => x !== undefined);                    // T[] from (T | undefined)[]
arr.filter(x => x != null);                          // T[] from (T | null | undefined)[]

// instanceof filter
items.filter(x => x instanceof Error);               // Error[]

// discriminated narrow
events.filter(e => e.kind === 'click');              // Extract<Event, { kind: 'click' }>[]

// Boolean filter — also covered
[1, 0, 'a', '', null].filter(Boolean);
//    ^? (string | number)[]  (excluding the falsy literal types where possible)
```

**What still needs a manual predicate:**

- Multi-step narrowing inside the body (`if/else` with side effects).
- Return-type narrowing where the predicate isn't a single expression.
- Predicates on async values.

For those, write the explicit `(x): x is T => ...` form.

**Where this rule does NOT apply:**

- TS < 5.5 — write the explicit form.
- When the inferred predicate isn't quite what you want; explicit always overrides inference.

**Reinforcing tsconfig:** the skill's presets already enable `strict: true`, which is the prerequisite. No further config needed.

**Pair with:** `Array.prototype.toSorted` (immutable sort, ES2023), `Array.prototype.toReversed`, `Array.prototype.toSpliced` — all available with `target: ES2023+`. They eliminate another class of type-vs-mutation bugs.
