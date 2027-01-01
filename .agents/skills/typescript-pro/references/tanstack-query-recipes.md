# TanStack Query — Type-Safe Recipes

The default mistake teams make with TanStack Query is "set up the cache, type the response, ship." Two months later the cache is full of slightly-off shapes and crashes blame the renderer.

The senior fix: every `queryFn` runs Zod over the response, query keys come from a factory, and mutations return discriminated state.

---

## 1. Type-safe query-key factory

```ts
// queries/keys.ts
export const queryKeys = {
  users: {
    all:    ['users'] as const,
    lists:  () => [...queryKeys.users.all, 'list'] as const,
    list:   (filter: UserFilter) => [...queryKeys.users.lists(), filter] as const,
    detail: (id: UserId) => [...queryKeys.users.all, 'detail', id] as const,
  },
  orders: {
    all:    ['orders'] as const,
    detail: (id: OrderId) => [...queryKeys.orders.all, 'detail', id] as const,
    byUser: (userId: UserId) => [...queryKeys.orders.all, 'byUser', userId] as const,
  },
};
```

Invalidations become structural: `queryClient.invalidateQueries({ queryKey: queryKeys.users.detail(id) })` invalidates *exactly* that one cache entry. `queryKeys.users.all` invalidates everything user-related.

---

## 2. `queryFn` that validates with Zod

```ts
// queries/users.ts
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { queryKeys } from './keys';
import { UserSchema, type User, type UserId } from '@app/contracts/user';

async function fetchUser(id: UserId): Promise<User> {
  const res = await fetch(`/api/users/${id}`);
  if (!res.ok) throw new HttpError(res);
  return UserSchema.parse(await res.json()); // ← the senior move
}

export function useUser(id: UserId) {
  return useQuery({
    queryKey: queryKeys.users.detail(id),
    queryFn:  () => fetchUser(id),
    staleTime: 60_000,
  });
}
```

`data` everywhere downstream is `User | undefined`, and `User` is what the schema actually verified — not what your network call promised.

---

## 3. A reusable `useTypedQuery` wrapper

```ts
// hooks/useTypedQuery.ts
import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { z } from 'zod';

export function useTypedQuery<S extends z.ZodTypeAny>({
  schema,
  fetcher,
  ...options
}: {
  schema:  S;
  fetcher: () => Promise<unknown>;
} & Omit<UseQueryOptions<z.infer<S>>, 'queryFn'>) {
  return useQuery<z.infer<S>>({
    ...options,
    queryFn: async () => schema.parse(await fetcher()),
  });
}
```

Now consumers can't *forget* to validate — there's no path to the cache that bypasses the schema.

---

## 4. Mutations that return discriminated state

```ts
type CreateUserError =
  | { kind: 'validation'; fields: Record<string, string[]> }
  | { kind: 'conflict'; field: 'email' }
  | { kind: 'rate_limited' };

export function useCreateUser() {
  return useMutation<User, CreateUserError, CreateUserInput>({
    mutationFn: async (input) => {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (res.status === 422) throw { kind: 'validation', fields: (await res.json()).fields } as CreateUserError;
      if (res.status === 409) throw { kind: 'conflict', field: 'email' } as CreateUserError;
      if (res.status === 429) throw { kind: 'rate_limited' } as CreateUserError;
      if (!res.ok)            throw { kind: 'rate_limited' /* fallback */ } as CreateUserError;
      return UserSchema.parse(await res.json());
    },
    onSuccess(user) {
      queryClient.invalidateQueries({ queryKey: queryKeys.users.all });
    },
  });
}
```

The third generic on `useMutation<TData, TError, TVariables>` is the leverage. Now `error` is typed as `CreateUserError`, the consumer's `switch` is exhaustive, and adding a fourth failure mode breaks compilation in the consumer — exactly where the new branch needs to be handled.

---

## 5. Optimistic updates with rollback

```ts
const useUpdateUser = () => useMutation({
  mutationFn: updateUser,
  async onMutate(variables) {
    const key = queryKeys.users.detail(variables.id);
    await queryClient.cancelQueries({ queryKey: key });
    const previous = queryClient.getQueryData<User>(key);
    queryClient.setQueryData<User>(key, (old) =>
      old ? { ...old, ...variables.patch } : old,
    );
    return { previous };
  },
  onError(_err, _vars, ctx) {
    if (ctx?.previous) {
      queryClient.setQueryData(queryKeys.users.detail(_vars.id), ctx.previous);
    }
  },
  onSettled(_data, _err, vars) {
    queryClient.invalidateQueries({ queryKey: queryKeys.users.detail(vars.id) });
  },
});
```

The `ctx` returned from `onMutate` is the typed handle for rollback in `onError`.

---

## 6. Infinite queries with typed `getNextPageParam`

```ts
const fetchPosts = async (cursor: string | undefined): Promise<{ items: Post[]; nextCursor: string | null }> => {
  const url = new URL('/api/posts', location.origin);
  if (cursor) url.searchParams.set('cursor', cursor);
  const res = await fetch(url);
  return PostsPageSchema.parse(await res.json());
};

export const useInfinitePosts = () =>
  useInfiniteQuery({
    queryKey: ['posts', 'infinite'] as const,
    queryFn:  ({ pageParam }) => fetchPosts(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
```

`pageParam` is a typed `string | undefined`, not a free-form `unknown`. The schema verifies pagination metadata is always present.

---

## 7. Hydration with RSC + TanStack Query

```ts
// page.tsx (server component)
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = UserIdSchema.parse(id);

  const qc = new QueryClient();
  await qc.prefetchQuery({
    queryKey: queryKeys.users.detail(userId),
    queryFn:  () => fetchUser(userId),
  });

  return (
    <HydrationBoundary state={dehydrate(qc)}>
      <UserDetail id={userId} />
    </HydrationBoundary>
  );
}
```

Server prefetches → cache dehydrated → client rehydrates without a flash. The branded `userId` flows through unchanged.

---

## 8. Rules of thumb

- **Always Zod-parse** in `queryFn`. The cost is microscopic; the safety is enormous.
- **Always use the key factory.** Stringly-typed keys go stale.
- **Type the third generic of `useMutation`** to get a typed `error` for exhaustive UI handling.
- **`useErrorBoundary: true`** on queries that should crash to the boundary instead of rendering an "error" UI per-component. See `fe-error-boundary-typing.md`.
- **Don't mirror server state into local state.** Reading from the cache is cheap; copying to `useState` defeats the cache.
