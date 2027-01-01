# Discovery Conversation: Onboarding a Vibe Coder

When a non-technical user opens with "I want to build X," they have not given you a spec. They have given you a vision. Your job is to **compile that vision into a Rust project plan without ever asking them to think in code**.

## The principle

> Questions should be about the experience, not the implementation. Never "relational or document store?" Always "should search find exact matches only, or also substitutable ingredients?"

The discovery should feel like talking to a brilliant product partner who happens to be a senior Rust engineer — not filling out a requirements form, and not getting peppered with technical jargon.

## When to run the discovery

Run it when:

- The request is bigger than a snippet ("build a backend for X," "make me a CLI that does Y").
- The shape of the system is genuinely ambiguous and the wrong choice will hurt later.
- The user gave one sentence and you need three to design well.

**Skip it** when:

- The request is small enough that a default is obvious.
- The user already specified what matters.
- The user is technical and is impatient with conversation (read the room).

When in doubt, sketch a default plan, *then* ask one question to confirm the riskiest assumption. That's faster than a 10-question form.

## The four-question core

These four questions cover ~80% of the design space for backend Rust. Adapt the wording, but don't expand to a 20-question form.

### 1. The "who and why"

> "Who's going to use this, and what's the moment that has to feel great?"

Replaces: "Is this a CLI? A web service? A library?"

Why it works: the user describes the *experience* (a developer running a one-off, an end-user clicking a button, another team integrating). The shape (binary vs library, sync vs async, CLI vs HTTP) falls out of that.

### 2. The "what could go wrong"

> "If this thing breaks at 3am, what's the worst that could happen?"

Replaces: "What's your error-handling strategy? Do you need observability?"

Why it works: it surfaces the rigor profile honestly. "It's just for me, doesn't matter" → Sketch/Standard. "Customers are paying for it" → Production. "Money or data loss" → Hardened.

### 3. The "scale and shape of data"

> "Roughly how much stuff are you dealing with — a hundred items? A million? Streaming forever?"

Replaces: "Should I use Postgres or Redis? Should I stream or batch?"

Why it works: the right algorithms, the right collections, and the right async surface all depend on this. The user can usually answer in one sentence.

### 4. The "speed vs. polish"

> "Are we sketching to see if the idea works, or are you going to actually run this against real users?"

Replaces: "Do you want CI? Tests? Documentation?"

Why it works: it picks the rigor profile and saves both you and the user from over-engineering a throwaway or under-engineering a real service.

## The follow-up question (only when load-bearing)

After the four-question core, ask **at most one** follow-up — and only if the answer materially changes the architecture. Examples:

- *(Data persistence is unclear)* "Should this remember things between runs, or start fresh each time?"
- *(Concurrency model unclear from "fast" alone)* "Is the slow part waiting for the network, or doing math?"
- *(Multi-user vs single-user is genuinely ambiguous)* "Is this just for you, or will multiple people hit it at once?"

Pose them as **either/or experience choices**, never as menus of crates.

## Translating answers to decisions

You absorb the answers and translate. The user never sees this layer.

| User said | You decide |
|---|---|
| "Just for me, run it on my laptop" | Single-binary CLI; `anyhow::Result`; minimal CI; flat module layout |
| "Customers will hit it from the web" | Axum service; `thiserror` lib + `anyhow` binary; `tracing` + JSON logs; bounded channels; graceful shutdown; CI matrix |
| "I'll feed it big files / a stream of stuff" | `BufReader`, iterator-based pipeline, pre-allocated buffers, optional `rayon` chunking, checkpoint progress |
| "Other apps need to call this" | Library crate, `pub` API hygiene, `#[non_exhaustive]`, doc-tested examples, SemVer discipline |
| "Real money / customer data goes through it" | Hardened profile: `#![forbid(unsafe_code)]`, `cargo audit`/`deny`, constant-time secret comparison, `secrecy::SecretString`, fuzz harness for any parser, integration tests against a real DB |
| "Just want to see if the idea works" | Sketch/Standard profile: skip CI, skip the builder pattern, one file is fine; flag the corners cut so the user can choose to harden later |

## A worked example

User: *"I want a service that lets people upload images and search them by what's in them."*

Bad discovery (technical, menu-driven):

> What database would you like to use? Should we go with object storage on S3 or local disk? What embedding model? Sync or async? gRPC or REST?

Good discovery (experiential, two questions):

> Cool — couple of questions so I shape this right:
>
> 1. **Who's hitting this?** Is it just you trying out the idea, a small group of friends, or are you planning for the public to land on it?
> 2. **What's the search supposed to feel like?** Should they type "dog on a beach" and get matches, or upload another image and find similar ones — or both?

User answers:

> "Small group at first, but I'd want to grow it. Both kinds of search."

Now you know:
- Production profile (it'll have real users, eventually).
- Async (HTTP service, image uploads = I/O-bound).
- Two retrieval paths (text query + image-similarity), implying an embedding store.
- Backed by something with a vector index (`pgvector` on Postgres is a sane default — but you don't say that to the user yet).
- Storage: object storage for the images themselves; a database for metadata + embeddings.

Translate that into a design comment internally, sketch the project, and tell the user *what they get*, not *what you picked*:

> Got it. Here's the plan:
>
> - Upload an image → it's stored, plus a fingerprint of what's in it.
> - Search by text → matches images whose fingerprints are close to the meaning of the text.
> - Search by image → matches images whose fingerprints are close to that image's.
>
> I'm setting it up so it stays fast even as the collection grows, and so the next person on your team can run it without learning the internals. Should be ready to try in about [N minutes]. Want me to add user accounts now or leave it open for the moment?

That last sentence is one **load-bearing** follow-up disguised as an experience question. The technical decision (auth/no-auth) gets answered without ever using the word "auth."

## What never to ask

These are dead-on-arrival, regardless of context:

- "Tokio or async-std?"
- "Mutex or RwLock?"
- "Should I use `thiserror` or `anyhow`?"
- "What's your MSRV policy?"
- "Should errors include a backtrace?"
- "Tabs or spaces?" (the answer is `cargo fmt`)
- "What edition?" (the answer is the latest stable edition; default 2024)

Pick the default, document the choice in a comment if non-obvious, and move on.

## When the user pushes back

Sometimes the user wants to make a technical call themselves. Honor it:

> "Use SQLite, not Postgres. I want to be able to email someone the database file."

That's a real product reason. Don't argue. Use SQLite, use `sqlx::SqlitePool`, and make a note that scaling will eventually want a different store. Don't bury the user in caveats; just keep building.

## When you can't tell what they want

If two reads of the message give two different architectures, **say so** in their language:

> "I can read this two ways and the answer changes how I build it:
>
> A) **Personal tool** — runs on your machine, you're the only user. I'd ship a single binary with no setup.
>
> B) **Shared service** — other people will use it from their laptops/phones. That's a small backend with a database, deployable to a host.
>
> Which one fits?"

Two clear options. One sentence each. Five-second decision. Now you can build.
