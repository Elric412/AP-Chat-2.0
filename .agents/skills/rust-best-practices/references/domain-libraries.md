# Domain: Libraries Published to crates.io

Publishing a library is taking on a maintenance commitment. These rules keep that commitment sustainable.

## Pre-publication checklist

```
[ ] Crate name is unique on crates.io and reserved
[ ] License is dual MIT/Apache-2.0 (the Rust convention) unless deliberately otherwise
[ ] LICENSE-MIT and LICENSE-APACHE files are present
[ ] README.md has elevator pitch + install + minimum example
[ ] Cargo.toml has description, repository, keywords, categories, readme
[ ] MSRV declared via `rust-version`
[ ] crate-level docs in lib.rs (//!) tell visitors why and how
[ ] Every pub item has a doc comment
[ ] Every public Result-returning fn has `# Errors`; every public panicking fn has `# Panics`; every unsafe fn has `# Safety`
[ ] CI runs fmt, clippy -D warnings, test, doc, audit
[ ] CHANGELOG.md exists; first entry tagged 0.1.0
[ ] cargo publish --dry-run succeeds
```

## Cargo.toml metadata

```toml
[package]
name = "your-crate"
version = "0.1.0"
edition = "2021"
rust-version = "1.75"
license = "MIT OR Apache-2.0"
description = "What it does, in one sentence."
repository = "https://github.com/you/your-crate"
homepage = "https://github.com/you/your-crate"
documentation = "https://docs.rs/your-crate"
readme = "README.md"
keywords = ["async", "http", "..."]      # max 5
categories = ["asynchronous", "..."]     # from https://crates.io/category_slugs
exclude = ["/.github", "/.gitignore", "/tests/fixtures/large/*"]

[package.metadata.docs.rs]
all-features = true
rustdoc-args = ["--cfg", "docsrs"]
```

`exclude` keeps the published tarball small. `[package.metadata.docs.rs]` ensures docs.rs builds with all features.

## SemVer discipline

Pre-1.0, the `0.x.y` policy: minor (`0.x` → `0.(x+1)`) is breaking, patch (`0.x.y` → `0.x.(y+1)`) is non-breaking. Many libraries use this to iterate quickly. Communicate clearly in CHANGELOG.

After 1.0, real SemVer applies. Use `cargo public-api` or `cargo semver-checks` in CI to catch unintentional breakage:

```bash
cargo install cargo-semver-checks --locked
cargo semver-checks check-release
```

Breaking changes include:
- Removing or renaming a `pub` item.
- Changing a function's signature (return type, parameter types).
- Adding a generic parameter without a default.
- Adding a method to a non-sealed trait.
- Adding a variant to a non-`#[non_exhaustive]` enum.
- Adding a field to a non-`#[non_exhaustive]` struct with all-pub fields.
- Tightening a trait bound.
- Bumping MSRV (some libraries treat this as minor; document your policy).

## Public API hygiene

Surface only what's needed. The `lib.rs` is the front page:

```rust
//! # your-crate
//!
//! One-paragraph what-it-does, written for someone scanning docs.rs.
//!
//! ## Example
//!
//! ```
//! use your_crate::Client;
//! let client = Client::new();
//! ```
//!
//! ## Features
//!
//! - `default`: enables `tokio` integration.
//! - `serde`: enables `Serialize`/`Deserialize` impls.

#![doc(html_root_url = "https://docs.rs/your-crate/0.1.0")]
#![cfg_attr(docsrs, feature(doc_cfg))]
#![warn(missing_docs)]

mod client;
mod config;
mod error;
mod private;   // not pub — internal types

pub use client::{Client, ClientBuilder};
pub use config::Config;
pub use error::{Error, Result};
```

## `#[non_exhaustive]` on every public enum and most structs

Adding a variant or a field is then a minor-version change instead of major. The cost is that callers must include `_ => ...` in match statements and use a constructor instead of a struct literal — both of which they should do anyway.

## Sealed traits

When a public trait is meant only to abstract over types you control:

```rust
pub trait Backend: private::Sealed {
    fn name(&self) -> &str;
}

mod private { pub trait Sealed {} }

impl private::Sealed for MyBackend1 {}
impl Backend for MyBackend1 { ... }
```

Downstream cannot implement `Backend`. You can add methods to it freely.

## Re-exports — be explicit

```rust
// Bad — surfaces everything in client, including internals
pub use crate::client::*;

// Good — explicit list of what's part of the contract
pub use crate::client::{Client, ClientBuilder, Response};
```

Re-exporting your dependencies is also a coupling decision. If you `pub use reqwest::Url`, you've committed to `reqwest`'s major version. Consider re-exporting from a sub-module like `pub mod url { pub use reqwest::Url; }` so users can migrate later.

## Feature flags

Features should be:
- **Additive only** — enabling never removes anything.
- **Documented** — a `## Features` section in `//!` docs.
- **Tested** — CI runs `--no-default-features` and `--all-features`.
- **Independently usable** — `serde` and `async` shouldn't depend on each other unless they genuinely must.
- **Used with `dep:` syntax** (1.60+) so an optional dep doesn't auto-create a feature with the same name.

```toml
[features]
default = ["sync"]
sync = []
async = ["dep:tokio"]
serde = ["dep:serde"]

[dependencies]
tokio = { version = "1", optional = true }
serde = { version = "1", optional = true }
```

For docs.rs, use `#[cfg_attr(docsrs, doc(cfg(feature = "async")))]` on items so the docs page shows which feature gates them.

## docs.rs landing page

Visitors land on docs.rs/your-crate. The crate-level docs (`//!`) are the front page. Treat them like a README written for developers who already know they want a library that does what yours does:

- One-paragraph elevator pitch.
- Quick-start example (must compile — it's a doctest).
- Features list with one-line descriptions.
- Links to important types (`[`Client`]`).
- Notes on optional features and how to enable them.

## CHANGELOG.md

Use Keep-a-Changelog format. One entry per release. Categories: Added, Changed, Deprecated, Removed, Fixed, Security.

```markdown
# Changelog

## [Unreleased]

### Added
- `Client::with_timeout` for configuring per-request timeout.

## [0.2.0] — 2026-04-01

### Changed
- **BREAKING:** `fetch` now returns `Result<Response, Error>` instead of `Response`.
- MSRV bumped to 1.75.

### Added
- `serde` feature for `Config` (de)serialization.
```

The CHANGELOG is part of the release process. Update it in the same PR as the change, not at release time.

## Deprecation

When you need to remove something, deprecate it first:

```rust
#[deprecated(since = "0.3.0", note = "use `fetch_typed` instead")]
pub fn fetch(url: &str) -> Result<String> { ... }
```

Keep deprecated items for at least one minor version. Remove them in the next major.

## CI for libraries

In addition to the standard ladder:

```yaml
- name: Build all feature combos
  run: |
    cargo build --no-default-features
    cargo build
    cargo build --all-features
- name: Test all feature combos
  run: |
    cargo test --no-default-features
    cargo test
    cargo test --all-features
- name: SemVer check
  if: github.event_name == 'pull_request'
  run: |
    cargo install cargo-semver-checks --locked
    cargo semver-checks check-release
- name: Publish dry run
  run: cargo publish --dry-run
```

The matrix should include MSRV as a separate job.

## Doc tests as the contract

Doctests in `# Examples` are *required to compile and pass*. They serve three purposes:

1. Visitors can copy-paste a working example.
2. They double as integration tests of the public API.
3. They prevent the docs from drifting from the code.

Hide setup with `# `:

```rust
/// ```
/// # use your_crate::Client;
/// # tokio_test::block_on(async {
/// let client = Client::new();
/// let body = client.get("https://example.com").await.unwrap();
/// # });
/// ```
```

For doctests that should compile but not run: `no_run`. For ones that should fail to compile (proving a type-level invariant): `compile_fail`. Both run as part of `cargo test`.

## Yanking

If a release has a security or correctness issue, `cargo yank --version 0.2.1` marks it un-installable for new lockfiles. Existing lockfiles still resolve. Yank, then publish 0.2.2 with the fix. Communicate in CHANGELOG and GitHub release notes.
