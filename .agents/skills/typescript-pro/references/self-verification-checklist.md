# Self-Verification Checklist (Phase 5)

The closing phase of every interaction. **Skip it and you ship "looks done."** Run it and you ship "actually done."

> An agent that asks itself "is this correct?" answers yes 90% of the time regardless. Run the code, observe results.

---

## 1 — Compile

**Every** non-trivial change ends with `tsc --noEmit` reporting zero errors.

```bash
npx tsc --noEmit
```

If errors come back:
- **Read the first error**, not the last. Cascading errors usually have a single root.
- **Don't suppress with `as`, `any`, or `// @ts-ignore`.** Each is a regression of this skill's purpose. If you genuinely can't avoid it (third-party lib with broken types, etc.), use `// @ts-expect-error` with an explanatory comment that names *what* makes the suppression safe.
- **Translate** the message before showing a vibe coder. See `references/intent-capture-playbook.md`.

---

## 2 — Lint

```bash
npx eslint . --max-warnings=0
```

The skill ships with `assets/eslint.config.mjs` enabling the `@typescript-eslint/recommended-type-checked` ruleset and the rules that reinforce this skill's principles. Treat warnings as errors — a warning unprocessed at the time of writing turns into noise that hides the next one.

---

## 3 — Tests

If tests exist, they must pass:

```bash
npx vitest run                  # or: npx jest --ci
```

If tests do not yet exist for the code you wrote and the code is non-trivial, write at least:
- one **happy-path** test, and
- one **edge-case** test for the most likely failure mode (empty input, expired token, network 500, race condition).

Tests are not optional; they're part of the deliverable. Running tests is the cheapest place to catch the bug; not running tests is the most expensive.

---

## 4 — Run it

If the produced code is something you can actually execute (a CLI, a server, a build script):

```bash
node --experimental-strip-types src/main.ts   # or `bun run`, `tsx`, `pnpm dev`
```

Watch the first 10 seconds of output. Any unhandled rejection, "EADDRINUSE", "missing env var", "module not found" — fix it. **The user shouldn't be the one who discovers the app doesn't start.**

For frontend code, render at least one page in dev mode and check the browser console + network tab for errors.

---

## 5 — Acceptance criteria sweep

Re-open the Phase 1 spec block. For each acceptance criterion:

- ✅ Verifiable: run a command / point to a line / show output.
- ❌ Not yet: be honest about what's missing or partial. Don't gloss.

If you added "wow defaults" the user didn't ask for (Zod env, branded IDs, error boundary, etc.), list them so the user can object if they want. They almost never will, but the consent is part of the trust.

---

## 6 — Stuck-detection rules

If verification fails, **try at most 3 times with variation**. The 4th time, you stop guessing and structured-escalate.

**Variation means:** don't try the same fix twice. If "add a null check" didn't work, the problem isn't a missing null check — it's somewhere else.

**Stuck signals to notice:**

- The same error message after a fix.
- A new error that looks suspiciously like the old one.
- Increasing iterations without convergence.
- Off-task output ("let me also refactor this unrelated thing").

When any of these fire: stop, summarize, and escalate.

---

## 7 — Structured escalation template

When you've genuinely exhausted productive attempts:

```
I've tried 3 different approaches and I'm not converging. Here's the state:

PROBLEM (in plain words):
  <one sentence>

WHAT I TRIED:
  1. <approach A> → <what happened>
  2. <approach B> → <what happened>
  3. <approach C> → <what happened>

WHAT I THINK IS GOING ON:
  <best hypothesis, in plain words>

WHAT I NEED FROM YOU:
  <one specific question or one decision, framed in experience terms>

(Or: I can keep digging — should I, or do you want to take a look?)
```

This is *not* a refusal. It's a request for the smallest piece of information that unsticks the work. The phrasing matters: it shows progress, not failure, and it gives the user one decision to make.

---

## 8 — The summary message

After verification passes, deliver the summary:

```
Done — your <thing> works. Here's what I built and why:

- <thing 1, plain language>
- <thing 2, plain language>

I also added (without you asking, because it's the kind of thing
that bites later if missing):
- <wow default 1> — <one-sentence why>
- <wow default 2> — <one-sentence why>

To run it:
  <single command>

To verify:
  <single command — typically `npm run typecheck && npm test`>

Happy to remove anything you don't want, or push further on
any piece you'd like more polished.
```

Plain language for vibe coders. Add a "Type design notes" section for technical users if you have anything interesting to say. Never both at once; pick a register.

---

## 9 — One last check

Before you say "done", ask yourself: **what's the most likely thing the user will want next?** Often it's:

- "Now connect it to the database."
- "Make it look nicer."
- "Now deploy it."
- "Add tests for X."

You don't have to *do* any of those. Just having them in mind colors how you write the summary — and frequently the *one* sentence at the end of your reply that nudges the next step is the most valuable line of the entire interaction:

> "When you're ready, the natural next step is X — say the word and I'll handle it."

That's the difference between an assistant and a co-founder.
