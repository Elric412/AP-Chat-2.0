---
title: Functions with >2 positional args take an options object
impact: MEDIUM
impactDescription: `createUser('a', 'b', true, false, 'admin')` is a riddle at every call site; an options object is self-documenting.
domain: shared
tags: style, function-design, options-object, ergonomics
---

## Functions with >2 positional args take an options object

Two positional arguments is the sweet spot — readers can hold them in their head. Three or more, and call sites become a positional puzzle: which `boolean` was `emailVerified`, which was `active`? An options object turns every call into self-documenting prose.

**Incorrect (the call site is a riddle):**

```typescript
function createUser(
  name: string,
  email: string,
  emailVerified: boolean,
  active: boolean,
  role: 'admin' | 'user' | 'guest',
): User { /* ... */ }

createUser('John', 'john@example.com', true, false, 'admin');
//                                     ^^^^  ^^^^^   which is which?
```

**Correct (self-documenting, supports defaults, easy to extend):**

```typescript
interface CreateUserOptions {
  name:           string;
  email:          string;
  emailVerified?: boolean;     // default false
  active?:        boolean;     // default true
  role?:          'admin' | 'user' | 'guest';   // default 'user'
}

function createUser(options: CreateUserOptions): User {
  const {
    name,
    email,
    emailVerified = false,
    active        = true,
    role          = 'user',
  } = options;
  /* ... */
}

createUser({
  name:  'John',
  email: 'john@example.com',
  role:  'admin',
});
```

**Bonus benefits:**

- **Adding a new field is non-breaking** if it's optional with a sensible default.
- **TS catches typos** at the call site — `emailVerifeid: true` fails compile.
- **Spread for partial overrides:** `createUser({ ...defaultOptions, role: 'admin' })`.
- **Readable diffs:** changing one keyword is a one-line diff, not a column shuffle.

**When 3+ positional is still right:**

- The arguments are all of the same type and the order is meaningful (e.g. `clamp(value, min, max)`, `slice(arr, start, end)`).
- A function genuinely follows an industry-standard signature where positional is the convention (`createElement(type, props, ...children)`).

**Dovetail rules:**

- For functions that take a *required* primary subject and several modifiers, do `(subject, options)` — two positional args, the second of which is an object. This is the canonical form for `fetch(url, init)`, `query(sql, params)`, etc.
- For builder-style APIs where reads should chain, prefer a fluent API over a giant options object. Different problem, different tool.

The wow factor: when a contributor reads `createUser({ name, email, role: 'admin' })`, they understand it without looking at the function. That's the whole game.
