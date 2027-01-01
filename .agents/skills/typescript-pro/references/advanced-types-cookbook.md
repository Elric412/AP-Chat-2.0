# Advanced Types Cookbook

Recipes for the type-level patterns that separate "writes TypeScript" from "wields TypeScript." Each recipe is a tool — pick from the menu when the situation calls for it; don't apply them all at once.

> Heuristic: if a type takes you 20 minutes to read, you've over-engineered it. Reach for runtime validation (Zod) instead.

---

## 1. Generic constraints with `extends`

```ts
function processEntity<T extends { id: string }>(entity: T): T {
  log.info('processing', { id: entity.id });
  return entity;
}
```

The constraint `T extends { id: string }` guarantees `.id` exists; the return preserves the *full* shape, including any extra properties the caller passed.

**Multi-parameter cross-constraints** for type-safe query builders:

```ts
function pick<T, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> {
  return keys.reduce((acc, k) => ({ ...acc, [k]: obj[k] }), {} as Pick<T, K>);
}
```

---

## 2. `infer` for type extraction

```ts
type AwaitedDeep<T> = T extends Promise<infer U> ? AwaitedDeep<U> : T;

type ReturnsOf<T> = T extends (...args: unknown[]) => infer R ? R : never;

type FirstParam<F> = F extends (a: infer A, ...rest: unknown[]) => unknown ? A : never;

// Extract resolved data type from a TanStack Query function
type QueryData<F> = F extends () => Promise<infer T> ? T : never;
```

`infer` is the type-level pattern matcher. Use multiple `infer`s in one conditional to extract related types simultaneously.

---

## 3. Distributive vs non-distributive conditionals

```ts
// Distributive (the default for naked type params over a union)
type NonNullableU<T> = T extends null | undefined ? never : T;
type R1 = NonNullableU<string | null | undefined>; // string

// Non-distributive (wrap to evaluate the union as a unit)
type IsExact<T, U> = [T] extends [U] ? ([U] extends [T] ? true : false) : false;
type R2 = IsExact<string | number, string | number>; // true
```

Wrap with `[T]` when you want the conditional to see the union as a single type, not distribute over its members.

---

## 4. Mapped types with key remapping

```ts
type Getters<T> = {
  [K in keyof T as `get${Capitalize<string & K>}`]: () => T[K];
};

type Setters<T> = {
  [K in keyof T as `set${Capitalize<string & K>}`]: (value: T[K]) => void;
};

type UserGetters = Getters<{ name: string; age: number }>;
// { getName: () => string; getAge: () => number }
```

Filter keys by remapping to `never`:

```ts
type StringKeysOnly<T> = {
  [K in keyof T as T[K] extends string ? K : never]: T[K];
};
```

---

## 5. Template literal types — route patterns

```ts
type ApiRoute = `/api/v${1 | 2}/${'users' | 'orders' | 'invoices'}/${string}`;

// Extract URL params
type ParamsOf<T extends string> =
  T extends `${string}:${infer P}/${infer Rest}`
    ? P | ParamsOf<`/${Rest}`>
    : T extends `${string}:${infer P}`
      ? P
      : never;

type P1 = ParamsOf<'/users/:userId/posts/:postId'>;
// 'userId' | 'postId'

// Build a URL with required params
function buildUrl<T extends string>(
  pattern: T,
  params: Record<ParamsOf<T>, string>,
): string {
  return pattern.replace(/:(\w+)/g, (_, k: string) => (params as any)[k]);
}
buildUrl('/users/:userId', { userId: 'u_1' }); // ✅
// @ts-expect-error
buildUrl('/users/:userId', { wrongKey: 'x' });  // ❌
```

---

## 6. Recursive types — JSON, trees, deep partials

```ts
type JSONValue =
  | string | number | boolean | null
  | JSONValue[]
  | { [key: string]: JSONValue };

type TreeNode<T> = { value: T; children: TreeNode<T>[] };

type DeepPartial<T> =
  T extends Array<infer U> ? Array<DeepPartial<U>>
  : T extends object       ? { [K in keyof T]?: DeepPartial<T[K]> }
  :                          T;

type DeepReadonly<T> =
  T extends Array<infer U>          ? ReadonlyArray<DeepReadonly<U>>
  : T extends ReadonlyMap<infer K, infer V> ? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
  : T extends ReadonlySet<infer V>  ? ReadonlySet<DeepReadonly<V>>
  : T extends object                ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  :                                   T;
```

TypeScript caps recursion depth around 50 — for deeper structures, switch to iterative algorithms or a tagless representation.

---

## 7. Utility types you should know cold

```ts
Pick<T, K>          // keep only listed keys
Omit<T, K>          // drop listed keys
Partial<T>          // all keys optional
Required<T>         // all keys required (drop ?)
Readonly<T>         // all keys readonly
Record<K, V>        // map K to V
Extract<T, U>       // T narrowed to members extending U
Exclude<T, U>       // T minus members extending U
NonNullable<T>      // T minus null/undefined
ReturnType<F>       // F's return
Parameters<F>       // F's args as a tuple
Awaited<T>          // unwrap nested Promise<...>
InstanceType<C>     // class C's instance type
ConstructorParameters<C>  // C's constructor args as a tuple
NoInfer<T>          // (TS 5.4+) block inference for this position
```

The next tier (define once, reuse everywhere):

```ts
type ValueOf<T>        = T[keyof T];
type Brand<T, B>       = T & { readonly __brand: B };
type Result<T, E>      = { ok: true; value: T } | { ok: false; error: E };
type Tagged<K extends string, V> = { kind: K; value: V };
type Nullable<T>       = T | null;
type Maybe<T>          = T | null | undefined;
```

---

## 8. The `satisfies` operator

`satisfies` validates without widening, preserving literal types:

```ts
type Config = Record<string, { method: 'GET' | 'POST'; path: string }>;

const routes = {
  getUser:    { method: 'GET',  path: '/users/:id' },
  createUser: { method: 'POST', path: '/users' },
} as const satisfies Config;

routes.getUser.method;
//             ^? 'GET'
```

Use the `as const satisfies T` combo whenever you want literal types preserved through validation.

---

## 9. User-defined type guards

```ts
function isUser(value: unknown): value is User {
  return UserSchema.safeParse(value).success;
}

function isNonEmpty<T>(arr: ReadonlyArray<T>): arr is readonly [T, ...T[]] {
  return arr.length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
```

Prefer Zod's `.parse`/`.safeParse` over hand-rolled guards for non-trivial shapes — they validate every field, while a hand-rolled guard often only verifies the discriminant.

---

## 10. Type-level tests (compile-time assertions)

A handy pair of helpers for asserting your types in test files:

```ts
type Expect<T extends true> = T;
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends
  (<T>() => T extends Y ? 1 : 2) ? true : false;

// usage
type T1 = Expect<Equal<ReturnType<typeof getUser>, Promise<User | undefined>>>;
type T2 = Expect<Equal<ParamsOf<'/users/:id'>, 'id'>>;
```

If a refactor breaks the type contract, the test file fails to compile — caught in CI before it reaches consumers.

---

## 11. Variance hints (TS 4.7+)

```ts
interface Comparator<in T> { compare(a: T, b: T): number; }
interface Producer  <out T> { next(): T; }
```

Variance annotations help TypeScript catch incorrect assignments and produce better error messages. Most code doesn't need them, but library authors do.

---

## 12. Discriminated union exhaustiveness with `assertNever`

```ts
function assertNever(x: never, msg = 'Unhandled variant'): never {
  throw new Error(`${msg}: ${JSON.stringify(x)}`);
}

function statusLabel(s: OrderStatus): string {
  switch (s.kind) {
    case 'pending':   return 'Waiting';
    case 'approved':  return 'OK';
    case 'rejected':  return 'Denied';
    case 'cancelled': return 'Cancelled';
    default:          return assertNever(s);
  }
}
```

Add a fifth status to `OrderStatus` and this function fails to compile — at the *one* line that needs updating.
