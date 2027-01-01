# Anti-Patterns: Code That Looks Fine and Isn't

A catalogue of patterns that compile, pass casual review, and cause production grief. Hunt for these in code review.

## Ownership and borrowing anti-patterns

### `.clone()` to silence the borrow checker

```rust
// ⚠️ The clone is hiding a design problem.
fn handle(items: Vec<Item>) {
    for item in &items {
        process(items.clone());  // clones the whole Vec per iteration
    }
}
```

The fix is structural: take `&[Item]` and pass it down, or split the work so the inner call doesn't need the full collection. Each `.clone()` should be a deliberate cost, never a workaround.

### `String` parameter you only read

```rust
// ⚠️ Forces every caller to allocate.
fn greet(name: String) -> String { format!("Hi, {}", name) }

// ✅
fn greet(name: &str) -> String { format!("Hi, {}", name) }
```

### `&Vec<T>` / `&String` parameters

```rust
fn count(buf: &Vec<u8>) -> usize { buf.len() }   // ⚠️
fn count(buf: &[u8]) -> usize { buf.len() }      // ✅
```

`&Vec<T>` rejects array references and other slices that `&[T]` accepts.

### Unnecessary lifetimes on simple signatures

```rust
fn first<'a>(s: &'a str) -> &'a str { s }   // ⚠️ noise
fn first(s: &str) -> &str { s }             // ✅ same thing, elision handles it
```

Annotate only when elision can't infer; the lint `elided_lifetimes_in_paths` helps you find legitimate cases.

## Error handling anti-patterns

### `Result<T, String>`

```rust
fn parse(s: &str) -> Result<i32, String> {  // ⚠️
    s.parse().map_err(|e| e.to_string())
}
```

String errors can't be matched on. Use a typed error or propagate the source error directly.

### `.unwrap()` on parsing user input

```rust
let port: u16 = std::env::var("PORT").unwrap().parse().unwrap();  // ⚠️ two panics
let port: u16 = std::env::var("PORT")
    .context("PORT env var not set")?
    .parse()
    .context("PORT must be a valid port number")?;  // ✅
```

### Stringly-typed `Other` variant

```rust
#[derive(Error)]
enum MyError {
    Network(reqwest::Error),
    Other(String),  // ⚠️ everything ends up here
}
```

Add real variants. If you genuinely have a catch-all, give it structure: `Other { context: &'static str, source: Box<dyn Error + Send + Sync> }`.

### `panic!("unreachable")` instead of `unreachable!()`

`unreachable!()` is a different intent than `panic!`. Use it. Add a message that documents the proof: `unreachable!("we filtered out None on line 23")`.

### Library code that panics on inputs

If your library function panics for any caller-controllable input, it's a bug. Convert to `Result` even if it feels paranoid.

## Type design anti-patterns

### Primitive obsession

```rust
fn transfer(from: u64, to: u64, amount: u64) { ... }  // ⚠️ args are interchangeable
fn transfer(from: AccountId, to: AccountId, amount: Cents) { ... }  // ✅
```

### "Stringly-typed" domain values

```rust
fn lookup(role: &str) { match role { "admin" => ..., "user" => ..., _ => ... } }  // ⚠️
fn lookup(role: Role) { match role { Role::Admin => ..., Role::User => ... } }   // ✅
```

### Boolean parameters that toggle behavior

```rust
fn render(html: &str, escape: bool) -> String { ... }  // ⚠️ "render(s, true)" is unreadable
// Either two functions:
fn render_escaped(html: &str) -> String { ... }
fn render_raw(html: &str) -> String { ... }
// Or an enum:
enum Mode { Escaped, Raw }
fn render(html: &str, mode: Mode) -> String { ... }
```

### `Option<bool>` for tri-state

```rust
fn enabled() -> Option<bool> { ... }  // ⚠️ what does None mean?
enum FeatureState { Enabled, Disabled, Unset }
```

### Public struct with all fields `pub`

```rust
pub struct Config { pub port: u16, pub host: String }  // ⚠️ no encapsulation, no invariants
```

You can't enforce invariants, you can't change representation. Provide `pub fn port(&self) -> u16` and a constructor that validates.

## Async anti-patterns

### `std::sync::Mutex` across `.await`

```rust
let guard = mutex.lock().unwrap();      // std mutex
do_async(&*guard).await;                // ⚠️ deadlock risk
```

Drop the guard first, or use `tokio::sync::Mutex`.

### Blocking call in async context

```rust
async fn read_config() -> String {
    std::fs::read_to_string("config.toml").unwrap()  // ⚠️ blocks the worker
}
```

Use `tokio::fs::read_to_string` or wrap in `spawn_blocking`.

### `tokio::spawn` and forget

```rust
tokio::spawn(do_thing());  // ⚠️ no JoinHandle kept; task can panic silently
```

Keep the handle, use `JoinSet`, or write a comment explaining why fire-and-forget is correct here.

### `unbounded_channel` by default

```rust
let (tx, rx) = mpsc::unbounded_channel();  // ⚠️ memory leak waiting to happen
```

Use bounded channels with a sensible capacity.

### `select!` over non-cancellation-safe futures

```rust
tokio::select! {
    _ = read_until_newline(&mut stream) => ...,  // ⚠️ partial bytes lost on cancel
    _ = timeout => ...,
}
```

Read into a buffer first; pull from the buffer in `select!`.

## Concurrency anti-patterns

### `Arc<Mutex<T>>` when `Arc<T>` would do

If `T` is immutable, just `Arc<T>` — readers never block.

### `Mutex` for read-mostly data

`RwLock` lets many readers go in parallel. Or `arc-swap::ArcSwap` for read-mostly with rare writes.

### Manual lock + condvar where a channel would work

Hand-rolled producer-consumer over `Mutex` + `Condvar` is almost always wrong. Use `mpsc` or `crossbeam::channel`.

### `unsafe impl Send`/`Sync` without a written justification

If the compiler refused to auto-derive, there's a reason. Write down why you're overriding it. If you can't write the argument, don't write the impl.

## API anti-patterns

### Returning concrete error types from upstream libraries

```rust
pub fn fetch(url: &str) -> Result<Body, reqwest::Error> { ... }  // ⚠️ couples to reqwest version
```

Wrap. `pub fn fetch(url: &str) -> Result<Body, FetchError>` with `FetchError::Network { #[source] source: reqwest::Error }`.

### `pub use foo::*`

Surfaces everything `foo` exports — including items you don't intend to commit to. Be explicit:

```rust
pub use crate::client::{Client, ClientBuilder};
```

### Public enum without `#[non_exhaustive]`

Adding a variant becomes a breaking change. Annotate.

### Public struct without `#[non_exhaustive]` and with all-pub fields

Adding a field becomes a breaking change. Provide constructors.

### `pub fn new(...)` with > 3 arguments

Use a builder.

## Documentation anti-patterns

### Doc comments that restate the function name

```rust
/// Adds two numbers.
fn add(a: i32, b: i32) -> i32 { a + b }   // ⚠️ adds zero information
```

Either write something useful or skip the doc on a private item. Public items deserve real docs.

### Missing `# Errors` / `# Panics`

Every fallible function should document its error variants; every panicking function should document the conditions. Silent panics are hostile.

### Examples that don't compile

Doctest failures should be CI-blocking. Examples are part of the API contract.

## Cargo / build anti-patterns

### `#[deny(warnings)]` at crate root

Compiles fine today; breaks tomorrow when the next compiler version adds a warning. Use `RUSTFLAGS="-Dwarnings"` in CI, leave the source clean.

### `version = "*"` or no version constraint

Reproducibility goes out the window.

### `default-features = false` without re-enabling what you need

Easy to disable a feature you actually depend on. Read the crate's docs.

### Same crate twice in the dep tree at different versions

`cargo tree -d` shows duplicates. Each duplicate is a code-bloat tax. Often resolvable by relaxing a version constraint.

## Performance anti-patterns

### `format!` in a hot loop

Allocates per call. Build into a reused buffer with `write!`.

### `.clone()` on `Arc` in every iteration when one would suffice

Hoist outside the loop.

### Hash maps with full strings as keys when a small set of values

Intern the strings (e.g. `string_cache::Atom`) or use small enums.

### `Vec<Box<dyn Trait>>` when generics would work

Boxing pays for vtable indirection. If you have one or two concrete types, generics give you free static dispatch.

### Sync I/O on the async runtime

The single biggest async perf bug. Test with `tokio-console`.

## Unsafe anti-patterns

### `unsafe` block with no `// SAFETY:` comment

Always required. Even in `unsafe fn`.

### `unsafe` wrapping more than one operation

Each operation has different preconditions; the SAFETY comment can't cover them all coherently. Split the block.

### `transmute` between two non-`#[repr(C)]` structs

Layout is unspecified. Use `bytemuck::cast` between `Pod` types, or design for `#[repr(C)]` and document the layout.

### `unsafe impl Send` so I can put this thing in a `tokio::spawn`

The compiler refused for a reason. Find what's `!Send` and either fix it (e.g., `Rc` → `Arc`) or restructure.
