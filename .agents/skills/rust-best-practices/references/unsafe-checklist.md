# Unsafe Checklist

If you write or review `unsafe` code, walk through this list. Skipping items is how UB enters production.

## Pre-flight

Before you write the `unsafe` keyword, answer:

1. **Is there a safe alternative?** `bytemuck::cast` for layout transmute; `slice::from_raw_parts` only when you genuinely have a pointer + length from outside Rust; `OnceLock` for lazy init; `std::sync::*` and `tokio::sync::*` for shared state.
2. **What is the minimal scope?** The `unsafe` block should wrap exactly the operations that require it. Not the whole function. Not "everything in this loop."
3. **What is the invariant I am upholding?** Write it down before coding. If you can't write it, you don't understand it.
4. **Who upholds the invariant on the caller side?** If this is `unsafe fn`, the caller. Document it in `# Safety`.
5. **What does miri have to say?** Plan to run `cargo +nightly miri test` against this code.

## The `// SAFETY:` comment template

```rust
// SAFETY:
// - PRECONDITION: ptr is non-null (verified at line N by NonNull::new check)
// - PRECONDITION: ptr is properly aligned (returned by Box::into_raw, which guarantees alignment of T)
// - PRECONDITION: ptr points to an initialized T (Box::into_raw was called on a fully constructed T)
// - PRECONDITION: ptr is exclusive (no other reference exists; we received it from a single source)
// - PRECONDITION: lifetime of resulting reference is bounded by `&self`, which is the lifetime of the original Box
unsafe { &*ptr }
```

The format isn't dogma; the *content* is. Each precondition is a claim, and the parenthetical is the proof.

## The four powers — what each requires

### Dereferencing a raw pointer (`*ptr`, `&*ptr`, `&mut *ptr`)

The pointer must be:
- **Non-null.**
- **Properly aligned for `T`.**
- **Pointing to a valid initialized value of `T`.**
- **Valid for the duration of the resulting reference's lifetime** — the underlying memory is not freed, reallocated, or aliased mutably.

For `&mut *ptr`, additionally:
- **No other reference (mutable or shared) exists** for the duration.

### Calling an `unsafe fn`

The caller must establish whatever the function's `# Safety` doc requires. If the doc doesn't exist, that's a bug in the callee.

### Accessing or modifying `static mut`

Every read and every write must be coordinated with all other accesses across all threads. Almost always wrong; prefer `OnceLock` for init, `AtomicXxx` for primitives, `Mutex<T>` for general state.

### Implementing `unsafe trait`

The implementation must satisfy whatever invariant the trait declares. For `Send` and `Sync`, the trait docs say what's required (no aliased mutable state without sync; no `Rc`; etc.). For `GlobalAlloc`, the requirements are more elaborate.

## Aliasing rules — what the borrow checker would have caught

Even in `unsafe`, you must respect aliasing:

- **A `&T`** says no `&mut` exists to the same location for its lifetime. Including pointers that "secretly" alias.
- **A `&mut T`** says no other reference (mutable or shared) exists for its lifetime.
- **Raw pointers** are exempt from these rules at the type level — but the moment you turn one into a reference, the rules kick in. Stacked Borrows / Tree Borrows make this precise.

Miri checks this. If miri says "this borrow is invalidated," the code is unsound regardless of what testing on real hardware shows.

## Common unsafe footguns

### Pointer aliasing through a raw pointer

```rust
let mut x = 0;
let p1: *mut i32 = &mut x;
let p2: *mut i32 = &mut x;  // ⚠️ invalidates p1's reborrow
unsafe { *p1 = 1; }  // UB
```

Once you create `p2`, `p1` is no longer valid for the original mutable borrow. Track the most recent reference.

### Wrong layout for `transmute` or pointer cast

```rust
struct Foo { a: u32, b: u32 }
struct Bar { a: u32, b: u32 }
unsafe { std::mem::transmute::<Foo, Bar>(foo) }  // ⚠️ Foo and Bar may not have the same layout
```

Without `#[repr(C)]`, struct layout is unspecified. `transmute` between two unspecified layouts is undefined.

Use `bytemuck::Pod` + `bytemuck::cast` — `Pod` requires `#[repr(C)]` (or `#[repr(transparent)]`) and the compiler verifies layout-compatibility.

### Unwinding across FFI

```rust
extern "C" fn callback() {
    panic!("bad input");  // ⚠️ unwinds across the FFI boundary — UB on most platforms
}
```

If your function is called from C and might panic, wrap the body in `std::panic::catch_unwind` and return an error code. Or declare `extern "C-unwind"` (1.71+) if the FFI peer can handle it.

### Reading uninitialized memory

```rust
let mut buf: [u8; 1024] = unsafe { std::mem::uninitialized() };  // ⚠️ deprecated, also UB to read
```

Use `MaybeUninit`:

```rust
let mut buf = std::mem::MaybeUninit::<[u8; 1024]>::uninit();
// ... fill every byte via raw pointer writes ...
// SAFETY: every byte was initialized above.
let buf: [u8; 1024] = unsafe { buf.assume_init() };
```

Even reading a single uninitialized byte is undefined behavior.

### `std::mem::zeroed::<T>()` for non-zero-valid types

```rust
let r: &i32 = unsafe { std::mem::zeroed() };  // ⚠️ null reference is UB
let opt: Option<&i32> = unsafe { std::mem::zeroed() };  // ⚠️ depends on niche optimization
```

`zeroed` is sound only for types where all-zero is a valid value (`Pod` types, integers, `MaybeUninit`). References are never zero-valid.

### Self-referential structs

Don't roll your own. Use `pin_project_lite` and `Pin<Box<T>>`. Pin projection by hand is one of the unsoundness landmines that has bitten major libraries.

## The miri workflow

```bash
rustup +nightly component add miri
cargo +nightly miri test
```

Miri runs your tests under an interpreter that catches:
- Use-after-free.
- Double-free.
- Out-of-bounds memory access.
- Reading uninitialized memory.
- Stacked Borrows / Tree Borrows violations.
- Many data races (with `-Zmiri-strict-provenance` and similar).

Miri is slow — maybe 100x slower than native execution. Use it on focused tests; don't try to run a giant integration suite. Write small, focused tests of the `unsafe` code paths.

## CI integration

A crate with `unsafe` should have:

```yaml
- name: Run miri
  run: |
    rustup toolchain install nightly --component miri
    cargo +nightly miri test
```

And `scripts/safety_audit.sh` (in this skill) to confirm every `unsafe` block has a `// SAFETY:` comment.

## When to abandon `unsafe`

If you find yourself:
- Writing more SAFETY comments than code.
- Unable to articulate the invariant in a paragraph.
- Fighting miri after every change.
- Adding `unsafe impl Send` to your custom type.

…stop and look for a safe abstraction. There usually is one. The Rust ecosystem has `parking_lot`, `crossbeam`, `tokio::sync`, `arc-swap`, `bytemuck`, `pin-project`, `dashmap`, and many more crates that absorb the unsafe so your code doesn't have to.

The fewer `unsafe` blocks in your crate, the less surface area for soundness bugs. Push them down into well-tested, well-audited primitives.
