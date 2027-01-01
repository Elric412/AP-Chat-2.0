# Dependencies and Security Rules

Every dependency is a trust decision and a maintenance liability. These rules prevent supply-chain mistakes that are common but invisible.

## Before adding a dependency

For every new crate, check:

1. **Is it actively maintained?** Look at the date of the last release on crates.io. A crate untouched for two years is a yellow flag; for a non-trivial dependency, prefer alternatives.
2. **What's the download count?** Not a guarantee of quality, but very low downloads on a security-sensitive crate is a yellow flag.
3. **What does it pull in transitively?** `cargo tree -e features` shows the full picture. A "small" crate that drags in 80 transitive dependencies is not small.
4. **Is it on RUSTSEC?** Run `cargo audit` after adding.
5. **License compatibility?** Use `cargo deny check licenses` with a curated allow-list.
6. **Does the standard library or an existing dependency already do it?** `lazy_static!` is now `OnceLock`; `error-chain` is `thiserror`/`anyhow`; many one-trick crates are unnecessary.

## Cargo.toml hygiene

```toml
[package]
name = "my-crate"
version = "0.1.0"
edition = "2021"
rust-version = "1.75"          # MSRV — pin it
license = "MIT OR Apache-2.0"  # SPDX, dual-license is the Rust convention
repository = "https://..."
description = "..."
keywords = ["..."]
categories = ["..."]

[dependencies]
# Pin to compatible range, not exact version, unless reproducibility demands it.
serde = { version = "1.0", features = ["derive"] }
tokio = { version = "1", features = ["rt-multi-thread", "macros", "net"] }

[dev-dependencies]
proptest = "1"

[lints.rust]
unsafe_code = "forbid"          # or "deny" with #[allow] at specific blocks
missing_docs = "warn"
unreachable_pub = "warn"
elided_lifetimes_in_paths = "warn"

[lints.clippy]
pedantic = { level = "warn", priority = -1 }
cargo = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "warn"
panic = "warn"
todo = "warn"
unimplemented = "warn"
missing_safety_doc = "deny"
missing_errors_doc = "warn"
missing_panics_doc = "warn"
```

The `[lints]` table (Rust 1.74+) replaces scattering `#![warn(...)]` attributes across files. It's the single source of truth.

## Feature gating dependencies

Optional dependencies should be feature-gated so users get only what they need:

```toml
[dependencies]
tokio = { version = "1", optional = true }
serde = { version = "1", optional = true }

[features]
default = []
async = ["dep:tokio"]
serde = ["dep:serde"]
```

The `dep:` syntax (1.60+) lets you have a feature with the same name as a dependency without auto-creating a feature for that dependency.

## `cargo audit` and `cargo deny` in CI

Make these blocking checks. A vulnerable dependency that ships to production is a real incident; catching it in CI is free.

`cargo audit` catches RUSTSEC advisories. `cargo deny` is broader: licenses, sources, advisories, banned crates, duplicate versions.

Starter `deny.toml` is in `assets/templates/`. The key sections:

```toml
[advisories]
vulnerability = "deny"
unmaintained = "warn"
yanked = "deny"

[licenses]
allow = ["MIT", "Apache-2.0", "BSD-3-Clause", "ISC", "Unicode-DFS-2016"]
copyleft = "deny"

[bans]
multiple-versions = "warn"

[sources]
unknown-registry = "deny"
unknown-git = "deny"
allow-git = []
```

## `Cargo.lock` discipline

- **Applications (binaries)**: commit `Cargo.lock`. Reproducible builds, deterministic deploys.
- **Libraries**: do NOT commit `Cargo.lock`. Downstream users will lock against their own version graph.
- **Workspace mixing both**: commit it. The lockfile applies to the workspace's binary outputs; library consumers are unaffected.

## Reproducibility

For builds that must be byte-identical (security-audited binaries, signed releases):

- Pin exact versions in `Cargo.toml` (`= "1.0.42"`).
- Vendor dependencies (`cargo vendor`) so a network outage or yanked release doesn't break the build.
- Pin the toolchain with `rust-toolchain.toml`:
  ```toml
  [toolchain]
  channel = "1.75.0"
  components = ["rustfmt", "clippy"]
  ```
- Use `--locked` in CI to guarantee no lockfile drift.

## Common dependency anti-patterns

- **Re-exporting a dependency's types in your public API.** Couples your callers to that dependency's version. Wrap or translate.
- **Using `latest` or `*` versions.** Breaks reproducibility, courts surprise breakages.
- **Disabling default features without checking.** Some crates put critical functionality in `default`. Read the docs.
- **Adding a giant dependency for one function.** `chrono` is huge; if you only need one timestamp format, write it yourself or use `time`.
- **Multiple async runtimes in one project.** Picking `tokio` and then pulling in something that needs `async-std` is a recipe for hangs.

## Secrets and sensitive data

- **Never log a secret.** Use `secrecy::SecretString` or wrap your secret type with a `Debug` impl that prints `***`. Make it impossible to accidentally `println!("{:?}", config)`.
- **Constant-time comparisons** for tokens, signatures, and password hashes. Use `subtle::ConstantTimeEq`. Never use `==` on a secret.
- **Zeroize on drop.** `zeroize::Zeroizing<T>` for buffers holding secrets so they don't linger in memory.
- **No secrets in source control.** Read from env (`std::env::var` then `SecretString::new`) or a secrets manager.

## Unsafe-related dependency policy

If your crate has `#![forbid(unsafe_code)]`, you still pull in `unsafe` transitively. To audit:

```bash
cargo install cargo-geiger
cargo geiger
```

It surfaces every `unsafe` block in your dependency tree. Use this for security-critical projects.

## Yanked versions and supply chain

- `cargo audit` flags yanked versions. Treat them as a CVE — update.
- For high-stakes projects, use `cargo crev` to verify community reviews of dependencies.
- For maximum control, run an internal crate registry mirror so a compromised crates.io can't immediately affect your builds.
