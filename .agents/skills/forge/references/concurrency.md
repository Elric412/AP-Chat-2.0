# Concurrency: protect invariants, own every task, prove the bad interleaving can't happen

Most concurrency bugs are not data races a tool will flag; they are ordering and atomicity violations across several variables or steps, and leaked or orphaned work. Detectors catch a minority of them, so reason explicitly and then force the bad schedule in a test.

## Procedure

1. **Write the invariant** the concurrent code must keep ("balance never negative", "at most N requests in flight", "each job runs once"). Protect the whole invariant with one lock, transaction or atomic operation, not each field separately.
2. **Find every check-then-act** (read, decide, write in separate steps) on shared state: in memory, in the database, on the filesystem, across services. Replace it with one atomic operation (compare-and-swap, conditional update, unique constraint, `INSERT ... ON CONFLICT`, `SELECT ... FOR UPDATE` in a transaction).
3. **Give every task an owner.** Concurrent work runs inside a scope that waits for it and cancels it on failure or cancellation: Python `asyncio.TaskGroup`, Kotlin coroutine scopes, Go `errgroup` with context, Rust `JoinSet`, Java structured concurrency or an executor you shut down. A task nobody awaits loses its errors and can be garbage-collected mid-flight.
4. **Decide cancellation and timeout behaviour explicitly**: what happens to in-flight work when the caller gives up, what is cleaned up (in `finally`/`defer`/RAII), and what timeout bounds each external wait.
5. **Keep the coordination minimal.** Every extra mechanism (a lease, a claim token, a lock, a rescheduled timeout, a status flag other workers read) is another interleaving to get right. Add one only with a test that forces the race it prevents; if you can't write that test, use a simpler mechanism (one atomic conditional write, a unique constraint, a single owner).
6. **Bound concurrency and queues**: semaphores or worker pools sized on purpose (Little's law: concurrency = throughput x latency), bounded queues with a defined overflow behaviour.
7. **Test the bad interleavings**: inject delays or barriers at the racy points, run many seeded iterations, cancel mid-flight and assert nothing leaks, simulate each dependency failing. Use the race detector or sanitizer where the language has one (`go test -race`, TSan) - it is necessary, not sufficient.

## Language traps

| Area | Trap | Check |
|---|---|---|
| Python asyncio | `create_task` without keeping a reference or awaiting | Use a TaskGroup, or hold the task and await it |
| Python asyncio | Catching `CancelledError` (bare `except:`, `except BaseException`) without re-raising | Cleanup in `finally`; let cancellation propagate |
| Any async runtime | Blocking call in async code (`time.sleep`, sync I/O, CPU-heavy loops) | Use the async equivalent or offload to a thread/process pool |
| JS/TS | Floating promise (neither awaited nor `.catch`ed) | `no-floating-promises` lint; await or handle |
| Go | Goroutine blocked forever on a channel nobody reads or closes | Every `select` also waits on `ctx.Done()`; document who closes each channel |
| Threads | Locks taken in different orders | One global lock order; hold locks briefly; never call out to unknown code while holding one |
| Any | Shared mutable default or global used across requests | Pass state explicitly; make shared data immutable |
| Retries | Retrying a non-idempotent operation duplicates its effect | Idempotency key, or don't retry |

## Databases and storage

- Default isolation levels (PostgreSQL Read Committed, MySQL Repeatable Read) allow lost updates for read-modify-write. Use an atomic `UPDATE x = x + ?`, `SELECT ... FOR UPDATE`, a version column, or Serializable isolation with a retry on serialization failure.
- Invariants spanning rows ("no two active bookings overlap", "a seat is sold once") need a database constraint or Serializable; application checks alone allow write skew.
- Durable file writes: write to a temp file, flush and fsync it, rename over the target, fsync the directory. Treat an fsync error as fatal for that write; don't retry it as if nothing happened.
