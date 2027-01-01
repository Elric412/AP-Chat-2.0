# Edge Runtime Typing

Edge runtimes (Cloudflare Workers, Vercel Edge, Deno Deploy, Bun's native runtime) have very different constraints from Node.js. The same TS code may compile but fail at runtime if you forget what's available.

---

## What's available — the core invariants

| Available everywhere | Node only | Edge only / preferred |
|----------------------|-----------|------------------------|
| `fetch`, `Response`, `Request`, `Headers`, `URL` | `node:fs`, `node:child_process`, `process` | `globalThis.crypto.subtle`, `WebCryptoAPI` |
| `crypto.randomUUID()` | `Buffer` (mostly) | `caches`, KV namespaces (Workers) |
| Web Streams | Many `node:*` modules | Service bindings (Workers) |
| `console.*` | `process.env` (sometimes via shim) | Per-worker env binding |
| `Promise`, `async/await` | DNS, raw TCP | |

**The default discipline:** if you're targeting "edge or Node," use only standards (Web APIs, `globalThis.crypto`, `fetch`). Reach for `node:*` only when you've decided the code is Node-only.

---

## Tsconfig for edge

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2023", "WebWorker"],         // ← WebWorker, not DOM
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "types": ["@cloudflare/workers-types"], // for Workers; or "@vercel/node" for Edge
    "strict": true,
    // ... usual strict flags ...
  }
}
```

`lib: ["WebWorker"]` instead of `["DOM"]` — there's no `window`, no `document`. Importing them by accident produces runtime errors at first request.

For Vercel Edge / Next.js Edge runtime, use the standard `DOM` lib but be aware that not everything in DOM is available; runtime checks are still your friend.

---

## Environment variables — the per-worker binding

Workers don't have `process.env`. Each request handler receives an `env` object:

```ts
// types/env.d.ts
interface Env {
  DATABASE_URL: string;
  KV: KVNamespace;
  USER_QUEUE: Queue;
  SECRET: string;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = env.DATABASE_URL;            // not process.env
    return new Response('ok');
  },
};
```

Validate `env` with Zod at the boundary, just like `process.env`:

```ts
const EnvSchema = z.object({
  DATABASE_URL: z.string().url(),
  SECRET: z.string().min(32),
});

const validateEnv = (raw: unknown): Env => EnvSchema.parse(raw) as Env;
```

Apply the same `val-env-validation.md` rule — just at the request boundary, not at process startup (workers don't have process startup).

---

## What you give up at the edge

| Lost capability | Workaround |
|-----------------|------------|
| Long-lived in-memory caches | Use KV / Durable Objects / DB |
| Per-process singletons | Module-level still works *within an isolate*, but not across isolates |
| Heavy npm packages with `node:*` deps | Look for `*-edge` variants; e.g., `pg-edge`, Drizzle's HTTP driver |
| Long-running tasks (>30s typically) | Background queues + work splitting |
| Filesystem | R2 / S3 / KV |
| `setInterval` / scheduled tasks | Cron triggers (Workers) / `after()` (Vercel) |
| Native modules (sharp, canvas) | WASM alternatives or external services |

---

## Library choices for edge

| Concern | Edge-compatible pick |
|---------|----------------------|
| Validation | **Valibot** or `@zod/mini` — bundle matters here |
| ORM | **Drizzle with HTTP driver** (`drizzle-orm/neon-http`, `drizzle-orm/d1`) |
| HTTP framework | **Hono** — designed for it |
| KV / cache | Platform-native (Workers KV, Vercel KV, Upstash Redis) |
| Auth | `oslo` or `auth.js` with edge-compatible adapter |
| Logging | Stream to a SaaS (Axiom, Logflare); skip Pino's transports |

---

## Common runtime errors and fixes

| Error | Cause | Fix |
|-------|-------|-----|
| `ReferenceError: Buffer is not defined` | Used `Buffer` directly | Use `TextEncoder`/`TextDecoder`/`Uint8Array` |
| `process is not defined` | Used `process.env` | Use the per-worker `env` binding |
| `Cannot find module 'fs'` | Importing `node:fs` | Use `fetch` to KV/R2/S3 instead |
| Subtle timing bug across requests | Module-level cache spans isolates | Use platform-native cache (KV / Cache API) |
| `crypto.createHash is not a function` | Used Node `crypto` | Use `crypto.subtle.digest('SHA-256', ...)` |

---

## A sanity-checked Worker handler

```ts
import { Hono } from 'hono';
import { z } from 'zod';

interface Env {
  DATABASE_URL: string;
  KV: KVNamespace;
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().url(),
});

const app = new Hono<{ Bindings: Env }>();

app.get('/users/:id', async (c) => {
  // 1. Validate env at the request boundary
  const env = EnvSchema.parse(c.env);

  // 2. Validate input
  const id = UserIdSchema.parse(c.req.param('id'));

  // 3. Try cache
  const cached = await c.env.KV.get(`user:${id}`);
  if (cached) return c.json(JSON.parse(cached));

  // 4. Fetch via HTTP-compatible driver (no node:net)
  const user = await fetchUser(env.DATABASE_URL, id);
  if (!user) return c.json({ error: 'NOT_FOUND' }, 404);

  // 5. Cache; ctx.waitUntil so we don't block the response
  c.executionCtx.waitUntil(c.env.KV.put(`user:${id}`, JSON.stringify(user), { expirationTtl: 60 }));
  return c.json(user);
});

export default app;
```

Every line is edge-compatible. Drop into Workers / Vercel Edge / Bun without changes.

---

## When NOT to use edge

- **Long-lived connections** (DB pools, gRPC streams) — node is better.
- **Heavy CPU work** (image transforms, ML inference) — edge has CPU/memory limits per request.
- **Filesystem-heavy work** — by definition, no.
- **Compatibility with legacy npm packages** — many still don't ship edge-safe builds.

The skill's default for new APIs is Node + Hono. The skill picks edge only when (a) the user asks, or (b) the deployment target makes it free (Vercel deploys handlers to edge by default; embrace it).
