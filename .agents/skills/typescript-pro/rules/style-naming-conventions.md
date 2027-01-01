---
title: PascalCase / camelCase / UPPER_SNAKE_CASE / descriptive generics
impact: MEDIUM
impactDescription: Consistent naming reduces cognitive load and lets AI and humans both navigate code by visual cues alone.
domain: shared
tags: style, naming, conventions
---

## PascalCase / camelCase / UPPER_SNAKE_CASE / descriptive generics

Naming is half the battle. These four conventions are not aesthetic choices — they're how readers (humans and AIs) parse the role of a symbol in a glance.

| Kind | Convention | Examples |
|------|------------|----------|
| **Types, interfaces, classes, type-level constructs** | `PascalCase` | `User`, `OrderRepository`, `CreateOrderRequest`, `HttpStatusCode` |
| **Variables, functions, methods, parameters** | `camelCase` | `getUserById`, `processPayment`, `isValidEmail`, `currentUser` |
| **Module-level constants and enum-like values** | `UPPER_SNAKE_CASE` | `MAX_RETRY_ATTEMPTS`, `DEFAULT_PAGE_SIZE`, `JWT_EXPIRATION_MS` |
| **Generic parameters** | `PascalCase`, **descriptive** | `TEntity`, `TId`, `TCreateDto`, `TError` — *not* `T`, `K`, `V` |
| **Boolean variables and flags** | `is`/`has`/`can`/`should` prefix | `isAdmin`, `hasPermission`, `canEdit`, `shouldRetry` |
| **Side-effect functions** | verb prefix | `sendEmail`, `createUser`, `updateInventory` |
| **Pure transforms** | noun phrase OK | `formattedDate`, `normalizedEmail`, `userInitials` |
| **React components** | `PascalCase` | `UserCard`, `LoginForm` |
| **React hooks** | `useXxx` | `useUser`, `useDebounce` |

**Things to avoid:**

- **`I`-prefixed interfaces** (`IUserRepository`). Modern TS doesn't need it, and the prefix adds noise. Use `UserRepository` for both the interface and (if needed) `PrismaUserRepository` for the implementation.
- **Single-letter generics** for domain-specific code. `T` is fine in `Array<T>`-style utilities; `Repository<T, K>` is not — `Repository<TEntity, TId>` is.
- **Cute abbreviations** (`usr`, `ord`, `cfg`). Not autocompletable, not greppable.
- **Booleans without a verb prefix** (`admin`, `valid`). Reads as a noun and confuses ternaries.

**Where to deviate:**

- Match an existing codebase's conventions. Consistency beats correctness when joining a project.
- Match framework conventions where they exist (e.g. NestJS decorators have their own world).
- Test fixtures and one-shot scripts — looser rules are fine; the cost of a typo is low.

**The compounding effect:** once these conventions are uniform across a codebase, the LLM (and a human) can read 50 lines and infer the role of every symbol without lookups. That's a real velocity multiplier.
