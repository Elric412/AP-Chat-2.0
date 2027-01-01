# Pre-Commit Checklist

Mental walk-through before saying "this is ready." Tick every box that applies to the rigor profile.

## Compile and lint
- [ ] `cargo fmt --all --check` clean
- [ ] `cargo check --all-targets --all-features` clean
- [ ] `cargo clippy --all-targets --all-features -- -D warnings` clean
- [ ] No `#[allow(...)]` added without a comment explaining why

## Tests
- [ ] `cargo test --all-features` all green
- [ ] At least one happy-path test for every public function I added
- [ ] At least one test per error variant for fallible public functions
- [ ] No `#[ignore]` left behind without an issue link in a comment

## Documentation
- [ ] `cargo doc --no-deps` builds without warnings
- [ ] Every `pub` item has a doc comment
- [ ] Every fallible `pub fn` has a `# Errors` section
- [ ] Every `pub fn` that can panic has a `# Panics` section (or "never panics")
- [ ] Every `unsafe fn` has a `# Safety` section
- [ ] Doctests in `# Examples` actually run and pass

## Errors
- [ ] No `unwrap()` or `expect()` on caller-controlled input
- [ ] Every `Result<_, String>` replaced with a typed error
- [ ] Public error enums are `#[non_exhaustive]`
- [ ] Errors carry context (typed fields or `.context()`)
- [ ] Source preserved via `#[source]`

## Ownership
- [ ] No `.clone()` added solely to silence the borrow checker
- [ ] Function parameters use the most permissive type (`&str` over `&String`, etc.)
- [ ] Return types match: owned for new data, borrowed for views into inputs

## Async
- [ ] No `std::sync::Mutex` guard held across `.await`
- [ ] No blocking call (sync I/O, `std::thread::sleep`, `std::fs`) on async worker
- [ ] No `tokio::spawn` without retaining the `JoinHandle` (or a comment explaining why)
- [ ] Channels are bounded unless I documented why unbounded is correct

## Unsafe (if applicable)
- [ ] Every `unsafe` block has a `// SAFETY:` comment proving soundness
- [ ] `cargo +nightly miri test` passes
- [ ] Crate has `#![forbid(unsafe_code)]` if no `unsafe` is needed

## API surface
- [ ] Default visibility is `pub(crate)`; only deliberate items are `pub`
- [ ] Public enums have `#[non_exhaustive]`
- [ ] Public structs use constructors instead of public fields where invariants exist
- [ ] No upstream library types leaked through the public API

## Supply chain
- [ ] `cargo audit` no advisories
- [ ] `cargo deny check` clean (if configured)
- [ ] No new dependency added without checking maintenance, downloads, transitive bloat

## Polish
- [ ] `Cargo.toml` has `[lints.rust]` and `[lints.clippy]` tables
- [ ] MSRV declared in `Cargo.toml` and pinned in CI
- [ ] README has a runnable example
- [ ] CHANGELOG updated (for libraries)
- [ ] One command the user can run to see the result
