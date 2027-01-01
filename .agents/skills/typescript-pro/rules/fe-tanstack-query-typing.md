---
title: Parse `queryFn` results with Zod
impact: HIGH
impactDescription: TanStack Query infers types from your `queryFn` — but if the `queryFn` lies, the cache lies. Validate the response.
domain: frontend
tags: react, tanstack-query, react-query, zod, server-state
---

## Parse `queryFn` results with Zod

TanStack Query is a server-state cache. Its types come from your `queryFn` return — which means a `queryFn` that just does `await res.json()` propagates `any` (or worse, a wishful type) into every component that reads the cache. The fix is small and high-leverage: parse the response inside the `queryFn`, so the cache holds *validated* data.

**Incorrect (cache trusts the wire):**

```ts
const { data } = useQuery({
  queryKey: ['user', id],
  queryFn: async () => {
    const res = await fetch(`/api/users/${id}`);
    return res.json() as Promise<User>; // a lie wrapped in a Promise
  },
});
```

If the API ever returns a slightly different shape (a deprecated field disappears, a date format changes), the cache silently corrupts and crashes pop up in unrelated components.

**Correct (the cache is type- and shape-safe):**

```ts
import { z } from 'zod';
import { useQuery } from '@tanstack/react-query';

const UserSchema = z.object({
  id:    z.string().uuid().brand<'UserId'>(),
  email: z.string().email(),
  name:  z.string(),
});
type User = z.infer<typeof UserSchema>;

export function useUser(id: UserId) {
  return useQuery({
    queryKey: userKeys.detail(id),
    queryFn:  async () => {
      const res = await fetch(`/api/users/${id}`);
      if (!res.ok) throw new HttpError(res);
      return UserSchema.parse(await res.json());     // validated User
    },
  });
}
```

`data` in every consumer is now `User | undefined` — and `User` is what the schema actually describes, not what the type *claims*.

**A type-safe query-key factory:**

```ts
export const userKeys = {
  all:    ['users'] as const,
  lists:  () => [...userKeys.all, 'list'] as const,
  list:   (filter: UserFilter) => [...userKeys.lists(), filter] as const,
  detail: (id: UserId) => [...userKeys.all, 'detail', id] as const,
};
```

Why bother: invalidations become `queryClient.invalidateQueries({ queryKey: userKeys.detail(id) })` instead of stringly-typed arrays that drift.

**Other recipes (see `references/tanstack-query-recipes.md`):**

- Optimistic updates with rollback that respects `Result<T, E>`.
- Infinite queries with a typed `getNextPageParam` driven from server pagination metadata.
- A custom `useTypedQuery<TSchema>` wrapper that bakes Zod parsing into every call so consumers can't skip it.

**The takeaway:** "the API returns a `User`" is a contract, not a fact. Make the boundary parse, and your component tree gets to assume `User` actually means `User`.
