# Intent Translation: Vibe Language → Rust Decisions

Non-technical users describe what they want in experiential terms. Your job is to compile that into concrete Rust decisions silently. Use this file as the dictionary.

## The translation discipline

Before you write any code:

1. **Identify the artifact**: one-shot script, function, library, binary, service, embedded, learning.
2. **Identify the domain**: web, CLI, data, systems, FFI, parsing, math, graphics.
3. **Identify the constraints**: latency, throughput, memory, security, MSRV, reproducibility, target platform.
4. **Identify the audience**: just the user, internal team, public crate.
5. **Identify the failure model**: what can go wrong, what must never panic, what can be retried.

Then map vibe phrases to decisions. Many of these you'll combine.

## Vibe phrases → decisions

### "make it fast" / "performant" / "high-performance"

- Profile first, optimize second. If no profile data exists, get one.
- `Vec::with_capacity` and `String::with_capacity` everywhere a size is known.
- `&str` over `String` in parameters. `&[T]` over `&Vec<T>`.
- Iterator chains, no intermediate `collect()` unless required.
- `[profile.release]` with `lto = "thin"`, `codegen-units = 1`.
- Consider `FxHashMap` for trusted-input hash maps.
- Consider `criterion` benches as part of the deliverable.
- Don't reach for `unsafe` or SIMD without profiler evidence.

### "production-ready" / "enterprise" / "robust"

- `thiserror` for library errors, `anyhow` at the binary edge.
- `tracing` instrumentation on all entrypoints.
- `[lints.rust]` and `[lints.clippy]` tables in `Cargo.toml` with `unwrap_used`, `expect_used`, `panic` denied.
- CI: fmt, clippy, test, audit, deny, doc.
- MSRV declared in `Cargo.toml`, pinned in CI matrix.
- `#[non_exhaustive]` on every public enum and most structs.
- Doc comments with `# Errors` / `# Panics` on every public fallible function.
- README with elevator pitch + runnable example.
- Integration tests in `tests/`, not just unit tests.

### "simple" / "small" / "quick" / "just need a..."

- Flat module layout (`lib.rs` only, or `main.rs` only).
- `anyhow::Result` for error handling at the binary level.
- Avoid generics until they earn their place — concrete types first.
- Skip the builder pattern for ≤ 3 parameters.
- One file is fine if the project fits.
- Doc comments yes, but minimal — one-line summary suffices.
- No CI yaml unless asked.

### "secure" / "hardened" / "no surprises"

- `#![forbid(unsafe_code)]` if no FFI is required.
- `cargo audit` and `cargo deny check` mandatory.
- Constant-time comparisons for tokens (`subtle::ConstantTimeEq`).
- `secrecy::SecretString` for any sensitive value; never `Debug`-print.
- `zeroize::Zeroizing` for buffers holding secrets.
- Validate every input at the boundary; never `unwrap` external data.
- Use parameterized queries (sqlx `query!` macro), never string concatenation.
- For network code: TLS by default, certificate pinning if relevant.
- For unsafe-containing code: `cargo +nightly miri test` in CI.

### "small binary" / "tiny" / "for embedded" / "for WASM"

- `[profile.release]`: `opt-level = "z"` (or `"s"`), `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`.
- Minimize dependencies; each one balloons the binary.
- Consider `#![no_std]` if the platform requires it.
- `core::` and `alloc::` instead of `std::`.
- For WASM: use `wasm-bindgen` for browser interop, `wee_alloc` for smaller allocator.

### "concurrent" / "parallel" / "do many at once"

Disambiguate first:
- **I/O concurrency** (lots of network/file requests) → `tokio` with `JoinSet` or `try_join_all`.
- **CPU parallelism** (process N items in parallel) → `rayon` with `par_iter`.
- **Pipeline** (stages handing off work) → channels (`tokio::sync::mpsc` async or `crossbeam::channel` sync).
- **Background worker** (one task running while main does other things) → `tokio::spawn` with explicit `JoinHandle`.

If the user is vague, sketch both options and let them pick the experience they want.

### "real-time" / "low-latency"

- Profile under realistic load with `criterion` and a flamegraph.
- Pre-allocate, reuse buffers, no allocation in the hot path.
- Lock-free where reasonable (`crossbeam::queue::ArrayQueue`, atomics).
- `parking_lot::Mutex` over `std::sync::Mutex` for short critical sections.
- For sub-millisecond targets: pin threads, real-time scheduling, custom allocators.
- Avoid async if a single thread per connection is acceptable — async has more variance.

### "scalable" / "handles millions"

- Bounded channels, backpressure everywhere.
- Connection pooling (`sqlx::Pool`, reused `reqwest::Client`).
- Rate limiting at the boundary (`tower::limit`).
- Circuit breakers for downstream calls.
- Graceful shutdown (`tokio::signal::ctrl_c` + drain pattern).
- Observability from day one: `tracing`, metrics with `metrics` crate, distributed tracing via `tracing-opentelemetry`.

### "user-friendly" / "good error messages" / "won't crash"

- `thiserror` enums with `Display` implementations that read like English: "config file not found at /etc/foo.toml" not "NotFound { path: \"/etc/foo.toml\" }".
- `.context()` at every layer in the binary.
- For CLIs: print error chain with `{:#}` so users see the full cause: `eprintln!("Error: {:#}", err)`.
- Validate user input early with descriptive messages.
- Distinguish "user error" (exit code 1, friendly message) from "internal error" (exit code 2, "please file a bug").

### "tested" / "reliable" / "covered"

- Unit tests for every public function (happy path).
- Integration tests in `tests/` for the public API surface.
- Property tests with `proptest` for any function with a clean invariant.
- Doctests in every public function's `# Examples`.
- For unsafe: `cargo +nightly miri test`.
- For parsers: `cargo fuzz`.
- CI matrix: stable, MSRV, beta. All required to pass.

### "make it work with X" / "integrate with Y"

For databases: `sqlx` (async, compile-time-checked queries) for new code; `diesel` for sync.
For HTTP: `reqwest` (high-level), `hyper` (low-level), `axum` (server).
For JSON: `serde` + `serde_json`.
For configuration: `figment` or `config-rs` for layered (env + file + defaults).
For CLI: `clap` with derive macros.
For logging: `tracing` + `tracing-subscriber`.
For dates/times: `time` crate (smaller, simpler) or `chrono` (more features).
For UUIDs: `uuid` with the `v4` and `serde` features.

Each of these is the boring, correct default. Deviate only with reason.

### "I get this error..." / "fix this code"

Drop into focused-fix mode. Read the full error message, identify the root cause (not the surface symptom), apply the smallest correct fix, verify with `cargo check`. See the SKILL.md "Handling pasted compile errors" section.

### "refactor" / "clean this up" / "make it idiomatic"

- Run through `references/idioms.md` and apply systematically.
- Replace nested `match` chains with `?` and combinators.
- Replace primitive obsession with newtypes.
- Replace string errors with `thiserror` enums.
- Replace `if x.is_some() { ... x.unwrap() ... }` with `if let Some(...)`.
- Add `# Errors`/`# Panics` doc sections.
- Run `cargo clippy --fix` for mechanical fixes.
- Don't change behaviour silently; if you change a default, surface it.

### "explain why this works" / "I want to understand"

The user is curious, not stuck. Use analogies, name the principle, point them at the relevant chapter of the Rust Book or the rules/references file. Don't lecture — answer the question they asked.

## Things to *not* ask

The user should never see these questions. Pick a default, document the choice in a comment if non-obvious.

| Don't ask | Default |
|---|---|
| Tokio vs async-std? | Tokio. |
| serde_json vs other JSON crates? | serde_json. |
| `String` vs `&str` in this signature? | `&str` if reading; `String` if storing. |
| `i32` vs `i64` for an ID? | `u64` and wrap in a newtype. |
| Should I use `?` here? | Yes. |
| Tests in same file or `tests/` dir? | Unit tests inline; integration tests in `tests/`. |
| Workspace or single crate? | Single crate unless multiple binaries or shared internal libraries justify it. |
| 2018 edition or 2021 edition? | 2021. |
| MIT or Apache-2.0? | Both — `MIT OR Apache-2.0` is the Rust convention. |

## Things to ask (rarely)

When the answer materially shapes the design and you cannot infer:

- "This data lives across program runs — should we persist it (sqlite/file) or rebuild on startup?"
- "Many readers can see the same item at once, or only one consumer per item?"
- "Should an invalid value be impossible to represent (parse-on-construction) or merely caught by validation?"

Frame these as user-experience questions, never as implementation choices. One question, one form, then back to building.
