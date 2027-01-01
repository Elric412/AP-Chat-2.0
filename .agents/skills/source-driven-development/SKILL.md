---
name: source-driven-development
description: Anchor implementation in authoritative source material (official docs, RFCs, specs, source code of the dependency itself) rather than recalled API shape. Detects when a task touches an external library / framework / protocol, fetches the canonical reference, implements against it, and cites the citation in the diff. Use when adopting a new library, integrating against an API spec (OpenAPI, GraphQL, RFC), upgrading a major version, hitting an "I think it works like…" moment, or whenever the cost of being wrong about the API shape exceeds the cost of looking it up. Complements `context-engineering` (which curates the internal substrate) by sharpening the *external* substrate. Refuses to implement against a hallucinated API.
---

<objective>
Replace recalled API shape with verified API shape. The deliverable is implementation that cites — by URL or path — the official source it followed, with a one-line quote-to-prove in `decision_log[]`. Output is correct integration on first review, not a back-and-forth of "actually the method is called X".
</objective>

<context>
Library APIs drift faster than memorized shape. A function signature that was right two minor versions ago can be deprecated, renamed, or removed today. This skill imposes a small upfront cost (fetch + read the canonical reference) that eliminates a much larger downstream cost (debug → re-read → re-implement).

Invocation points:
- Adopting a new library or framework version the agent has not used in this repo
- Integrating against a vendor API (Stripe, Cloudflare, OpenAI, GitHub) where the contract is the API spec
- Implementing against an RFC / W3C spec (OAuth, CORS, WebAuthn, OTel)
- Major-version upgrade — see `dependency-upgrade` for the migration arc; this skill anchors the new shape
- Any moment where the agent finds itself guessing argument order, return shape, default values, or error semantics
- Pasted error message references a method / option the agent does not recognize

Do NOT use this skill for:
- Internal modules within the current repo (read the source directly)
- Pure design tasks before any integration is in scope
- Public-knowledge facts unrelated to API shape ("what is OAuth at a high level")
</context>

<core_principle>
**RECALL IS A HYPOTHESIS, NOT A FACT.** Treat every remembered API shape as something to verify, not something to write code against. The cost of one fetch is far smaller than the cost of one shipped bug.

**OFFICIAL OVER POPULAR.** Stack Overflow / blog posts / AI summaries are derivative — sometimes correct, sometimes out of date, sometimes wrong. Read the official docs, the official source, or the RFC. Use derivatives only as a *pointer* into the official source.

**CITE OR IT DIDN'T HAPPEN.** Implementations that follow a fetched source must record the URL / path in the diff or `decision_log[]`. Future maintainers should be able to retrace the decision.
</core_principle>

<process>

## Step 1: DETECT — recognize when this skill should fire

Triggers from the brief / current state:
- A library name appears that has not been touched in the current repo this session
- A version bump landed in `package.json` / `Cargo.toml` / `requirements.txt`
- A vendor API name appears (Stripe, Twilio, Auth0, GitHub, S3, …)
- A protocol / RFC keyword appears (JWT, OAuth, CORS, OIDC, SSE, WebSocket frames, RFC 7807)
- Self-signal: the agent reaches for "I think the option is named …" or "from memory …"
- A previous turn produced a runtime error referencing a method / property the agent does not recognize

If none fire, this skill is not needed; proceed without it.

## Step 2: IDENTIFY the canonical source

In priority order:

1. **Official docs.** `<vendor>/docs`, framework docs portal, RFC editor pages, MDN for Web Platform.
2. **Source of truth files in the dependency itself.** `node_modules/<pkg>/dist/*.d.ts`, `node_modules/<pkg>/README.md`, `target/doc/` for Rust, the `.proto` / OpenAPI spec, the package's type definitions.
3. **Versioned changelog.** When the question is "did this change?", `CHANGELOG.md` / GitHub releases beats current docs.
4. **The exported types.** For TypeScript libraries, the published `.d.ts` is the contract — more reliable than prose docs for shape questions.
5. **Vendor SDK examples.** Official "getting started" repos. Useful for plausible-shape, but verify against (1).

Avoid as primary source: third-party tutorials, blog posts, AI assistants of unknown vintage. Allowed as a *pointer* to (1)–(5).

## Step 3: FETCH the source

For online sources: use the harness's external-reach pack (`agent-browser`) to fetch the page; quote the relevant section back into the context.

For on-disk sources: open the type definition / spec file directly; do not summarize from memory.

Discipline:
- Fetch the page once, quote what matters, do not let the full HTML sit in context untrimmed.
- If the source is versioned, fetch the version that matches the repo's installed version. "Latest docs" can describe an API the installed version does not have.
- If the source is a spec, fetch the spec the integration target claims to follow (e.g., OAuth 2.1, OpenAPI 3.1), not a tangentially related one.

## Step 4: IMPLEMENT against the fetched shape

Code only after the relevant signatures / fields / status codes / event names are visible in context. Specifically:

- Function calls use parameter names and order the source defines.
- Returned shape is destructured against the source's documented shape, not a guess.
- Error handling matches the source's documented error model (status codes, error subtypes, exceptions thrown).
- Default values are taken from the source; no "I think the default is X".

When the source disagrees with the AI's prior intuition, the source wins. Always.

## Step 5: CITE — leave a trail

Every non-trivial integration must record where the shape came from. Forms:

- **Inline code comment** on the integration call:
  ```ts
  // Source: https://docs.stripe.com/api/payment_intents/create (2025-…-…, idempotency-key semantics)
  ```
- **`decision_log[]` entry** with a one-line quote-to-prove:
  ```
  source-driven: stripe.paymentIntents.create — verified at <url>;
    "If an idempotency key is provided, the request is treated as idempotent"
  ```
- **README / ADR entry** when the integration is large or the spec choice is load-bearing (which RFC, which API version) — see `documentation-and-adrs` discipline inside `write-docs`.

A citation is not a hyperlink dump — it is the proof that the implementation followed verified shape.

## Step 6: When the source contradicts the installed reality

Sometimes the docs and the installed version disagree (docs describe a newer / older API). The order of authority:

1. The installed version's type definitions / source (`node_modules/<pkg>/**`).
2. The CHANGELOG between the installed version and the docs version.
3. The docs.

If the docs describe behavior the installed version does not have, either upgrade the dependency (route through `dependency-upgrade`) or implement against the installed shape and pin the version. Never implement against docs the installed runtime cannot honor.

## Step 7: Watch for spec / vendor drift

Specs and vendor APIs change. When a future turn lands on the same integration:

- Check whether the cited URL still describes the same shape (re-fetch).
- If it does not, treat the integration as a candidate for migration — surface it, do not silently rewrite.

</process>

<anti_patterns>

- **"I'm pretty sure the option is called `…`."** Pretty-sure is a doubt with no resolution. Fetch.
- **Implementing against `lib@latest` docs while the repo is on `lib@1.4`.** The diff will look right and fail at runtime. Match version.
- **Pasting full doc pages as context.** Trim — quote the relevant section, cite the URL. Past a few KB the next turn pays for noise.
- **Citing a blog post as authority.** Blog posts are pointers, not sources. Find what they cite, cite that.
- **Skipping the citation comment.** Six months later, no one knows whether the integration was guess-built or verified. Cite or it didn't happen.
- **Generalizing from one example.** A vendor's "getting started" snippet is one path through the API; the production path may differ. Verify the production path against the reference.

</anti_patterns>

<verification>

The integration is source-driven when:

- [ ] At least one canonical source URL or on-disk path is named in the diff or `decision_log[]`.
- [ ] The cited source's version matches the installed version (or the mismatch is acknowledged).
- [ ] Function signatures, parameter names, error shapes, and defaults in the code match the source — no guesses.
- [ ] A one-line quote-to-prove from the source lives in `decision_log[]` with a URL or path.
- [ ] If a derivative (blog / SO / AI summary) pointed the way, the official source it pointed at is the one cited — not the derivative.

</verification>

<success_criteria>

- [ ] First-pass review does not flag "this method does not exist" / "wrong arg order" / "this option is named differently".
- [ ] When the dependency upgrades, the citation tells the next agent what to re-check.
- [ ] No integration ships against unverified recall.
- [ ] Specs / RFCs are followed by name and version, not by vibe.

</success_criteria>
