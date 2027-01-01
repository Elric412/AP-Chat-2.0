# Ownership and Borrowing Rules

Ownership decisions are 80% of writing good Rust. Most "I can't make the borrow checker happy" pain is actually a signature problem two stack frames up.

## Function signature defaults

| You want to... | Parameter type | Why |
|---|---|---|
| Read a string | `&str` | Accepts `&String`, `&str`, `&'static str`, slices into other strings, all without allocation. |
| Read a byte buffer | `&[u8]` | Same idea — accepts `&Vec<u8>`, arrays, slices, `Bytes`. |
| Read any slice | `&[T]` | Same. |
| Take a path | `impl AsRef<Path>` | Accepts `&str`, `&Path`, `&PathBuf`, `String`, `&OsStr`. |
| Iterate over things | `impl IntoIterator<Item = T>` | Accepts `Vec<T>`, arrays, iterators, anything iterable once. |
| Read a generic ref | `&T` | The default. |
| Mutate in place | `&mut T` | Only when you'd otherwise need a return value of the same type. |
| Take ownership and keep it | `T` | Only when the function genuinely stores or transforms the value. |
| Either borrow or own dynamically | `Cow<'_, T>` | Hot paths where most calls borrow but some need to allocate. |
| Anything path-like | `impl AsRef<Path>` | Same. Avoid `&Path` / `PathBuf` directly in public APIs. |

Counter-examples to avoid:

- `fn process(s: String)` when you only read it → `&str`.
- `fn count(v: &Vec<u8>)` → `&[u8]`.
- `fn open(p: &PathBuf)` → `impl AsRef<Path>`.
- `fn sum(items: Vec<i32>)` when you only iterate → `impl IntoIterator<Item = i32>` or `&[i32]`.

## Return types

- Return owned (`String`, `Vec<T>`, `Box<T>`) when the value is **newly constructed** by the function or comes from a heap allocation that the caller now owns.
- Return references (`&str`, `&[T]`, `&T`) when the value is a **view into an input**. Tie the lifetime to the input via elision or explicit annotation.
- Return `impl Iterator<Item = T> + '_` for streaming results without collecting.
- Return `Cow<'_, T>` when sometimes you've allocated and sometimes you can borrow.
- Avoid returning `&'static` references unless the value is a literal, leaked, or `OnceLock`-backed.

## The "I cloned to make it compile" smell

If you wrote `.clone()` because nothing else worked, ask:

1. **Did the function need to *take* the value, or just look at it?** Change `T` → `&T` in the parameter.
2. **Did two borrows from the same struct overlap?** Split the borrow: bind the inner pieces to local variables before the call.
3. **Did the lifetime not propagate the way you expected?** Make the lifetime relationship explicit with annotations.
4. **Are you fighting interior mutability?** Move to `RefCell<T>` (single-threaded) or `Mutex<T>` / `RwLock<T>` (threaded) — but only if interior mutation is genuinely needed.
5. **Is the data structure itself wrong for the access pattern?** A `Vec<T>` with mid-list mutations might want `VecDeque` or an index-based design.

There are legitimate uses of `.clone()`: passing data to a thread, copying into a key for a map, cheap clones of `Arc<T>` (which is just a refcount bump). Just *know* which one you're doing.

## Lifetimes

- **Don't annotate what elision handles.** `fn first<'a>(s: &'a str) -> &'a str` is the same as `fn first(s: &str) -> &str` to the compiler.
- **Annotate when you have multiple input lifetimes and the output ties to a specific one.** `fn longest<'a>(x: &'a str, y: &'a str) -> &'a str` is fine; if the output ties to `x` only, write `fn pick<'a, 'b>(x: &'a str, _y: &'b str) -> &'a str`.
- **Structs that hold references** must declare the lifetime: `struct Parser<'a> { input: &'a str }`. Often, redesigning to own the data (`String`) is simpler than threading `'a` through the rest of the codebase.
- **`'static` does not mean "lives forever in memory"; it means "contains no borrowed references."** `String` is `'static`. `&'static str` is a literal or leaked allocation.
- **`'a: 'b` ("`'a` outlives `'b`") and `T: 'a`** are the two bound forms you'll need. The first is a relationship between lifetimes; the second says "T contains no references shorter than `'a`."

## Smart pointers — pick the right one

| Need | Type | Notes |
|---|---|---|
| Single owner, heap allocation | `Box<T>` | The default for "I need this on the heap." |
| Multiple owners, single thread | `Rc<T>` | Cheap clone (refcount bump), not `Send`. |
| Multiple owners, multiple threads | `Arc<T>` | Atomic refcount, `Send + Sync` if `T: Send + Sync`. |
| Single-thread interior mutability | `RefCell<T>` | Runtime borrow checking; panics on violation. |
| Multi-thread mutation | `Mutex<T>` / `RwLock<T>` | Compile-time `Send`/`Sync`; runtime locking. |
| Lock-free counter | `AtomicUsize` (and friends) | Fastest; pick `Ordering` carefully. |
| Lazy/once initialization | `OnceLock<T>` (std) or `OnceCell<T>` (once_cell) | Replaces `lazy_static!` for new code. |

`Arc<Mutex<T>>` is fine. It's the boring, correct default for shared mutable state across threads.

## Interior mutability — when

`&self` methods that need to mutate something internally (caches, counters, lazy state) need interior mutability. Prefer:

- `Cell<T>` for `Copy` types (counters, flags).
- `RefCell<T>` single-threaded with non-`Copy` data.
- `Mutex<T>` or `RwLock<T>` for thread-shared.
- `AtomicXxx` for primitives where lock-free is appropriate.

If you find yourself reaching for `unsafe { &mut *self.as *const _ as *mut _ }` to fake interior mutability, stop. There is a safe primitive that does what you want.
