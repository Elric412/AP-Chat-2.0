---
title: Don't use mutable values as default parameters
impact: MEDIUM
impactDescription: A default like `function f(x = [])` creates a fresh array on every call, but it's still a footgun — and the related "shared singleton default" pattern silently corrupts state.
domain: shared
tags: defaults, parameters, mutation, footgun
---

## Don't use mutable values as default parameters

JavaScript evaluates default parameter expressions on every call, so `function f(x = [])` does *not* share an array (unlike Python's `def f(x=[])`). However, default parameters that reference shared module-level objects, or default options merged via mutation, do share state — and the resulting bugs are nasty.

**Incorrect (shared default options object, mutated by the function):**

```typescript
const DEFAULT_OPTIONS = { retry: 3, timeout: 5000 };

function fetchWithDefaults(url: string, options = DEFAULT_OPTIONS) {
  options.timeout *= 2;  // 💥 mutates DEFAULT_OPTIONS for every future caller
  return fetch(url, options);
}
```

**Correct (treat defaults as immutable; build the merged object fresh each call):**

```typescript
const DEFAULT_OPTIONS: Readonly<{ retry: number; timeout: number }> = Object.freeze({
  retry: 3,
  timeout: 5000,
});

function fetchWithDefaults(
  url: string,
  options?: Partial<typeof DEFAULT_OPTIONS>,
): Promise<Response> {
  const merged = { ...DEFAULT_OPTIONS, ...options };
  merged.timeout *= 2;
  return fetch(url, merged);
}
```

**Two reinforcing patterns:**

1. **`Object.freeze` shared defaults at module load.** Mutating a frozen object throws at runtime in strict mode (which TypeScript code runs in) — surfacing the bug at the bad line, not three calls later.
2. **Use `?? defaults()` over `= defaults` for non-trivial defaults.** A factory function avoids any chance of sharing.

```typescript
function startTimer(opts?: Options): Timer {
  const o = opts ?? makeDefaultOptions(); // fresh on every call
  // ...
}
```

**The "primitive defaults" rule:** primitive defaults (`x = 0`, `name = ''`, `enabled = true`) are completely safe. The issue is only with reference types.

**Where the rule does NOT apply:**

- Primitive defaults — fine.
- Defaults that the function genuinely needs as singletons (a global registry, a logger). Document the intent.
- Defaults referenced read-only — fine, but consider `Object.freeze` to make the intent explicit.

**Reinforcing ESLint rule:**

```js
'@typescript-eslint/no-unsafe-assignment': 'error',  // helps adjacent cases
```

There's no perfectly tight ESLint rule for this; treat it as a code-review reflex. If you see a default parameter that's an object literal or refers to a non-frozen module-level variable, look closer.
