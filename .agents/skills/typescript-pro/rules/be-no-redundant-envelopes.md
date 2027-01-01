---
title: Return the resource directly; let HTTP carry success
impact: MEDIUM-HIGH
impactDescription: `{success, code, data}` envelopes restate what HTTP already says, force `response.data.data` access, and create impossible states.
domain: backend
tags: api-design, http, envelopes, rest
---

## Return the resource directly; let HTTP carry success

The "redundant envelope" anti-pattern wraps every response in `{ success, code, data }`. It restates what HTTP status codes already convey, allows contradictory states like `{ success: true, code: 500 }`, forces clients to write `response.data.data`, and makes TypeScript types either too loose or full of unions.

The HTTP protocol *is* the envelope. Use it.

**Incorrect (envelope on top of HTTP):**

```typescript
res.status(200).json({ success: true,  code: 200, data: user });
res.status(404).json({ success: false, code: 404, data: null, error: 'Not found' });
```

Now the client must:
1. Parse the JSON.
2. Check `success` (which can disagree with the status code).
3. Reach into `data.data`.
4. Handle `error` shape that varies between endpoints.

**Correct (status codes do the work):**

```typescript
// 200 OK — the resource is the body
res.status(200).json(user);

// 201 Created — same shape as a future GET would return
res.status(201).json(order);

// 204 No Content — the body is intentionally empty
res.status(204).end();

// 400 Bad Request — structured error body, consistent across all errors
res.status(400).json({
  error: 'VALIDATION_FAILED',
  message: 'Email is invalid',
  details: { fields: { email: ['must be a valid email'] } },
});

// 404 Not Found
res.status(404).json({ error: 'NOT_FOUND', message: 'User not found' });
```

The error body is *one* discriminated union, defined once, used at every endpoint:

```typescript
type ApiError = {
  error: ErrorCode;             // see val-error-class-discriminant.md
  message: string;
  details?: Record<string, unknown>;
};
```

Pagination metadata, when needed, lives in `Link` headers (RFC 5988) or in a sibling object — not wrapped around the resource:

```typescript
res.set('Link', `<${nextUrl}>; rel="next"`).json(pageOfUsers);
// or
res.json({ items: pageOfUsers, nextCursor: '...' });   // a separate field, not nesting
```

**The exceptions:**

- **GraphQL** has its own envelope by spec — follow it.
- **JSON-RPC / tRPC / gRPC** have their own protocol envelopes — follow theirs.
- **Existing API contracts** — don't refactor a stable public API just to obey this rule. Apply it to new endpoints.

Lean responses are smaller, type more cleanly, and respect a protocol that's been doing this job correctly since 1997.
