# Type System Mastery

Rust's type system is the lever. Pull it well and bugs stop existing.

## The newtype pattern

```rust
pub struct UserId(u64);
pub struct OrderId(u64);
```

Now `cancel_order(user_id, order_id)` won't compile if you swap the arguments. Costs zero at runtime (the wrapper is a transparent layout).

For real production newtypes, derive the standard set and implement constructors:

```rust
use std::fmt;
use std::str::FromStr;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UserId(u64);

impl UserId {
    pub const fn new(id: u64) -> Self { Self(id) }
    pub const fn get(self) -> u64 { self.0 }
}

impl fmt::Display for UserId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "user-{}", self.0)
    }
}

impl FromStr for UserId {
    type Err = std::num::ParseIntError;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        s.strip_prefix("user-").unwrap_or(s).parse().map(Self)
    }
}
```

For constrained newtypes (validated strings, ranges), make construction fallible:

```rust
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Email(String);

#[derive(Debug, thiserror::Error)]
#[error("invalid email: {reason}")]
pub struct InvalidEmail { reason: &'static str }

impl Email {
    pub fn parse(s: impl Into<String>) -> Result<Self, InvalidEmail> {
        let s = s.into();
        if !s.contains('@') {
            return Err(InvalidEmail { reason: "missing @" });
        }
        Ok(Self(s))
    }
    pub fn as_str(&self) -> &str { &self.0 }
    pub fn into_inner(self) -> String { self.0 }
}
```

The principle: **parse, don't validate**. `Email::parse(s)` returns a value of type `Email`. From that point on, the type system guarantees validity. No `is_valid_email(...)` calls scattered through the code.

## The typestate pattern

When a value has modes — connected/disconnected, draft/published, locked/unlocked — encode the mode in the type, not in a runtime flag.

```rust
use std::marker::PhantomData;

pub struct Disconnected;
pub struct Connected;

pub struct Connection<State = Disconnected> {
    addr: String,
    socket: Option<std::net::TcpStream>,
    _state: PhantomData<State>,
}

impl Connection<Disconnected> {
    pub fn new(addr: impl Into<String>) -> Self {
        Self { addr: addr.into(), socket: None, _state: PhantomData }
    }

    pub fn connect(self) -> std::io::Result<Connection<Connected>> {
        let socket = std::net::TcpStream::connect(&self.addr)?;
        Ok(Connection {
            addr: self.addr,
            socket: Some(socket),
            _state: PhantomData,
        })
    }
}

impl Connection<Connected> {
    pub fn send(&mut self, data: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        self.socket.as_mut().expect("invariant: Connected has socket").write_all(data)
    }

    pub fn disconnect(self) -> Connection<Disconnected> {
        // socket dropped here, automatic cleanup
        Connection {
            addr: self.addr,
            socket: None,
            _state: PhantomData,
        }
    }
}
```

`send` exists only on `Connection<Connected>`. The compiler will reject `Connection::new(addr).send(data)` — there's no method with that name on the disconnected variant. No runtime check; no `if !self.is_connected { return Err(...); }`.

For more elaborate state machines, the type-state builder is the same idea applied to construction:

```rust
pub struct NoUrl;
pub struct WithUrl;

pub struct ClientBuilder<U = NoUrl> {
    url: Option<String>,
    timeout: Option<Duration>,
    _u: PhantomData<U>,
}

impl ClientBuilder<NoUrl> {
    pub fn new() -> Self { Self { url: None, timeout: None, _u: PhantomData } }
    pub fn url(self, u: impl Into<String>) -> ClientBuilder<WithUrl> {
        ClientBuilder { url: Some(u.into()), timeout: self.timeout, _u: PhantomData }
    }
}

impl<U> ClientBuilder<U> {
    pub fn timeout(mut self, d: Duration) -> Self { self.timeout = Some(d); self }
}

impl ClientBuilder<WithUrl> {
    pub fn build(self) -> Client {
        Client { url: self.url.expect("invariant: WithUrl has url"), timeout: self.timeout }
    }
}
```

`build()` only exists on `ClientBuilder<WithUrl>`. Forgetting the URL becomes a compile error.

## `PhantomData` for variance and ownership

`PhantomData<T>` is a zero-sized marker that tells the compiler about a relationship the struct doesn't actually express in its fields. Common uses:

- **Carry a generic parameter** the struct doesn't otherwise use:
  ```rust
  struct Tagged<T> { value: u64, _t: PhantomData<T> }
  ```
- **Express ownership of `T`** when holding only a raw pointer:
  ```rust
  struct MyBox<T> { ptr: *mut T, _t: PhantomData<T> }
  ```
- **Express borrowing** when holding only a raw pointer:
  ```rust
  struct MyRef<'a, T> { ptr: *const T, _t: PhantomData<&'a T> }
  ```
- **Variance control** — making a type covariant, contravariant, or invariant in `T`:
  ```rust
  struct Invariant<T> { _t: PhantomData<fn(T) -> T> }   // invariant in T
  struct Covariant<T> { _t: PhantomData<T> }            // covariant
  struct Contravariant<T> { _t: PhantomData<fn(T)> }    // contravariant
  ```

For unsafe code holding raw pointers, the `PhantomData` choice is what tells dropck and the variance analysis the truth.

## Sealed traits

When a public trait should only be implemented by your crate, seal it:

```rust
pub trait Sender: private::Sealed {
    fn send(&self, msg: &[u8]) -> std::io::Result<()>;
}

mod private {
    pub trait Sealed {}
}

pub struct HttpSender;
impl private::Sealed for HttpSender {}
impl Sender for HttpSender { fn send(&self, _: &[u8]) -> std::io::Result<()> { Ok(()) } }

pub struct TcpSender;
impl private::Sealed for TcpSender {}
impl Sender for TcpSender { fn send(&self, _: &[u8]) -> std::io::Result<()> { Ok(()) } }
```

Downstream cannot `impl Sealed for MyType` because `Sealed` is in your crate's private module. They cannot implement `Sender` without `Sealed`. You can add methods to `Sender` later; no breaking change.

## Generic Associated Types (GATs)

For traits whose associated type depends on a lifetime, GATs are the unlock:

```rust
pub trait LendingIterator {
    type Item<'a> where Self: 'a;
    fn next(&mut self) -> Option<Self::Item<'_>>;
}

pub struct Windows<'a, T> { slice: &'a [T], size: usize, pos: usize }

impl<'a, T> LendingIterator for Windows<'a, T> {
    type Item<'b> = &'b [T] where Self: 'b;
    fn next(&mut self) -> Option<&[T]> {
        if self.pos + self.size > self.slice.len() { return None; }
        let w = &self.slice[self.pos..self.pos + self.size];
        self.pos += 1;
        Some(w)
    }
}
```

Standard `Iterator` requires `Item` to outlive the iterator; you cannot yield references that point into `self`. GATs let you, by parameterizing `Item` over a lifetime.

## `impl Trait` vs `dyn Trait` vs concrete

| Form | When | Cost |
|---|---|---|
| Concrete type | The user needs to name it (e.g., for storage in a struct) | None |
| `impl Trait` (return position) | The function returns one specific type, but you don't want to name it (closures, futures, iterators) | None — monomorphized |
| `impl Trait` (parameter position) | Generic over types implementing the trait, single function body per concrete type | None — monomorphized; one copy per type |
| `dyn Trait` | Heterogeneous collection (`Vec<Box<dyn Trait>>`), or fewer monomorphizations matter | Vtable indirection per call |

Default to `impl Trait`; reach for `dyn Trait` when the use case demands heterogeneity or when generic explosion harms compile time.

`async fn` in trait methods is now stable, but for object safety you still need `async-trait` or boxing manually.

## `Drop` for guards

The RAII guard is one of Rust's signature patterns:

```rust
pub struct LockGuard<'a> { resource: &'a mut Resource }

impl Drop for LockGuard<'_> {
    fn drop(&mut self) { self.resource.unlock(); }
}

impl Resource {
    pub fn lock(&mut self) -> LockGuard<'_> {
        self.lock_internal();
        LockGuard { resource: self }
    }
}
```

Acquire on construction, release on `Drop`. Even if the user `panic!`s mid-function, the guard's `Drop` runs (in non-`panic = "abort"` builds) and the resource is released.

For resources needing async cleanup (database transactions, async file handles), provide an explicit `async fn close(self)` and have `Drop` log a warning if the close was skipped.

## Variance, briefly

If you're not writing `unsafe` code or library-level generic abstractions, you can mostly ignore variance. The compiler picks the right one for safe code.

When you do care:
- `&T` is **covariant** in `T` — `&'static str` works where `&'a str` is expected.
- `&mut T` is **invariant** in `T` — they must match exactly. (Otherwise you could mutate a `&mut &'static str` to point at a non-static string.)
- `Cell<T>`, `RefCell<T>`, `Mutex<T>` are invariant in `T` — same reason.
- `fn(T) -> U` is **contravariant** in `T`, **covariant** in `U`.

For unsafe code holding raw pointers, choose `PhantomData` to match the variance you want, then test it with miri.
