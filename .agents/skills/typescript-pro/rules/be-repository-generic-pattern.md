---
title: Type repositories with multi-parameter generics
impact: MEDIUM
impactDescription: A single generic for "the entity" loses the distinction between Create DTO, Update DTO, and ID type — leading to subtle wrong-type-passed bugs.
domain: backend
tags: architecture, repository, generics, persistence
---

## Type repositories with multi-parameter generics

A repository handles four related-but-distinct types: the entity, the ID, the create-DTO, and the update-DTO. Compressing them into a single `<T>` forces casts and ambiguity. Splitting them gives you a contract the compiler enforces end-to-end.

**Incorrect (one generic to rule them all):**

```typescript
interface Repository<T> {
  findById(id: string): Promise<T | undefined>;
  create(data: T): Promise<T>;     // means consumers must pass `id`, `createdAt` etc.
  update(id: string, data: T): Promise<T>; // forces full-object PATCH
}
```

**Correct (one generic per concern):**

```typescript
export interface PaginationOptions {
  readonly cursor?: string;
  readonly limit:   number;
}

export interface PaginatedResult<T> {
  readonly items:      ReadonlyArray<T>;
  readonly nextCursor: string | null;
}

export interface Repository<
  TEntity,
  TId,
  TCreateDto,
  TUpdateDto,
  TFilter = Partial<TEntity>,
> {
  findById(id: TId):                                              Promise<TEntity | undefined>;
  findMany(filter: TFilter, pagination: PaginationOptions):       Promise<PaginatedResult<TEntity>>;
  create(dto: TCreateDto):                                        Promise<TEntity>;
  update(id: TId, dto: TUpdateDto):                               Promise<TEntity | undefined>;
  delete(id: TId):                                                Promise<boolean>;
}
```

Concrete usage with branded IDs and Zod-derived DTOs:

```typescript
import type { UserId } from './ids';
import type { User, CreateUser, UpdateUser } from './schemas';

export interface UserRepository
  extends Repository<User, UserId, CreateUser, UpdateUser> {}
```

Now:
- `create` cannot accept a full `User` (no `id` or `createdAt`).
- `update` accepts a partial patch, not the whole entity.
- `findById` will never accept a `PostId` — branded types and the generic together prevent it.

**Where to defer:**

- For trivial CRUD against a single ORM that already emits exact types (Drizzle, Kysely, Prisma) — use the ORM types directly and skip the abstraction. Generic repositories pay off when there's more than one storage backend, or when the domain entity diverges from the persistence model (DDD style).
- For read-only or query-heavy services, replace `update`/`delete` with the read-only subset rather than stubbing them out.

Repositories are the seam between domain and persistence. Make the seam type-safe and tests become trivial: every dependency arrives via the constructor (`be-deps-via-constructor.md`), and every fake is a 30-line in-memory implementation of the same interface.
