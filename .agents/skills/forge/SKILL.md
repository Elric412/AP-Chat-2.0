---
name: forge
description: Engineering procedure for writing, changing, debugging, optimizing, reviewing and designing code so the result is correct, simple and proven by executed checks. Use for any coding task beyond a one-line edit - features, bug fixes, refactors, performance work, algorithmic problems, concurrency, security-sensitive code, schema or API changes, system design, code review, or work in an unfamiliar codebase or library.
---

# forge

Correct first, then simple, then fast enough. Every claim about the code is backed by something you ran.

## Size the work first

Pick the tier by blast radius and reversibility, not by line count.

- **Small** - local, reversible, spec is clear (one function, a message, a config value). Do steps 1-3 in one quick pass, make the change, run the nearest tests, read your diff. Skip the references and scripts; break the code once by hand to see your new test fail.
- **Standard** - a feature or bug spanning a few files. Run the whole loop.
- **Deep** - crosses modules or a public contract (API, schema, file format), or touches money, auth, user data, concurrency, performance targets, or anything irreversible. Run the whole loop, load the matching reference, and add one independent verification technique beyond example tests.

When unsure between two tiers, take the higher one.

## The loop

1. **Understand.** Turn the request into acceptance criteria you could execute. List what the request leaves open; settle the questions that change the design from the code or by asking, and state the rest as assumptions. A user's diagnosis or a reviewer's claim is a hypothesis to check, not a fact.
   *Done when* you can say what "correct" means as a check you could run.
2. **Inspect.** Navigate by symbol: definition, callers, tests, neighbours. Match the conventions you find (naming, error style, layering, how tests, config and schema changes are done) over your own preferences. Before changing a signature, data shape or schema, list every reader and writer of it. Read version pins and the installed library source before trusting memory of an API.
   *Done when* you can name the exact functions to change, the existing helpers to reuse, and every caller affected - and, on Standard or Deep work, you have opened every reference in the table below whose row matches the task.
3. **Analyze.** For a bug, reproduce it first with a failing test or script, failing for the reported reason. For any change, write down the invariants that must hold and the hostile inputs: empty, one, boundary values, duplicates, huge, malformed, concurrent, and each dependency failing. Get the complexity budget from the largest real input size.
   *Done when* the root cause or the key invariants fit in one sentence each, and you know which check will prove the change.
4. **Design.** Choose the simplest structure that fully meets the criteria and fits the codebase. On Deep work, sketch two options in a couple of lines each and pick by what is cheaper to change later. Say what you are deliberately not doing.
   *Done when* the plan fits in a few lines and names its verification.
5. **Implement.** Make the smallest diff that solves the whole problem. Reuse before you write. Run the cheapest check (parse, type check, lint, the one test) after each meaningful edit. When a check first goes green, checkpoint (commit, stash, or save the diff) so later edits can't destroy a working state.
   *Done when* the acceptance checks pass.
6. **Verify.** Run the tests around the change, not only the new ones, plus the checks the repo uses (types, lint, build). Exercise the change the way a user would at least once (CLI, endpoint, script). Try to break it: run the hostile inputs from step 3.
   *Done when* every acceptance criterion maps to a command you ran and its result.
7. **Refine.** Reread the whole diff as a demanding reviewer (see the checklist below), fix what you find, rerun verification.
   *Done when* you would merge it without comments.

## Rules that change the default

**Evidence over belief.** If you can answer a question about behaviour by running something (a REPL line, a probe script, `--help`, a test), run it instead of reasoning about it. Performance and correctness claims come with the command and the numbers.

**Tests that can fail.**
- Expected values come from the spec, the domain, or an independent oracle (a brute-force version, the old implementation, a hand calculation), never from copying what the new code prints.
- Prove each new test can go red: break the code on purpose, or on Standard and Deep work run `scripts/mutation_check.py`, and watch it fail.
- Use the test tools the project already declares (check the manifest and existing test imports). If a property-testing library isn't among them, write the property as a seeded loop over generated inputs with the standard library.
- Every error path you add or touch gets a test that forces it.
- Behaviour-preserving work (refactor, optimization, migration) starts by capturing the old behaviour as an oracle and comparing old and new on many generated inputs.

**Tests are not yours to bend.** Never edit, skip, loosen or delete an existing test, assertion, timeout or check to get green, and never branch on test inputs. If a test contradicts the spec, stop and report the specific test and the conflict - that is a successful outcome. "No change needed" is also a valid outcome when the evidence shows the behaviour is already right.

**When stuck, step back.** After two failed attempts at the same idea, stop editing, restate what the evidence shows, and pick a different hypothesis or approach. Never pile a third patch on a theory the last two disproved.

**Earn every abstraction.** A new function, class, module, interface, config option or dependency (including a test dependency) must hide a real decision or remove real duplication today. If it has one caller and its interface is not simpler than its body, inline it. Never add a boolean or mode parameter to a shared function to serve a new caller. Knowledge used in more than one place (a filter, a status definition, a threshold, a mapping) lives in exactly one named place; a pasted copy is a defect. Keep logic in pure functions; keep I/O, time and randomness at the edges where tests can replace them.

**Parse at the boundary.** Validate and convert external input (requests, files, env, DB rows, other services, model output, config you generate yourself) once, into precise types, where it enters. Inside, rely on the types. Fail closed on anything you can't parse.

**Failures are designed.** For each failure, decide: caller bug (assert, crash loudly), expected condition (typed error or result, handled where someone can act), or designed away (an idempotent operation, an empty result). Never swallow an error, never catch more than you can handle, and give every remote call a timeout.

## Load a reference when the task needs it

Read only the ones that match; each is self-contained. Paths are relative to this skill's folder.

| Task involves | Read |
|---|---|
| Any Standard or Deep task that writes or restructures code | `references/craft.md` |
| Choosing what tests to write; test oracles, properties, flaky tests | `references/testing.md` |
| A bug, failing test, crash, wrong output, or regression | `references/debugging.md` |
| Making something faster or lighter; queries; benchmarks | `references/performance.md` |
| An algorithmic or data-structure problem; tight input-size limits | `references/algorithms.md` |
| New subsystems, module boundaries, APIs, schemas, integrations, retries, failure handling | `references/design.md` |
| Untrusted input, auth, secrets, crypto, files, URLs, shell, SQL, dependencies | `references/security.md` |
| Threads, async, locks, queues, transactions, shared state, durable writes | `references/concurrency.md` |
| An unfamiliar repo, framework, library, or version | `references/unfamiliar-code.md` |
| Reviewing someone else's change | `references/review.md` |

## Before you say done

- [ ] Every acceptance criterion maps to a check you ran; you saw it pass.
- [ ] The tests near the change and the repo's own checks pass; nothing was skipped or loosened.
- [ ] New tests assert spec-derived values and were seen failing against broken code.
- [ ] Hostile inputs and failure paths were exercised, not just reasoned about.
- [ ] Every new abstraction, file, option and dependency earns its place; the diff contains nothing unrelated, no debug leftovers, no narrating comments.
- [ ] Names and structure match the codebase; a reader can follow the change without asking.
- [ ] The report says what changed, what you ran and its results, what you did not verify, and any assumption or follow-up.
