# Input Validation and Parsing

Most security and correctness bugs in Rust are not memory-safety bugs (the compiler caught those). They are **logic bugs at the boundary**: bad input got further into the system than it should have. These rules close that gap.

## The principle: parse, don't validate

> Don't ask "is this string a valid email?" — that answer rots. Ask "give me an `Email` from this string, or refuse it."

```rust
// ❌ Validate-and-pray. The string is still a String afterward.
fn send_email(addr: &str) -> Result<(), Error> {
    if !is_valid_email(addr) { return Err(Error::Invalid); }
    // 200 lines later, someone calls this with a stale string and there is no recheck
    smtp_send(addr)
}

// ✅ Parse once at the boundary. After this, the type system enforces validity.
fn send_email(addr: &Email) -> Result<(), Error> {
    smtp_send(addr.as_str())
}
```

Construction of `Email` is fallible (`Email::parse(s) -> Result<Self, _>`). Once you hold an `Email`, validity is guaranteed by construction — nobody can hand you an `Email` whose underlying string isn't an email.

This is the cheapest, highest-leverage move you can make at any input boundary: HTTP request body, CLI flag, config file, FFI input, deserialized JSON. The rule of thumb:

- Each domain concept gets a parse function: `T::parse(raw) -> Result<T, ParseError>`.
- After the parse, all functions take `&T` or `T`, not `&str`.
- Parsing errors are a real error variant with the offending value (or a redacted summary if it might be a secret).

## Constrained newtypes

The pattern at scale:

```rust
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UserId(u64);

impl UserId {
    pub const fn new(n: u64) -> Result<Self, InvalidUserId> {
        if n == 0 { return Err(InvalidUserId::Zero); }
        Ok(Self(n))
    }
    pub const fn get(self) -> u64 { self.0 }
}

#[derive(Debug, thiserror::Error)]
#[error("invalid user id: {kind}")]
pub struct InvalidUserId { kind: InvalidUserIdKind }
```

For strings: store the canonical form (lowercased, trimmed, normalized). Reject the variants that can re-introduce ambiguity.

For integer ranges: `NonZeroU64`, `NonZeroUsize`, etc., from the standard library.

For decimal money: never `f64`. Use a fixed-precision integer (cents as `u64`) wrapped in a newtype, or `rust_decimal::Decimal`.

## Serde correctness

Most deserialization bugs come from forgetting one of these:

### `#[serde(deny_unknown_fields)]` for config and authn

For configs, request bodies, and anything where extra fields are suspicious:

```rust
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}
```

Without this, a typo in a field name silently becomes "default value used" — a bug that's invisible in CI and exploitable in production. Apply liberally.

For data flow (events, log records, schema-evolution scenarios) the opposite is correct — accept unknown fields and forward them. Be deliberate about which mode each type is in.

### `#[serde(default)]` for forward compatibility

For schema evolution, mark new fields with `#[serde(default)]` so old data still deserializes:

```rust
#[derive(Deserialize)]
pub struct Event {
    pub id: u64,
    pub kind: String,
    #[serde(default)]
    pub tags: Vec<String>,           // added in v2; old events have none
    #[serde(default = "default_priority")]
    pub priority: Priority,
}

fn default_priority() -> Priority { Priority::Normal }
```

This is non-breaking in both directions: v2 readers tolerate v1 data, and v1 readers (with `deny_unknown_fields = false`) tolerate v2 data they don't recognize.

### Custom deserializers for constrained types

When a field must satisfy an invariant, deserialize *into the typed form*, not into a primitive that you then validate:

```rust
#[derive(Deserialize)]
pub struct Config {
    #[serde(deserialize_with = "deserialize_email")]
    pub admin_email: Email,           // not String
    pub max_users: NonZeroU32,        // not u32
}

fn deserialize_email<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Email, D::Error> {
    let raw = String::deserialize(d)?;
    Email::parse(raw).map_err(serde::de::Error::custom)
}
```

The result: a `Config` value that is fully valid the moment deserialization succeeds. No "now validate the email field" step that someone forgets.

### Tagged enums for variant data

For sum types in JSON, prefer adjacently-tagged or internally-tagged representations:

```rust
#[derive(Deserialize)]
#[serde(tag = "kind", content = "data")]
enum Event {
    UserSignedUp { user_id: u64 },
    OrderPlaced { order_id: u64, total_cents: u64 },
}
```

Untagged enums (`#[serde(untagged)]`) work but produce confusing errors and silently misclassify ambiguous data. Use them only when the wire format is fixed (e.g., a third-party API).

### Borrow when you can: `#[serde(borrow)]`

For zero-copy deserialization where the input outlives the parsed structure:

```rust
#[derive(Deserialize)]
pub struct LogEntry<'a> {
    #[serde(borrow)]
    pub message: &'a str,
    pub level: Level,
}
```

Avoids a `String` allocation per entry. Useful in hot pipelines where you'll process the entry immediately and not store it.

## `FromStr` and the parsing trait

For everything that has a textual form, implement `FromStr`:

```rust
impl FromStr for UserId {
    type Err = InvalidUserId;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        let n = s.parse::<u64>().map_err(|_| InvalidUserId::NotANumber)?;
        Self::new(n)
    }
}
```

Now `clap` can `value_parser!(UserId)`, `serde` can deserialize from string formats, and `parse::<UserId>()` works ergonomically everywhere.

Pair with `Display` so `format!("{user_id}")` round-trips through `FromStr`. Add a property test:

```rust
proptest! {
    #[test]
    fn user_id_roundtrips(n in 1u64..=u64::MAX) {
        let id = UserId::new(n).unwrap();
        let s = id.to_string();
        let id2: UserId = s.parse().unwrap();
        prop_assert_eq!(id, id2);
    }
}
```

## Length limits and resource bounds

Every input that comes from the network or a user has a length. Bound it:

```rust
const MAX_USERNAME_BYTES: usize = 64;

if username.len() > MAX_USERNAME_BYTES {
    return Err(Error::TooLong { field: "username", max: MAX_USERNAME_BYTES });
}
```

For HTTP services: `tower_http::limit::RequestBodyLimitLayer`. For deserializers: `serde` doesn't bound recursion or allocation — use `serde_json::de::Deserializer::from_reader` with a length-limited `Take`.

Resources to bound: body size, header count and size, query string length, deserialization depth, regex backtracking time (`regex` is linear-time but watch out for `fancy-regex`).

## Fuzzing parsers

Anything that takes untrusted bytes and produces a typed value is a parser. Anything that's a parser should have a fuzzer:

```bash
cargo install cargo-fuzz
cargo fuzz init
# fuzz_targets/parse.rs:
//! libFuzzer harness for the parser.
#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Ok(s) = std::str::from_utf8(data) {
        let _ = mycrate::parse(s);   // must not panic, must not loop forever, must not OOM
    }
});

cargo fuzz run parse -- -max_total_time=300
```

A 5-minute fuzz run finds bugs that years of unit-test writing miss. The contract: the parser must never panic, never loop forever, never allocate unboundedly, on **any** input.

Where this matters: protocol parsers, file format readers (PDF, image, audio), config loaders, query languages, FFI byte buffers, anything that says `from_bytes` or `parse`. For long-term hardening, integrate with OSS-Fuzz.

A starter fuzz target template is in `assets/templates/fuzz_target.rs.template`.

## Integer overflow

Rust panics on integer overflow in debug builds and wraps in release. **Wrapping silently is almost always a bug.** The right tools:

| Operation | Use | When |
|---|---|---|
| `a + b` (debug-panics, release-wraps) | only when overflow is provably impossible | rare |
| `a.checked_add(b) -> Option<T>` | when overflow is a real failure mode | the default for untrusted input |
| `a.saturating_add(b) -> T` | when capping at max is the right behavior | counters, percentages |
| `a.wrapping_add(b) -> T` | when modular arithmetic is the *intent* | hashes, RNGs, atomic counters |
| `a.overflowing_add(b) -> (T, bool)` | when you need to react to overflow without losing the value | low-level math |

For new code reading untrusted input, prefer `checked_*` and propagate the resulting `Option`/`Result`. The `arithmetic-side-effects` clippy lint flags raw `+`/`-`/`*` in security-sensitive contexts.

## Floating-point at boundaries

Don't accept `f64` from untrusted input without normalizing. NaN, inf, and -0.0 cause downstream weirdness (NaN is not equal to itself; sorting is partial; serializing NaN to JSON produces invalid JSON).

```rust
pub struct Probability(f64);
impl Probability {
    pub fn new(x: f64) -> Result<Self, InvalidProbability> {
        if !x.is_finite() { return Err(InvalidProbability::NotFinite); }
        if !(0.0..=1.0).contains(&x) { return Err(InvalidProbability::OutOfRange); }
        Ok(Self(x))
    }
}
```

If you have ordered floats, use `ordered_float::OrderedFloat` or `NotNan`. They make `Ord`/`Eq` total at the cost of rejecting NaN at construction.

## SQL: parameterized queries always

```rust
// ❌ String concat — SQL injection
let q = format!("SELECT * FROM users WHERE id = {}", user_id);

// ✅ Parameterized — sqlx compile-time-checks the query against the schema
let user = sqlx::query_as!(User, "SELECT id, name FROM users WHERE id = $1", user_id)
    .fetch_optional(&pool).await?;
```

`sqlx::query!` requires a live database (or `cargo sqlx prepare` output) at build time, but it's worth it: the SQL is parsed and type-checked against your real schema. Substitute `diesel` if you prefer a synchronous query builder.

For dynamic SQL (column lists that vary by query), use a query *builder*, not string concatenation. `sqlx::QueryBuilder` is the canonical choice.

## Constant-time comparison for secrets

```rust
// ❌ Variable-time comparison — leaks the prefix length on mismatch
if provided_token == expected_token { ... }

// ✅ Constant-time
use subtle::ConstantTimeEq;
if provided_token.as_bytes().ct_eq(expected_token.as_bytes()).into() { ... }
```

The `subtle` crate's `ConstantTimeEq` trait runs in time independent of the inputs' contents. Use it for: API tokens, password hashes (compare hashes, not passwords), HMAC tags, anything where timing reveals secret data.

For passwords specifically: never compare passwords; hash with `argon2` and compare hashes via `argon2::verify_encoded`.

## The validation checklist

Before declaring a parser/validator/handler done:

```
[ ] Every external input has a parse-on-construction wrapper type
[ ] No raw String / u64 / f64 in business logic past the boundary
[ ] Length / size limits on all variable-size inputs
[ ] `deny_unknown_fields` on configs and authentication structs
[ ] `default` on optional fields with explicit defaults documented
[ ] Custom deserializers parse-into-typed for constrained fields
[ ] Integer ops use checked / saturating / wrapping deliberately, not raw + - *
[ ] Floats are normalized (or wrapped in NotNan) before use
[ ] SQL is parameterized; no format!()-built queries
[ ] Secrets compared with constant-time equality
[ ] Parser has a fuzz target if input comes from outside the process
[ ] Parser never panics on any 0..=max_size byte string (proptest or fuzzer confirms)
```

The fewer raw primitives flow past the boundary, the smaller the blast radius of any single bug.
