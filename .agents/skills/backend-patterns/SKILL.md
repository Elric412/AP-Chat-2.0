---
name: backend-patterns
description: Server-side architecture patterns — API route conventions, middleware strategies, authentication and authorization flows, caching layers, and server best practices across Node.js, Python, Go, and Rust. Use this skill when the task involves backend services, server logic, API endpoints, middleware, auth flows, or caching. Triggers on backend, server-side, API, middleware, authentication, REST, RPC, and caching tasks.
license: MIT
metadata:
  author: detent-cross-stack
  version: "1.0.0"
---

# Backend Patterns — Server-Side Architecture Skill

> **Scope.** This skill provides backend architecture patterns, middleware strategies, authentication flows, caching patterns, and server-side best practices across Node.js, Python, Go, and Rust.
>
> **When loaded.** When `DECODED_BRIEF.task_class ∈ {backend, api, fullstack}` or when the task involves server logic, API routes, or database operations.
>
> **Consumed by.** `general/backend-engineer`, `general/architect`, `general/code-architect`.

---

## 1. API Route Patterns

### REST Conventions

```
GET    /resources          → list (paginated)
GET    /resources/:id      → read single
POST   /resources          → create
PUT    /resources/:id      → full update
PATCH  /resources/:id      → partial update
DELETE /resources/:id      → soft-delete (prefer) or hard-delete
```

**Naming rules:**
- Plural nouns for collections (`/users`, `/orders`)
- Kebab-case for multi-word resources (`/order-items`)
- Nested resources for ownership (`/users/:id/orders`)
- Never verbs in URLs (`/getUser` → `GET /users/:id`)

### Consistent Response Shape

```typescript
// Success
{ data: T, meta?: { page, total, hasMore } }

// Error
{ error: { code: string, message: string, details?: object[] } }
```

### Status Codes (use correctly)

| Code | When |
|------|------|
| 200 | Success with body |
| 201 | Created |
| 204 | Success, no body |
| 400 | Bad request (validation) |
| 401 | Not authenticated |
| 403 | Not authorized |
| 404 | Not found |
| 409 | Conflict (duplicate) |
| 422 | Unprocessable entity |
| 429 | Rate limited |
| 500 | Server error |

---

## 2. Middleware Patterns

### The Middleware Stack (order matters)

```
Request → CORS → Rate Limiter → Auth → Validation → Handler → Error Handler → Response
```

1. **CORS** — configure explicitly, never `*` in production
2. **Rate limiting** — per-IP, per-user, per-endpoint
3. **Authentication** — verify JWT/session before handler
4. **Validation** — validate input before processing
5. **Handler** — business logic
6. **Error handler** — catch-all structured error responses

### Error Handling Middleware

```typescript
// Always structured, never raw stack traces
app.use((err, req, res, next) => {
  const status = err.status || 500;
  const code = err.code || 'INTERNAL_ERROR';
  const message = status === 500 ? 'Internal server error' : err.message;

  // Log the real error server-side
  if (status === 500) logger.error(err);

  res.status(status).json({
    error: { code, message, ...(err.details && { details: err.details }) }
  });
});
```

---

## 3. Authentication Patterns

### JWT Flow

```
1. Client sends credentials → POST /auth/login
2. Server validates, returns { accessToken, refreshToken }
3. Client sends accessToken in Authorization: Bearer <token>
4. Server validates token, extracts user
5. On 401, client uses refreshToken → POST /auth/refresh
```

**JWT rules:**
- Short-lived access tokens (15 min)
- Long-lived refresh tokens (7 days), stored in httpOnly cookie
- Never store tokens in localStorage (XSS vulnerable)
- Include only essential claims (userId, role)

### Session-Based Auth

- Use for traditional web apps where SSR handles auth
- Store session in Redis (not memory) for horizontal scaling
- `sameSite: 'lax'`, `httpOnly: true`, `secure: true`

---

## 4. Caching Strategies

| Strategy | When | TTL |
|----------|------|-----|
| HTTP Cache-Control | Static assets, rarely-changing data | hours-days |
| Redis/Memcached | Frequently read, rarely written data | minutes-hours |
| In-memory cache | Hot data, single-instance ok | seconds-minutes |
| CDN edge cache | Public, static content | hours-days |

**Invalidation patterns:**
- **Write-through** — update cache on every write (consistent but more writes)
- **Cache-aside** — read from cache, miss → read from DB, write to cache (most common)
- **TTL-based** — let cache expire naturally (simplest, eventual consistency)

---

## 5. Background Job Patterns

```typescript
// Queue-based (BullMQ, Celery, Sidekiq)
await emailQueue.add('send-welcome', { userId, email });

// Consumer
emailQueue.process('send-welcome', async (job) => {
  await sendEmail(job.data.email, 'Welcome!');
});
```

**Rules:**
- Idempotent handlers (safe to retry)
- Dead letter queue for failed jobs
- Backoff strategy for transient failures
- Separate queues for different priority levels

---

## 6. Database Access Patterns

### Repository Pattern

```typescript
// Separate data access from business logic
interface UserRepository {
  findById(id: string): Promise<User | null>;
  findByEmail(email: string): Promise<User | null>;
  create(data: CreateUserInput): Promise<User>;
  update(id: string, data: UpdateUserInput): Promise<User>;
}
```

### Transaction Pattern

```typescript
// Group related operations
await db.transaction(async (tx) => {
  const order = await tx.insert(orders).values(orderData);
  await tx.insert(orderItems).values(items.map(i => ({ ...i, orderId: order.id })));
  await tx.update(inventory).set({ stock: sql`stock - ${quantity}` });
});
```

### N+1 Prevention

```typescript
// ❌ N+1 — one query per user
const users = await db.query.users.findMany();
for (const user of users) {
  user.orders = await db.query.orders.findMany({ where: eq(orders.userId, user.id) });
}

// ✅ Batch — two queries total
const users = await db.query.users.findMany({
  with: { orders: true }
});
```

---

## 7. Security Checklist (non-negotiable)

- [ ] Input validation at API boundary (Zod, Pydantic, joi)
- [ ] Parameterized queries (no string concatenation SQL)
- [ ] Auth on every endpoint (even "internal" ones)
- [ ] Rate limiting on auth endpoints
- [ ] CORS configured explicitly
- [ ] Secrets in environment variables, never in code
- [ ] HTTPS only in production
- [ ] Security headers (HSTS, X-Content-Type-Options, X-Frame-Options)
- [ ] Dependency audit (`npm audit`, `pip audit`)
- [ ] No stack traces in production error responses
