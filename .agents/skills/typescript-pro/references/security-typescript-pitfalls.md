# Security Pitfalls in TypeScript

TypeScript can't prevent security bugs by itself — types are erased at runtime. But several common bugs are TypeScript-shaped: things the type system would catch *if* you set it up right. This is the catalog.

---

## 1. Secrets leaking into client bundles

The single most common TS-shaped security bug: importing a server-only module from a client component, dragging an environment secret along.

**The trap:**

```ts
// lib/utils.ts (no directive)
export const STRIPE_SECRET = process.env.STRIPE_SECRET!;
export const fmt = (d: Date) => d.toISOString();

// client component
'use client';
import { fmt } from '@/lib/utils';   // ← also pulls STRIPE_SECRET into the bundle
```

**Fixes:**

- `import 'server-only';` at the top of any module that must never bundle to the client (`fe-rsc-boundary.md`).
- Separate "shared" modules from "server-only" modules at the file level.
- Audit with `next-bundle-analyzer` after every meaningful change.
- For client-side environment variables, use a *separate* schema with the `NEXT_PUBLIC_` (or equivalent) prefix.

## 2. `as` on external data

A cast tells the compiler to *pretend* the data is the right shape. On data from `fetch`, `req.body`, `JSON.parse`, or `localStorage`, that lie can become a security issue:

```ts
const user = JSON.parse(cookieValue) as { isAdmin: boolean };
if (user.isAdmin) grantAccess();   // attacker controls the cookie
```

**Fix:** `val-validate-at-boundaries.md`. Always Zod-parse external data. Authorization checks read from validated, server-trusted sources — never from client-supplied JSON.

## 3. Server actions trusting hidden form fields

```tsx
'use server';
export async function deletePost(formData: FormData) {
  const userId = formData.get('userId') as string;  // attacker sets this
  await db.posts.deleteByUser(userId);              // deletes someone else's posts
}
```

**Fix:** never trust client-supplied IDs of trust-sensitive resources. Resolve the user ID from the *server-side session* inside the action (`fe-server-action-validation.md`).

## 4. Webhook handlers without signature verification

```ts
app.post('/webhooks/stripe', (req, res) => {
  const event = req.body;          // attacker can forge any event
  if (event.type === 'charge.succeeded') fulfillOrder(event.data);
});
```

**Fix:** verify the signature with the provider's official verifier *before* parsing. Then run idempotency dedupe (`be-idempotency-keys.md`).

```ts
const event = stripe.webhooks.constructEvent(req.rawBody, sig, env.STRIPE_WEBHOOK_SECRET);
```

## 5. Prototype pollution via `JSON.parse`

```ts
const data = JSON.parse(userInput);
Object.assign({}, data);            // if userInput is '{"__proto__": {...}}', oops
```

**Fix:** Zod parsers don't trigger prototype pollution because they construct fresh objects. Plain `JSON.parse` + `Object.assign` is the dangerous combo. Always parse into a known shape.

## 6. `dangerouslySetInnerHTML` with user content

Self-explanatory. The component name has "dangerously" in it for a reason.

```tsx
<div dangerouslySetInnerHTML={{ __html: userBio }} />   // XSS
```

**Fix:** sanitize with `DOMPurify` or render as text. If you genuinely need HTML rendering (e.g., a markdown editor), use a vetted library that produces sanitized output (`react-markdown` + the `rehype-sanitize` plugin).

## 7. `eval` in dependencies

You probably don't write `eval` directly. Some npm packages do. Audit:

```bash
npx are-you-es5    # detects eval / new Function in deps
npm audit          # known CVEs
```

For edge runtimes, `eval`/`new Function` is often disabled outright — packages that use them break loudly, which is convenient.

## 8. Logging secrets

```ts
log.info('user signed in', { user: req.body });   // body might contain a password
```

**Fix:** never log raw request bodies. Allow-list which fields go to logs. Use the typed `LogContext` (`be-typed-logging-context.md`) so the schema *prevents* accidentally logging a password field.

## 9. `||` vs `??` for security defaults

```ts
const expiry = userExpiry || DEFAULT_EXPIRY;   // 0 (never) becomes DEFAULT
```

`0` is falsy. `||` falls through. `??` only falls through on `null` or `undefined`. For security-relevant defaults (expiry times, retry counts, rate limits), use `??`.

## 10. Open redirects

```ts
const next = req.query.next as string;
res.redirect(next);                 // attacker sends ?next=https://phishing.example
```

**Fix:** validate that `next` is a same-origin, expected path:

```ts
const NextSchema = z.string().regex(/^\/[a-z0-9/_-]*$/i);
const next = NextSchema.safeParse(req.query.next);
res.redirect(next.success ? next.data : '/');
```

## 11. CORS misconfiguration

```ts
res.header('Access-Control-Allow-Origin', '*');
res.header('Access-Control-Allow-Credentials', 'true');   // ← security disaster
```

`*` + credentials is rejected by browsers, but the intent (open the API to anyone) is the bug. Allow specific origins; never use `*` for endpoints that read cookies.

## 12. Timing-safe comparisons

```ts
if (req.headers['x-api-key'] === env.API_KEY) grantAccess();   // timing attack
```

**Fix:** use `crypto.timingSafeEqual` (Node) or the equivalent on your runtime.

```ts
import { timingSafeEqual } from 'node:crypto';
const a = Buffer.from(req.headers['x-api-key'] ?? '', 'utf8');
const b = Buffer.from(env.API_KEY, 'utf8');
if (a.length === b.length && timingSafeEqual(a, b)) grantAccess();
```

---

## The TypeScript-specific defense in depth

1. **Validate every boundary with Zod** (`val-validate-at-boundaries.md`).
2. **Brand sensitive identifiers** so a `UserId` can't be passed where a `SessionToken` is expected (`ts-branded-types.md`).
3. **`server-only` markers** on modules that must never reach the client.
4. **`useUnknownInCatchVariables`** so caught errors are narrowed deliberately (`ts-catch-unknown-narrow.md`).
5. **Versioned schemas** for persistent payloads (`val-version-storage-schemas.md`) — prevents replay attacks across schema migrations.
6. **Idempotency keys** on mutating endpoints (`be-idempotency-keys.md`).
7. **Typed logging** that disallows PII fields by construction (`be-typed-logging-context.md`).

None of these are silver bullets. Together they raise the floor.
