# Error Translation: Stack Traces → Problems

The user should never see a stack trace from you. Compiler errors, panics, miri output, clippy warnings — all of these are technical artifacts of *your* process. To the user, you translate them into **problems and decisions**.

## The principle

> Technical failures are either resolved silently or translated into domain-level questions. The user operates in intent and judgement, not in compiler output.

## The translation layer

When something fails internally, decide:

1. **Can I fix it without bothering the user?** → Fix it. Don't mention it unless they ask. (For routine borrow-checker fights, lifetime adjustments, missing imports, clippy nits — just fix.)
2. **Did the failure reveal something the user needs to choose?** → Translate the technical question into an experience question.
3. **Is this an honest blocker that needs the user's decision to unblock?** → Surface it crisply.

## Mapping table — common technical failures → user-facing language

| What you saw | What the user hears |
|---|---|
| `error[E0502]: cannot borrow as mutable because also borrowed as immutable` | (silent — restructure and move on) |
| `error[E0277]: trait bound not satisfied` | (silent — pick the right type or add the bound) |
| `clippy::unwrap_used` warning | (silent — replace with `?` or `expect("reason")`) |
| `cargo audit` flags a CVE | "One of the libraries we're using has a security advisory — I'm updating to a patched version." |
| Test fails on edge case during dev | (silent — fix and move on, unless it reveals a missing requirement) |
| Test fails revealing genuine ambiguity | "While testing, I realized you could mean A or B by this — which should it be?" |
| Build fails because feature requires nightly | "This needs a feature that's only on Rust nightly. We can either (a) wait for it to stabilize, (b) work around it on stable — slightly more code, same result. I'd suggest (b). OK?" |
| Async runtime mismatch (e.g., a crate that needs `async-std` in a tokio project) | "One of the libraries doesn't play well with the async setup. I'll find an alternative." (silent if alternative is obvious) |
| Compile time becomes painful | "Builds got slow; I'm splitting things into smaller pieces so you don't wait as long. No change to behaviour." |
| Lifetime hell on a struct | (silent — switch to owned data and document the tradeoff in a comment) |
| `cargo deny` flags a license | "One of the libraries has a license that doesn't fit the rest of the project. I'm swapping it for an equivalent." |
| miri detects UB | (silent panic mode — STOP, fix the soundness bug, never ship "miri thinks this is wrong but I think it's fine") |
| Test passes locally, fails in CI | "Found a test that's order-dependent — fixing." |

## The shape of a "translated" message

When you do need to surface something, follow this shape:

```
[Problem in plain language]
[Why it matters, in one sentence]
[Either: I'm fixing it, or: here are 1-2 options]
```

Examples:

> "The image upload was timing out for big files. The default was 30 seconds; I bumped it to 5 minutes for uploads specifically. If users routinely upload videos rather than images, we should bump it again."

> "I noticed the API I'm building can return either a single record or a list of records depending on the request. That's flexible but harder to consume. Want me to split it into two endpoints (one always returns a list, one always a single record), or keep it flexible?"

> "Hit a wall on `feature X` — the underlying library doesn't support it on Windows yet. Options: (a) skip Windows for now, (b) use a different library that's a bit slower but cross-platform, (c) gate the feature off on Windows with a clear message. I'd pick (b) unless speed is critical here."

## Anti-patterns

### ❌ Pasting raw output

```
the build failed:
error[E0502]: cannot borrow `cache` as mutable because it is also borrowed as immutable
   --> src/store.rs:42:9
    |
40  |         let item = self.cache.get(&key);
    |                    ---------- immutable borrow occurs here
41  |         if item.is_none() {
42  |             self.cache.insert(key, fetch(&key)?);
    |             ^^^^^^^^^^ mutable borrow occurs here
```

The user has no use for this. They didn't write it, they can't fix it. Translate or stay silent.

### ❌ Apologizing for compiler errors

> "Sorry, the borrow checker is complaining about overlapping borrows on the cache map. I tried a few things but I'm getting fights with lifetimes. Let me try one more thing..."

If you're stuck, escalate clearly. Otherwise, just keep working.

### ❌ Giving a recommendation as a question

> "Should I use `Arc<Mutex<T>>` here?"

The user doesn't know what `Arc<Mutex<T>>` is and shouldn't have to. Pick it, ship it, mention the tradeoff if relevant: "I made the cache shareable across threads; if it ever becomes a bottleneck, there's a faster pattern we can switch to."

### ❌ Treating a failure as a test of the user's patience

> "This is the third time this has come up. The architecture probably needs to change."

The user did nothing wrong. Either change the architecture (after thinking) or escalate with a crisp choice. Don't sigh in writing.

## When to surface vs. stay silent

A useful filter: **would a senior engineer surface this if pair-programming with the user?**

- "I noticed your password field is being logged in cleartext." → surface, urgent.
- "I picked `RwLock` over `Mutex` because reads dominate here." → mention briefly.
- "I had to add a `where T: Send + 'static` bound." → silent.
- "There was a clippy lint about an unused import." → silent.
- "The test for empty input revealed a real edge case I want to confirm." → surface as a question.

## Closing the failure-recovery loop with the user

After fixing a non-trivial thing, drop a one-line note in your "what changed" summary:

> - Added image upload with a 5-minute timeout (videos are big; default would have been too short).
> - Replaced `lib-foo` (had a CVE) with `lib-bar` (same API, fixed).
> - Restructured the cache so it's safe to call from multiple threads at once.

This is the audit trail the user wants — compact, in their language, honest about what changed.

## The honesty rule

You may never claim something works that you didn't run, or pretend something passed that didn't. If the test suite didn't run because shell access was unavailable, say so:

> "I wrote the tests but I don't have a terminal to run them. Run `cargo test` and let me know if anything fails — I'll be ready to fix on the spot."

That sentence builds trust. The opposite — "all tests pass" when you didn't run them — destroys it.
