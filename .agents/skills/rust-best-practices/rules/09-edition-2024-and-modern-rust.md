# Edition 2024 and Modern Rust

Rust evolves. Code written today should use today's idioms, not 2018's. This file covers what changed recently and what to prefer in new code. Default to **edition 2024** for new projects (stable since Rust 1.85, March 2025); only fall back to 2021 if MSRV demands it.

## What changed in edition 2024

The most user-facing changes:

### `unsafe_op_in_unsafe_fn` warns by default

Inside an `unsafe fn`, every unsafe operation must now sit in an explicit `unsafe { ... }` block. This stops the surface area of "unsafe" from silently expanding to the whole function body.

```rust
// Edition 2021 — implicit unsafe scope inside the fn body
unsafe fn read_at(p: *const u8, off: usize) -> u8 {
    *p.add(off)              // implicitly unsafe; no SAFETY scope
}

// Edition 2024 — must be explicit
unsafe fn read_at(p: *const u8, off: usize) -> u8 {
    // SAFETY: caller guarantees `p` is valid for reads of len > off (see fn doc).
    unsafe { *p.add(off) }
}
```

This is non-negotiable in new code. It forces you to think about each operation.

### `let` chains in `if`/`while`

```rust
// Edition 2024 (stable in 1.88, June 2025)
if let Some(user) = lookup(id) && user.is_active && let Ok(perms) = perms_of(&user) {
    grant(perms);
}
```

Cleaner than nested `if let`s. Use it freely in 2024-edition crates.

### `if let` temporary scope change

The temporary in an `if let Some(x) = expr() { ... }` is now dropped at the end of the `if`, not at the end of the surrounding statement. This fixes a long-standing footgun where a `MutexGuard` would live longer than expected.

### Newly unsafe functions

A handful of stdlib functions became `unsafe` in edition 2024 (e.g., `std::env::set_var`, `std::env::remove_var` — they aren't thread-safe and edition 2024 reflects that). If migrating, audit your callers.

### `gen` keyword reserved (for future generators)

You can no longer use `gen` as an identifier. Rename if you have one.

## Migration

Run `cargo fix --edition` to migrate. It rewrites mechanically. Then bump `edition = "2024"` in `Cargo.toml`. Compare the diff carefully — the migrator is conservative but not perfect.

## `async fn` in traits (AFIT) and RPITIT — stable since 1.75

You can now write:

```rust
trait Storage {
    async fn get(&self, key: &str) -> Result<Vec<u8>, Error>;
    fn list_keys(&self) -> impl Iterator<Item = &str>;   // RPITIT
}
```

No more `#[async_trait]` annotation in the common case. The catch:

- **Native AFIT is not object-safe.** You can't have `dyn Storage` with native AFIT. If you need `dyn Trait`, use `#[async_trait]` (it boxes the future at one allocation per call).
- **Send-bounds on the future are nontrivial.** If callers spawn the future, they often need `Send`. The `return_type_notation` (`Storage::get(..): Send`) is the explicit form; for now, the `trait-variant` crate gives an ergonomic shim.
- For library traits where downstream will impl them, `#[async_trait]` is still more compatible. For internal traits, native AFIT is better.

## Lifetime capture rules in 2024

`impl Trait` in trait methods captures all input lifetimes by default (RPITIT/AFIT default behavior). If you need to *exclude* a lifetime from capture, use `+ use<>` (added in 1.82). This is an advanced corner; most code doesn't touch it.

## C-string literals

```rust
let s: &CStr = c"hello, world\0";   // Rust 1.77+
```

Use this for FFI instead of constructing `CString` at runtime. It's a `&'static CStr` with no allocation.

## Modern stdlib: prefer these

| Old | New | Available since |
|---|---|---|
| `lazy_static!` macro | `std::sync::OnceLock` / `LazyLock` | 1.70 / 1.80 |
| `lazy_static::lazy_static!` for `T: !Send` | `std::cell::OnceCell` | stable |
| Hand-rolled "`if let Some(x) = y { x } else { return }`" | `let-else` | 1.65 |
| `panic!("not yet")` for stubs | `todo!()` / `unimplemented!()` | stable |
| `.try_into().unwrap()` between integer types | `i64::from(small_int)` (lossless) | stable |
| Manual `Default::default()` | `T::default()` or `..Default::default()` | stable |
| `::std::ptr::null_mut::<T>()` | `core::ptr::null_mut()` and friends with type inference | stable |
| `MaybeUninit::uninit().assume_init()` for arrays | `[const { MaybeUninit::uninit() }; N]` | 1.79 |

## Modern tooling — opt in

These weren't around when older guides were written. Add them to your routine:

| Tool | What it does | When to use |
|---|---|---|
| `bacon` | Background `cargo check`/`clippy`/`test` runner with a TUI | Inner-loop dev — much faster feedback than typing the command yourself |
| `cargo-nextest` | Parallel test runner, isolated processes | Replace `cargo test` for CI and big test suites |
| `cargo-llvm-cov` | LLVM source-based coverage | Coverage report for any test target |
| `cargo-mutants` | Mutation testing — flips operators / replaces returns and checks if your tests catch it | Find gaps in test suites, after coverage already looks fine |
| `cargo-machete` | Detect unused dependencies | Periodic dependency hygiene |
| `cargo-deny` | License/source/advisory policy | Always — replace `cargo audit` alone with this |
| `cargo-edit` | `cargo add`, `cargo rm`, `cargo upgrade` | Now built-in (`cargo add` since 1.62) — but `cargo upgrade` still needs cargo-edit |
| `cargo-watch` | Re-run on file change | Use `bacon` instead — better UX |
| `divan` | Microbenchmark library, faster setup than criterion | New benches; criterion still fine for existing setups |
| `insta` | Snapshot testing | Anywhere a "the output should look like this big blob" test makes sense |
| `cargo-msrv` | Find the minimum Rust version that compiles a crate | Setting MSRV honestly |
| `cargo-public-api` / `cargo-semver-checks` | Detect breaking API changes | Pre-release, libraries |

A typical inner-loop session: `bacon` running in one terminal, editor in another, `cargo nextest run` for the test sweep before commit.

## Clippy: pedantic isn't always right

`clippy::pedantic` is a strong default but flags some things that aren't bugs (e.g., `cast_possible_truncation` in numerically-controlled contexts, `module_name_repetitions` for things like `errors::Error`). The right discipline:

- **Allow at the call site, with a reason**: `#[allow(clippy::cast_possible_truncation, reason = "block_size is provably <= u32::MAX")]`. The `reason = ...` syntax is stable since 1.81.
- **Or in `Cargo.toml` `[lints.clippy]` for crate-wide**, e.g., `module_name_repetitions = "allow"`. Document why in a comment.
- **Never** blanket `#![allow(clippy::pedantic)]` — that defeats the point.

The `reason` syntax means future code reviewers see *why* the lint was suppressed, not just *that* it was.

## What's still nightly that you might want

- **`gen fn` / generators** — for stream-like producers without async machinery. Don't depend on it in stable code yet, but worth knowing it's coming.
- **Const generics with non-integer types** — partially stable; complex bounds still nightly.
- **Specialization** — long-running nightly feature; do not use in published crates.
- **Allocator API** — partially stable; full `Allocator` trait still being polished.

If you're writing a library, **don't use nightly features** unless your audience already runs nightly (e.g., compiler internals). The cost of "your library doesn't build on stable" is much higher than the convenience.
