---
title: Type middleware so handlers receive narrowed `req`
impact: HIGH
impactDescription: Untyped middleware leaves handlers re-checking the same fields; typed middleware narrows the request shape so handlers can trust it.
domain: backend
tags: middleware, express, fastify, hono, type-safety
---

## Type middleware so handlers receive narrowed `req`

Middleware exists to *enrich* the request — attach an authenticated user, validate a body, parse a session — and that enrichment should show up in the type. When it doesn't, every downstream handler re-checks the same fields, often inconsistently.

**Incorrect (handlers re-check the same things):**

```typescript
app.use(authenticate);
app.get('/me', (req, res) => {
  if (!req.user) return res.status(401).end(); // why? auth ran already
  res.json(req.user);
});
```

**Correct (the type tells the truth):**

```typescript
import type { Request, RequestHandler } from 'express';

interface AuthenticatedRequest extends Request {
  user: User;
}

type AuthedHandler = RequestHandler<unknown, unknown, unknown, unknown> & {
  (req: AuthenticatedRequest, res: Response, next: NextFunction): void;
};

export const authenticate: RequestHandler = async (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  const user = token ? await verifyToken(token) : null;
  if (!user) return res.status(401).json({ error: 'UNAUTHENTICATED' });
  (req as AuthenticatedRequest).user = user;
  next();
};

const me: AuthedHandler = (req, res) => {
  // req.user is User, not User | undefined
  res.json(req.user);
};

app.get('/me', authenticate, me);
```

For Express, **module augmentation** lets you express the enrichment globally:

```typescript
declare global {
  namespace Express {
    interface Request {
      user?: User;        // optional — present only after `authenticate`
      requestId: string;  // always set by a request-id middleware
    }
  }
}
```

Then handlers that *require* a user get a different type that asserts presence — typically via a wrapper:

```typescript
function withAuth<T>(handler: (req: AuthenticatedRequest, res: Response) => T): RequestHandler {
  return (req, res, next) => {
    if (!req.user) return res.status(401).end();
    return handler(req as AuthenticatedRequest, res);
  };
}

app.get('/me', authenticate, withAuth((req, res) => res.json(req.user)));
```

**Framework-specific notes:**

- **Fastify**: use `FastifyRequest<{ Body: T }>` route generics; the framework already narrows `req.body` per-route.
- **Hono**: middleware can declare `Variables` and `Bindings` so `c.var.user` is typed.
- **NestJS**: use Pipes + DTOs (or `@nestjs/zod`) to validate at parameter level; combine with `@UseGuards` for auth narrowing via custom decorators.
- **Next.js / Remix**: see `fe-server-action-validation.md` and `references/nextjs-server-actions-typing.md`.

The principle is universal: **enrichment must show up in the type of the thing being enriched**. Otherwise the type system is lying about what the handler can rely on.
