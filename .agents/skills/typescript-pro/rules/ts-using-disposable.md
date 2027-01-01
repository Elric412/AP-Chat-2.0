---
title: Use `using` for resources that need deterministic teardown
impact: MEDIUM
impactDescription: Forgotten cleanup leaks file handles, DB connections, locks, timers, observers — every leak is silent until production.
domain: shared
tags: typescript-5.2, using, disposable, resources
---

## Use `using` for resources that need deterministic teardown

`using` (TS 5.2+, ECMAScript Explicit Resource Management) declares a variable whose `[Symbol.dispose]()` (or `[Symbol.asyncDispose]()`) is automatically invoked when the enclosing scope exits — *whether normally or via a thrown error*. It's RAII for JavaScript: cleanup that travels with the resource.

**Incorrect (the easy-to-forget try/finally):**

```typescript
async function importCsv(path: string) {
  const conn = await db.connect();
  const tx   = await conn.beginTransaction();
  try {
    const file = await fs.open(path);
    try {
      // ... work that might throw ...
      await tx.commit();
    } finally {
      await file.close();
    }
  } finally {
    await conn.release();
  }
}
```

Three nested `try/finally`s, one missed `release` away from a connection leak.

**Correct (one line per resource, automatic cleanup in reverse order):**

```typescript
async function importCsv(path: string) {
  await using conn = await db.connect();
  await using tx   = await conn.beginTransaction();
  await using file = await fs.open(path);

  // ... work that might throw ...
  await tx.commit();
  // file, tx, conn dispose automatically on scope exit, in reverse order
}
```

**Building a `Disposable` resource:**

```typescript
class FileLock implements Disposable {
  static async acquire(path: string): Promise<FileLock> { /* ... */ }
  [Symbol.dispose](): void { /* release */ }
}

// or async
class DbConnection implements AsyncDisposable {
  static async open(url: string): Promise<DbConnection> { /* ... */ }
  async [Symbol.asyncDispose](): Promise<void> { /* close */ }
}
```

**Where it pays off most:**

- Database connections, transactions, advisory locks.
- File / network handles.
- Timers (`setInterval` cleanup is a common leak source).
- DOM observers (`MutationObserver`, `IntersectionObserver`, `ResizeObserver`).
- Subscription objects (Zustand selectors, RxJS subjects).
- Test fixtures — `using server = await spinUpTestServer()` cleans up on test exit.

**Polyfill needs:**

- `Symbol.dispose` and `Symbol.asyncDispose` need polyfilling on older runtimes — add `import 'core-js/proposals/explicit-resource-management';` at the entry point if your target is below ES2024.
- `tsconfig.json` needs `"target": "ES2022"` or above and `"lib": ["ES2023", ...]`. The skill's presets already include this.

**Where the rule does NOT apply:**

- Process-lifetime singletons (DB pool at app start). The shutdown hook handles them.
- Resources whose lifetime exceeds the function scope (returned to the caller). Pass them around as plain values.
- Performance-critical hot loops where the `[Symbol.dispose]` invocation cost matters; profile first.

`using` is the most under-used TS 5.x feature on real teams. Reach for it whenever you see a `try { ... } finally { release() }` pattern.
