# Design: boundaries, contracts and failure semantics

Good design here means: the likely change touches one place, failures have defined outcomes, and there is no machinery the problem didn't ask for.

## Procedure for a new subsystem or a cross-cutting change

1. **Name the decisions to hide.** List what is likely to change (a vendor, a storage engine, a protocol, a policy, a channel) and give each its own module behind a small interface. Everything else stays concrete and simple.
2. **Draw the dependency direction.** Core logic depends on nothing external; adapters (database, HTTP, queues, vendors, clock) depend on the core's interfaces, not the reverse. Wiring happens in one place at startup.
3. **Define the failure semantics before the happy path.** For each external call and each step: what happens on timeout, on transient failure, on permanent failure, on a duplicate request, on a crash halfway through? Write the answers down; they decide the structure more than the happy path does.
4. **Pick the consistency mechanism** (below) for every place where two things must change together.
5. **Count the moving parts.** For each mechanism you add (table, worker, lease, status, retry loop), name the failure it handles. A mechanism without a named failure goes; one that handles a failure the ticket doesn't have goes too.
6. **Compare two designs** in a few lines each: what a likely future change costs in each, what can fail, how many new concepts each introduces. Pick the one with fewer concepts that still meets the failure semantics.
7. **Write a short design note** (when the task asks, or when the change creates a boundary others will build on): the decision, the alternatives rejected and why, the failure semantics, what is deliberately not built. Half a page is usually enough.

## Right-sizing

- Start with a well-modularized monolith; split a service out only for a named reason (independent scaling, separate team, isolation of a failure domain) with deployment, monitoring and contract testing in place.
- One implementation behind an interface is fine when the interface marks a real seam (I/O, vendor, a change already planned). Interfaces "for flexibility", plugin registries, generic event buses and abstract base hierarchies need a present second use.
- Prefer boring, already-present technology. Every new dependency, queue or datastore is an operational burden; adopt it only when the simple option demonstrably fails.

## Consistency patterns

- **Two writes that must agree** (database + message, database + email, two services): never dual-write. Write the intent to the database in the same transaction as the state change (transactional outbox), and have a dispatcher deliver it and mark it done. Delivery becomes at-least-once, so the receiver or the dispatcher must deduplicate.
- **Retries with side effects**: make the operation idempotent. Use a stable key per logical operation (request id, `(entity, action)` pair) enforced by a unique constraint, store the outcome with the key, and return the stored outcome on repeat.
- **Check-then-act on shared state**: replace with one atomic conditional write (compare-and-swap, `UPDATE ... WHERE version = ?`, `INSERT ... ON CONFLICT`, a unique constraint) instead of reading, deciding, and writing in separate steps.
- **Invariants across rows or entities**: enforce in the database (unique, check, foreign key constraints, serializable transaction) rather than in application code alone.

## Failure handling

- Every remote call (HTTP, DB, queue, vendor SDK) has a timeout; pass deadlines down instead of stacking independent timeouts.
- Retry only transient failures, only idempotent operations, at one layer only, with capped exponential backoff and jitter, and a retry budget. Retries at several layers multiply (3 retries at each of 5 layers is 243x the load).
- Distinguish transient (retry later) from permanent (record, alert, never retry) errors explicitly in the type or the handler.
- Fallback paths that rarely run are latent bugs; test them or prefer designs that need none (static stability).
- The primary operation must not fail because a secondary one did (notifications, analytics, cache fills). Record the secondary failure for retry instead of losing it or failing the user.

## Contracts and evolution (APIs, schemas, events, files)

- Changes are additive. Removing or renaming goes through expand/contract: add the new form, migrate writers, migrate readers, remove the old form - each step deployable on its own.
- Never reuse a field, flag, enum value or column name for a new meaning.
- Schema changes keep already-deployed data and old readers working through the transition; check both, not only a fresh setup.
- Validate configuration and generated data like user input: size limits, schema checks, and on failure keep the last known good version instead of crashing.
- New risky behaviour ships behind a flag or kill switch when the codebase has that mechanism.
