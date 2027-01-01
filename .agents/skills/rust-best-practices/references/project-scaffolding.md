# Project Scaffolding

How to lay out a new Rust project so that future-you doesn't curse past-you.

## Decision: workspace or single crate?

**Single crate** when:
- One library or one binary, with no shared internal libraries.
- Estimated to stay under ~5k lines.

**Workspace** when:
- Multiple binaries that share code.
- A library and example binaries together.
- A crate with proc-macros (proc-macros must be their own crate).
- Internal modules that are big enough to compile independently for build-time wins.

Most projects start single and graduate to workspace when one becomes reasonable.

## Single crate (binary) layout

```
my-app/
├── Cargo.toml
├── Cargo.lock                  # commit for binaries
├── README.md
├── LICENSE-MIT
├── LICENSE-APACHE
├── .gitignore
├── rust-toolchain.toml         # pin toolchain
├── deny.toml                   # cargo-deny config
├── src/
│   ├── main.rs                 # thin entry point: parse CLI, call lib
│   ├── lib.rs                  # the actual functionality
│   ├── error.rs                # crate's error types
│   ├── config.rs
│   └── ...
├── tests/
│   ├── integration.rs          # exercises the public API
│   └── common/
│       └── mod.rs
├── examples/
│   └── basic.rs
├── benches/
│   └── my_bench.rs             # criterion
└── .github/
    └── workflows/
        └── ci.yml
```

The `main.rs` should be tiny: parse args, set up tracing, call into `lib.rs`. The library has the testable, documentable surface; the binary is just glue.

## Single crate (library) layout

Same as above, minus `main.rs`. Don't commit `Cargo.lock`.

## Workspace layout

```
my-project/
├── Cargo.toml                  # workspace declaration
├── Cargo.lock
├── README.md
├── crates/
│   ├── my-app/                 # the binary
│   │   ├── Cargo.toml
│   │   └── src/main.rs
│   ├── my-core/                # shared library
│   │   ├── Cargo.toml
│   │   └── src/lib.rs
│   └── my-macros/              # proc-macros, if any
│       ├── Cargo.toml
│       └── src/lib.rs
└── .github/workflows/ci.yml
```

The root `Cargo.toml`:

```toml
[workspace]
resolver = "2"
members = ["crates/*"]

[workspace.package]
version = "0.1.0"
edition = "2021"
rust-version = "1.75"
license = "MIT OR Apache-2.0"
authors = ["Your Name <you@example.com>"]
repository = "https://github.com/you/my-project"

[workspace.dependencies]
# Centralize versions here; member crates use `workspace = true`.
serde = { version = "1.0", features = ["derive"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
thiserror = "1"
tracing = "0.1"

[workspace.lints.rust]
unsafe_code = "forbid"
missing_docs = "warn"

[workspace.lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "warn"
```

A member crate's `Cargo.toml`:

```toml
[package]
name = "my-core"
version.workspace = true
edition.workspace = true
rust-version.workspace = true
license.workspace = true
authors.workspace = true
repository.workspace = true

[dependencies]
serde.workspace = true
thiserror.workspace = true
tracing.workspace = true

[lints]
workspace = true
```

## `rust-toolchain.toml`

Pin the toolchain so all contributors and CI use the same compiler:

```toml
[toolchain]
channel = "1.75.0"
components = ["rustfmt", "clippy"]
profile = "minimal"
```

For projects targeting MSRV, this should be the MSRV. For projects on the latest stable, pin to the most recent stable and bump deliberately.

## `.cargo/config.toml`

Project-level cargo configuration:

```toml
[build]
# Faster linker on Linux:
# rustflags = ["-C", "link-arg=-fuse-ld=mold"]

[alias]
ci = "fmt --check && clippy --all-targets --all-features -- -D warnings && test --all-features"
```

The `cargo ci` alias is a great quality-of-life win — devs run one command instead of remembering the full ladder.

## `.gitignore`

```
target/
**/*.rs.bk
*.profraw
.idea/
.vscode/
*.swp
```

Don't gitignore `Cargo.lock` for binaries (commit it) or for workspaces with binaries.

## A starter `Cargo.toml` for an application

```toml
[package]
name = "my-app"
version = "0.1.0"
edition = "2021"
rust-version = "1.75"
license = "MIT OR Apache-2.0"
description = "What this thing does, in one sentence."
repository = "https://github.com/you/my-app"
keywords = ["cli", "tool"]
categories = ["command-line-utilities"]
readme = "README.md"

[dependencies]
anyhow = "1"
clap = { version = "4", features = ["derive"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
thiserror = "1"
tokio = { version = "1", features = ["rt-multi-thread", "macros", "signal"] }
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }

[dev-dependencies]
proptest = "1"

[profile.release]
lto = "thin"
codegen-units = 1
panic = "abort"
strip = true

[lints.rust]
unsafe_code = "forbid"
missing_docs = "warn"
unreachable_pub = "warn"
elided_lifetimes_in_paths = "warn"

[lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "warn"
panic = "warn"
todo = "warn"
unimplemented = "warn"
missing_errors_doc = "warn"
missing_panics_doc = "warn"
```

A starter `Cargo.toml` for a library is in `assets/templates/Cargo.toml.lib.template`.

## A starter `lib.rs` skeleton

```rust
//! # my-crate
//!
//! One-paragraph description of what this crate does.
//!
//! ## Quick start
//!
//! ```
//! use my_crate::Client;
//! # fn main() -> Result<(), my_crate::Error> {
//! let client = Client::new();
//! # Ok(())
//! # }
//! ```

#![doc(html_root_url = "https://docs.rs/my-crate/0.1.0")]

mod client;
mod config;
mod error;

pub use client::{Client, ClientBuilder};
pub use config::Config;
pub use error::{Error, Result};
```

The crate root is the front page of `docs.rs`. Treat it like the README the docs visitor sees first.

## CI from day one

Even for a hobby project, set up CI on commit one. The starter `.github/workflows/ci.yml` is in `assets/templates/`.

It catches:
- Things compile across MSRV and stable.
- Formatting drift.
- Lint regressions.
- Test failures.
- Broken doc links.
- New CVEs in dependencies.

Cost: 5 minutes of setup. Saves countless hours.

## README that earns its keep

```markdown
# my-crate

One-line elevator pitch.

## Install

`cargo add my-crate`

## Quick example

\`\`\`rust
use my_crate::Client;

fn main() -> anyhow::Result<()> {
    let client = Client::new();
    println!("{}", client.greeting()?);
    Ok(())
}
\`\`\`

## Features

- Bullet point 1
- Bullet point 2

## License

Dual-licensed under MIT or Apache-2.0.
```

The example must compile. Add a `tests/readme.rs` doctest harness that compiles the README's code blocks if you're paranoid.
