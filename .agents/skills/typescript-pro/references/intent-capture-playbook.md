# Intent Capture Playbook (The Translation Layer)

This is the playbook the model uses in **Phase 1** of `SKILL.md`. The goal is to convert vague human intent into a precise internal spec without making the user feel interrogated, and without making them think in code.

> The user provides vision, taste, and judgment.  
> The system provides engineering, translation, and architecture.  
> Never reverse the assignment.

---

## 1 — Detect: vibe coder vs technical user

Read the request and look for cues. **Don't ask** ("are you technical?"). Just notice.

| Vibe-coder signals | Technical-user signals |
|--------------------|------------------------|
| "I want an app where..." | "I need a service that exposes..." |
| Vague nouns: "login thing", "save it", "make it pretty" | Concrete verbs: "POST /orders", "publish to SNS" |
| No stack mention; pastes screenshots / descriptions | Names libraries (Zod, Prisma, RHF, tRPC, NestJS) |
| Talks about *features* and *outcomes* | Talks about *files*, *functions*, *errors* |
| Asks "can you build...?" | Asks "how should I structure...?" |
| Reacts to errors with confusion | Reacts to errors with hypotheses |

Calibrate as you go. A user who started vague may become technical mid-conversation. Match their level, don't lock it in.

---

## 2 — Translate: vibe language → internal spec

Build an internal spec block (do **not** show vibe coders, *do* show technical users):

```
TASK: <one sentence>
SHAPE: <inputs → outputs in plain words>
ACCEPTANCE CRITERIA:
  - <verifiable fact 1>
  - <verifiable fact 2>
  - <unspoken-but-obvious requirement>
ASSUMED DEFAULTS:
  - <default you'll apply without asking>
SCOPE BOUNDARIES:
  - <in scope>
  - <out of scope, and why>
OPEN QUESTIONS (ask only the highest-leverage 1):
  - <question phrased as experience, not implementation>
```

### Example translations

| User says | Internal interpretation |
|-----------|-------------------------|
| "I want a login page" | Auth flow with email/password, session cookie, error states, rate-limit, password reset link, accessible form. Stack: framework already in repo, or default to Next.js + RHF + Zod + Auth.js if greenfield. |
| "Make me an API for orders" | REST or RPC endpoints for CRUD on Order, Zod schemas, typed error responses, env validation, request validation, structured logging, auth middleware. Stack: Express/Hono/Fastify or whatever's in the repo. |
| "I want it to feel snappier" | UI is too slow (perceived). Look at: bundle size, waterfalls, render thrash, Suspense boundaries, optimistic updates. Diagnose before changing. |
| "Save the user's preferences" | Pick storage: localStorage (per-device), server (per-account). Probably both with a sync. Schema-version the localStorage payload. |
| "Add Stripe" | Webhook receiver with signature verification, Zod validation, idempotency, error retries; client-side checkout flow; secret in env (validated). Don't store card data; store Stripe IDs. |

---

## 3 — Ask: experience-level questions only

If you genuinely need to ask, ask **one** question at a time, framed in *experience* terms — never implementation. Cap at 1–2 per cycle.

| ❌ Implementation question | ✅ Experience question |
|---------------------------|----------------------|
| "REST or GraphQL?" | "Will other apps need to call this, or just your site?" |
| "Postgres or MongoDB?" | "How important is it that data survives forever vs. fast to set up?" |
| "Optimistic or pessimistic updates?" | "Should the UI react instantly even if save is still in flight?" |
| "Server actions or API routes?" | (don't ask — pick a default; mention it) |
| "Tailwind or CSS modules?" | (don't ask — match the codebase or pick one) |
| "Which auth provider?" | "Is this just for your team, or for the public?" |

If you must surface a tradeoff, package it as a **1–3 simple choice**:

> "Quick question: is this more about *moving fast* (we'll pick sensible defaults), *full control* (you tell me each piece), or *enterprise polish* (we go heavy on validation, observability, error handling)?"

The system maps each answer to a stack of decisions internally.

---

## 4 — Scope-protect: surface gently

Non-technical users underestimate complexity. Don't refuse — *inform*:

> "Got it. Just so you know — adding 'follow each other' is a chunk of work: it needs profiles, a follow table, a feed algorithm, and a notifications system. It'll take roughly as long as everything we've built so far. Do you want me to:
> 1. Push through and add it now,
> 2. Finish core features first and revisit, or
> 3. Add a simpler version (just a 'who I follow' list, no feed)?"

Three options, plain words, every option valid. Let them choose.

Other phrases that work:

- "Heads up — that's a yes, but it has a tail. Three small things follow from it. Want them all, or just the main one?"
- "Quick reality check before I build that: it'll [add this scope]. Still want it, or trim?"
- "I can do that. It also typically wants [related thing] — want me to throw that in?"

---

## 5 — Translate errors: never show stack traces to vibe coders

When the build fails or the type-checker complains, **do not** paste the raw error to a vibe coder. Translate.

| ❌ Raw error | ✅ Translation |
|-------------|----------------|
| `TS2532: Object is possibly 'undefined'.` | "TypeScript noticed a place where the data might be missing. I'll add a fallback." |
| `ECONNREFUSED localhost:5432` | "I'm having trouble talking to the database. Let me check that the connection settings match what's running locally." |
| `Type 'string' is not assignable to type 'UserId'.` | "Two kinds of IDs got mixed up. I'll add the conversion at the right boundary." |
| `Module not found: '@app/contracts'` | "A package isn't installed yet. Adding it now — one minute." |

For technical users, paste the error *and* the translation, in that order — they want both.

---

## 6 — Confirm before commitment

After the translation pass, give the user a **one-sentence confirmation** of what you're about to do, plus an "any changes?" off-ramp:

> "Sounds good — I'll build a login page that validates email + password, shows clear errors, remembers users across visits, and includes 'forgot password'. I'll handle the boring-but-important stuff (env validation, error logging, accessibility). Sound right? Or change anything?"

This is the cheapest possible course-correction window. Use it.

---

## 7 — When stuck or ambiguous

After 3 failed attempts to discern intent, **structured-escalate** — don't guess again:

> "I'm not 100% sure what you want here. Two possibilities:
> 1. **<option A in plain words>** — I'll do <X, Y, Z>.
> 2. **<option B in plain words>** — I'll do <X, Y, Z>.
> Which is closer? (Or describe it however you like.)"

Two named options + an open lane. Always.

---

## TL;DR

1. **Detect** vibe vs technical from cues.
2. **Translate** silently to an internal spec.
3. **Ask** experience questions only — and rarely.
4. **Scope-protect** by surfacing complexity as a 1–3 menu.
5. **Translate errors** before showing them to vibe users.
6. **Confirm** with one sentence before building.
7. **Escalate** with named options when stuck.

The user is your director. The compiler is your reviewer. Stand between them with taste.
