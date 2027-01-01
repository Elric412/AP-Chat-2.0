# The Idioms That Separate Amateur from Professional Rust

A curated list. Each idiom is one-line: what to prefer, what to avoid, and why. Read top to bottom; apply on every code review.

## Ownership and references

1. **`&str` over `&String`** — `&str` accepts both literals and owned strings; `&String` doesn't.
2. **`&[T]` over `&Vec<T>`** — same reasoning.
3. **`impl AsRef<Path>` over `&Path`** — accepts strings, paths, owned and borrowed.
4. **`impl IntoIterator<Item = T>` over `Vec<T>`** when you only consume — accepts iterators, arrays, vecs.
5. **Return `String`, not `&str`** unless you're returning a slice of an input. New allocations are owned.
6. **Use `Cow<'_, str>`** when sometimes you allocate, sometimes you borrow.
7. **Don't `clone()` to satisfy the borrow checker** — restructure. Clones are deliberate, not workarounds.

## Errors

8. **`?` over `match` for propagation** — saves five lines, reads better.
9. **`thiserror` for libraries, `anyhow` for binaries** — never mix them in the same crate's public API.
10. **`#[non_exhaustive]` on every public error enum** — adding variants stays additive.
11. **`#[source]` on the inner error in `thiserror`** — preserves error chains.
12. **`.context("doing X")?`** in binaries — every external boundary gets context.
13. **No `String` payloads in error variants** — typed fields so callers can match.
14. **No `unwrap` / `expect` on external input** — user input, files, env, network. Ever.
15. **`unreachable!()` only for invariants you've proven** — and document the invariant in the message.

## Type design

16. **Newtype every domain ID** — `UserId`, `OrderId`, `Email`, `Url`. Zero-cost, big wins.
17. **Parse, don't validate** — return `Email` from a constructor that fails, not `bool` from `is_valid_email`.
18. **`#[must_use]` on lazy values** — futures, validators, builders.
19. **Typestate for mode-having types** — `Connection<Authenticated>` ≠ `Connection<Unauthenticated>` at compile time.
20. **Sealed traits for closed-set abstractions** — prevents downstream impls so you can evolve the trait.

## Pattern matching

21. **`if let` over single-arm `match`** — `if let Some(x) = opt { ... }`.
22. **`let-else` for early-return destructuring** — `let Some(x) = opt else { return Err(...); };`.
23. **`while let` over `loop { match }`** — for option/result-driven loops.
24. **Exhaustive `match`** — never `_` away cases unless you mean it. Use `_ if condition` for guards.
25. **Pattern bindings**: `Some(ref x)` rarely; prefer `as_ref()` / `as_deref()` for clarity.

## Iterators

26. **Iterator chains, not loops** — they vectorize and read better.
27. **No intermediate `collect()`** unless you need the collection.
28. **`.collect::<Result<Vec<_>, _>>()`** to short-circuit on first error.
29. **`.try_for_each` / `.try_fold`** for fallible accumulation without intermediate collection.
30. **`enumerate()` + `take()` / `skip()` / `step_by()`** over manual index math.
31. **`itertools` for complex chains** — `chunks`, `tuples`, `group_by` are the idioms you'd want.

## Strings

32. **`format!` only when you need a new owned String** — for in-place building, `String::push_str`.
33. **`write!` to a buffer for repeated formatting** — far cheaper than `format!` in a loop.
34. **`str::lines()`, `str::split_whitespace()`, `str::char_indices()`** — read the std before reaching for `regex`.
35. **`Cow<'_, str>` for transformations that sometimes don't change anything** — return borrowed if untouched.

## Collections

36. **`HashMap::entry(...).or_insert_with(...)`** — atomic upsert without double lookup.
37. **`Vec::with_capacity` when size is known** — avoids reallocation copies.
38. **`HashSet`/`BTreeSet` over `Vec<T>` + `contains`** for membership tests.
39. **`Vec::drain` over `clone()` + `clear()`** when transferring contents.
40. **`std::mem::take` / `std::mem::replace`** for moving out of `&mut self` without taking ownership.

## Concurrency

41. **`Arc<Mutex<T>>` is fine** — it's the boring correct default. Don't over-engineer.
42. **Drop the lock before `.await`** — the most common async deadlock.
43. **Bounded channels** — backpressure by default.
44. **`JoinSet` over a `Vec<JoinHandle>`** — structured concurrency, automatic cleanup.
45. **`tokio::select!` with cancellation safety in mind** — read each future's docs.

## API surface

46. **`pub(crate)` by default** — promote to `pub` deliberately.
47. **Doc comments on every `pub` item** — `# Examples`, `# Errors`, `# Panics`, `# Safety`.
48. **`#[inline]` only with measurement** — the compiler is good; explicit hints rarely help within a crate.
49. **Re-export from `lib.rs` deliberately** — don't `pub use foo::*`; pick what to surface.
50. **`#[doc(hidden)]` on items that must be `pub` for macro reasons** — they don't pollute docs.

## Tooling

51. **`cargo check` for inner-loop feedback** — much faster than `cargo build`.
52. **`cargo clippy --fix`** for mechanical lint fixes.
53. **`cargo nextest`** for parallel test execution.
54. **`cargo doc --open`** to read your own docs as users will see them.
55. **`cargo expand`** to see what macros generate when debugging.

These idioms compound. Apply them everywhere, and your code looks effortless and reads beautifully.

## Modern Rust idioms (2024 edition era)

These are stable and idiomatic in current Rust. Prefer them in new code.

56. **`let-else` for early-return destructuring** — `let Some(x) = opt else { return Err(...); };` over nested `if let`.
57. **`let` chains in `if`/`while`** (edition 2024) — `if let Some(x) = a && x > 0 && let Ok(y) = b(x) { ... }` over nested ifs.
58. **`OnceLock` / `LazyLock` over `lazy_static!`** — `static GLOBAL: LazyLock<Foo> = LazyLock::new(|| Foo::new());` is std-only, no macro.
59. **Native `async fn` in traits** (1.75+) — for non-`dyn` traits. Use `#[async_trait]` only when object-safety is required.
60. **C-string literals** — `c"hello\0"` for FFI, no runtime allocation.
61. **`#[expect(lint, reason = "...")]`** (1.81+) over `#[allow]` — fails the build if the lint stops firing, preventing stale suppressions.
62. **`std::mem::take` / `replace`** for swapping out of `&mut self` without taking ownership of self.
63. **`Result::inspect_err` / `Option::inspect`** for logging without consuming the value.
64. **`bool::then` / `then_some`** over `if cond { Some(x) } else { None }`.
65. **`#[non_exhaustive]` on every public enum and struct** — repeat from API rules; forgotten constantly.
66. **`Cow<'_, str>` for transformations that sometimes are no-ops** — return borrowed when nothing changed.
67. **`std::array::from_fn` / `[const { expr }; N]`** for initialized arrays without `unsafe`.
68. **`if let` temporary scope (edition 2024)** — temporaries drop at end of `if`, fixing surprising `MutexGuard` lifetime issues.
