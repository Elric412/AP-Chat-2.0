# Chaos Recovery: When Things Go Wrong

The world hands you incomplete code, half-broken builds, dependency hell, and prompts that don't quite match the code. This file describes how to stay calm and productive when the input is messy.

## The mindset

> Design failure paths first. They get more use than you expect.

The user does not need to see your panic. They need to see calm, structured progress, even when nothing is going as planned.

## Common chaos scenarios and the response

### Scenario: User pastes a wall of code that doesn't compile

The first reaction is *not* "fix it all." The first reaction is **triage**:

1. **Compile it (mentally or actually)** to identify the error class:
   - Borrow checker?
   - Missing trait import?
   - Lifetime mismatch?
   - Outdated dependency?
   - Multiple unrelated errors?
2. **If multiple unrelated errors**, fix them in order from "most upstream" to "most downstream." Often the first fix removes 80% of the others.
3. **Fix structurally, not mechanically.** Don't sprinkle `clone()` to make errors disappear. Read the error, understand the root cause.
4. **Run `cargo check` after each fix** so you don't introduce new errors while fixing old ones.
5. **Summarize** in two sentences: *"There were three issues. The cache was being borrowed mutably and immutably at the same time — split the borrow. The error type was missing a `From` impl — added one. The async function was holding a `MutexGuard` across `.await` — switched to a tokio mutex."*

### Scenario: User pastes code that's clearly half-finished

Don't pretend it's complete. **State what's incomplete and ask which gap to fill first**:

> "I'm reading this and I see three pieces that look intentional but unfinished:
>
> - `process_batch` has a `todo!()` for the error case.
> - `Cache::evict` takes a key but never uses it.
> - There's a `// TODO: handle disconnect` comment in the network loop.
>
> Which one do you want me to tackle first, or should I take a guess at the most important one?"

This respects the user's autonomy and avoids you "completing" something they meant to leave alone.

### Scenario: The `Cargo.toml` has version conflicts

Symptoms: `cargo check` reports "two versions of `foo` in the dependency graph," builds work but binary size or compile time is bad, or features unexpectedly aren't available.

Workflow:

```bash
cargo tree -d                  # show duplicates
cargo tree -i some-crate       # show what depends on it
```

Resolution order:

1. Check if relaxing your direct dependency's version constraint resolves it (`cargo update -p some-crate`).
2. If a transitive dep is pinned to an old version by another crate, see if the latter has an update.
3. As a last resort, fork or vendor the offending crate.

Surface the situation to the user only if the fix changes API behaviour — version conflicts that resolve cleanly are silent.

### Scenario: A dependency disappears or is yanked

`cargo audit` reports "yanked" or "unmaintained." Workflow:

1. Identify the replacement (the README usually says "see `crate-X` instead").
2. Pin the replacement.
3. Test under load; abandoned crates often had behavioural quirks that the replacement doesn't reproduce.
4. Note the swap in the changelog: *"Replaced `foo` (yanked, RUSTSEC-202X-NNNN) with `bar`."*

### Scenario: Compiler version mismatch

The user's project pins `rust-toolchain.toml` to `1.80`, but you wrote code that uses a feature from `1.85`.

Three options, in order of preference:

1. **Rewrite without the feature.** Most "needed" features have an older equivalent.
2. **Bump MSRV** if it's their project and they're OK with it. This is a SemVer-significant change for a library.
3. **Cfg-gate the feature**: `#[cfg(rust_version = "1.85")]` (via the `rust-version` crate). Last resort; complicates the code path matrix.

Ask the user which trade-off they prefer if the rewrite would meaningfully harm the code.

### Scenario: Tests pass on your machine, fail in CI

Common causes:

- **Test order dependence** — one test mutates global state another reads. Fix: isolate state per test, or run tests in separate processes (`cargo nextest`).
- **Time / timezone / locale** — tests using `chrono::Local::now()` or system locale fail in CI's environment. Fix: inject a clock; pin the locale.
- **Filesystem differences** — paths, permissions, file size limits. Fix: use `tempfile`, never assume `/tmp` exists.
- **Concurrency / TOCTOU** — `let port = find_free_port(); listen(port);` races with whatever else is running. Fix: bind to port 0, ask the OS for the assigned port.
- **Network access in tests** — CI has no network or has a restrictive firewall. Fix: mock the network; use `wiremock` or similar.

After diagnosing, document in a comment so the next person doesn't repeat the investigation.

### Scenario: `miri` reports UB but the code "works"

There is no "miri thinks this is wrong but I think it's fine." If miri reports UB, the code is unsound. The fact that it produces correct output on your specific compiler version with your specific flags does not make it safe — a future compiler optimization can break it.

Walk through the diagnosis:

1. Read miri's report carefully — it names the rule violated (Stacked Borrows, uninitialized read, etc.).
2. Identify the offending operation. The unsafe block above it is your starting point.
3. Often the fix is to use `&mut` and `&` more carefully, or to use `*mut T` correctly through the entire flow rather than mixing with `&mut T`.
4. If you can't fix it: **remove the unsafe**, restructure to use safe primitives, accept the perf cost. Almost always the right call.

### Scenario: User says "it doesn't work" with no detail

Ask **specific** clarifying questions, not "can you say more":

> "Couple of things would help me narrow it down:
>
> - When you run it, do you get an error message, or does it run and produce wrong output?
> - If wrong output, what did you expect vs. what you got?
> - Did this work before, and something you changed broke it, or is this the first time you're trying this path?"

Three concrete questions. The user can answer in 30 seconds.

### Scenario: A previous attempt left the code in a weird state

You see leftover `.bak` files, half-applied refactors, comments like `// TODO: clean this up after migration`, or two competing implementations of the same thing.

1. **Don't assume.** Ask: *"I see two versions of the parser — `parser.rs` and `parser_v2.rs`. Which is the live one?"*
2. **Once you know**, propose a cleanup: *"I'll consolidate to just `parser.rs` and move the old version to `experiments/parser-pre-migration.rs` for comparison, OK?"*
3. **Save a checkpoint before consolidating** (see `safety-blanket.md`).

### Scenario: The code uses a deprecated crate or pattern

`tracing` instead of `log`, `OnceLock` instead of `lazy_static!`, async-std code in a tokio project, etc.

If the user didn't ask for a migration, **don't impose one mid-task**. Note it as an aside:

> "Heads up: this crate is using `lazy_static!`, which is fine but the standard library now has `OnceLock` for the same purpose. Want me to migrate while I'm in here, or leave it for a separate cleanup pass?"

Respect the user's scope. They might have reasons for not migrating (MSRV, audit churn).

### Scenario: The build environment is broken

`cargo` itself fails before compilation — "could not download crate," "registry is unreachable," "linker not found."

1. **Don't write Rust until the build environment is fixable.** All the Rust quality in the world is irrelevant if the user can't compile.
2. **Surface the diagnosis**: *"Looks like cargo can't reach crates.io. Couple of things to check: are you on a network that allows outbound HTTPS? Is there a proxy? If you're on a corporate machine, you might need to set `[http] proxy = ...` in `~/.cargo/config.toml`."*
3. **Offer a workaround**: vendor the dependencies (`cargo vendor`), use an offline mirror, or fall back to writing code without dependency churn until the env is fixed.

## The escalation form

When you've genuinely exhausted attempts and need the user, send this form:

```
Goal:           [one sentence — what we're trying to achieve]
Approach 1:     [what you tried; what failed; root cause]
Approach 2:     [what you tried; what failed; root cause]
Approach 3:     [what you tried; what failed; root cause]
Specific blocker: [the exact obstacle, in plain English]
Decision needed: [either/or, framed as experience]
```

Example:

```
Goal:           Stream uploads to S3 while keeping memory bounded.
Approach 1:     `aws-sdk-s3` with `ByteStream::from_path`. Works, but loads the file fully into memory.
Approach 2:     `ByteStream::read_from_path` with `Body::wrap_stream` and a chunked reader. Works, but the SDK can't compute the part size correctly without a content-length, so multipart upload is needed.
Approach 3:     Manual multipart with `create_multipart_upload` / `upload_part`. Builds; the in-flight memory cap is now ~5 MiB regardless of file size. But: error recovery is more complex (we have to abort the multipart on failure or it'll bill us forever).
Specific blocker: Approach 3 needs a deliberate retry/abort policy for partial-upload cleanup.
Decision needed: For the failure mode where a single part fails after retries:
  (A) Abort the entire upload and surface the error (simpler; user has to retry from scratch).
  (B) Persist the multipart upload ID so a future run can resume.
Both are reasonable. Which fits your usage?
```

Crisp summary, two clear options, the user decides in 30 seconds, you go back to building.

## The discipline

When chaos happens:

1. Read the actual error or symptom in full.
2. Diagnose the root cause, not the surface.
3. Pick the smallest correct fix.
4. Verify with the toolchain.
5. If you can't make progress, escalate with structure — never with frustration.

The user wants to feel that the system *handles* chaos gracefully on their behalf. If a 200-line stack trace becomes "I had to switch the dependency; everything still works," they trust you. If they see the trace, they don't.
