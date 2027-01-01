# Unsafe Code Rules

`unsafe` is a contract you sign with the compiler. The compiler trusts you; you have to be trustworthy.

## The default: no `unsafe` at all

Most Rust code should set `#![forbid(unsafe_code)]` at the crate root. If a reviewer can grep for `unsafe` and see nothing, the soundness analysis becomes trivial. Make this the default for application code, web services, CLIs, and most libraries.

You only need `unsafe` for:

1. **FFI** — calling C/C++ or being called from it.
2. **Implementing fundamental data structures** the standard library doesn't have (concurrent queues, custom allocators, intrusive lists).
3. **Hardware access** — embedded, kernel, hypervisor.
4. **Performance after profiling** — and only when the profiler proves the safe version is the bottleneck.

If your reason isn't on this list, you don't need `unsafe`. Find the safe abstraction.

## The four powers of `unsafe`

Inside an `unsafe` block, you can:

1. Dereference a raw pointer (`*const T`, `*mut T`).
2. Call an `unsafe fn`.
3. Access or modify a mutable static.
4. Implement an `unsafe trait` (`Send`, `Sync`, `GlobalAlloc`, etc.).

That's it. `unsafe` does not turn off the borrow checker, lifetime checking, or type checking. It only enables those four operations.

## Every `unsafe` block must have a `// SAFETY:` comment

The comment goes immediately before the block. It must:

- Name **every precondition** the unsafe operation requires.
- Explain why **each precondition holds** at this call site.
- Reference any **invariants the surrounding code maintains** that make the proof valid.

Bad:
```rust
unsafe { *ptr = 42; }  // it's safe trust me
```

Good:
```rust
// SAFETY: `ptr` was returned by `Box::into_raw` four lines above and has not
// been deallocated, dereferenced, or aliased since. It is therefore valid for
// reads and writes, properly aligned, and points to an initialized `i32`.
unsafe { *ptr = 42; }
```

If you can't write the comment, you can't write the `unsafe` block.

## `unsafe fn` declares a contract on the caller

When you write `unsafe fn foo(...)`, the function body is no more privileged than any other code — what changes is that **callers must establish preconditions before calling**. Document those preconditions with a `# Safety` doc section:

```rust
/// Reads the byte at `offset` in the buffer.
///
/// # Safety
///
/// The caller must ensure that `offset < self.len()` and that no
/// other reference into the buffer is being held mutably for the
/// duration of the returned reference.
pub unsafe fn get_unchecked(&self, offset: usize) -> u8 { ... }
```

Inside `unsafe fn`, prefer explicit `unsafe { ... }` blocks for each operation (the `unsafe_op_in_unsafe_fn` lint, on by default in 2024 edition). It forces you to think about each operation rather than treating the whole body as a free-for-all.

## `unsafe trait` and `unsafe impl`

Implementing `Send`, `Sync`, or any `unsafe trait` is a promise that your type upholds the trait's contract. The compiler can't verify it; you can.

- `unsafe impl Send for Foo {}` — promise: `Foo` can be moved between threads safely.
- `unsafe impl Sync for Foo {}` — promise: `&Foo` can be shared between threads safely.

Common reason to need this: you have a struct holding a raw pointer (`*mut T`), and you've upheld the synchronization yourself. The pointer fields make `Send`/`Sync` not auto-implement; you have to opt in explicitly with a SAFETY comment.

## Soundness vs. safety

A function is **sound** if no caller using only safe code can trigger undefined behavior. A function is **safe** if it has no `unsafe` keyword. Soundness is what you actually care about. A safe function with an unsound implementation (e.g., uses `unsafe` internally and relies on a precondition it doesn't enforce) is a bug.

Test: can a downstream user, writing only safe code, cause UB by calling your function with any input? If yes, your `unsafe` is unsound. Fix it before shipping.

## The miri verification step

Any crate containing `unsafe` should run under miri:

```bash
cargo +nightly miri test
```

Miri is an interpreter that catches:

- Undefined behavior (use-after-free, out-of-bounds, uninitialized memory reads).
- Invalid pointer arithmetic.
- Stacked Borrows / Tree Borrows violations (aliasing rules).
- Data races (with the `-Zmiri-check-racy-shared-vars` and similar flags).

If miri complains, the code has a bug — not "miri is too strict." Fix it. CI for any unsafe-containing crate should run miri on every push.

## Common unsafe patterns and their pitfalls

### Raw pointer dereferencing
- The pointer must be **non-null, properly aligned, and point to initialized memory of the correct type**.
- The pointed-to memory must be valid for **the duration of the resulting reference's lifetime**.
- For `&mut`, no other reference (mutable or shared) may exist for that duration.

### `transmute`
- Almost never the right answer. Use `bytemuck::cast` (or `cast_slice`) for layout-compatible types — it requires `Pod`/`Zeroable` impls that the compiler verifies.
- For numeric reinterpretation, use `f32::to_bits` / `f32::from_bits`, etc.
- For pointer-to-pointer with a known cast, use `.cast()`.

### FFI

- Mark the function `extern "C"` and use `#[repr(C)]` on any structs crossing the boundary.
- All pointer parameters need explicit null and validity preconditions documented.
- Strings: incoming `*const c_char` → `CStr::from_ptr` (unsafe, requires NUL-terminated valid pointer); outgoing `String` → leak as `CString` and document who frees.
- Don't unwind across the FFI boundary. Wrap with `std::panic::catch_unwind` if your code might panic.

### `mem::uninitialized` and `mem::zeroed`

Both are deprecated for general use. Prefer `MaybeUninit<T>` and write each field before reading. The pattern:

```rust
let mut buf = MaybeUninit::<[u8; 1024]>::uninit();
// ... fill buf ...
// SAFETY: every byte of buf was written above.
let buf: [u8; 1024] = unsafe { buf.assume_init() };
```

### Self-referential structs

Use `Pin<Box<T>>` and the `pin_project` crate. Don't roll your own. Self-referential structs are one of the easiest places to write unsound `unsafe`.

## The `unsafe_audit` script

Run `scripts/safety_audit.sh` against any crate containing `unsafe`. It greps for `unsafe` blocks and confirms each has a preceding `// SAFETY:` comment. CI should fail if any are missing.
