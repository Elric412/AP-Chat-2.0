# Testing: checks that would catch the realistic bug

A test is worth keeping only if it fails when the code is wrong. Coverage is a weak signal; a test that kills a deliberately injected fault is a strong one.

## Pick the oracle before the test

| Situation | Technique | Catches |
|---|---|---|
| Bug report, failing behaviour | Reproduction test first, then the fix | The bug, and its return |
| Pure function with a clear spec | Examples + property tests (postcondition, round-trip, conservation) | Edge cases, boundary slips |
| Rewrite, optimization, refactor, or a second implementation exists | Differential test: old/naive/reference vs new on generated inputs | Any divergence, including ties and ordering |
| Stateful component (cache, store, queue, account, state machine) | Model-based test: random operation sequences against a tiny in-memory model | Sequence bugs, invariant violations |
| No exact oracle (search, numeric, ML, heuristics) | Metamorphic relations (scale input, permute, add irrelevant data) | Inconsistencies |
| Parser, decoder, untrusted bytes | Fuzz or generate malformed input; assert "never crashes, only the documented error" | Crashes, wrong exception types |
| Error handling in the diff | Force each failure with a fake or fault injection | The class behind most catastrophic outages |
| Concurrency | Forced interleavings, many seeded runs, cancellation mid-flight | Races, leaks, deadlocks |
| Regression with a known good version | `git bisect run <test>` | The introducing change |

## Property patterns

- **Round-trip**: `decode(encode(x)) == x`.
- **Postcondition**: output satisfies the spec relative to input (`r = sort(xs)`: ordered and same multiset).
- **Conservation**: totals preserved (parts sum to the whole; no item lost or duplicated).
- **Differential**: `fast(x) == slow(x)` for all generated `x`, with the slow version obviously correct.
- **Model-based**: after every operation, implementation state equals model state.
- **Idempotence**: `f(f(x)) == f(x)`; applying the same request twice has one effect.
- **Metamorphic**: a known change to input causes a known change to output (`mean(2*xs) == 2*mean(xs)`).
- **Checker**: verifying is easier than computing (validate a returned path, plug a solution back in).
- **Invariant preservation**: every public operation keeps the structure valid. Necessary, never sufficient alone.

Generate inputs that hit the boundaries on purpose: empty, single, max size, duplicates, negative, zero, unicode, the exact limit and one past it. If the project already depends on a property library (Hypothesis, fast-check, proptest, jqwik), use it and keep the seed and shrunk counterexample in failures. If it doesn't, don't add one: a seeded `random.Random(seed)` loop over a few thousand generated cases, printing the seed on failure, gets most of the value with no new dependency.

## Oracle hygiene

- Derive expected values from the spec, the domain, or an independent oracle. Never run the new code and paste its output into the assertion; that freezes bugs in place.
- Write the test from the requirement before (or without looking at) the implementation when you can; tests written after reading your own code tend to bless it.
- Prove the test can fail: change the code under test in a way that should break it (flip a comparison, drop a branch, off-by-one a bound) and watch it go red, then restore. `scripts/mutation_check.py` automates this on your diff.
- Assert on state and results rather than on which internal calls happened. Prefer real implementations and small fakes over mocks; a mock that replays your assumptions tests nothing.
- One behaviour per test, named for the behaviour (`test_rejects_password_shorter_than_8`), so a failure explains itself.

## Determinism

- Inject time, randomness, ids and I/O; never sleep to wait for something. Wait on a condition or advance a fake clock.
- Every randomized test is reproducible from a printed seed.
- A flaky test is a bug in the test or the code (ordering, timing, shared state). Fix the cause; retries and longer sleeps hide it.

## Scope

- Extend the repo's existing test files and fixtures before inventing new structure.
- Run the whole test module or package around the change, not only the tests you wrote.
- Throwaway probe scripts are fine for exploring; turn what you learned into assertions or delete them before you finish.
