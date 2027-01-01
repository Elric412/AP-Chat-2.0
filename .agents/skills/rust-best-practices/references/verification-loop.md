# Verification Loop: The Self-Correction Protocol

The model is biased toward "yes." The toolchain is the ground truth. This file describes the loop that produces correct Rust without human babysitting.

## The full ladder

In order, fastest feedback first:

```bash
# 1. Format — instant, fixes itself
cargo fmt --all

# 2. Type / borrow check — seconds, fastest meaningful signal
cargo check --all-targets --all-features

# 3. Lints — seconds, catches idiom violations
cargo clippy --all-targets --all-features -- -D warnings

# 4. Tests — minutes, catches behavior bugs
cargo test --all-features

# 5. Doc — seconds, catches broken doc links and doctests
cargo doc --no-deps

# 6. Security — seconds, catches CVEs
cargo audit

# 7. Supply chain — seconds, catches license/source policy
cargo deny check

# 8. Unsafe — minutes, catches UB
cargo +nightly miri test    # only if crate has unsafe

# 9. Bench — minutes, catches perf regression
cargo bench                  # only when perf is a deliverable
```

The wrapper script `scripts/verify.sh` runs the always-applicable subset.

## When and how to run the ladder

| Phase | Run |
|---|---|
| After typing any Rust | `cargo check` |
| Before declaring "ready for review" | All of 1–7 |
| Before merging a PR | All of 1–7 in CI |
| Before publishing to crates.io | All of 1–8 (if unsafe), plus `cargo publish --dry-run` |
| When user reports a bug | Reproduce as a test first; then run 4 with the new test before fixing |

## The retry loop (when something fails)

When a step fails, you do not declare failure to the user — you fix it. The retry pattern:

```
attempt 1 — first fix
  ↓ failed?
attempt 2 — different angle (don't repeat the same fix)
  ↓ failed?
attempt 3 — step back; the design might be wrong, not the code
  ↓ failed?
attempt 4 — switch strategy entirely (generic → dyn, async → sync, etc.)
  ↓ failed?
attempt 5 — escalate to the user with a structured question
```

**Carry forward only the current state and the most recent error.** Don't drag attempt 1's reasoning into attempt 4. Each attempt is fresh.

The escalation, when it comes, looks like this:

> "I'm trying to make X work. I've tried Y (failed: borrow checker), Z (failed: lifetime conflict), and W (failed: doesn't satisfy trait bound). The core obstacle is that A wants to own B but B is also being borrowed by C. The decision I need from you: should A and C share ownership via Arc, or should we restructure so only one of them references B at a time?"

A 5-second decision from the user beats 20 more minutes of grinding.

## Reading Rust compile errors

Rust's diagnostics are excellent. Read them in full:

1. **The first line** names the kind of error and the location.
2. **The annotated source snippet** shows where.
3. **The notes ("note:")** explain the rule the code is violating.
4. **The help ("help:")** often suggests the literal fix. Try it first.
5. **The references ("for more information about this error...")** link to the long-form explanation.

Common error categories and the fix that usually applies:

| Error code / message | Likely fix |
|---|---|
| E0382 "use of moved value" | Take `&` instead of moving, or `clone()` deliberately, or restructure to not need both. |
| E0502 "cannot borrow as mutable...also as immutable" | Split the borrow: bind the inner value first, drop the immutable borrow before the mutable one. |
| E0507 "cannot move out of borrowed content" | Use `clone()`, `to_owned()`, or move the field out via `mem::replace` / `Option::take`. |
| E0599 "no method named X found" | Missing trait import; add `use TraitName;`. |
| E0277 "the trait bound `X: Y` is not satisfied" | Add the bound to your generic, or pick a different type. |
| E0106 "missing lifetime specifier" | Annotate the lifetime, or restructure to take owned data. |
| E0521 "borrowed data escapes" | A reference is being captured into a `'static` context (closure for `tokio::spawn`); clone or `Arc` instead. |
| "future is not Send" | Something `!Send` (often `Rc`, `RefCell`, `MutexGuard`) is held across `.await`. Drop it before the await. |
| "cannot return reference to local" | Return owned data, or take the parameter by reference and tie the output's lifetime to it. |

## Reading clippy

Clippy lint messages name the lint and link to its docs. The link explains why the lint exists. Read it before suppressing.

To accept a lint:

```rust
#[allow(clippy::lint_name)]   // local override
fn foo() { ... }
```

Or in `Cargo.toml`'s `[lints.clippy]` table for crate-wide. **Never blanket `#![allow(clippy::all)]`** — you lose all the value.

If a lint is genuinely wrong for your case, comment why next to the allow:

```rust
// We deliberately don't combine these; the asymmetry is the point.
#[allow(clippy::if_same_then_else)]
if a { do_x() } else { do_x() }   // intentional placeholder
```

## Test failures

Tests can fail for three reasons:

1. **The code is wrong** — fix the code.
2. **The test is wrong** — fix the test, but only after confirming the new behavior is what you want.
3. **The test is flaky** — find the source of nondeterminism (time, random seed, ordering, threading) and pin it.

Never `#[ignore]` a failing test to make CI green. That's deferring a real problem.

For a test you genuinely can't fix this PR, mark it explicitly:

```rust
#[test]
#[ignore = "tracked in #1234; depends on upstream fix"]
fn known_failing() { ... }
```

## CI orchestration

A minimal-but-good GitHub Actions matrix:

```yaml
name: CI
on: [push, pull_request]
jobs:
  test:
    strategy:
      matrix:
        toolchain: [stable, "1.75"]   # MSRV pinned
        os: [ubuntu-latest, macos-latest]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
        with: { toolchain: ${{ matrix.toolchain }}, components: "rustfmt,clippy" }
      - uses: Swatinem/rust-cache@v2
      - run: cargo fmt --check
      - run: cargo clippy --all-targets --all-features -- -D warnings
      - run: cargo test --all-features
      - run: cargo doc --no-deps
      - run: cargo install cargo-audit --locked && cargo audit
```

Treat each step as gating; never let a step be advisory.

## Stuck detection

Symptoms you're in a bad loop, not making progress:

- Three attempts in a row produced the same error class.
- You wrote `clone()` and the next iteration also wrote `clone()`.
- The fix you tried in attempt 4 reverted attempt 2's fix.
- You're now writing more code than the original problem.

When you see these, **stop and reset**. Re-read the original error. Re-read the function signature. Ask: is there a structural change (signature, ownership model, async surface) that would dissolve the problem rather than fight it?

If after a reset you still don't see the path, escalate to the user. The user will appreciate a 30-second clarification more than 30 minutes of more attempts.

## Cleanly declaring done

You're done when:

- The full ladder is green.
- The "wow, I didn't ask for that" list (in SKILL.md) has been considered for the rigor profile in play.
- The user can run one command and see the thing work.
- You can articulate, in two sentences, what the code does and what its main invariants are.

Then surface the result the way the user wants to see it: working artifact first, file listing second, technical decisions third.
