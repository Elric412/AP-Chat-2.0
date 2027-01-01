---
title: Use `NoInfer<T>` to anchor generic inference
impact: MEDIUM-HIGH
impactDescription: Without `NoInfer`, TypeScript infers `T` from the loosest source, allowing callers to pass values that don't actually fit the intended constraint.
domain: shared
tags: generics, typescript-5.4, inference, noinfer
---

## Use `NoInfer<T>` to anchor generic inference

`NoInfer<T>` (TS 5.4+) tells the compiler "do not infer the generic from this position." Use it whenever a generic appears in multiple positions and you want inference to come from one but not the other.

**Incorrect (default value pollutes inference):**

```typescript
function pickKey<T>(values: T[], defaultValue: T): T {
  return values[0] ?? defaultValue;
}

// T gets inferred as 'admin' | 'editor' | string — the default widens it
pickKey<'admin' | 'editor'>(['admin', 'editor'], 'unknown');
//                                                ^^^^^^^^^ no error, but should be one
```

**Correct (anchor inference to `values`, not `defaultValue`):**

```typescript
function pickKey<T>(values: T[], defaultValue: NoInfer<T>): T {
  return values[0] ?? defaultValue;
}

pickKey<'admin' | 'editor'>(['admin', 'editor'], 'unknown');
//                                                ^^^^^^^^^ ❌ Type error, as it should be
```

**A real-world example — typed event emitters:**

```typescript
class TypedEmitter<TEvents extends Record<string, unknown[]>> {
  on<E extends keyof TEvents>(
    event: E,
    handler: (...args: TEvents[E]) => void,
  ): void { /* ... */ }

  // Without NoInfer, calling .emit('foo', 1, 2) widens TEvents to include arbitrary keys
  emit<E extends keyof TEvents>(
    event: E,
    ...args: NoInfer<TEvents[E]>
  ): void { /* ... */ }
}
```

**Builder patterns** — keep the type narrow as the builder is constructed:

```typescript
function configure<TStages extends string[]>(stages: [...TStages]) {
  return {
    nextIs(stage: NoInfer<TStages[number]>) { /* ... */ },
  };
}

const c = configure(['draft', 'review', 'published'] as const);
c.nextIs('review');     // ok
c.nextIs('archived');   // ❌ Type error
```

**TypeScript versions:** Available in TS 5.4+. If your codebase is on an older TS, add a `package.json` upgrade to your wow-defaults summary.

**Where the rule does NOT apply:**

- When inference *should* come from multiple positions (the union widening is desired).
- Library APIs where the slightly-wider inference is the documented behavior.
