---
title: Accept `ReadonlyArray<T>` in parameters
impact: MEDIUM-HIGH
impactDescription: Mutating a parameter the caller didn't expect to be mutated is one of the worst classes of bug — and one the type system can prevent for free.
domain: shared
tags: immutability, readonly, parameters
---

## Accept `ReadonlyArray<T>` in parameters

A function parameter typed as `T[]` is a license to mutate the caller's array. Most functions don't need that license, and granting it makes every consumer defensive. `ReadonlyArray<T>` (or `readonly T[]`) signals "I will not mutate this" — at zero runtime cost.

**Incorrect (mutation possible, no signal in the type):**

```typescript
function sortHighToLow(items: Item[]): Item[] {
  return items.sort((a, b) => b.priority - a.priority); // 💥 mutates caller's array
}
```

**Correct (input is readonly; output is a new array):**

```typescript
function sortHighToLow(items: ReadonlyArray<Item>): Item[] {
  return [...items].sort((a, b) => b.priority - a.priority);
  // or, ES2023: items.toSorted((a, b) => b.priority - a.priority)
}
```

The compiler now refuses `items.sort(...)` inside the function — exactly the constraint the function signature should advertise.

**Where to apply:**

- Every function parameter that the function does not need to mutate. (That's most of them.)
- Configuration arrays (route tables, validators).
- React component props that are arrays — `ReadonlyArray<T>` makes accidental in-place mutation impossible.
- Reducer payloads.

**The `Readonly<T>` family:**

```typescript
function process(
  items: ReadonlyArray<Item>,        // can't push, can't sort in place
  config: Readonly<Config>,          // can't set fields
  tags:   ReadonlySet<string>,       // can't add/delete
  scores: ReadonlyMap<string, number>// can't set/delete
): Result {
  // ...
}
```

**Returning readonly:** be deliberate. If you return a `ReadonlyArray<T>`, the caller can't push to it. That's a constraint they may not want — usually return `T[]` (a fresh array the caller owns) and accept `ReadonlyArray<T>` (a borrowed reference).

**Where the rule does NOT apply:**

- Functions whose *purpose* is to mutate (an `inPlaceSort` helper, a reducer that uses Immer's draft).
- Builder patterns where mutation is the API.
- Hot loops where allocation matters and you've measured.

**Reinforcing ESLint rule:**

```js
'@typescript-eslint/prefer-readonly-parameter-types': ['warn', { /* opts */ }],
```

This rule is opinionated — turn it on as a `warn`, not an `error`, and let the team ratchet up.
