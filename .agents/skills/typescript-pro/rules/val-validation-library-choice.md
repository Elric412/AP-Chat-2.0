---
title: Default to Zod 4; reach for ArkType / Valibot / Effect Schema only on specific axes
impact: MEDIUM-HIGH
impactDescription: Choosing the wrong validation library locks you into either bundle bloat or a learning-curve tax. Default to Zod 4; switch only with a reason.
domain: shared
tags: validation, library-choice, zod, arktype, valibot, effect-schema
---

## Default to Zod 4; switch only with a specific reason

Four serious validators exist for TypeScript in 2026. Each has a sweet spot. The skill's default is **Zod 4** because it's the best general-purpose choice. Switch only when a specific axis dominates.

| Library | Pick when... | Trade-off |
|---------|--------------|-----------|
| **Zod 4** | General purpose; rich ecosystem; familiar API | ~14× faster than Zod 3, but larger bundle than Valibot |
| **Valibot** | Browser bundle size matters (icons-heavy, edge runtime) | Smaller API surface; less ecosystem |
| **ArkType** | You want TS-native syntax (`type({ name: 'string' })`); huge perf wins on hot paths | Steeper learning curve; smaller community |
| **Effect Schema** | You're already using Effect-TS for async/error handling | Onboarding cost; locks the codebase into Effect |

**Default:** Zod 4. Use it unless the user has explicitly asked for something else, OR a profile shows the validator on the hot path.

**Decision recipe:**

```
Is bundle size critical (edge / mobile)?           → Valibot
Is the codebase already on Effect-TS?              → Effect Schema
Is profiling showing parse() in the top-3 hot path? → ArkType
Otherwise                                          → Zod 4
```

**Migration concerns:**

- **Zod 3 → Zod 4** is a major version with breaking changes (unified error API, `@zod/mini` for size-sensitive use, better narrowing). Use `z.coerce.number()` carefully — Zod 4 tightened coercion. See `references/library-decision-matrix.md` for full migration notes.
- **Zod → Valibot** is mostly mechanical (`z.object → object`, `z.string().email() → string([email()])`). Worth it for a 70%+ bundle drop in some apps.

**Don't mix two validators in the same codebase** unless there's a hard boundary (e.g., one app per workspace). Mental overhead is real.

**The "schema is the type" rule still applies regardless of library:**

```typescript
// Zod
const Schema = z.object({ id: z.string().uuid() });
type Inferred = z.infer<typeof Schema>;

// Valibot
const Schema = object({ id: pipe(string(), uuid()) });
type Inferred = InferOutput<typeof Schema>;

// ArkType
const Schema = type({ id: 'string.uuid' });
type Inferred = typeof Schema.infer;
```

The pattern is portable; the library is the implementation.

**Where this rule does NOT apply:**

- Hand-rolled type guards on tiny shapes (e.g., `typeof x === 'string'`) — no library needed.
- JSON Schema-driven workflows where another tool generates the schema — wrap with whatever the user has.
