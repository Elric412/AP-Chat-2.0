---
title: Independent fetches go in `Promise.all` — never sequential `await` chains
impact: CRITICAL
impactDescription: Sequential awaits in a server component or loader add full network latency per call; this is the #1 perceived-performance bug in React/Next apps.
domain: frontend
tags: react, nextjs, performance, promise-all, waterfall
---

## Independent fetches go in `Promise.all` — never sequential `await` chains

Sequential `await`s in a server component, route loader, `getServerSideProps`, or RSC `page.tsx` are the largest cause of slow-feeling React apps. The fix is mechanical and produces 2–10× speedups.

**Incorrect (3 sequential round trips, page blocked on each):**

```tsx
export default async function DashboardPage() {
  const user      = await fetchUser();
  const projects  = await fetchProjects();
  const usage     = await fetchUsage();
  return <Dashboard user={user} projects={projects} usage={usage} />;
}
```

Total time: `t(user) + t(projects) + t(usage)` — even though the three calls don't depend on each other.

**Correct (1 round trip in wall time):**

```tsx
export default async function DashboardPage() {
  const [user, projects, usage] = await Promise.all([
    fetchUser(),
    fetchProjects(),
    fetchUsage(),
  ]);
  return <Dashboard user={user} projects={projects} usage={usage} />;
}
```

**Even better — parallel fetching via component composition (RSC):**

Each child component awaits its own data; siblings render in parallel because RSC doesn't block them on each other:

```tsx
export default function DashboardPage() {
  return (
    <Dashboard>
      <Suspense fallback={<UserSkeleton />}>     <UserPanel /></Suspense>
      <Suspense fallback={<ProjectsSkeleton />}> <ProjectsPanel /></Suspense>
      <Suspense fallback={<UsageSkeleton />}>    <UsagePanel /></Suspense>
    </Dashboard>
  );
}

async function UserPanel()     { const u = await fetchUser();     return <User user={u} />; }
async function ProjectsPanel() { const p = await fetchProjects(); return <Projects items={p} />; }
async function UsagePanel()    { const u = await fetchUsage();    return <Usage usage={u} />; }
```

Each panel streams in independently; the user sees content as soon as the fastest call resolves.

**With dependencies — start parallel, await later:**

```tsx
export default async function ProfilePage({ params }: { params: { id: string } }) {
  // user is needed for projects (we need user.orgId)
  const user = await fetchUser(params.id);

  // posts and notifications don't depend on each other
  const [projects, notifications] = await Promise.all([
    fetchProjects({ orgId: user.orgId }),
    fetchNotifications({ userId: user.id }),
  ]);

  return <Profile user={user} projects={projects} notifications={notifications} />;
}
```

**The shared-promise pattern (avoid double-fetching):**

```tsx
export default function Page() {
  // Start fetch immediately, but don't await
  const userPromise = fetchUser();

  return (
    <Suspense fallback={<Skeleton />}>
      <Header userPromise={userPromise} />
      <Body userPromise={userPromise} />
    </Suspense>
  );
}

function Header({ userPromise }: { userPromise: Promise<User> }) {
  const user = use(userPromise); // React 19 use() unwraps the promise
  return <h1>Hi, {user.name}</h1>;
}

function Body({ userPromise }: { userPromise: Promise<User> }) {
  const user = use(userPromise); // same promise — only one fetch
  return <main>{user.bio}</main>;
}
```

**Use TanStack Query's parallel hooks on the client:**

```tsx
const userQuery     = useUser(id);
const projectsQuery = useProjects();
// these run in parallel by default — no sequencing needed
```

For dependent client queries, use `enabled`:

```tsx
const userQuery     = useUser(id);
const projectsQuery = useProjects({ orgId: userQuery.data?.orgId }, {
  enabled: userQuery.isSuccess,
});
```

**Where this rule does NOT apply:**

- Calls that genuinely depend on previous results (`fetchPostsByUserId(user.id)`).
- Side-effecting writes that must happen in order (POST then PATCH).
- Rate-limited APIs — sequential or `p-limit` is the right call.

**Pair with `fe-suspense-strategic.md`** for where to place Suspense boundaries, and `ts-async-promise-all.md` for the same idea on the backend.
