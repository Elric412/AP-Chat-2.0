# Error Handling Rules

Error handling separates Rust code that survives production from code that doesn't. Apply these rules every time a function returns `Result`.

## The library/binary split

| Crate type | Error strategy | Why |
|---|---|---|
| Library | `thiserror`-derived enum, one variant per genuine failure mode, `#[non_exhaustive]`, no `String` payloads in variants | Callers must be able to `match` on errors and react differently. |
| Binary / application | `anyhow::Result` with `.context("doing X")` at every layer | Caller is the user; just give them a chain. |
| Library that wraps other libraries | Library style on the public surface; internally use `?` to propagate sources | Don't flatten upstream error structure into strings. |

Libraries should never bring `anyhow` into their public surface. Binaries should never expose `thiserror` enums to end users without translating them.

## The anatomy of a good library error

```rust
use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
#[non_exhaustive]
pub enum LoadError {
    #[error("config file not found: {path}")]
    NotFound { path: PathBuf },

    #[error("config file at {path} is malformed")]
    Parse {
        path: PathBuf,
        #[source]
        source: toml::de::Error,
    },

    #[error("I/O error reading {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}
```

What makes this good:

- **`#[non_exhaustive]`** so adding a variant is not a breaking change.
- **One variant per failure mode** the caller might genuinely react to differently. Don't merge "not found" and "permission denied" into `Other`.
- **Context fields** (`path`) so the error message is actionable without re-wrapping.
- **`#[source]`** to preserve the underlying error chain. `?` with `From` impls handles propagation; the source field is what walking via `Error::source()` traverses.
- **No `String` payloads.** Strings can't be matched on programmatically. If you need contextual data, give it a typed field.
- **`Display` is end-user readable, `Debug` is developer readable.** `thiserror`'s `#[error(...)]` defines `Display`; `Debug` derives automatically.

## The `?` operator

- `?` propagates `Err` and converts via `From`. Use it for the common case.
- If the source error doesn't have a `From` impl into your error type, add one with `#[from]` in `thiserror` or via `.map_err(...)?`.
- In `Option`-returning code, `?` propagates `None`. Mixing `?` between `Result` and `Option` requires `.ok_or(...)?` or `.map_err(...)?`.
- `let-else` (`let Some(x) = opt else { return Err(...); };`) is often cleaner than `?` when the early-return logic is non-trivial.

## What never to do

- **Never `.unwrap()` or `.expect()` on user input, network, filesystem, or env.** These are not invariants you control.
- **Never `panic!` in library code for expected failure conditions.** Panic is for bugs, not for "the file wasn't there."
- **Never return a string error.** `Result<T, String>` looks ergonomic; it destroys the caller's ability to react.
- **Never silently swallow errors with `.ok()` or `let _ =`** unless you've thought about it. If you genuinely don't care, log it: `if let Err(e) = ... { tracing::warn!(error = ?e, "non-fatal failure in X"); }`.
- **Never combine `anyhow::Error` and a structured error type by stringifying.** `anyhow::Error` has `.downcast_ref::<MyError>()`.

## When `panic!` is correct

- **Programmer-error invariants** the type system can't express: `unreachable!()` in a match arm you proved exhaustive in your head, `unimplemented!()` for stubs.
- **Constructor invariants violated**: `assert!(start <= end)` in a range constructor.
- **Provably-infallible operations**: `OnceLock::get_or_init` after schema validation upstream — and even then, `expect("invariant: schema validated upstream")` so the panic message documents the proof.

When you panic, leave a message that helps the next person diagnose it. `unwrap()` with no message is hostile to your future self.

## Error context — the `.context()` discipline

In binary/application code:

```rust
let cfg = std::fs::read_to_string(&path)
    .with_context(|| format!("reading config at {}", path.display()))?;
let parsed: Config = toml::from_str(&cfg)
    .with_context(|| format!("parsing config at {}", path.display()))?;
```

Each `?` site that touches the outside world should carry a `.context()`. The result is an error chain a human can read top-to-bottom and understand exactly where things went wrong.

In library code, the equivalent is structured fields on your error variants — same idea, expressed in types.

## Doc comments must declare errors

Every `pub fn` returning `Result` gets a `# Errors` section:

```rust
/// Loads the configuration from the given path.
///
/// # Errors
///
/// Returns [`LoadError::NotFound`] if the file doesn't exist,
/// [`LoadError::Parse`] if it isn't valid TOML, or
/// [`LoadError::Io`] for any other I/O failure.
pub fn load(path: impl AsRef<Path>) -> Result<Config, LoadError> { ... }
```

This is part of the API contract. If you add a new error variant, the doc updates. If the doc says "returns `NotFound`" but the code never produces it, the doc is wrong.

## Across crate boundaries

When wrapping an upstream library:

- Don't expose its error type in your public surface — that couples your callers to its version.
- Translate via `From` impls or explicit `.map_err`. Preserve the source via `#[source]`.
- Add **your** context: which of your operations triggered the upstream call.

Bad: `pub fn fetch(url: &str) -> Result<Body, reqwest::Error>` — now you can never swap HTTP clients without breaking callers.
Good: `pub fn fetch(url: &str) -> Result<Body, FetchError>` where `FetchError::Network { #[source] source: reqwest::Error }`.
