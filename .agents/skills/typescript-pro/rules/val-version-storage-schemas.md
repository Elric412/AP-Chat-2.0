---
title: Version every persistent payload schema
impact: MEDIUM
impactDescription: Today's localStorage shape is tomorrow's "why does the app crash for returning users after a deploy" incident.
domain: shared
tags: validation, versioning, localStorage, cache, queue
---

## Version every persistent payload schema

Any payload that survives across deploys — `localStorage`, `sessionStorage`, IndexedDB, Redis cache, queue messages, durable workflow state — must carry an explicit `v` literal. Without it, the next deploy that changes the shape silently corrupts every returning user.

**Incorrect (no version, no migration path):**

```typescript
const PrefsSchema = z.object({
  theme: z.enum(['light', 'dark']),
});

const loadPrefs = () => {
  const raw = localStorage.getItem('prefs');
  return raw ? PrefsSchema.parse(JSON.parse(raw)) : null;
};
```

A month later, the team adds `density: 'cozy' | 'compact'` to the schema. Returning users have `{ theme: 'dark' }` in localStorage; the parse throws; the page errors. There's no migration path.

**Correct (versioned, discriminated union, explicit migration):**

```typescript
const PrefsV1 = z.object({
  v: z.literal(1),
  theme: z.enum(['light', 'dark']),
});
const PrefsV2 = z.object({
  v: z.literal(2),
  theme: z.enum(['light', 'dark', 'system']),
  density: z.enum(['cozy', 'compact']).default('cozy'),
});
const PrefsAny = z.discriminatedUnion('v', [PrefsV1, PrefsV2]);
type PrefsCurrent = z.infer<typeof PrefsV2>;

const migrate = (raw: z.infer<typeof PrefsAny>): PrefsCurrent => {
  switch (raw.v) {
    case 1:  return { v: 2, theme: raw.theme, density: 'cozy' };
    case 2:  return raw;
    default: return assertNever(raw);
  }
};

const DEFAULT: PrefsCurrent = { v: 2, theme: 'system', density: 'cozy' };

const loadPrefs = (): PrefsCurrent => {
  const raw = localStorage.getItem('prefs');
  if (!raw) return DEFAULT;
  const parsed = PrefsAny.safeParse(JSON.parse(raw));
  if (!parsed.success) return DEFAULT;       // unknown shape — start fresh
  return migrate(parsed.data);
};

const savePrefs = (p: PrefsCurrent): void => {
  localStorage.setItem('prefs', JSON.stringify(p));
};
```

**The discipline:**

1. Every persistent schema starts at `v: 1` from day one. Don't wait until you "need" versioning.
2. The current schema name (`PrefsCurrent`) is always the latest version.
3. The `*Any` union type is what you parse; the migration function projects forward.
4. Adding a new version means: copy the schema, bump `v`, add a `case` to `migrate`, add the discriminated union. Old versions never disappear (or you risk crashing returning users).
5. If you genuinely want to "delete" old versions (years later), do it with a code-side migration that runs once and writes the new shape — never by removing parse coverage.

**Where to apply:**

- `localStorage` and `sessionStorage` reads.
- IndexedDB stores.
- Redis-backed caches with non-trivial structure.
- Queue / pub-sub messages crossing service-version boundaries.
- Durable workflow state (Temporal, Inngest).
- File-on-disk app state (Electron preferences, CLI config files).

**Where the rule does NOT apply:**

- Ephemeral session state that lives for one render — no need.
- Schemas wholly internal to one process invocation.
- Stateless caches where missing values are recomputable for free.

**Pair with `val-zod-schema-first.md`** — the version field is just another schema field; the same rules apply.
