# Testing and Verification Rules

A piece of code isn't done because it compiles. It's done when the verification ladder is green and the tests cover the failure modes you can articulate.

## The verification ladder (run in this order, fast feedback first)

```bash
cargo fmt --check
cargo check --all-targets --all-features
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features
cargo doc --no-deps
cargo audit
cargo deny check
# unsafe-containing crates:
cargo +nightly miri test
# perf claims:
cargo bench
```

**Don't ship without all green.** If you can't run them yourself, write the commands the user should run, and explain what each catches:

- `fmt --check` — style consistency.
- `check` — compiles, types check, borrows valid.
- `clippy -D warnings` — idiom and correctness lints.
- `test` — unit, integration, and doctests.
- `doc` — every doc link resolves, every doctest compiles.
- `audit` — no known CVEs in dependency tree.
- `deny check` — supply chain, license, source policy.
- `miri test` — undefined behavior in unsafe code.
- `bench` — performance regression detection.

## Test layout

```
src/
├── lib.rs             # `#[cfg(test)] mod tests { ... }` for unit tests
└── ...
tests/
├── integration.rs     # Black-box integration tests, only public API
└── common/
    └── mod.rs         # Shared test fixtures
benches/
└── my_bench.rs        # Criterion benches
examples/
└── basic.rs           # Compilable examples, also serve as smoke tests
```

- **Unit tests** (`#[cfg(test)] mod tests`) sit next to the code they test, can use private items, and run on `cargo test`.
- **Integration tests** in `tests/` run as separate binaries against the public API only. They catch missing `pub use`s and surface-area mistakes.
- **Doctests** in `///` examples run on `cargo test`. They're the most visible documentation; keep them small, runnable, and meaningful.
- **Benches** in `benches/` use `criterion`. Don't use unstable `#[bench]`.
- **Examples** in `examples/` compile under `cargo build --examples` and serve as smoke tests for the public API.

## What to test

Order of priority:

1. **Happy path of every public function.** One test per `pub fn`, covering the intended use case.
2. **Each error variant of every public `Result`-returning function.** If `LoadError` has three variants, three tests.
3. **Boundary conditions.** Empty inputs, single-element inputs, max-size inputs, off-by-one boundaries.
4. **Invariants of state transitions.** If `connect()` produces a `Connected` state, prove that operations on `Connected` actually work and operations on `Disconnected` don't compile (compile_fail doctests).
5. **Property tests for non-trivial invariants.** Parsers, encoders, serializers, math, sorts — anything where `f(g(x)) == x` or similar should hold. Use `proptest` or `quickcheck`.
6. **Concurrency behavior under load.** Use `loom` for testing concurrent algorithms; it explores all possible interleavings.

## Property tests with `proptest`

```rust
use proptest::prelude::*;

proptest! {
    #[test]
    fn parse_then_format_roundtrips(s in "[a-zA-Z0-9_]+") {
        let parsed = MyType::parse(&s).unwrap();
        let formatted = parsed.to_string();
        prop_assert_eq!(formatted, s);
    }

    #[test]
    fn sort_produces_sorted_output(mut v in prop::collection::vec(any::<i32>(), 0..100)) {
        v.sort();
        for w in v.windows(2) {
            prop_assert!(w[0] <= w[1]);
        }
    }
}
```

Property tests find bugs you wouldn't think to write tests for. For any function with a clean mathematical contract — sort, parse, encode, decode, hash, compress — write at least one property test.

## Doctest hygiene

Every `pub fn` should have at least one runnable example:

```rust
/// Doubles its argument.
///
/// # Examples
///
/// ```
/// # use my_crate::double;
/// assert_eq!(double(3), 6);
/// ```
pub fn double(x: i32) -> i32 { x * 2 }
```

Use `#`-prefixed lines for boilerplate the user doesn't need to see. For functions returning `Result`, end the doctest with `# Ok::<(), MyError>(())` so `?` works.

For unsafe functions, include a `# Safety` section in the doc but `compile_fail` the unsound usage:

```rust
/// ```compile_fail
/// // Safe code can't call this without `unsafe`:
/// my_crate::dangerous();
/// ```
```

## CI configuration

Minimum CI for any non-trivial Rust project:

- Matrix over MSRV, stable, beta. (Optionally nightly with `continue-on-error`.)
- `cargo fmt --check` on stable.
- `cargo clippy -- -D warnings` on stable.
- `cargo test` on every matrix entry.
- `cargo doc --no-deps` to catch broken doc links.
- `cargo audit` (via `EmbarkStudios/cargo-deny-action` or similar).
- For unsafe crates: `cargo +nightly miri test` on a separate job.

A starter `.github/workflows/ci.yml` is in `assets/templates/`.

## "Compile-fail" tests for type-level invariants

When you've designed types so that misuse won't compile (typestate, sealed traits, lifetime gymnastics), prove it with `compile_fail` doctests:

```rust
/// ```compile_fail
/// # use my_crate::Connection;
/// let conn = Connection::new();
/// // This should not compile because `read` requires `Connected` state:
/// conn.read();
/// ```
```

These are first-class tests. They fail when the code starts compiling — catching regressions in your type-level guarantees.

## Fuzzing for parsers, decoders, anything taking untrusted input

Use `cargo fuzz` (libFuzzer-based) or `afl.rs` for any code that parses untrusted bytes. A 5-minute fuzz run can find bugs years of test-writing miss.

```bash
cargo install cargo-fuzz
cargo fuzz init
# write fuzz_targets/parse.rs that calls your parser with the fuzz input
cargo fuzz run parse -- -max_total_time=300
```

For long-term hardening, integrate with OSS-Fuzz.

## Loom for concurrent algorithms

If you've written a custom synchronization primitive, lock-free data structure, or any nontrivial atomic dance, test it under `loom`:

```rust
#[cfg(loom)]
mod loom_tests {
    use loom::sync::atomic::*;

    #[test]
    fn concurrent_increment() {
        loom::model(|| {
            // ... test scenario ...
        });
    }
}
```

Loom systematically explores all possible thread interleavings under the C11 memory model. It's the difference between "passes on my laptop" and "actually correct."

## "Done" checklist before declaring complete

```
[ ] cargo fmt clean
[ ] cargo check clean
[ ] cargo clippy -D warnings clean
[ ] cargo test --all-features all green
[ ] cargo doc --no-deps no broken links
[ ] cargo audit no advisories
[ ] every public function has a doctest
[ ] every Result-returning public function has tests for each error variant
[ ] no #[ignore] tests left lying around
[ ] tests pass under release profile (catches debug-only assumptions)
```
