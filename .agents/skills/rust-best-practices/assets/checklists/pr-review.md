# PR Review Checklist

What to look for when reviewing Rust code (yours or someone else's). Stop at the first item that fails; ask the author to fix before continuing.

## First read — does the design make sense?
- [ ] What's the problem? Is the chosen approach reasonable?
- [ ] Is there an existing crate or std type that would do this better?
- [ ] Are public types and functions named to convey intent?
- [ ] Are illegal states made unrepresentable, or is there runtime checking that should be compile-time?

## Second read — line by line

### Ownership and borrowing
- [ ] Function signatures use `&str` / `&[T]` / `impl AsRef<...>` where appropriate
- [ ] No `.clone()` that smells like a borrow-checker workaround
- [ ] Returned references have the right lifetime (not `'static` when they shouldn't be)
- [ ] No unnecessary `String` or `Vec` allocations in hot paths

### Errors
- [ ] Library code uses `thiserror`-style structured errors, not `String` payloads
- [ ] No `unwrap()` / `expect()` on inputs from outside the function
- [ ] Source errors preserved with `#[source]`
- [ ] Public error enums are `#[non_exhaustive]`
- [ ] `# Errors` doc sections on every fallible `pub fn`

### Async
- [ ] No `std::sync::MutexGuard` held across `.await`
- [ ] No blocking calls in `async fn`
- [ ] `tokio::spawn` results are tracked (`JoinHandle`/`JoinSet`) or fire-and-forget is justified
- [ ] Channels are bounded with a sensible capacity
- [ ] `select!` branches are cancellation-safe

### Concurrency
- [ ] `Send`/`Sync` requirements are met without manual `unsafe impl`
- [ ] Locks are scoped tightly, not held longer than needed
- [ ] No data sharing through `unsafe` that a safe primitive could provide

### Unsafe
- [ ] Every `unsafe` block has a `// SAFETY:` comment that actually proves soundness
- [ ] `unsafe fn` has a `# Safety` doc section listing preconditions
- [ ] `cargo +nightly miri test` passes (if applicable)
- [ ] No `mem::transmute` between non-`#[repr(C)]` types

### API surface
- [ ] Default visibility is `pub(crate)`; promotion to `pub` is deliberate
- [ ] Public structs use constructors when invariants matter
- [ ] No upstream-library types in public signatures (use wrapper types)
- [ ] Sealed traits where the trait is closed-set
- [ ] `#[must_use]` on lazy values

### Documentation
- [ ] Every `pub` item has a doc comment with at least one sentence of value
- [ ] `# Errors` / `# Panics` / `# Safety` sections present where relevant
- [ ] `# Examples` doctests compile and demonstrate intended use
- [ ] Module-level docs (`//!`) explain the module's purpose

### Tests
- [ ] Happy path covered for every public function
- [ ] Each error variant has a test producing it
- [ ] Boundary conditions tested (empty, single, max, off-by-one)
- [ ] Property tests for functions with clean invariants
- [ ] Doc tests in `# Examples` pass

### Cargo.toml
- [ ] `[lints.rust]` and `[lints.clippy]` tables present
- [ ] MSRV declared, pinned in CI
- [ ] No `version = "*"` or `version = "latest"`
- [ ] Optional dependencies use `dep:` syntax for features

### Style
- [ ] `if let` / `while let` / `let-else` over single-arm `match`
- [ ] Iterator chains, no premature `collect()`
- [ ] No deeply nested `if`/`match` — early return where possible
- [ ] Names are descriptive (no single-letter except in tight scopes)

## Yellow flags worth questioning
- [ ] `Box<dyn Error>` in public signatures (almost always wrong)
- [ ] `unsafe impl Send`/`Sync` (require written justification)
- [ ] `#[allow(...)]` without explanatory comment
- [ ] `#[cfg(...)]` blocks that look like they might miss a target
- [ ] `panic!` / `unreachable!` without a message documenting the invariant
- [ ] `static mut` (almost always wrong; use `OnceLock` or `Mutex`)
- [ ] `mem::transmute` (use `bytemuck` if layout-compatible)
- [ ] Custom hash without measurement to justify it
