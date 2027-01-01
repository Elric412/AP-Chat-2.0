---
title: Model multi-mode state as a discriminated union
impact: HIGH
impactDescription: Optional-field "state" allows impossible combinations; tagged unions make them unrepresentable.
domain: shared
tags: type-safety, discriminated-union, state, modeling
---

## Model multi-mode state as a discriminated union

Whenever a value can be in one of several modes — loading/success/error, pending/approved/rejected, draft/published, guest/authenticated — model it with a discriminated union (a literal-tagged union), not with a bag of optional fields.

**Incorrect (the bag of optionals):**

```typescript
type Fetch<T> = { data?: T; error?: string; loading?: boolean };
// Allows { data: ..., error: ... }   ← contradiction
// Allows {}                          ← what mode is this?
```

Why it bites: every consumer must defensively check three flags, gets the precedence rules wrong, and silently miscolors the UI.

**Correct (impossible states unrepresentable):**

```typescript
type Fetch<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: T }
  | { status: 'error'; error: string };

function render<T>(s: Fetch<T>) {
  switch (s.status) {
    case 'idle':    return null;
    case 'loading': return <Spinner />;
    case 'success': return <View data={s.data} />;
    case 'error':   return <Alert error={s.error} />;
  }
}
```

Why it works: TypeScript narrows `s` inside each `case`, so `s.data` is only accessible where `status === 'success'`. Adding a fifth state breaks the switch at compile time (pair with `assertNever` — see `ts-never-exhaustiveness.md`).

**Where it shows up most:**

- API call state in UI (above)
- Auth state: `{ kind: 'anonymous' } | { kind: 'authed'; user: User }`
- Domain workflow: `{ kind: 'draft' } | { kind: 'published'; publishedAt: Date }`
- Component props with mutually exclusive modes (icon-only vs text-only button)
- Payment processor responses: `{ result: 'approved'; transactionId } | { result: 'declined'; reason }`

If you find yourself writing `if (x.data && !x.error)` to "figure out the state", you've already lost — refactor to a tag.
