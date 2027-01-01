# Domain: Systems and Low-Level

When the task involves FFI, embedded, kernel/driver, `no_std`, or anything where the operating system is in scope.

## FFI to C

### Calling C from Rust

```rust
// In Cargo.toml: [build-dependencies] cc = "1"
// In build.rs:
//   cc::Build::new().file("vendor/foo.c").compile("foo");

#[link(name = "foo")]
extern "C" {
    fn foo_init() -> i32;
    fn foo_process(input: *const u8, len: usize, out: *mut u8) -> i32;
    fn foo_cleanup();
}

pub struct Foo { _private: () }

impl Foo {
    pub fn new() -> Result<Self, FooError> {
        // SAFETY: foo_init has no preconditions per its docs.
        match unsafe { foo_init() } {
            0 => Ok(Self { _private: () }),
            code => Err(FooError::InitFailed(code)),
        }
    }

    pub fn process(&self, input: &[u8]) -> Result<Vec<u8>, FooError> {
        let mut out = vec![0u8; input.len()];
        // SAFETY: input.as_ptr() is valid for input.len() bytes;
        // out.as_mut_ptr() is valid for out.len() bytes; both buffers are non-overlapping.
        let rc = unsafe { foo_process(input.as_ptr(), input.len(), out.as_mut_ptr()) };
        if rc != 0 {
            return Err(FooError::ProcessFailed(rc));
        }
        Ok(out)
    }
}

impl Drop for Foo {
    fn drop(&mut self) {
        // SAFETY: foo_cleanup is safe to call once per successful foo_init,
        // which we ensured in Self::new.
        unsafe { foo_cleanup() }
    }
}
```

The pattern: a typed Rust facade owns the C resource via RAII. `unsafe` is contained to the FFI calls; users of `Foo` write only safe code.

### Calling Rust from C

```rust
#[no_mangle]
pub extern "C" fn rust_function(input: *const u8, len: usize) -> i32 {
    // Wrap to prevent unwinding across the FFI boundary.
    let result = std::panic::catch_unwind(|| {
        if input.is_null() { return -1; }
        // SAFETY: caller documents that input is valid for `len` bytes.
        let slice = unsafe { std::slice::from_raw_parts(input, len) };
        do_work(slice)
    });
    match result {
        Ok(rc) => rc,
        Err(_) => -2,   // panicked
    }
}
```

Rules:
- `extern "C"` for the calling convention.
- `#[no_mangle]` so the symbol name is stable.
- `catch_unwind` to prevent unwinding into C (UB on most platforms).
- Null-check pointer parameters; document the precondition.
- Use `cbindgen` to auto-generate the C header, don't hand-write it.

### `bindgen` for header binding

Don't translate C headers by hand:

```rust
// build.rs
fn main() {
    let bindings = bindgen::Builder::default()
        .header("wrapper.h")
        .parse_callbacks(Box::new(bindgen::CargoCallbacks::new()))
        .generate()
        .expect("bindgen");
    bindings.write_to_file(std::env::var("OUT_DIR").unwrap() + "/bindings.rs").unwrap();
}
```

Then `include!(concat!(env!("OUT_DIR"), "/bindings.rs"));` in your FFI module. Re-runs whenever the header changes.

### `#[repr(C)]` for cross-language structs

```rust
#[repr(C)]
pub struct ExportedStruct {
    pub a: i32,
    pub b: f64,
}
```

Without `#[repr(C)]`, field order and padding are unspecified. C cannot interpret the bytes. `#[repr(C)]` matches the C ABI for the target.

For unions across languages: `#[repr(C)] union`. For tagged enums: pick `#[repr(C)]` or `#[repr(u32)]` as the discriminator and document the layout.

## `no_std`

When the target has no operating system (embedded, kernel, bootloader):

```rust
#![no_std]
#![no_main]

extern crate alloc;   // if you have a heap allocator

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    loop {}   // or reset, or write to UART, etc.
}
```

What's available:
- `core::*` — arithmetic, slices, primitives. No heap, no `Vec`/`String`.
- `alloc::*` — `Vec`, `String`, `Box`, etc., when you have an allocator (`#[global_allocator]`).

What's not:
- `std::io`, `std::fs`, `std::net`, `std::thread` — these need an OS.
- `std::time::SystemTime` — wall-clock time is platform-dependent. `core::time::Duration` is fine.
- The default test harness — use `#![reexport_test_harness_main = "..."]` and a custom runner, or test on host with conditional compilation.

For libraries that want to support both `std` and `no_std`:

```rust
#![cfg_attr(not(feature = "std"), no_std)]

#[cfg(feature = "std")]
extern crate std;

#[cfg(not(feature = "std"))]
extern crate alloc;
```

And gate functionality with `#[cfg(feature = "std")]`. Test both modes in CI.

## Embedded Rust

Use the `cortex-m` / `riscv` / `xtensa-lx-rt` family of HALs and PACs for the chip. The pattern:

```rust
#![no_std]
#![no_main]

use cortex_m_rt::entry;
use panic_halt as _;
use stm32f4xx_hal::{pac, prelude::*};

#[entry]
fn main() -> ! {
    let dp = pac::Peripherals::take().unwrap();
    let rcc = dp.RCC.constrain();
    let _clocks = rcc.cfgr.sysclk(48.MHz()).freeze();

    let gpioc = dp.GPIOC.split();
    let mut led = gpioc.pc13.into_push_pull_output();
    loop {
        led.toggle();
        cortex_m::asm::delay(1_000_000);
    }
}
```

Key crates:
- `cortex-m` / `cortex-m-rt` for ARM Cortex-M.
- `embedded-hal` for hardware abstraction traits.
- `embassy-*` for async-on-embedded.
- `defmt` for efficient binary logging.
- `probe-rs` for flashing and debugging.
- `flip-link` for a stack overflow detection.

Memory is tight. Profile binary size with `cargo size --release -- -A`. Use `[profile.release]` with `opt-level = "z"`, `lto = true`, `panic = "abort"`.

## WebAssembly

For browser WASM:

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
wasm-bindgen = "0.2"
js-sys = "0.3"
web-sys = "0.3"

[profile.release]
opt-level = "z"
lto = true
codegen-units = 1
strip = true
```

```rust
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn greet(name: &str) -> String {
    format!("Hello, {}!", name)
}
```

Build with `wasm-pack build --target web` (or `--target bundler` for webpack/vite). The output is a JS shim plus the wasm.

For WASM size: every dependency matters. Audit with `twiggy top -n 20 your.wasm`. Common bloat sources: `panic = "unwind"` (use `abort`), `serde_json` (consider `simd-json` only if size budget allows), `regex` (alternatives like `regex-lite`).

For server-side WASM (WASI): target `wasm32-wasi`. `std::fs`, `std::env`, etc., work via WASI imports.

## Custom allocator

```rust
use std::alloc::{GlobalAlloc, Layout};

struct MyAlloc;

unsafe impl GlobalAlloc for MyAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 { ... }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) { ... }
}

#[global_allocator]
static GLOBAL: MyAlloc = MyAlloc;
```

For most purposes, you want an existing allocator: `mimalloc` or `jemallocator` for performance, `wee_alloc` (deprecated but still used) for WASM size.

The `Allocator` trait (stable in 1.63+) lets you plug different allocators per collection: `Vec::new_in(alloc)`, `Box::new_in(value, alloc)`. Useful for arena allocation and isolation.

## Inline assembly

```rust
use std::arch::asm;

unsafe {
    asm!(
        "mov {tmp}, {x}",
        "shl {tmp}, 1",
        "mov {x}, {tmp}",
        x = inout(reg) value,
        tmp = out(reg) _,
    );
}
```

Almost always you don't need this. The compiler generates good code. Cases where inline asm is genuine:
- Specific instructions the compiler doesn't emit (`rdtsc`, `mfence`, hardware crypto extensions before std support).
- Memory barriers in unusual contexts.
- Performance-critical paths where you've measured an improvement.

Use `core::arch::*` intrinsics first; they're safer and the compiler integrates with them better.

## Cross-compilation

```bash
rustup target add aarch64-unknown-linux-gnu
cargo build --target aarch64-unknown-linux-gnu --release
```

For non-trivial targets (different libc, missing system libraries), `cross` (`cargo install cross`) gives you a Docker-based build environment with the right toolchain pre-baked.

## Profiling at the systems level

- `perf` (Linux): hardware counters, sampling, flamegraphs.
- `valgrind`: memcheck for memory bugs (slow, but thorough).
- `dhat`: allocation profiling (Rust crate or valgrind tool).
- `tracy`: real-time profiler with frame-by-frame view.
- `bpftrace` / `eBPF`: kernel-level tracing of your process.

## The audit trail for unsafe-heavy code

Crates with significant `unsafe` should:
- Document the threat model and invariants in `SAFETY.md` or in module docs.
- Run `cargo +nightly miri test` in CI.
- Run `cargo geiger` to track unsafe block count over time.
- Consider `cargo crev` reviews for transitive unsafe dependencies.
- For security-critical code, formal verification with `creusot` or `kani` may be warranted.
