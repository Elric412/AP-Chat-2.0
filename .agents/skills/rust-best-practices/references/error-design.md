# Error Design

The error layer is the API between the part of the system that knows what went wrong and the part that decides what to do about it. Designing it well is the difference between code that operates and code that merely runs.

## The fundamental decision tree

```
Is this code a library or a binary/application?
├── Library
│   └── thiserror enum, one variant per failure mode
│       ├── #[non_exhaustive]
│       ├── #[source] for cause chaining
│       ├── Typed fields, never String payloads
│       └── No anyhow leaking through
└── Binary
    └── anyhow::Result with .context() at every external boundary
        ├── Internal modules can use thiserror if they're factored as libraries
        └── At main(), pretty-print with eprintln!("{:#}", err)
```

The line "is this a library?" is fuzzy. Ask: would this code ever be `pub use`d by another crate, or does someone other than the application's author depend on its types? If yes, library style.

## A canonical library error

```rust
use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
#[non_exhaustive]
pub enum ConfigError {
    /// Variant per genuine failure mode the caller might react to differently.
    #[error("config file not found at {path}")]
    NotFound { path: PathBuf },

    /// Use #[source] to preserve the underlying error.
    #[error("failed to read config at {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// #[from] gives you a free `From<toml::de::Error>` impl, so `?` works.
    /// But it loses context. Prefer #[source] + explicit map_err for context.
    #[error("malformed config at {path}")]
    Parse {
        path: PathBuf,
        #[source]
        source: toml::de::Error,
    },

    /// A semantic-level failure — not from an underlying I/O error.
    #[error("config field {field} is invalid: {reason}")]
    InvalidField { field: &'static str, reason: String },
}
```

Notes:

- **`#[non_exhaustive]`** — adding a fifth variant won't break callers.
- **No `String` for the discriminator.** `field: &'static str` if the field name is fixed; an enum if there's a small set.
- **`reason: String`** is OK for human-readable detail, but only for genuinely free-form text.
- **`Display` is the user-facing message.** Make it complete: "config file not found at /etc/foo.toml" reads better than just "not found." Don't end with a period (convention).
- **`Debug` is auto-derived** and is for developers (logs, panics).

## When `#[from]` is fine

`#[from]` gives a free `From` impl so the `?` operator works without `.map_err`. It's useful when:

- The conversion is **lossless** — no context is being added.
- The variant is **dedicated** to the source error type (no other meaning).
- You're early in development and want ergonomics over rigor.

For production library code, prefer explicit `.map_err(|source| MyError::Foo { context, source })?` so you carry context (path, request id, parameters). `#[from]` flattens this.

## Error propagation patterns

### Add context with `.map_err`

```rust
let cfg = std::fs::read_to_string(&path).map_err(|source| ConfigError::Io {
    path: path.clone(),
    source,
})?;
```

### Add context with `anyhow` (binary code only)

```rust
use anyhow::{Context, Result};
let cfg = std::fs::read_to_string(&path)
    .with_context(|| format!("reading config at {}", path.display()))?;
```

`with_context` is lazy — the closure runs only on error. `.context("...")` is eager. Prefer `with_context` when the message has any allocation.

### Convert between error layers

When a binary depends on a library, the library returns `LibError` and the binary converts it into `anyhow::Error` via `?`. `anyhow::Error` implements `From<E>` for any `E: std::error::Error + Send + Sync + 'static`, which `thiserror`-derived enums satisfy automatically.

To downcast back to the library error in the binary:

```rust
match result {
    Err(e) => {
        if let Some(cfg_err) = e.downcast_ref::<ConfigError>() {
            // typed handling for the library's known errors
        } else {
            // generic handling
        }
    }
    Ok(_) => {}
}
```

## Anti-patterns

- **`Box<dyn Error>` as a public error type.** It looks ergonomic; it discards everything callers need. Use it inside private code only.
- **`Result<T, String>`.** Same issue. `String` is opaque.
- **Mega-enums covering five subsystems.** Split per-subsystem and have a top-level error if needed.
- **Stringly-typed variants.** `Error::Other(String)` is what you write when you couldn't be bothered. The compiler can't help with `Other`.
- **Discarding the source.** `LibError::Io` without `#[source]` loses the cause. Always preserve.

## Doc the errors

Every `pub fn` returning `Result` documents what can fail and why. This is part of the API:

```rust
/// Loads the configuration from the given path.
///
/// # Errors
///
/// - [`ConfigError::NotFound`] if the path does not exist.
/// - [`ConfigError::Io`] if the file exists but cannot be read.
/// - [`ConfigError::Parse`] if the file is not valid TOML.
/// - [`ConfigError::InvalidField`] if a known field has an invalid value.
pub fn load(path: impl AsRef<Path>) -> Result<Config, ConfigError> { ... }
```

If you add a new variant the doc updates. If the doc lists a variant the code never produces, the doc is wrong.

## At the binary edge

In `main`, format the chain so users see the full cause:

```rust
fn main() {
    if let Err(e) = real_main() {
        eprintln!("Error: {:#}", e);  // alternate format prints the chain
        std::process::exit(1);
    }
}

fn real_main() -> anyhow::Result<()> {
    let cfg = config::load("/etc/foo.toml").context("loading startup config")?;
    // ...
    Ok(())
}
```

The `:#` format walks the source chain. The output looks like:

```
Error: loading startup config: malformed config at /etc/foo.toml: TOML parse error at line 3, column 5
```

Three layers of context, each adding information. The user can read top to bottom.

## Distinguishing user error from internal error

CLIs especially benefit from this:

- **User error** (bad input, missing file the user provided): exit code 1, friendly message, no stack trace.
- **Internal error** (assertion failure, ICE, "this shouldn't happen"): exit code 2, "please file a bug" prompt, full debug output.

```rust
match real_main() {
    Ok(()) => {}
    Err(e) => match e.downcast_ref::<UserError>() {
        Some(user_err) => {
            eprintln!("{}", user_err);
            std::process::exit(1);
        }
        None => {
            eprintln!("Internal error: {:#}", e);
            eprintln!("This is a bug. Please report it at https://...");
            std::process::exit(2);
        }
    },
}
```

## Logging vs. propagating

When you choose to log instead of propagating an error (e.g., a non-fatal failure in a background task), do it deliberately:

```rust
if let Err(e) = best_effort_thing().await {
    tracing::warn!(error = ?e, "best-effort operation failed; continuing");
}
```

The `error = ?e` field captures the error as a structured field, so JSON log consumers can parse it. The message names *what* failed and *why* it's not fatal.

Never silently `let _ = result;`. Either propagate or log. The compiler's `must_use` lint on `Result` is one of the highest-signal lints; never disable it without a comment.
