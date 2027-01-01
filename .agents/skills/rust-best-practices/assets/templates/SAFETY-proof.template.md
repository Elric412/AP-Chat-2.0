# SAFETY Proof Template

When you write `unsafe { ... }`, the comment immediately above it is a **proof obligation**. Use this template to make the proof rigorous.

## The structure

```rust
// SAFETY:
// Operation: <name the unsafe operation in plain English>
//
// Preconditions required:
//   1. <precondition #1>
//   2. <precondition #2>
//   ...
//
// Why each precondition holds at this call site:
//   1. <discharge #1>: <evidence — refer to a line, an invariant, a function contract>
//   2. <discharge #2>: <evidence>
//   ...
//
// Invariants this operation preserves:
//   - <invariant the surrounding code depends on, e.g., len <= cap>
//
// What miri sees: <if applicable, e.g., this is reachable from `test_xxx` under miri>
unsafe { /* the operation */ }
```

Each precondition is a **claim**. Each discharge is the **evidence** that the claim is true here. The comment doesn't have to look exactly like this — but the *content* does.

## Worked examples

### Example 1: Dereferencing a raw pointer obtained from `Box::into_raw`

```rust
fn read_through_ptr() -> i32 {
    let boxed = Box::new(42_i32);
    let ptr: *mut i32 = Box::into_raw(boxed);

    // SAFETY:
    // Operation: read an i32 through a raw pointer.
    //
    // Preconditions required:
    //   1. ptr is non-null.
    //   2. ptr is properly aligned for i32.
    //   3. ptr points to an initialized i32.
    //   4. No other reference (mutable or shared) exists for the duration of the read.
    //   5. The pointed-to memory is not deallocated for the duration of the read.
    //
    // Why each holds:
    //   1. Box::into_raw never returns null (Box invariant).
    //   2. Box::into_raw returns a properly aligned pointer (Box invariant; alignment of i32 is 4).
    //   3. The Box was constructed from `Box::new(42_i32)` two lines above; the value is initialized.
    //   4. No reference into the box exists; we never reborrowed it before into_raw.
    //   5. We have not called Box::from_raw or otherwise dropped the allocation since into_raw.
    //
    // Invariants preserved:
    //   - The pointer is not deallocated — we leak the allocation here. Consumer is responsible
    //     for calling Box::from_raw on it later, or this is intentional one-shot usage.
    let value = unsafe { *ptr };

    // SAFETY: same pointer, same alignment, same initialization. We re-acquire ownership
    // by calling Box::from_raw on the same pointer that came from Box::into_raw, with no
    // intervening from_raw call. The Box destructor will deallocate.
    let _ = unsafe { Box::from_raw(ptr) };

    value
}
```

### Example 2: `slice::from_raw_parts` from FFI buffer

```rust
extern "C" fn process_buffer(data: *const u8, len: usize) -> i32 {
    if data.is_null() { return -1; }

    // SAFETY:
    // Operation: form a &[u8] of length `len` from a raw pointer.
    //
    // Preconditions required (per std::slice::from_raw_parts docs):
    //   1. data must be non-null.
    //   2. data must be valid for reads of len * size_of::<u8>() bytes.
    //   3. data must point to len consecutive properly-initialized u8 values.
    //   4. The memory must not be mutated for the duration of the resulting slice's lifetime.
    //   5. len * size_of::<u8>() must be no larger than isize::MAX.
    //
    // Why each holds:
    //   1. We checked is_null() above and returned early.
    //   2. + 3. + 4. The C caller's contract (documented in the header) is that `data` points
    //      to `len` initialized bytes, and the caller will not mutate the buffer until this
    //      function returns. We trust the caller's contract; if they violate it, soundness
    //      is THEIR responsibility.
    //   5. We are inside a synchronous extern "C" call; len comes from C and we trust it
    //      as a usize. If the caller passes len > isize::MAX, the slice is unsound — we
    //      could add an explicit check, but the FFI contract states len is always a real
    //      buffer length << isize::MAX in practice.
    let slice = unsafe { std::slice::from_raw_parts(data, len) };

    work_on(slice)
}
```

### Example 3: `Send + Sync` for a struct holding a raw pointer

```rust
pub struct ThreadSafePtr<T> {
    ptr: *mut T,
    _marker: std::marker::PhantomData<T>,
}

// SAFETY:
// Operation: assert ThreadSafePtr<T> can be transferred between threads.
//
// Preconditions for Send:
//   - The data behind `ptr` does not have unsynchronized access patterns
//     that would race when accessed from another thread.
//
// Why it holds:
//   - The only way to get a ThreadSafePtr is through `ThreadSafePtr::new`, which takes
//     ownership of a Box<T>. The pointer is unique (no aliasing); transfer of the
//     struct transfers exclusive access to the data.
//   - We rely on T: Send (declared in the bound below). If T were not Send (e.g., Rc),
//     transferring the struct could enable a data race on T's internals.
//
// Invariants:
//   - `ptr` is always valid for the lifetime of the struct.
//   - On Drop, we reconstruct a Box and let it deallocate.
unsafe impl<T: Send> Send for ThreadSafePtr<T> {}

// SAFETY:
// (Sync is the analogous reasoning for &ThreadSafePtr<T> shared between threads.)
// Sharing &Self does not let the other thread mutate the data without explicit
// synchronization, so we rely on T: Sync.
unsafe impl<T: Sync> Sync for ThreadSafePtr<T> {}
```

## Anti-patterns to refuse to write

```rust
unsafe { *ptr = 42 }                                                  // ❌ no comment
unsafe { *ptr = 42 } // safe                                          // ❌ "trust me bro"
unsafe { *ptr = 42 } // SAFETY: should be fine                        // ❌ no proof
unsafe { *ptr = 42 } // SAFETY: this is what the C code does          // ❌ doesn't justify Rust's invariants
```

If you can't write a real proof, you don't understand the operation well enough to write `unsafe`. Either learn it well enough to prove it, or find a safe abstraction.

## When the proof gets long

If the SAFETY comment is longer than the function it's in, that's usually a signal to:

1. Push the unsafe into a smaller, well-named primitive function.
2. Document its preconditions in the function's `# Safety` doc section.
3. Have the caller establish the preconditions before calling.

The pattern: each unsafe primitive is small enough that its proof fits in 5–10 lines; callers' proofs cite the primitive's `# Safety` doc by name.

## Verification

For every crate containing `unsafe`:

```bash
bash scripts/safety_audit.sh src           # confirm every unsafe block has a SAFETY: comment
cargo +nightly miri test                   # exercise the unsafe under the abstract interpreter
```

If miri complains, the proof is wrong. Fix it before shipping.
