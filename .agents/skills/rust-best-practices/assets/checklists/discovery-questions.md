# Discovery Question Bank

A rotating set of clarifying questions for non-technical users, framed in **experience** language. Pick at most 1–4 per session — the goal is a brief discovery conversation, not a requirements form.

For the full discovery flow, see `references/discovery-conversation.md`.

## The four-question core (use these by default)

1. **Who's going to use this, and what's the moment that has to feel great?**
2. **If this thing breaks at 3am, what's the worst that could happen?**
3. **Roughly how much stuff are you dealing with — a hundred items? A million? Streaming forever?**
4. **Are we sketching to see if the idea works, or are you going to actually run this against real users?**

## Follow-up questions (use at most one, only if the answer changes the architecture)

### Persistence
- "Should this remember things between runs, or start fresh each time?"
- "If the computer crashes mid-job, should it pick up where it left off, or is starting over fine?"

### Concurrency model
- "Is the slow part waiting for the network/disk, or doing math?"
- "Will many people hit this at once, or mostly one at a time?"

### Scope of users
- "Is this just for you, or will multiple people use it at once?"
- "Will this run on your laptop only, or somewhere others can reach it?"

### Failure tolerance
- "If one item fails, should the whole batch stop, or just skip that item and keep going?"
- "Is it OK for it to retry on its own, or do you want to hear about every failure?"

### Data shape
- "Is the input always going to be the same shape, or does it vary?"
- "Should we be strict about unexpected fields (reject them), or forgiving (ignore them)?"

### Trust boundary
- "Where's the data coming from — your own systems, or from outside?"
- "Could anyone send malicious input, or is the source trusted?"

### Search / matching
- "Should search find exact matches only, or also close ones?"
- "What feels right when there are no results — show nothing, suggest something close, or ask the user to refine?"

## Architectural either/or (when you can't tell from context)

When two reads of the message give two different shapes, present both:

> "I can read this two ways and the answer changes how I build it:
>
> **A) Personal tool** — runs on your machine, you're the only user.
>
> **B) Shared service** — other people will use it from their laptops/phones.
>
> Which fits?"

Other useful either/ors:

- **Library vs. binary**: "Is this something you'll *use* (run as a tool), or something other code will *call*?"
- **Streaming vs. batch**: "Does data come in continuously, or do you process a chunk at a time?"
- **CLI vs. service**: "Do you want to run it on demand from a terminal, or have it sit running and respond to requests?"
- **Sync vs. async**: (don't ask — infer from "lots of network calls" / "files" / "users at once")

## What never to ask

These are dead-on-arrival regardless of context. Pick the default, document it briefly, move on.

- "Tokio or async-std?"
- "Mutex or RwLock?"
- "thiserror or anyhow?"
- "What's your MSRV policy?"
- "Should errors include a backtrace?"
- "What edition?" (latest stable, default 2024)
- "JSON or another format?" (JSON unless they brought up another)
- "Postgres, MySQL, or SQLite?" (default Postgres for services; SQLite for personal tools — only ask if scale changes the answer)
- "REST or gRPC?" (default REST for public APIs; only ask if "internal microservices" comes up)

## When to skip the discovery entirely

- The request is genuinely small ("make this function faster," "fix this error").
- The user already specified what matters.
- The user is technical and has signaled they want to skip ahead.

In those cases, sketch a default plan, *then* (optionally) ask one focused question to confirm the riskiest assumption.
