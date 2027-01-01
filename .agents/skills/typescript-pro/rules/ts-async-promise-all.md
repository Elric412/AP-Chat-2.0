---
title: Independent `await`s belong in `Promise.all`
impact: HIGH
impactDescription: Sequential awaits add full network latency per call. Most async code in the wild is accidentally sequential when it should be parallel.
domain: shared
tags: async, performance, promise-all, waterfall
---

## Independent `await`s belong in `Promise.all`

Sequential `await`s are the #1 server-side perf bug. Each one adds full latency before the next starts. If two calls don't depend on each other, run them in parallel — `Promise.all` is the cheapest 2–10× speedup in computing.

**Incorrect (3 sequential round trips):**

```typescript
const user = await fetchUser(id);
const posts = await fetchPosts(id);
const comments = await fetchComments(id);
return { user, posts, comments };
```

Total latency: `t(user) + t(posts) + t(comments)`.

**Correct (1 round trip in wall time):**

```typescript
const [user, posts, comments] = await Promise.all([
  fetchUser(id),
  fetchPosts(id),
  fetchComments(id),
]);
return { user, posts, comments };
```

Total latency: `max(t(user), t(posts), t(comments))`.

**With partial dependencies:** start independent work eagerly, await later.

```typescript
// Bad — config waits behind auth, data waits behind both
const session = await auth();
const config = await fetchConfig();
const data = await fetchData(session.userId);

// Good — auth and config start in parallel, data joins as soon as auth is done
const sessionPromise = auth();
const configPromise = fetchConfig();
const session = await sessionPromise;
const [config, data] = await Promise.all([
  configPromise,
  fetchData(session.userId),
]);
```

**The `for...of await` trap (a.k.a. await-in-loop):**

```typescript
// 💥 sequential — N round trips
for (const id of userIds) {
  const user = await fetchUser(id);
  results.push(user);
}

// ✅ parallel — 1 round trip in wall time
const results = await Promise.all(userIds.map(id => fetchUser(id)));
```

If the list is unbounded or the downstream resource has rate limits, use `p-limit` or a manual concurrency window:

```typescript
import pLimit from 'p-limit';
const limit = pLimit(5);
const results = await Promise.all(userIds.map(id => limit(() => fetchUser(id))));
```

**`Promise.allSettled` for "I want all results, even if some fail":**

```typescript
const results = await Promise.allSettled([fetchUser(id), fetchPosts(id)]);
const user  = results[0].status === 'fulfilled' ? results[0].value : null;
const posts = results[1].status === 'fulfilled' ? results[1].value : [];
```

`Promise.all` fast-fails on the first rejection. `Promise.allSettled` returns every outcome — useful when partial data is acceptable.

**Where this rule does NOT apply:**

- Operations that genuinely depend on each other (`fetchProfile(user.id)` after `fetchUser()`).
- Side-effecting writes that must be ordered (database transactions in sequence).
- Resource-constrained endpoints where parallel calls would exceed rate limits — use `p-limit` or a queue.

**Pair with `fe-promise-all-data-loading.md`** for the React/RSC version of the same rule.
