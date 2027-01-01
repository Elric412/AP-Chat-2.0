# Async and Concurrency Rules

Async Rust is powerful and full of footguns. These rules eliminate the common ones.

## Pick the right tool for the workload

| Workload | Tool | Why |
|---|---|---|
| I/O-bound (network, files, databases) | `tokio` | Mature, dominant ecosystem, `tokio::main`. |
| CPU-bound parallel data processing | `rayon` | Work-stealing thread pool, `par_iter()`. |
| Mixed I/O + CPU | `tokio` for I/O, `tokio::task::spawn_blocking` or `rayon` for CPU chunks | Don't run CPU work on tokio worker threads. |
| Simple background threads | `std::thread::scope` | Borrows from parent stack; no `Arc` needed. |
| One task fan-out (concurrent requests) | `futures::future::join_all` or `JoinSet` | Ergonomic, structured. |
| Many tasks with backpressure | `tokio::sync::mpsc` channels with bounded capacity | Backpressure prevents unbounded queues. |

Default async runtime is **Tokio**. Don't mix `async-std` with Tokio in one project.

## Async-only rules (the ones that bite)

### Never hold a `std::sync::Mutex` guard across `.await`

This deadlocks the runtime. A regular `MutexGuard` is `!Send`, so the executor cannot move the task to another worker. Two patterns avoid this:

- **Scope the lock tightly**: acquire, mutate, drop the guard *before* the next `.await`.
  ```rust
  let value = {
      let mut guard = state.lock().unwrap();
      guard.compute()
  }; // guard dropped here
  do_async_thing(value).await;
  ```
- **Use `tokio::sync::Mutex`** when you genuinely must hold across await points. It's slower but yields properly. Prefer the first pattern when possible.

### Never block the runtime

Don't call:
- `std::thread::sleep` → use `tokio::time::sleep`.
- Blocking file I/O (`std::fs::*`) → use `tokio::fs` or wrap in `spawn_blocking`.
- Long CPU loops → use `spawn_blocking` or `rayon`.
- `reqwest::blocking::get` → use the async client.

Symptoms of accidental blocking: latency spikes under load, tasks "stuck" inexplicably, throughput collapse when adding load.

### Never spawn-and-forget

```rust
tokio::spawn(do_thing());  // ⚠️ where does this go?
```

Either:
- Keep the `JoinHandle` and `.await` it eventually.
- Use `tokio::task::JoinSet` for groups of tasks.
- If you genuinely want fire-and-forget, **say so explicitly**: `let _detached = tokio::spawn(...);` with a comment explaining why.

A spawned task that panics silently or holds a resource indefinitely is one of the hardest async bugs to find.

### Bounded channels by default

```rust
let (tx, rx) = tokio::sync::mpsc::channel(64);  // ✅ bounded, backpressure
// not
let (tx, rx) = tokio::sync::mpsc::unbounded_channel();  // ⚠️ memory leak risk
```

Unbounded channels are appropriate only when (a) the producer rate is provably bounded, or (b) you've thought about it and the alternative is worse. Bounded channels create natural backpressure.

### `select!` and cancellation safety

`tokio::select!` cancels the losing branches. If a branch had partially performed work (read half a message, acquired a lock, etc.), that work is discarded. **Cancellation safety** means the operation is safe to drop mid-flight.

- Most `tokio::sync::*` primitives are cancellation-safe.
- Most `tokio::io::AsyncReadExt::read_*` calls are *not* cancellation-safe — a partially-read buffer is lost.
- When in doubt, read the docs of the future you're racing. If it isn't cancellation-safe, don't put it in `select!`.

### `async fn` in traits

- Modern stable Rust supports `async fn` in traits directly (1.75+). Use it.
- For older MSRVs or trait objects (`dyn Trait`), use the `async-trait` crate. It boxes the future; the cost is one allocation per call.
- For library traits where users will implement them, `async-trait` is more compatible. For internal traits, native `async fn` is better.

## Shared state — the hierarchy

In order of preference:

1. **Don't share.** Pass owned data. Use channels for hand-off. This is the most Rust-y answer.
2. **Share by sending.** `mpsc` channels move ownership; the receiver becomes the new owner.
3. **Share immutable data.** `Arc<T>` for thread-shared immutable; `Rc<T>` single-threaded.
4. **Share atomic primitives.** `AtomicUsize`, `AtomicBool` for counters and flags. Pick `Ordering` carefully (default to `SeqCst` if unsure; `Relaxed` only for counters where order doesn't matter; `Acquire`/`Release` for hand-rolled synchronization).
5. **Share with a lock.** `Arc<Mutex<T>>` for write-heavy or simple cases; `Arc<RwLock<T>>` for read-heavy. In async, `tokio::sync::Mutex`/`RwLock` only when you must hold across `.await`.

Things to never do:

- **Never `unsafe impl Send` or `unsafe impl Sync`** without a written argument why your type satisfies the trait. The auto-derive is conservative; if it didn't derive, there's a reason.
- **Never share a `RefCell` between threads.** It's `!Send` for a reason. Use `Mutex` or `RwLock` instead.
- **Never put a `Mutex` inside a `Send + Sync` type without using `Arc`** to share it. A bare `Mutex<T>` requires single ownership.

## `Ordering` quick reference (atomics)

| Use case | Ordering | Notes |
|---|---|---|
| Counter / metric where order doesn't matter | `Relaxed` | Fastest, no synchronization. |
| Releasing a value to other threads | `Release` (store) / `Acquire` (load) | The "publish/subscribe" pattern. |
| Total order required across all threads | `SeqCst` | Slowest, easiest to reason about. |

When in doubt, use `SeqCst`. Optimize down to weaker orderings only if you can write down why.

## Structured concurrency

When spawning multiple tasks, prefer:

```rust
let mut set = tokio::task::JoinSet::new();
for url in urls {
    set.spawn(fetch(url));
}
while let Some(res) = set.join_next().await {
    handle(res?);
}
```

This guarantees all spawned tasks are accounted for. If the parent function returns early, dropping the `JoinSet` aborts the children. Compare to a loose `Vec<JoinHandle>` which leaks tasks on early return unless you remember to abort them.

For request fan-out with all-or-nothing semantics, `tokio::try_join!` or `futures::future::try_join_all` propagates the first error and cancels the rest.

## Async drop is not a thing

`Drop::drop` is synchronous. A type holding a `tokio::net::TcpStream` will close it synchronously on drop, which can panic under tokio if the runtime is busy or absent.

For resources that need async cleanup (database connections that must commit, HTTP clients that must flush, file handles that must fsync), provide an explicit `async fn close(self)` method and document it. The `Drop` impl can do best-effort sync cleanup with a `tracing::warn!` if `close()` wasn't called:

```rust
impl Drop for Transaction {
    fn drop(&mut self) {
        if !self.committed && !self.rolled_back {
            tracing::warn!("transaction dropped without commit/rollback; rolling back");
            // best-effort sync rollback
        }
    }
}
```

This is the kind of unprompted, polish-grade detail that earns trust.
