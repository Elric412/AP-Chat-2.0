# Craft: code a demanding reviewer would hold up as the example

Taste is a set of decisions you can check. Use the tests below while writing and again on the final diff.

## Decision tests

**Module and function boundaries**
- Before creating a module, class or function, finish the sentence "this hides the decision that ___" (a format, storage choice, protocol, algorithm, policy, vendor). If the blank is just a processing step ("step 2 of the flow"), re-cut.
- Depth: value = capability hidden / interface exposed. Inline a helper that has one caller and a signature about as complex as its body. Pass-through methods (same signature as the callee) are noise.
- Split a function above ~60 lines or 3 levels of nesting; consider splitting from ~25 lines at a natural seam. Never split below ~10 lines just to make functions short. When splitting, keep the branching in the parent and move straight-line computation into pure leaf helpers ("push ifs up, fors down").
- A shared function that has grown mode flags or caller-specific branches is a wrong abstraction: inline it into its callers, then re-extract only what is truly common.

**Duplication**
- Knowledge (a business rule, constant, schema, mapping) lives in exactly one place, immediately.
- Code shape may repeat twice. Extract on the third occurrence, and only when the copies change together for the same reason.
- Before writing a helper, search the repo for one that already exists.

**Data modeling**
- Parse, don't validate: external data becomes a precise type once at the boundary; nothing downstream re-checks it.
- Make illegal states unrepresentable: a record of optional fields whose validity depends on a status field should be one type per state (tagged union, sealed class, enum with payload).
- Use enums over strings and booleans for modes; newtypes or suffixes for units and ids (`timeout_ms`, `amount_cents`); exact types for money (integer minor units or decimal), never binary floats.
- Choose the extension axis on purpose: if new types keep arriving, polymorphism; if new operations keep arriving over a stable set of cases, one exhaustive `match`/`switch` per operation.

**Control flow**
- Preconditions and guard clauses at the top, happy path reading straight down, nesting at most 3.
- No flag variables that steer later branches; compute the decision once and branch on it.
- Exhaustive matches over closed sets, with an explicit failure for the impossible case.

**Errors**
- Classify every failure: caller bug (assert or crash loudly), expected condition (typed error/result handled at the layer that can act), or design it out (idempotent delete, empty collection instead of null).
- Reuse the codebase's error types and style. Never `except: pass`, never log-and-continue on an error that changes the outcome, never catch broader than you can handle.
- Error messages say what failed, with which input, and what the caller can do. They never include secrets.

**Names**
- Whole words; the codebase's existing word for each concept (grep before naming); units and qualifiers as suffixes; booleans read as predicates (`is_expired`, `has_access`).
- A name that needs a comment to explain it is the wrong name. Length proportional to scope.

**Comments**
- Delete comments that narrate what the next line does.
- Write a contract comment where the signature leaves a caller guessing: side effects, units, ownership, ordering, idempotency, error behaviour, complexity.
- Write a why-comment at every non-obvious choice, workaround, magic number, and preserved quirk.
- Update or delete nearby comments in the same change; a stale comment is a bug.

**API surface**
- Smallest surface that covers today's callers; default to private. Every export is depended on forever (Hyrum's law: someone relies on its ordering, timing, and error text).
- No boolean parameters at call sites (`f(x, True)`); use an enum, a keyword-only option, or two functions. Group 3+ related parameters into an options type.
- Return structured data, not formatted strings. Accept the most general input type you need, return the most specific.

**Scope and change shape**
- Solve the stated problem. No speculative interfaces, factories, plugin registries, config knobs or "future-proofing" without a present second use. List follow-ups instead of doing them.
- Leave code you touch slightly better; don't rewrite code you don't need to touch. Keep tidying and behaviour change in separate commits when the repo uses commits.
- The diff is reviewable: tens to low hundreds of lines, single purpose, nothing unrelated.

## Taste ladder (where is this diff?)

| Dimension | Mediocre | Good | Exceptional |
|---|---|---|---|
| Naming | `data`, `tmp2`, `mgr`; same concept, different words | domain words, units in names, predicates for booleans | call sites read like the domain; misuse looks wrong |
| Control flow | nesting 4+, flag variables, rechecked preconditions | guard clauses, branching centralized, pure leaves | happy path straight down; impossible cases unrepresentable |
| Abstraction | pass-through layers, one-impl interfaces, flagged helpers | each module hides one decision | tiny surface, large hidden capability; a likely change touches one place |
| Errors | swallowed, catch-all, null for both "missing" and "failed" | bugs vs expected failures separated, handled where actionable | many errors designed out; the rest typed, documented, tested |
| Data | strings for modes, optional fields gated by status | parsed once into precise types | illegal states unrepresentable |
| Tests | none, or asserting what the code prints | spec-derived oracles, edges, error paths | properties/differential/regression tests that would catch the realistic bug |
| Change | refactor + feature + reformat in one blob | one purpose, small | each step leaves the code strictly better and is independently revertible |

## Refactoring without changing behaviour

1. Pin the current behaviour first: characterization tests on the public surface, and a differential test that runs a frozen copy of the old implementation against the new one on many generated inputs (include boundaries, empty and odd inputs, and anything that looks like a bug). Equality must be exact, including types, ordering and error types.
2. Odd behaviour is preserved, not fixed. Name it in a why-comment ("timestamps before 1970 sort as strings here - legacy behaviour, kept deliberately") and list it in your report for the owner to decide.
3. Move in small steps with the differential test green after each: rename, extract, inline, replace conditionals with tables of data, separate computation from I/O.
4. Stop when the structure reads top to bottom and the next planned change is a local edit. A refactor that only redistributes the same complexity across more files made it worse.
5. Keep the public signature, return shape, exceptions and side effects unchanged unless the task says otherwise.

## Final diff pass

Read the diff top to bottom once purely for these: a name you would rename, a helper you would inline, a comment that narrates, a branch that can't happen, a catch that hides a failure, a magic number without a name, an export that could be private, a line unrelated to the task. Fix each one you find.
