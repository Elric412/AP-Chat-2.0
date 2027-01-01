# Async Patterns

Async Rust is full of subtle traps. This file collects the patterns that work and the ones that look right but aren't.

## Cancellation safety

When a future is dropped before completion, any partially-done work is lost. **Cancellation safety** means dropping the future at any `.await` point leaves the system in a consistent state.

`tokio::select!` cancels the losing branches. So does any `timeout(...)` wrapper. So does the parent task being aborted. Cancellation is normal — design for it.

| Operation | Cancellation safe? | Notes |
|---|---|---|
| `tokio::sync::Mutex::lock` | Yes | Fairness preserved on cancel. |
| `tokio::sync::mpsc::recv` | Yes | The message is not removed unless you take it. |
| `tokio::sync::mpsc::send` | **No** in practice — the message can be lost. | Hold onto the message; resend if needed. |
| `tokio::io::AsyncReadExt::read` / `read_exact` | **No** — partially read bytes are dropped. | Don't put in `select!`. Buffer first. |
| `tokio::io::AsyncWriteExt::write_all` | **No** — partially written. | Same. |
| `tokio::time::sleep` | Yes | The timer is cancelled cleanly. |
| `tokio::time::timeout(_, fut)` | Inherits from `fut`. | If `fut` isn't cancellation-safe, neither is the timeout. |

When in doubt, read the docs of the future you're racing. If you can't tell, assume it isn't cancellation-safe and don't put it in `select!`.

## The `select!` patterns

### Race two futures, take the first

```rust
tokio::select! {
    res = task_a() => handle_a(res),
    res = task_b() => handle_b(res),
}
```

Both branches must be cancellation-safe. The losing future is dropped.

### `biased` for priority

```rust
tokio::select! {
    biased;
    _ = shutdown.recv() => return,
    msg = inbox.recv() => process(msg),
}
```

`biased;` checks branches in order rather than randomly. Useful for shutdown signals — you don't want a busy inbox to starve the shutdown branch.

### `else` for "all branches disabled"

When `if` guards on branches all fail, `select!` panics unless you provide `else`:

```rust
tokio::select! {
    msg = rx.recv(), if !done => process(msg),
    _ = shutdown.recv() => break,
    else => break,
}
```

## Backpressure with bounded channels

```rust
let (tx, mut rx) = tokio::sync::mpsc::channel::<Job>(64);

// Producer — back-pressured. send() awaits when channel is full.
for job in jobs {
    if tx.send(job).await.is_err() {
        // receiver dropped — nothing to do
        break;
    }
}

// Consumer
while let Some(job) = rx.recv().await {
    process(job).await;
}
```

Capacity 64 is a starting heuristic. Tune based on (a) the burstiness of producers and (b) how much memory you can afford to hold in flight.

Avoid `unbounded_channel` unless you've thought carefully about the producer rate. An unbounded channel under load is a memory leak with extra steps.

## Structured concurrency with `JoinSet`

```rust
use tokio::task::JoinSet;

let mut set = JoinSet::new();
for url in urls {
    set.spawn(fetch(url));
}

while let Some(res) = set.join_next().await {
    let body = res??;  // first ? for join error, second for fetch error
    handle(body);
}
```

Drop the `JoinSet` and all spawned tasks abort. No leaks on early return.

For all-or-nothing semantics where the first error cancels the rest:

```rust
let bodies = futures::future::try_join_all(urls.into_iter().map(fetch)).await?;
```

For "do these N concurrently and give me everything that succeeded" — `JoinSet` with manual collection.

## `tokio::spawn` vs. `task::spawn_blocking` vs. `block_in_place`

| Function | Use case |
|---|---|
| `tokio::spawn(async move { ... })` | An async task that mostly awaits. The runtime schedules it. |
| `tokio::task::spawn_blocking(|| { ... })` | CPU-bound or sync I/O work. Runs on a dedicated blocking pool. Returns a future you await. |
| `tokio::task::block_in_place(|| { ... })` | Run a blocking section on the current async worker, telling the runtime to spawn a new worker for other tasks. Use sparingly. |
| `tokio::task::yield_now().await` | Voluntarily yield in a long async loop to give other tasks a turn. |

The single most common bug: blocking work on an async worker. Symptoms — latency spikes, throughput collapse under load. Diagnose with `tokio-console`.

## Holding state across `.await`

A `Future`'s state is captured by the compiler into an anonymous struct. Anything held across an `.await` becomes a field of that struct, and the struct must be `Send` for `tokio::spawn`.

Implications:
- `std::sync::MutexGuard` is `!Send`. Holding it across `.await` makes the whole future `!Send`. Drop the guard first.
- `Rc<T>` is `!Send`. Use `Arc<T>` in async code that crosses tasks.
- `RefCell<T>` is `!Send`. Use `Mutex<T>` or `parking_lot::Mutex<T>`.
- Large state held across `.await` makes futures large; consider boxing or restructuring.

## `async fn` in traits

Stable since Rust 1.75 for direct use. Two flavors:

### Native (preferred for new code)

```rust
trait Storage {
    async fn get(&self, key: &str) -> Result<Vec<u8>, Error>;
}
```

This works for `impl` blocks but the trait is **not object-safe** — you can't have `dyn Storage`. For object safety, use the `async-trait` crate:

### `async-trait` (for `dyn Trait` and library traits)

```rust
#[async_trait::async_trait]
trait Storage {
    async fn get(&self, key: &str) -> Result<Vec<u8>, Error>;
}
```

This boxes the future, costing one allocation per call. Worth it for trait objects or for libraries where object safety is part of the API.

## Handling shutdown gracefully

```rust
let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);

tokio::spawn({
    let mut shutdown_rx = shutdown_rx.clone();
    async move {
        loop {
            tokio::select! {
                biased;
                _ = shutdown_rx.changed() => break,
                _ = tokio::time::sleep(Duration::from_secs(1)) => do_periodic_work().await,
            }
        }
    }
});

tokio::signal::ctrl_c().await?;
shutdown_tx.send(true)?;
// Optionally wait for in-flight work to drain
```

Use `tokio::sync::watch` for shutdown signals (broadcast to many tasks); `oneshot` for one-shot signals; `broadcast` if multiple consumers each need every message.

## Streams

`Stream` is async `Iterator`. Common patterns:

```rust
use futures::stream::{StreamExt, TryStreamExt};

// Collect all items
let v: Vec<_> = stream.collect().await;

// Process concurrently with bounded parallelism
let results: Vec<_> = stream
    .map(|item| async move { process(item).await })
    .buffer_unordered(16)  // up to 16 in flight
    .collect()
    .await;

// Try-collect with first-error short-circuit
let oks: Vec<_> = try_stream.try_collect().await?;
```

`buffer_unordered(N)` is the workhorse for "process N items concurrently from this stream." Pick N based on downstream capacity (database connections, rate limits, etc.).

## Pinning, briefly

Most of the time you don't think about pinning — `tokio::spawn`, `select!`, and `.await` all handle it. You touch it directly when:

- Implementing `Future` by hand (rare).
- Calling `Future::poll` directly (rarer).
- Working with self-referential async state (`pin!` macro for stack pinning).

If you're in this territory, read `pin_project_lite` and use it. Don't roll pin projection by hand.

## Tracing async tasks

```rust
use tracing::{info_span, Instrument};

let span = info_span!("handle_request", request_id = %id);
tokio::spawn(handle_request(req).instrument(span));
```

The span follows the future across awaits and across spawn boundaries. Without `.instrument`, log fields from the parent context are lost when the task moves to another worker.

`#[tracing::instrument]` on async functions does the same thing automatically. Use it on every public async entry point.
