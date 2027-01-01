# Performance Rules

> Premature optimization is the root of all evil. *Measured* optimization is engineering.

Apply these rules **only** when there's a measured performance need or the user explicitly asked for performance. Otherwise, prefer clarity. Rust is fast by default — most code does not need hand-tuning.

## The optimization order of operations

1. **Profile first.** `cargo flamegraph`, `perf`, `cargo bench` with criterion. Without data, you are guessing.
2. **Algorithm before micro-optimization.** An O(n²) loop with hand-tuned `unsafe` is still O(n²). A `HashMap` instead of a linear scan is the bigger win.
3. **Memory layout and allocation count next.** Most "slow Rust" is actually "Rust doing too many heap allocations." Pre-allocate, reuse buffers, prefer `&str`/`&[T]`.
4. **Concurrency only after the single-threaded version is fast.** A poorly-parallelized version of a slow algorithm is a slower, harder-to-debug slow algorithm.
5. **Compiler/profile tuning** (`opt-level`, `lto`, `codegen-units`, PGO) is real but offers maybe a 10–20% improvement. It's the last knob, not the first.
6. **`unsafe` only with proof from the profiler.** "I bet `unsafe` would be faster" is not a proof.

## The release profile

For binaries, in `Cargo.toml`:

```toml
[profile.release]
opt-level = 3
lto = "thin"        # or true / "fat" for max optimization
codegen-units = 1   # better optimization, slower builds
panic = "abort"     # smaller binaries, no unwinding (apps only — not libraries that need to catch_unwind)
strip = true        # remove symbols
```

For absolute minimum binary size (embedded, WASM):

```toml
[profile.release]
opt-level = "z"     # or "s"
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

Don't apply these to development; debug builds with `lto` are agony.

## Allocation reduction

Heap allocation is the most common performance bug. The cheap wins:

- **Pre-allocate.** `Vec::with_capacity(n)`, `String::with_capacity(n)`, `HashMap::with_capacity(n)`. If you know the size, allocate once.
- **Borrow over own.** Function parameters: `&str` not `String`, `&[T]` not `Vec<T>`. Return `&str` from views into existing data.
- **Reuse buffers across iterations.** Allocate a `String` once outside the loop, `.clear()` and reuse inside.
- **`SmallVec` / `tinyvec` for collections that are usually small.** Stack-allocated up to N items, heap above.
- **`Cow<'_, T>`** when the function sometimes needs to allocate and sometimes doesn't.
- **Iterator chains over intermediate `collect()`.** `iter.filter().map().sum()` allocates nothing; `iter.filter().map().collect::<Vec<_>>().iter().sum()` allocates a whole vector.
- **`String::push_str` over `format!` for concatenation.** `format!` allocates. For loops, build into a single mutable buffer.
- **Avoid `.to_string()` and `.to_owned()` in hot paths.** Each one is a heap allocation.

## Iterator hygiene

Rust's iterators are zero-cost when chained — LLVM auto-vectorizes them. But intermediate collections kill that.

```rust
// Allocates a Vec, then iterates again. Slower.
let result: i32 = data.iter().filter(|&&x| x > 0).collect::<Vec<_>>().iter().sum();

// Fused, no allocation, vectorizable.
let result: i32 = data.iter().filter(|&&x| x > 0).sum();
```

`.collect()` is appropriate when you actually need the collection (passing to another API, multiple iterations, sorting). Otherwise it's a footgun.

For error propagation through iterators:

```rust
// Stops at the first error, propagates it.
let results: Result<Vec<_>, _> = items.iter().map(parse).collect();

// Or with try_fold for accumulation.
let total: Result<i32, _> = items.iter().try_fold(0, |acc, x| Ok(acc + parse(x)?));
```

## Choosing collections

| Need | Type |
|---|---|
| Ordered, indexed | `Vec<T>` |
| Stack-only when small | `SmallVec<[T; N]>` (smallvec crate) |
| Fast hash lookup | `HashMap<K, V>` (std), or `FxHashMap` for non-DoS-resistant speed |
| Ordered keys (range queries, in-order iteration) | `BTreeMap<K, V>` |
| Frequent push/pop both ends | `VecDeque<T>` |
| Set membership | `HashSet<T>` / `BTreeSet<T>` |
| Insertion-ordered map | `IndexMap<K, V>` (indexmap crate) |
| Read-mostly, copy-on-write | `arc-swap::ArcSwap<T>` |

`HashMap` uses a DoS-resistant hasher (SipHash) by default. For trusted inputs and hot paths, `FxHashMap` from `fxhash` or `rustc-hash` is faster.

## Cache friendliness

- **Struct-of-arrays over array-of-structs** when you iterate one field at a time.
- **Hot fields first** in struct definitions (sub-cache-line access).
- **`#[repr(C)]`** for predictable layout (FFI, network protocols, mmap).
- **Avoid pointer-chasing** in tight loops. A `Vec<T>` of values beats `Vec<Box<T>>` for iteration.

## Async performance

- **Don't block the runtime.** See `04-async-and-concurrency.md`. The single biggest async perf bug is a sync call sneaking in.
- **Bounded channels with sensible capacity.** Backpressure beats a runaway producer every time.
- **`tokio::spawn_blocking` for CPU-bound work.** Don't run a 10ms hash on a worker thread.
- **Tokio runtime configuration.** `worker_threads = num_cpus::get()` is the default; tune `max_blocking_threads` if you do lots of `spawn_blocking`.
- **Reuse clients.** Don't construct a `reqwest::Client` per request — its connection pool is the whole point.

## Compilation as a perf concern

Slow compiles harm productivity. Quick wins:

- **`cargo check` instead of `cargo build`** for inner loops.
- **`mold` linker** (Linux) or `lld` is dramatically faster than the default `ld`.
- **Reduce generic explosion.** A function that takes `impl AsRef<str>` monomorphizes once per concrete type at every call site. For non-perf-critical code, take `&str` and let the caller convert.
- **Split big crates.** `cargo build -p subcrate` is much faster than rebuilding the world.
- **`cargo nextest`** for parallel test execution.
- **`sccache`** for compiler caching across projects.

## Profile-guided optimization

PGO can give 10–20% on CPU-bound workloads. Worth it for production binaries:

```bash
# 1. Build with instrumentation
RUSTFLAGS="-Cprofile-generate=/tmp/pgo-data" cargo build --release

# 2. Run a representative workload
./target/release/myapp <real workload>

# 3. Merge profiles
llvm-profdata merge -o /tmp/pgo-data/merged.profdata /tmp/pgo-data

# 4. Build using profile
RUSTFLAGS="-Cprofile-use=/tmp/pgo-data/merged.profdata" cargo build --release
```

## Benchmarking with criterion

```rust
use criterion::{black_box, criterion_group, criterion_main, Criterion};

fn bench_parse(c: &mut Criterion) {
    let input = include_str!("../fixtures/large.json");
    c.bench_function("parse_large_json", |b| {
        b.iter(|| my_crate::parse(black_box(input)).unwrap());
    });
}

criterion_group!(benches, bench_parse);
criterion_main!(benches);
```

`black_box` prevents the compiler from optimizing away the work. `criterion` provides outlier detection, regression analysis, and HTML reports.

For comparing changes: `cargo bench --bench mybench -- --save-baseline before`, change code, `cargo bench --bench mybench -- --baseline before`. Criterion will report the delta with statistical confidence.
