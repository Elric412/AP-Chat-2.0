---
title: Domain → application → infrastructure, never the reverse
impact: HIGH
impactDescription: When the domain depends on infrastructure, swapping a database becomes "rewrite the app." When it doesn't, it becomes a 30-line change.
domain: shared
tags: architecture, layering, hexagonal, ddd
---

## Domain → application → infrastructure, never the reverse

A working layering rule, applied in the small as well as the large:

```
domain/         pure types and pure functions; no I/O, no framework imports
application/    use cases, services, orchestration; depends on domain
infrastructure/ databases, HTTP clients, queues, file system; depends on application
interface/      controllers, server actions, CLI; depends on infrastructure + application
```

Dependencies flow downward. The **domain layer never imports infrastructure** — not Prisma, not Express, not Redis. It exposes interfaces; infrastructure implements them.

**Incorrect (domain leaks the database):**

```ts
// domain/user.ts
import { prisma } from '@/infrastructure/db';   // 💥 wrong direction
export class User {
  async save() { await prisma.user.upsert({ ... }); }
}
```

Now `User` cannot be constructed in a test without booting Prisma. The domain has been swallowed by infrastructure.

**Correct (domain is pure; infrastructure adapts to it):**

```ts
// domain/user.ts
export interface User { id: UserId; email: Email; /* ... */ }
export interface UserRepository {
  findById(id: UserId): Promise<User | undefined>;
  save(user: User):     Promise<void>;
}
```

```ts
// infrastructure/prisma-user-repository.ts
import { prisma } from './db';
import type { User, UserId, UserRepository } from '@/domain/user';

export class PrismaUserRepository implements UserRepository {
  async findById(id: UserId): Promise<User | undefined> { /* ... */ }
  async save(user: User):     Promise<void>            { /* ... */ }
}
```

```ts
// application/user-service.ts
import type { UserRepository, UserId } from '@/domain/user';

export class UserService {
  constructor(private readonly users: UserRepository) {}
  async getById(id: UserId) { return this.users.findById(id); }
}
```

The composition root (`main.ts` / `bootstrap.ts`) wires `new UserService(new PrismaUserRepository())`. Tests pass `new InMemoryUserRepository()`. Switching to Postgres-via-Drizzle is a single new infrastructure file.

**Pragmatic notes:**

- For **small apps**, you don't need separate npm packages — folders are enough. The rule is the import direction, not the build configuration.
- **ESLint `no-restricted-imports`** pinning the direction makes the rule survive new contributors:
  ```json
  "no-restricted-imports": ["error", { "patterns": [
    { "group": ["@/infrastructure/*"], "importNames": [] /* ban from domain */ }
  ] }]
  ```
- For **frontend apps**, the same idea: `domain` (types, schemas) → `features` (hooks, components) → `app` (routes, layouts). The backend version is the same shape under different names.

This rule is what makes a codebase still feel small after two years.
