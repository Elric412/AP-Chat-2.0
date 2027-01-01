# Performance Cookbook

Recipes, not theory. Apply these only with profiler data backing the choice.

## Step 0 — Get a profile

Before optimizing anything:

```bash
cargo install flamegraph
cargo flamegraph --bin myapp -- <args>
# Opens flamegraph.svg in browser; tall stacks are hot.

# For statistical micro-benchmarks:
cargo bench   # uses criterion if Cargo.toml is set up
# criterion produces target/criterion/<name>/report/index.html
```

For memory:

```bash
cargo install dhat-rs   # (or use the dhat crate as a dev-dependency)
# Run with the dhat profiler enabled per its instructions.
```

Without profile data, you are guessing. Most "obvious" hot spots are not hot; most actual hot spots are unexpected.

## Recipes by symptom

### "Lots of small allocations show up in dhat"

| Pattern | Replace with |
|---|---|
| `format!("{}", x)` inside a loop | `write!(&mut buffer, "{}", x)` reusing `buffer.clear()` |
| `s.to_string()` for read-only use | `s` (as `&str`) |
| `vec.iter().map(|x| x.clone()).collect()` | `vec.iter().cloned().collect()` (same intent, cheaper for `Copy`) or restructure to borrow |
| `Vec::new()` followed by many pushes | `Vec::with_capacity(n)` with the size you'll need |
| `String::new()` followed by many `push_str` | `String::with_capacity(estimated_len)` |
| `HashMap::new()` with known size | `HashMap::with_capacity(n)` |
| `Vec<Box<T>>` of small `T` | `Vec<T>` if `T: Sized` and not too large |
| `Box<dyn Trait>` per item | `&dyn Trait` if borrowing is possible, or static dispatch with generics |

### "Hash map lookups are hot"

```rust
// Cold path — DoS-resistant default hasher.
use std::collections::HashMap;
let map: HashMap<String, V> = HashMap::new();

// Hot path with trusted keys — much faster hash.
use rustc_hash::FxHashMap;
let map: FxHashMap<String, V> = FxHashMap::default();

// Or for strings keyed by interned identifiers, avoid String entirely:
use string_cache::DefaultAtom;
let map: FxHashMap<DefaultAtom, V> = FxHashMap::default();
```

For trusted inputs (config, internal state), `FxHashMap` is ~2x faster on small keys. Don't use it for inputs that could be adversarial — it's vulnerable to hash collision attacks.

### "Iterator chain is hot but I have a `collect()`"

```rust
// Allocates an intermediate Vec.
let total: i32 = items.iter().filter(|x| x.active).map(|x| x.value).collect::<Vec<_>>().iter().sum();

// Fused, no allocation.
let total: i32 = items.iter().filter(|x| x.active).map(|x| x.value).sum();
```

Eliminate intermediate `collect`s unless you need the collection (passing to another API, multiple iterations, sorting).

### "The same buffer is allocated and freed every iteration"

```rust
// Allocates per iteration.
for line in input.lines() {
    let formatted = format!("[{}] {}", timestamp(), line);
    output.push_str(&formatted);
}

// Reuses one buffer.
let mut formatted = String::with_capacity(256);
for line in input.lines() {
    formatted.clear();
    use std::fmt::Write;
    write!(formatted, "[{}] {}", timestamp(), line).unwrap();
    output.push_str(&formatted);
}
```

Hoist the allocation out of the loop. Reuse with `.clear()`.

### "I have a small collection that's usually empty or 1-2 items"

```rust
use smallvec::{SmallVec, smallvec};

let v: SmallVec<[u32; 4]> = smallvec![];  // stack-allocated up to 4 items
```

`SmallVec<[T; N]>` is stack-allocated for the first N items. For the common case of "usually small," it eliminates heap traffic entirely.

For strings: `compact_str::CompactString` (inline up to 24 bytes on 64-bit) or `smallstr::SmallString`.

### "I'm cloning Arc a lot in a hot loop"

`Arc::clone` is just an atomic increment, but atomics still have a cost. Two patterns:

- **Lift the clone outside the loop** — `let arc = Arc::clone(&self.cache);` once, then borrow inside.
- **Use `&Arc<T>` as the parameter type** if the callee just needs to read; you can `Arc::clone(&arc)` inside if it needs to retain.

Don't take `Arc<T>` by value into a function that doesn't keep it. That forces a clone at every call site.

### "Locks are showing up in the profile"

In order of preference:

1. **Move to `Arc<T>` if the data is immutable** — clones are cheap, no lock at all.
2. **`arc-swap::ArcSwap<T>`** for read-mostly data with rare writes — readers are wait-free.
3. **`parking_lot::Mutex` / `RwLock`** — smaller, faster, no poisoning. Drop-in replacement.
4. **Shard the lock** — `Vec<Mutex<T>>` indexed by `key % shards` distributes contention. `dashmap::DashMap` does this for hash maps.
5. **Lock-free** — `crossbeam::queue::ArrayQueue`, `crossbeam::deque::Worker`. High complexity; only when a profile justifies it.

For atomic counters or flags, skip the lock entirely:

```rust
use std::sync::atomic::{AtomicU64, Ordering};
static COUNTER: AtomicU64 = AtomicU64::new(0);
COUNTER.fetch_add(1, Ordering::Relaxed);
```

### "Allocator pressure under load"

Switch to a faster allocator:

```toml
# Cargo.toml
[dependencies]
mimalloc = { version = "0.1", default-features = false }

# main.rs
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;
```

Or `jemallocator`. For workloads with allocation in tight loops, this typically gives 10–30%.

### "Hot path serializes / deserializes JSON"

For `serde_json`:

- Use `from_slice` / `to_writer` over `from_str` / `to_string` to skip a UTF-8 validation or string allocation.
- For schemas with many small structs, derive `Deserialize` rather than `serde_json::Value` walking.
- For very high throughput, consider `simd-json` (drop-in for `serde_json`).
- For zero-copy deserialize where applicable: `#[serde(borrow)]` on `&str` fields.

For maximum throughput, switch format: `bincode` for Rust-only, `prost` (Protocol Buffers) for cross-language, `rkyv` for zero-copy.

### "A function is small and called millions of times"

Try `#[inline]`:

```rust
#[inline]
pub fn double(x: i32) -> i32 { x * 2 }
```

`#[inline]` is a hint that crosses crate boundaries (within a crate, the compiler decides). Use `#[inline]` for small leaf functions in libraries; let the compiler decide for everything else.

`#[inline(always)]` forces it; rarely correct, occasionally critical for things like atomic builtins.

## Compile-profile recipes

### Production binary, minimum size

```toml
[profile.release]
opt-level = "z"     # or "s" for slightly more speed
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

### Production binary, maximum speed

```toml
[profile.release]
opt-level = 3
lto = "fat"
codegen-units = 1
debug = false
```

For specific functions, `#[inline(never)]` to keep them out of inlining (debugging-friendly), or PGO for branch hint training.

### Fast inner-loop development

```toml
[profile.dev]
opt-level = 1   # release the most painful debug-build slowness
```

```toml
[profile.dev.package."*"]
opt-level = 3   # optimize dependencies in dev mode
```

This compiles your crate at -O1 (still has debuginfo) but dependencies at -O3 (one-time cost, big speedup).

### Faster linking on Linux

Install `mold` (much faster than `ld`) and configure:

```toml
# .cargo/config.toml
[target.x86_64-unknown-linux-gnu]
linker = "clang"
rustflags = ["-C", "link-arg=-fuse-ld=mold"]
```

Saves seconds per link, which adds up across `cargo check` cycles.

## Async perf recipes

### "Tokio task scheduling is hot"

- Reduce `tokio::spawn` count — batch related work into one task.
- For very small tasks, consider `FuturesUnordered` (in-task multiplexing) over `tokio::spawn` (cross-thread).
- Use `tokio::task::yield_now()` in long async loops to give the scheduler a chance.

### "Lots of HTTP calls"

- Reuse `reqwest::Client`. The pool is the whole point.
- Bound concurrency: `stream.buffer_unordered(N)` with N tuned to upstream capacity.
- For very high RPS, consider `hyper` directly with a custom connection pool.

### "CPU work is starving I/O"

- Use `tokio::task::spawn_blocking` for CPU work, not `tokio::spawn`.
- For data-parallel CPU work, `rayon`. Don't run rayon inside a tokio worker; use `spawn_blocking` to bridge.
- Tune `worker_threads` and `max_blocking_threads` if profiling shows starvation.

## When micro-optimization actually matters

Most code is I/O-bound. CPU optimizations matter for:

- Parsers and serializers in the hot path.
- Cryptography and compression.
- Graphics and physics (game loops).
- Database engines and search indexes.
- Math kernels.

Outside these, structure (algorithm, data layout, allocation count) is the lever. Micro-optimizing arithmetic in an HTTP handler is rarely the right call.

## The optimization checklist

```
[ ] Profile data exists and clearly identifies the hotspot
[ ] Algorithm is O(reasonable) for the input sizes
[ ] Allocation count is acceptable (dhat / heaptrack confirms)
[ ] Hot data is contiguous and cache-friendly
[ ] Locks aren't visible in the profile, or are short-held
[ ] Iterators are fused without intermediate collects
[ ] Profile-build settings (lto, codegen-units, opt-level) are tuned
[ ] Benchmarks (criterion) confirm the change improved the metric
[ ] No `unsafe` introduced unless miri is part of CI
```
