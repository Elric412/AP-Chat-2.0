# Whirl inheritance — implementation plan

Design: [2026-11-17-whirl-inheritance-design.md](../specs/2026-11-17-whirl-inheritance-design.md)

Baseline measured before changes: `npm test` → 159 files / 1286 tests passing,
1 skipped. `npm run typecheck` → 9 errors (pre-existing).

## Steps

1. **Model search matcher** — rewrite `src/lib/model-search.ts` with folding,
   squashed tiers, weighted fields, legacy penalty and stable ties; add
   `company` to `ComposerModel` and populate it in `useComposerModels`.
   *Verify*: `src/test/model-search.test.ts` (new) covers punctuation folding,
   run-together names, distinctive-word matching, legacy demotion, exact-hit
   override, and input order preservation.

2. **Availability model** — new `src/lib/model-availability.ts` (pure) plus
   `useAvailableProviders()`. Wire the default-selection correction into
   `App.tsx`, and `available`/`company` into the composer model list.
   *Verify*: `src/test/model-availability.test.ts` (new) covers unknown state,
   keyed selection, keyless providers, and "leave the choice alone".

3. **Model picker** — mark unavailable rows (`No key`), sort available first
   while keeping catalog order within groups, and show a "no provider
   configured" hint in the search view. Replace the stub filter menu with a real
   one.
   *Verify*: `src/test/model-filter-menu.test.tsx` (new) renders the trigger,
   applies a provider filter and a capability filter, and clears them.

4. **Composer queue** — new `src/hooks/use-composer-queue.ts`; pass
   `onQueue`/`queued`/`onDequeue` from `ChatPage` and `ChatView`; drain exactly
   once when the stream settles.
   *Verify*: `src/test/composer-queue.test.tsx` (new) covers enqueue-during-
   generation, FIFO drain order, exactly-once drain, removal, and enqueue
   rejection while idle.

5. **Typecheck repair** — conform `browser-runtime.ts` to the canonical
   `ArtifactRecord`/`EvidenceRecord`/`ApprovalRecord` shapes, add
   `WAITING_APPROVAL` to `NodeStatus`, add `maxResults` to `FuseRankOptions`
   (honouring it in `fuseAndRankHits`), fix the stale `APP_SCOPE` test import and
   the obsolete `hasHistoryToolUse` argument.
   *Verify*: `npm run typecheck` exits 0.

6. **Full verification** — `npm test`, `npm run lint`, `npm run build`,
   `npm run eval`, plus `npm run bench:*` where the change touches a hot path
   (model search is the only one).

## Results (measured)

- `npm run typecheck` — 0 errors (was 9).
- `npm test` — 163 files, 1329 passing (was 1286), 3 skipped.
- `npm run lint` — clean. `npm run build` — succeeded. `npm run eval` — 4/4.
- `npm run bench:models` (93-model catalog, 10 queries, 20k iterations):
  previous substring matcher ~51k ops/sec (0.020 ms/search) with 3 of 10
  queries unanswered; folded matcher ~24k ops/sec (0.041 ms/search) with 1 of
  10 unanswered. The first implementation of the folded matcher ran at 1,495
  ops/sec (0.67 ms/search) because it re-normalized every field per keystroke;
  caching folded fields per model plus precomputing query terms recovered 17x.
  The remaining 2x compared with a bare `toLowerCase().includes()` is the price
  of folding and weighting; at 0.04 ms per search it is not on the keystroke path
  in any perceptible way.

## Non-goals

Memory engine (out of scope per the task), Convex/Clerk migration, whitelabel
tiers, message identity/caching ports (rejected in the design), MCP transport
(no server-side OAuth host in a BYOK app).
