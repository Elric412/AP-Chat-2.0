---
title: JSDoc on every public export
impact: LOW-MEDIUM
impactDescription: Without JSDoc on exports, consumers (humans and AIs) have no contract beyond the type signature — and the type signature can't say "throws" or "expensive".
domain: shared
tags: style, documentation, jsdoc, public-api
---

## JSDoc on every public export

A public export is a contract. The type signature describes the *shape*, but not *what it does*, *how it can fail*, *what it costs*, or *what assumptions it makes*. JSDoc fills that in — and IDE tooltips, AI assistants, and generated docs all consume it.

**Minimum useful template:**

```typescript
/**
 * Creates a new order from a validated DTO.
 *
 * @param dto         Already-validated input (use `CreateOrderSchema` to validate first).
 * @param ctx         Request-scoped context: `userId` is the buyer.
 * @returns           The persisted Order on success, or a typed error.
 * @throws {AppError} `RATE_LIMITED` if the user has exceeded the per-minute quota.
 *
 * Cost: one DB write + one Stripe API call. Allow ~200ms p95 in production.
 *
 * @example
 * const result = await orderService.create(dto, ctx);
 * if (!result.ok) return mapError(result.error);
 * return result.value;
 */
export async function create(
  dto: CreateOrderDto,
  ctx: RequestContext,
): Promise<Result<Order, CreateOrderError>> {
  /* ... */
}
```

**Tags worth using:**

- `@param`, `@returns` — the obvious ones.
- `@throws {ErrorClass}` — the non-obvious ones; types don't model rejections.
- `@deprecated` — with a sentence on what to use instead and the deprecation horizon.
- `@example` — one short snippet beats two paragraphs of prose.
- `@see` — link related modules or external references.
- `@internal` — flag exports that are public for testing or framework integration but not part of the contract.

**Apply to:**

- Every `export function` / `export const` arrow / `export class`.
- Every method on an exported class.
- Every type alias whose name doesn't immediately convey purpose (`type ApiError = ...` is fine; `type State = ...` needs a comment).

**Skip when:**

- The function is a one-line obvious wrapper (`export const id = <T>(x: T) => x`).
- Tests, build scripts, throwaway prototypes.
- The team uses heavy `@deprecated` tooling and it would just be noise; in that case, JSDoc lives on schemas/types instead.

**Tools that reward you for it:**

- **TSDoc/Typedoc** — turns JSDoc into a static docs site for shared packages.
- **`eslint-plugin-jsdoc`** — `require-jsdoc` for exports, `check-param-names` for sync.
- **AI assistants** — they read JSDoc as priority context, so a one-line JSDoc on a hot symbol meaningfully improves AI completions in the rest of the codebase.

It's the cheapest documentation that survives refactors, because it travels with the function.
