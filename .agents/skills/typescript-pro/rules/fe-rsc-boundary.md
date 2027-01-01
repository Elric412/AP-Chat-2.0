---
title: Keep `'use client'` and `'use server'` at file boundaries
impact: CRITICAL
impactDescription: Mixing client and server in the same file leaks server-only code (and secrets) into the client bundle.
domain: frontend
tags: nextjs, rsc, server-components, boundaries
---

## Keep `'use client'` and `'use server'` at file boundaries

In React Server Components (Next.js App Router, Remix, Waku), the directives `'use client'` and `'use server'` define a serialization boundary. Code "above" `'use client'` runs only on the server; code in the file with `'use client'` (and everything imported into it) runs on the client. Mixing the two casually leaks server-only modules — including secrets — into the client bundle.

**Incorrect (server import sneaking through a "shared" file):**

```tsx
// utils.ts (no directive, imported by both server and client components)
import { db } from '@/lib/db';                  // server-only
export const STRIPE_SECRET = process.env.STRIPE_SECRET!; // 💥 leaks
export const fmt = (d: Date) => d.toISOString();
```

A single client component importing `fmt` from this file pulls `db` *and* the secret into the client bundle.

**Correct (segregate by file, not by symbol):**

```tsx
// lib/format.ts                      ← truly shared, no server imports
export const fmt = (d: Date) => d.toISOString();

// lib/db.ts                          ← server-only
import 'server-only';
export const db = createDbClient(env.DATABASE_URL);

// app/orders/page.tsx                ← server component (default in App Router)
import { db } from '@/lib/db';
import { OrderList } from './OrderList';
export default async function Page() {
  const orders = await db.orders.list();
  return <OrderList orders={orders} />;
}

// app/orders/OrderList.tsx           ← client component
'use client';
import { fmt } from '@/lib/format';
export function OrderList({ orders }: { orders: Order[] }) {
  // ...
}
```

**Rules of thumb:**

- Add `import 'server-only'` at the top of any module that *must not* end up in a client bundle. The bundler will throw if a client component imports it.
- Add `import 'client-only'` for the symmetric reverse where it matters.
- `'use client'` belongs in **leaf** components — the smallest piece that genuinely needs interactivity. Pushing it down keeps server rendering broad.
- `'use server'` files export server actions only. Don't mix server actions with utilities — the directive applies to the whole file.
- Pass *serializable* data across the boundary. Functions, class instances, `Date`s in some setups, `Map`/`Set`, branded types via Zod's `.brand()` — verify what your framework serializes.

**The wow default:** for any new Next.js app, scaffold `lib/server-only.ts` and `lib/client-only.ts` re-exports plus a comment explaining the boundary. Future contributors will fall into the pit of success.
