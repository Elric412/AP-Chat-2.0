# Prime Directives

The seven inviolable principles. If a generated code path violates one of these, stop and fix it before continuing — even if the user didn't ask, and even if everything compiles.

## 1. Make illegal states unrepresentable

If a value can be in two distinguishable states at runtime, make them two distinguishable types at compile time. The borrow checker, exhaustiveness checking, and `#[non_exhaustive]` are all in service of this. A `Connection<Authenticated>` that doesn't expose `connect()` is better than a runtime check; an `enum LoadState { Loading, Loaded(Data), Failed(Error) }` is better than three optional fields.

The cheapest expression of this principle is the **newtype**: `pub struct UserId(u64);`. Use it everywhere a primitive carries domain meaning.

## 2. Errors are values, never exceptions

Functions that can fail return `Result<T, E>`. Period. No hidden panics on inputs you didn't construct, no `unwrap()` on `Option<T>` from `HashMap::get`, no `panic!` for "this shouldn't happen." If it shouldn't happen, encode that in the type. If you genuinely cannot, panic with a message that documents the invariant: `expect("invariant: schema validated upstream")`.

Library code that panics on caller-controlled input is a bug.

## 3. Ownership tells a story; tell a clear one

Every function signature declares a contract about who owns what after the call. A `String` parameter says "I am taking this from you." A `&str` says "I am only looking." A `&mut Vec<T>` says "I am going to mutate, but I'll give it back." A `Cow<'_, str>` says "I'll borrow if I can, allocate if I must."

Pick the most permissive signature you can. `&str` over `&String`. `&[T]` over `&Vec<T>`. `impl AsRef<Path>` over `&Path` for file APIs. Take ownership only when you actually keep the value.

If you reach for `.clone()` to make the compiler quiet, you have failed this directive. Step back and read the borrow error like a design hint, not a bug report.

## 4. `unsafe` is a contract, not a shortcut

Every `unsafe` block exists because *you* are upholding an invariant the compiler cannot. That invariant must be:

- **Documented** — a `// SAFETY:` comment immediately above, naming the preconditions.
- **Local** — the smallest possible scope. Don't wrap a whole function; wrap the operation.
- **Provable** — the SAFETY comment must describe the proof. "It works on my machine" is not a proof.
- **Tested under miri** — `cargo +nightly miri test` for any crate containing `unsafe`.

If you cannot articulate the invariant in one paragraph, you do not understand the code well enough to write `unsafe`.

## 5. Concurrency: no shared mutable state without a discipline

`Send` and `Sync` are the rails. `Arc<Mutex<T>>` is the boring default. `RwLock` for read-heavy. Channels (`mpsc`, `crossbeam::channel`) for hand-offs. Atomics for counters and flags. Beyond that, you are entering territory where most people get it wrong — including experts. If you find yourself writing `unsafe impl Send`, justify it.

In async: never hold a `std::sync::Mutex` guard across an `.await`. Never block. Never spawn-and-forget without a written reason.

## 6. The toolchain is your judge

Self-assessment is biased toward "yes." The real verdict comes from `cargo check`, `cargo clippy -- -D warnings`, `cargo test`, `cargo audit`, and `cargo miri test`. Run them. If you cannot run them, write the commands the user should run and explain what each catches.

A piece of code is not done because it looks done. It's done when the ladder is green.

## 7. Public API is forever (until a major version)

Anything `pub` is a promise. Once a user depends on it, you cannot rename it, remove it, change its signature, or change its semantics without a breaking SemVer bump. Therefore:

- Default visibility to `pub(crate)`. Promote to `pub` only what is genuinely part of the contract.
- Mark every public enum and non-exhaustive struct with `#[non_exhaustive]` so you can grow them.
- Use `#[doc(hidden)]` for items that must be `pub` for macro reasons but aren't part of the contract.
- Sealed traits (a private supertrait) for traits not meant to be implemented downstream.
- Doc comments are part of the API. So is panic behavior. Document both.

---

## When two directives conflict

They rarely do, but: **prefer correctness over performance**, **prefer clarity over cleverness**, **prefer compile-time guarantees over runtime checks**. If you find yourself writing `unsafe` for performance, get a profiler reading first.
