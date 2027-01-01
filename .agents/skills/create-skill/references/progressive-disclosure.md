# Reference: Progressive Disclosure

The core architectural principle that makes skills scale. Every other structural decision (router vs simple, references vs inline, scripts vs prose) follows from this.

## The principle in one paragraph

Skills load information **in stages, only as needed**. The model sees a tiny metadata blob at startup; it reads the SKILL.md body only when it decides the skill is relevant; it touches deeper files only when the body points at them. This lets a skill bundle effectively unbounded depth (gigabytes of references, hundreds of scripts) without paying for any of it in context tokens until the moment it's used.

## The three levels

| Level | What | When loaded | Token cost | Cumulative on session start |
|---|---|---|---|---|
| **1. Metadata** | `name`, `description` | Always | ~100 tokens per skill | All installed skills × ~100 |
| **2. Body** | SKILL.md content after frontmatter | When the skill is triggered (Claude `cat`s the file via bash) | < 5,000 tokens (rec) | Only triggered skills |
| **3. Linked files** | references, workflows, templates, script outputs | When the body refers to them and Claude reads/runs them | Per-file, on-demand | Only what's actually reached |

### Level 1 — always in context

Every installed skill contributes its `name + description` to Claude's system prompt at session start. This is the **triggering budget**. There's a per-skill limit (1024 chars on description) and an observed combined-description budget (~15k chars across *all* skills) above which some skills get dropped.

What this means in practice:

- **Be ruthless about the description**. It's the most expensive prose in the skill on a per-character basis.
- **Don't install skills speculatively** — every installed skill costs context every turn, whether used or not.
- **A skill that triggers wrong is worse than no skill** — it costs context AND wastes its own body budget on irrelevant turns.

### Level 2 — loaded when triggered

When Claude decides to invoke a skill (based on Level 1 metadata matching the user's query), it reads the body of SKILL.md into context via a bash `cat`. This happens *once* per session per skill.

What this means in practice:

- **The body has ~5k tokens of budget**. Going over isn't a hard fail (Anthropic's recommendation is < 500 lines), but degrades quality — Claude skims long bodies.
- **Every line of the body competes for attention with every other line**. A 50-line skill where every line matters beats a 500-line skill where 80% is sprawl, even if the 500-line one has more correct rules.
- **Put always-applies content here, defer everything else**. This is where principles, intake/routing for routers, and quick-starts live. Patterns, examples, and depth go to Level 3.

### Level 3 — loaded on-demand

Linked files (references, workflows, templates) load only when the body explicitly points at them and Claude reaches for them. Scripts run via bash, returning only their output (code never enters context).

What this means in practice:

- **Depth is effectively free** — a skill can bundle a 10,000-line reference manual that costs zero tokens unless reached.
- **But reachability is *not* free** — every context pointer ("see references/X.md") in the body costs a few tokens AND mental load on the model to decide whether to follow it. Don't sprinkle pointers; place them deliberately.
- **Nesting kills reachability** — `SKILL.md → ref-A.md → ref-B.md` is a known failure mode: Claude reads ref-A but only skims (or skips) ref-B. **Keep all references one level deep from SKILL.md.**

## When to push content down the ladder

Push content from Level 2 (body) to Level 3 (linked file) when **at least one** of these is true:

1. **The content is only needed on some branches** — e.g. "details of the Stripe API" is needed only when the user wants Stripe operations; the body doesn't need it for non-Stripe paths.
2. **The content is reference material, not procedure** — definitions, examples, edge cases, full API catalogs.
3. **The content would push SKILL.md past ~500 lines** — split before that line, not after.
4. **The content rarely changes the agent's behaviour even when present** — examples that demonstrate a pattern already shown once.

Push **scripts**, not prose, when:

1. **The same code would be re-derived across invocations** — pure waste; bundle once.
2. **The operation is fragile** — file format conversions, signing, deployment, validation with verbose errors.
3. **The output is more useful than the code** — Claude needs to see the result, not the algorithm.

## When NOT to push content down

Keep content in the body (Level 2) when:

1. **Every branch needs it** — essential principles, validation rules that always apply. Pushing means some path skips it.
2. **It changes the agent's whole approach** — overarching philosophy or domain framing. The body is where "how to think about this domain" lives.
3. **It's tiny and self-contained** — a 10-line example used by every workflow doesn't earn a separate file; the file overhead exceeds the inlining cost.
4. **It's the routing logic itself** — the intake question and routing table must be in SKILL.md or the router pattern collapses.

## The reachability test

For every linked file: imagine running the skill on a real user task. Does the pointer in SKILL.md fire reliably at the right moment?

- **Reliably fires when needed?** Good — keep it.
- **Fires too often?** The pointer is too prominent. Hide it behind a conditional ("for advanced cases, see X") or merge the content back inline if it's universally needed.
- **Doesn't fire when needed?** The pointer is too weak or buried. Sharpen its wording — the *wording* of a pointer, not its target, decides when Claude reaches it. A must-read reference behind a weak pointer is a variance bug.

✅ Strong pointer (fires reliably):
> "Before drafting the body, **read `references/anatomy.md` now** — it holds the spec rules you'll need."

❌ Weak pointer (will get skimmed):
> "For more details on the structure, see [anatomy.md](anatomy.md)."

## Bundled resources: when each type pays off

| Resource type | Earns its place when… | Failure mode if misused |
|---|---|---|
| `references/` | Multi-workflow reuse OR depth > 500 lines | Bloat, partial reads on deep nesting |
| `workflows/` | Two+ user intents need different procedures | Mixing concerns when one would do |
| `templates/` | Output has consistent structure (specs, plans, reports) | Reinventing structure each invocation |
| `scripts/` | Same code repeats OR fragile-when-rewritten OR deterministic transform | Token waste + bugs from re-derivation |
| `assets/` | Static files referenced in output (fonts, icons, schemas) | None — cheap, low risk |

## The architecture in one sentence

**SKILL.md is the table of contents and the always-loaded rules. Everything else is the appendix you reach for when the chapter you're in tells you to.**
