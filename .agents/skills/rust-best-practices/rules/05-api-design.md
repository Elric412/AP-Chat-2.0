# API Design Rules

Public API is forever. Apply these rules to anything you mark `pub`.

## The default visibility is *not* `pub`

Default to `pub(crate)`. Promote to `pub` only when something is genuinely part of the contract you offer to downstream users. Three reasons this matters:

1. **You can refactor freely** what isn't `pub`.
2. **Downstream users can't depend on internals** they shouldn't.
3. **Documentation surface stays focused** on what callers actually use.

Use `pub(crate)` for cross-module internals. Use `pub(super)` for parent-module-only exposure. Use `pub(in crate::path)` for surgical visibility.

## `#[non_exhaustive]` on every public enum and most public structs

```rust
#[non_exhaustive]
pub enum Status {
    Pending,
    Active,
    Closed,
}
```

This forces downstream `match` statements to include `_ => ...`, so adding a variant later is a non-breaking minor-version change. Without `#[non_exhaustive]`, every new enum variant is a major-version SemVer break.

For structs, `#[non_exhaustive]` prevents downstream from constructing the struct with positional/struct literal syntax — they must go through your constructors. This means you can add fields without breaking them.

The exception: tiny value types you're sure will never grow (`pub struct Point { pub x: f32, pub y: f32 }`). Even then, prefer a `new()` constructor.

## Newtype your IDs and constrained strings

```rust
pub struct UserId(u64);
pub struct OrderId(u64);

fn cancel_order(uid: UserId, oid: OrderId) -> Result<(), Error> { ... }
```

Now `cancel_order(order_id, user_id)` is a compile error instead of a production incident. The wrapping costs zero at runtime.

Add the standard implementations: `Debug`, `Clone`, `Copy` (if cheap), `PartialEq`, `Eq`, `Hash`, `Display`, `FromStr`, `Serialize`, `Deserialize`. These are derive lines; not effort.

For constrained strings (email, non-empty, length-limited), make construction fallible:

```rust
pub struct Email(String);

impl Email {
    pub fn parse(s: impl Into<String>) -> Result<Self, InvalidEmail> { ... }
    pub fn as_str(&self) -> &str { &self.0 }
}
```

Now an `Email` in your code is *guaranteed valid*. The validation happens once, at the boundary.

## Builder pattern for complex construction

When a constructor has more than ~3 optional parameters, switch to a builder:

```rust
pub struct ClientBuilder { /* ... */ }

impl ClientBuilder {
    pub fn timeout(mut self, dur: Duration) -> Self { ... self }
    pub fn user_agent(mut self, ua: impl Into<String>) -> Self { ... self }
    pub fn build(self) -> Result<Client, ConfigError> { ... }
}

impl Client {
    pub fn builder() -> ClientBuilder { ClientBuilder::default() }
}
```

For builders where some fields are required, use the **typestate builder** pattern — illegal incomplete construction becomes a compile error:

```rust
pub struct Builder<HasUrl> { /* ... */ marker: PhantomData<HasUrl> }
pub struct NoUrl; pub struct WithUrl;

impl Builder<NoUrl> {
    pub fn url(self, u: Url) -> Builder<WithUrl> { ... }
}

impl Builder<WithUrl> {
    pub fn build(self) -> Client { ... }
}
```

`build()` only exists on `Builder<WithUrl>`. The user can't call it without first calling `url()`.

## `#[must_use]` on values users might forget

```rust
#[must_use = "futures do nothing unless awaited"]
pub fn fetch(url: &str) -> impl Future<Output = ...> { ... }

#[must_use]
pub fn validate(input: &str) -> Result<Validated, Error> { ... }
```

`Result` is `#[must_use]` by default. Apply it explicitly to:
- Functions returning lazy values (futures, iterators).
- Constructors of side-effect-free wrappers (`std::mem::ManuallyDrop`, lock guards).
- Validators and other functions whose entire purpose is the return value.

## Sealed traits

When a public trait is meant to abstract over a closed set of types you control, seal it so downstream can't implement it:

```rust
pub trait Sender: private::Sealed { ... }

mod private {
    pub trait Sealed {}
    impl Sealed for super::HttpSender {}
    impl Sealed for super::WebSocketSender {}
}
```

This lets you add methods to `Sender` without breaking downstream impls (because there are none).

## Doc comments are part of the API

Every `pub` item gets a doc comment. Order of sections, when relevant:

```rust
/// One-line summary, ending in a period.
///
/// Longer description explaining what the function does, when to use it,
/// and any relevant context. Link related items with [`OtherThing`].
///
/// # Examples
///
/// ```
/// # use my_crate::*;
/// let result = my_function("hello")?;
/// assert_eq!(result, "HELLO");
/// # Ok::<(), MyError>(())
/// ```
///
/// # Errors
///
/// Returns [`MyError::InvalidInput`] when the input contains non-ASCII bytes.
///
/// # Panics
///
/// Panics if called outside the Tokio runtime context. (Or: "This function never panics.")
///
/// # Safety
///
/// (Only for `unsafe fn`.) The caller must ensure...
pub fn my_function(s: &str) -> Result<String, MyError> { ... }
```

Doc tests in `# Examples` actually run via `cargo test`. Use them to demonstrate the *intended* usage. Hide setup with `#`-prefixed lines.

## Re-exports — curate the surface

The crate root (`lib.rs`) should `pub use` exactly what users need, in a deliberate order. Don't `pub use foo::*` — be explicit:

```rust
pub use crate::client::{Client, ClientBuilder};
pub use crate::error::{Error, Result};
pub use crate::types::{Email, UserId, OrderId};
```

This becomes the docs.rs landing page. Make it readable.

## SemVer discipline

| Change | Bump |
|---|---|
| Breaking: removed item, changed signature, removed enum variant on non-`#[non_exhaustive]` enum, changed MSRV upward | major (`0.x` → `0.(x+1)` pre-1.0) |
| Additive: new public item, new variant on `#[non_exhaustive]` enum, new method, new feature flag, performance improvement | minor |
| Bug fix, doc change, internal refactor with no API change | patch |

Pre-1.0, treat each minor bump as if it were major (because it is). Get to 1.0 once you're confident in the API.

Use `cargo public-api diff` (or `cargo semver-checks`) in CI to catch unintentional breaking changes.

## MSRV (minimum supported Rust version)

Declare it in `Cargo.toml`:

```toml
[package]
rust-version = "1.75"
```

Pin it in CI matrix. Bumping MSRV is a minor (or major, depending on policy) version bump — communicate it in `CHANGELOG.md`. Don't bump it just to use a shiny new feature; bump it for genuine value.

## The "feature flag" hygiene

Cargo features should be:
- **Additive only.** Enabling a feature must never *remove* an item.
- **Documented.** Each feature gets a `## Features` section in the crate-level docs.
- **Tested.** CI matrix includes `--no-default-features` and `--all-features`.
- **Composable.** A user enabling features `a` and `b` should get the union, not a conflict.

Avoid feature flags that change runtime behavior. They should only gate *availability* of items.
