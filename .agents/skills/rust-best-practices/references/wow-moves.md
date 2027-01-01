# The "Wow, I Didn't Ask For That" Catalogue

These are the moves that make the user say *"I never thought AI could write this level of code."* They are not decoration — every one of them prevents a real category of bug, future maintenance burden, or user confusion. Add them proactively, calibrated to the rigor profile.

## How to use this list

Read it before declaring a task done. For each item, ask: **does this apply here?** If yes, add it. If no, skip silently.

The order is roughly "highest-leverage first" within each category.

## Type design

### Newtype every domain ID

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UserId(u64);
```

Now `cancel_order(user_id, order_id)` won't compile if you swap the arguments. Costs zero at runtime.

For the standard derive set: `Debug`, `Clone`, `Copy` (if cheap), `PartialEq`, `Eq`, `Hash`, plus `Display`, `FromStr`, `Serialize`, `Deserialize`. Add a `const fn new(...)` constructor and a `const fn get(self) -> u64`.

### Constrained newtype with parse-on-construction

```rust
pub struct Email(String);
impl Email {
    pub fn parse(s: impl Into<String>) -> Result<Self, InvalidEmail> { ... }
    pub fn as_str(&self) -> &str { &self.0 }
}
```

Once you hold an `Email`, validity is guaranteed. No "now validate the email field" steps that someone forgets.

### Typestate for mode-having types

```rust
pub struct Connection<S = Disconnected> { ... }
impl Connection<Disconnected> { pub fn connect(self) -> Result<Connection<Connected>, _>; }
impl Connection<Connected>    { pub fn send(&mut self, ...) -> ...; pub fn disconnect(self) -> Connection<Disconnected>; }
```

`send` exists only on `Connection<Connected>`. The compiler rejects misuse.

### Type-state builder for complex construction

```rust
ClientBuilder::new().url(url).build()         // ✅ compiles
ClientBuilder::new().build()                  // ❌ doesn't compile — no url
```

`build()` only exists on the variant where required fields have been set. Forgetting them becomes a compile error.

### `#[non_exhaustive]` on every public enum and struct

Adding a variant or field is then a non-breaking minor change rather than a major SemVer bump.

### `#[must_use]` where users might forget the result

```rust
#[must_use = "futures do nothing unless awaited"]
pub fn fetch(url: &str) -> impl Future<Output = ...>;

#[must_use]
pub fn validate(input: &str) -> Result<Validated, Error>;
```

`Result` is `#[must_use]` by default. Apply explicitly to: futures, iterators, validators, lock guards, builders.

### Sealed traits for closed-set abstractions

```rust
pub trait Backend: private::Sealed { ... }
mod private { pub trait Sealed {} }
```

Downstream cannot impl your trait. You can add methods freely.

## Errors

### `thiserror` enum with `#[non_exhaustive]`, `#[source]`, typed fields

```rust
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum LoadError {
    #[error("config not found at {path}")]
    NotFound { path: PathBuf },
    #[error("malformed config at {path}")]
    Parse { path: PathBuf, #[source] source: toml::de::Error },
}
```

Typed fields, source preserved, additive evolution.

### `# Errors` and `# Panics` doc sections

Every fallible `pub fn` declares its variants:

```rust
/// # Errors
/// Returns [`LoadError::NotFound`] if the path doesn't exist,
/// [`LoadError::Parse`] if it isn't valid TOML.
```

Even "panics never" should be said explicitly.

### `.context()` discipline at the binary edge

```rust
let cfg = std::fs::read_to_string(&path)
    .with_context(|| format!("reading config at {}", path.display()))?;
```

Each `?` site that touches the outside world carries a `.context()`. The error chain reads top-to-bottom like English.

### `Drop` impl that warns on misuse

```rust
impl Drop for Transaction {
    fn drop(&mut self) {
        if !self.committed && !self.rolled_back {
            tracing::warn!("transaction dropped without commit/rollback; rolling back");
        }
    }
}
```

Catches the developer who forgot to call `commit()`. Silent in production when used correctly; loud when misused.

## Testing

### Property test for any function with a clean invariant

```rust
proptest! {
    #[test]
    fn parse_then_format_roundtrips(s in "[a-zA-Z0-9_]+") {
        let p = MyType::parse(&s).unwrap();
        prop_assert_eq!(p.to_string(), s);
    }
}
```

Parsers, encoders, sorts, math — anything where `f(g(x)) == x` should hold.

### Integration test exercising the public API

```
tests/integration.rs
```

Runs the public crate the way a downstream user would. Catches missing `pub use`s and surface mistakes that unit tests miss.

### `compile_fail` doctest for type-level invariants

```rust
/// ```compile_fail
/// # use my_crate::Connection;
/// Connection::new().send(b"hi");   // missing connect() — should not compile
/// ```
```

First-class regression tests for typestate, sealed traits, and lifetime gymnastics.

### Fuzz target for any parser

```rust
#![no_main]
use libfuzzer_sys::fuzz_target;
fuzz_target!(|data: &[u8]| { let _ = mycrate::parse(data); });
```

Five minutes of `cargo fuzz run` finds bugs that years of unit tests miss.

## Tooling and project hygiene

### `[lints.rust]` and `[lints.clippy]` tables in `Cargo.toml`

```toml
[lints.rust]
unsafe_code = "forbid"
missing_docs = "warn"

[lints.clippy]
pedantic = { level = "warn", priority = -1 }
unwrap_used = "deny"
expect_used = "warn"
```

Single source of truth, no scattered `#![warn(...)]` attributes.

### MSRV declared and CI-pinned

```toml
[package]
rust-version = "1.85"           # honest MSRV; cargo-msrv to find it
```

CI matrix runs `stable` and the MSRV toolchain. Bumping MSRV becomes deliberate.

### `rust-toolchain.toml` for consistent local dev

```toml
[toolchain]
channel = "1.88.0"
components = ["rustfmt", "clippy"]
```

Every contributor and CI run uses the same compiler.

### `cargo deny` config with curated license allow-list

Catches license drift, unmaintained deps, multiple-version drift, unknown sources. See `assets/templates/deny.toml.template`.

### `README.md` with a runnable example

The first impression for any GitHub visitor or `docs.rs` reader. It must compile (use a doctest harness if paranoid).

### `CHANGELOG.md` in Keep-a-Changelog format

For libraries especially. Updated in the same PR as the change, not at release time.

### CI that runs fmt + clippy + test + doc + audit + deny on every push

A starter `.github/workflows/ci.yml` is in `assets/templates/`.

## Observability

### `#[tracing::instrument]` on entrypoints

```rust
#[tracing::instrument(skip(db), fields(user_id = %id))]
async fn get_user(db: &PgPool, id: UserId) -> Result<User, Error> { ... }
```

Structured fields, span propagation across `.await` boundaries, automatic timing.

### JSON-formatted logs in production

```rust
tracing_subscriber::fmt().json().with_env_filter(...).init();
```

Log aggregators can parse fields directly; no regex-based log mining.

### `metrics` crate for counters, histograms, gauges

```rust
metrics::counter!("requests_total", "method" => "GET").increment(1);
```

Exposed via Prometheus endpoint. Day-one observability is cheaper than retrofit.

## Async and concurrency

### Bounded channels with intentional capacity

```rust
let (tx, rx) = tokio::sync::mpsc::channel::<Job>(64);
```

Never `unbounded_channel` without a written justification. Backpressure prevents memory blow-ups.

### `JoinSet` for structured concurrency

```rust
let mut set = JoinSet::new();
for url in urls { set.spawn(fetch(url)); }
while let Some(res) = set.join_next().await { handle(res?); }
```

Drop the set, all children abort. No leaked tasks on early return.

### Graceful shutdown with `select!` on a watch channel

```rust
tokio::select! {
    biased;
    _ = shutdown_rx.changed() => break,
    msg = inbox.recv()        => process(msg),
}
```

Prevents a busy inbox from starving the shutdown signal.

### Reuse of `reqwest::Client` / `sqlx::PgPool`

Instantiated once at startup, cloned cheaply (both are `Arc` internally). Each per-request construction wastes the connection pool.

## Security

### Constant-time comparison for secrets

```rust
use subtle::ConstantTimeEq;
provided.as_bytes().ct_eq(expected.as_bytes()).into()
```

Never `==` on tokens or HMACs. Variable-time comparison leaks the prefix length.

### `secrecy::SecretString` for sensitive values

```rust
pub struct Config { pub api_key: secrecy::SecretString }
```

`Debug` prints `***`. `Display` is not implemented. Forces `expose_secret()` at the use site.

### `zeroize::Zeroizing<T>` for buffers holding secrets

The buffer is wiped from memory on drop, preventing residual data from being scraped from a core dump or swap file.

## Performance (only with profile data)

### `Vec::with_capacity` / `String::with_capacity` / `HashMap::with_capacity` when size is known

One allocation, no copies on growth. Free win.

### `&str` over `String`, `&[T]` over `&Vec<T>` in parameters

Accepts more types, no allocation forced on the caller.

### Reused buffer across loop iterations

```rust
let mut buf = String::with_capacity(256);
for line in lines {
    buf.clear();
    write!(buf, ...);
    process(&buf);
}
```

Hoist the allocation, reuse with `.clear()`.

### `FxHashMap` for trusted-input hot maps

~2x faster than the DoS-resistant `HashMap`. Don't use for adversarial input.

## Documentation polish

### Module-level docs explaining "what and why"

```rust
//! # Config loader
//!
//! Layered configuration: defaults < file < environment < CLI flags.
//! See [`Config::load`] for the entry point.
```

Visitors of `docs.rs` land on the module page. Treat it as the README for that module.

### Working example in `examples/`

```rust
// examples/basic.rs
use my_crate::Client;
fn main() -> anyhow::Result<()> {
    let client = Client::new();
    println!("{}", client.greeting()?);
    Ok(())
}
```

Compiled in CI via `cargo build --examples`. Doubles as a smoke test.

## The discipline

A "wow" move is only a wow move if it isn't padding. The test:

> If I removed this, would the code be measurably worse — slower, less safe, harder to evolve, harder to read, harder to debug?

If yes, keep it. If no, cut it. The user notices both excess ceremony and absent polish; aim for neither extreme.
