# Testing Types Cookbook

Type-level tests catch contract drift in CI — the moment a refactor changes the shape of an exported type, the test fails to compile. Combined with runtime tests, they form the senior engineer's full safety net.

---

## 1. The minimum-viable Expect / Equal helpers

```ts
// test-utils/types.ts
export type Expect<T extends true> = T;

export type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends
  (<T>() => T extends Y ? 1 : 2) ? true : false;

export type NotEqual<X, Y> = Equal<X, Y> extends true ? false : true;
```

Drop in any project. No dependency. The trick is that `(<T>() => ...)` makes TS check structural equality, not just assignability.

## 2. Use them in `*.test-d.ts` files

```ts
// users.test-d.ts
import type { Expect, Equal } from './test-utils/types';
import { getUser, type User } from './users';

type T1 = Expect<Equal<ReturnType<typeof getUser>, Promise<User | undefined>>>;
type T2 = Expect<Equal<Parameters<typeof getUser>[0], string>>;
```

If a refactor changes `getUser`'s return type, `T1` becomes `Expect<false>` — fails to compile.

## 3. Vitest's typecheck mode

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    typecheck: { enabled: true, include: ['**/*.test-d.ts'] },
  },
});
```

```bash
npx vitest typecheck
```

Type tests run alongside runtime tests in CI.

## 4. `expect-type` for richer assertions

```ts
import { expectTypeOf } from 'expect-type';

expectTypeOf<User>().toEqualTypeOf<{ id: UserId; email: Email; name: string }>();
expectTypeOf(getUser).returns.toMatchTypeOf<Promise<User | undefined>>();
expectTypeOf(getUser).parameter(0).toEqualTypeOf<UserId>();
```

Reads better for non-trivial assertions; same idea, more ergonomic API.

## 5. `tsd` for library authors

```bash
npm install -D tsd
```

```ts
// __tests__/index.test-d.ts
import { expectType, expectError } from 'tsd';
import { ok, err, type Result } from '../src/result';

expectType<Result<number, never>>(ok(42));
expectError(ok().value);  // calling ok() with no args should error
```

Run via `npx tsd`. Good for npm packages — runs separately from your test runner.

## 6. Negative assertions

```ts
type T1 = Expect<Equal<typeof unsafe, never>>;       // expecting `never`
type T2 = Expect<NotEqual<UserId, PostId>>;          // branded types differ
```

The negative version catches accidental widening.

## 7. Schema → type round-trip tests

When you derive a TS type from a Zod schema, assert the type matches what you intend:

```ts
const UserSchema = z.object({ id: z.string().uuid(), name: z.string() });
type User = z.infer<typeof UserSchema>;

type _ = Expect<Equal<User, { id: string; name: string }>>;
```

If a teammate refactors the schema and changes its inferred type, this test breaks.

## 8. Anti-patterns

- **Type tests over implementation details.** Test the *contract*, not the internal helpers.
- **Massive type tests for tiny utilities.** A 30-line `Expect` chain on a 3-line function is overkill.
- **Forgetting to run them in CI.** Type-only files don't run unless your test config picks them up. Verify locally before relying on the safety net.
