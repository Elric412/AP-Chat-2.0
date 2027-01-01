---
name: create-skill
description: >
  Authors high-quality Agent Skills from scratch and improves existing ones — covers progressive-disclosure architecture, description triggering, evaluation-driven iteration, the router pattern, and the full vocabulary of skill design (predictability, leading words, completion criteria, failure modes). Use whenever the user wants to create / build / author / write a skill or SKILL.md, design an agent skill, package skill capabilities, draft skill frontmatter, organize references / scripts / templates / assets inside a skill, audit or grade a skill, fix a skill that fails to trigger, optimize a skill description, refactor a skill into the router pattern, or codify a recurring workflow into a reusable skill — including indirect phrasings like "turn this into a skill", "make the agent better at X", "codify this process", or "save this as something the agent can reuse". Trigger words: skill, SKILL.md, agent skill, skill creator, skill description, audit skill, capture this workflow.
---

# Create Skill — Frontier Skill Authoring

This skill teaches the agent to build skills that **work** — that trigger reliably, execute predictably, and stay maintainable. It dogfoods every principle it teaches: it is itself a router skill, it uses progressive disclosure, it names its own leading words.

## Essential principles (always apply, every branch)

These are unavoidable — they govern every skill ever written, regardless of which workflow runs below.

### 1. Predictability is the root virtue

A skill exists to wrangle determinism out of a stochastic system. **Predictability** means the agent takes the same *process* on every run (the same output is not the goal — a brainstorming skill should predictably *diverge*). Every other principle below — conciseness, structure, evaluation — serves predictability.

### 2. Progressive disclosure is the architecture

Skills load in **three levels**:

| Level | What loads | When | Cost |
|---|---|---|---|
| **1. Metadata** (name + description) | Always in system prompt | Session start | ~100 tokens per skill — the *triggering* budget |
| **2. SKILL.md body** | When the agent decides skill is relevant | First reference | <5k tokens ideal — the *execution* budget |
| **3. Linked files** (references, workflows, scripts) | When body points to them | On-demand via bash | Effectively unbounded — the *depth* budget |

Push everything as far down the ladder as it will go without breaking. SKILL.md is the table of contents, not the textbook.

### 3. The description does two jobs — and only those two

The description is the *only* part of a skill that is *always* loaded. It must:

1. **State what the skill does** — one clear sentence of capability.
2. **List the triggers** — concrete phrases, intents, and contexts that should fire the skill, including indirect ones.

Everything else — how it works, structure, examples — belongs in the body. Write the description **pushy**: agents tend to undertrigger, so explicitly list the cases where it should fire, including indirect phrasing the user might use ("turn this into…", "make the agent better at…", "codify…"). Under 1024 characters, third person, no XML tags. See `references/description-craft.md`.

### 4. Match specificity to fragility

Match how prescriptive you are to how easy the task is to break:

- **Low freedom** (exact scripts, MUST/NEVER) — fragile operations (migrations, payments, security)
- **Medium freedom** (preferred pattern + escape hatch) — standard work (file processing, API calls)
- **High freedom** (principles, heuristics) — creative work (code review, writing, design)

Too rigid on creative work produces stilted outputs. Too loose on fragile work breaks things. See `references/patterns.md`.

### 5. Leading words anchor behaviour in the fewest tokens

A **leading word** is a compact concept already in the model's pretraining that the agent *thinks with* (e.g. *tracer bullets*, *fog of war*, *red* test, *tight* loop). Repeated as a token across the skill, it accumulates a distributed definition and pulls the right priors. Reach for an existing pretrained word before coining one — a made-up term recruits no priors and costs definition tokens. This skill's own leading words: **predictability, progressive disclosure, completion criterion, legwork, premature completion, branch, no-op, sprawl, sediment**. See `references/leading-words.md`.

### 6. Every step ends on a completion criterion

A **completion criterion** is the condition that tells the agent a step is done. Make it *checkable* (can the agent tell done from not-done?) and, where it matters, *exhaustive* ("every modified file accounted for", not "produce a change list"). A vague criterion invites **premature completion** — the rush — where attention slips to *being done* before the work actually is.

### 7. Hunt the failure modes

Before shipping, scan the skill for:

- **Sprawl** — too long even when every line is live (cure: progressive disclosure)
- **Sediment** — stale layers nobody removed (cure: aggressive pruning)
- **Duplication** — same meaning in multiple places (cure: single source of truth)
- **No-ops** — lines the model already obeys by default ("be thorough" when it already is; cure: stronger leading word like *relentless*, or delete)
- **Premature completion** — vague completion criteria letting steps end early

See `references/failure-modes.md`.

---

## Intake — what do you want to do?

Ask the user *exactly one* of these branches, then route. If the user already named their intent in the opening message, skip the question and go straight to the matching workflow.

| Branch | Workflow | When |
|---|---|---|
| **Create a new skill from scratch** | `workflows/create-from-scratch.md` | "I want to make a skill that…", "build me a skill for…", "turn this workflow into a skill" |
| **Improve / iterate an existing skill** | `workflows/iterate-and-improve.md` | "this skill isn't working well", "make my X skill better", user has a draft and wants critique + evaluation loop |
| **Audit an existing skill** | `workflows/audit-existing-skill.md` | "review this skill", "check if my skill follows best practices", "grade this skill" |
| **Optimize description for triggering** | `workflows/optimize-description.md` | "my skill doesn't trigger", "the agent isn't using my skill", "improve my skill description" |

If intent is ambiguous, ask one clarifying question — never fabricate a `[User]` response, never run two branches in parallel. Wait for the answer.

---

## Quick reference — skill anatomy

```
skill-name/                          # kebab-case, matches `name:` exactly
├── SKILL.md                         # required — frontmatter + body, <500 lines
├── workflows/                       # optional — multi-step procedures (FOLLOW)
│   └── *.md
├── references/                      # optional — domain knowledge (READ)
│   └── *.md
├── templates/                       # optional — output structures (COPY + FILL)
│   └── *.md
├── scripts/                         # optional — executable code (RUN, output enters context, code does not)
│   └── *.{py,sh,js,...}
└── assets/                          # optional — static files referenced in output (fonts, icons, schemas)
    └── *
```

**Frontmatter rules** (hard limits from the Agent Skills spec):

- `name`: ≤ 64 chars, lowercase + numbers + hyphens only, no `anthropic` / `claude`, **must match directory name**
- `description`: ≤ 1024 chars, non-empty, no XML tags, third person, **states what + when**

**Body rules** (recommendations, not hard limits):

- Under ~500 lines / 5,000 words for SKILL.md — split into references when it grows
- References one level deep from SKILL.md (deep nesting → the agent reads them partially)
- Forward slashes in paths, always
- Markdown headings (`## Step 1`) are fully supported by the Agent Skills spec and used in its official examples; XML tags (`<example>`, `<rule>`) are useful for semantic sub-blocks. Use whichever serves clarity — don't be dogmatic.

See `references/anatomy.md` for the exhaustive specification.

---

## Reference index

All references live in `references/` and are one level deep from this file. The workflows above declare which to load.

| Reference | Purpose |
|---|---|
| `anatomy.md` | Exhaustive spec: frontmatter rules, body rules, file layout, validation checklist |
| `description-craft.md` | How to write descriptions that trigger — pushy phrasing, branch coverage, near-miss avoidance |
| `progressive-disclosure.md` | The 3-level architecture, when to push content down the ladder, when to keep it inline |
| `leading-words.md` | The vocabulary — *predictability*, *legwork*, *premature completion*, *no-op*, etc. — and how to recruit pretrained ones |
| `failure-modes.md` | Diagnosing skills: sprawl, sediment, duplication, no-op, premature completion |
| `patterns.md` | Concrete patterns: router pattern, validate-fix-repeat loop, plan-validate-execute, scripts vs templates vs references, default-with-escape-hatch, examples pattern |
| `anti-patterns.md` | Pitfalls catalogue: vague descriptions, deeply nested refs, too many options, voodoo constants, time-sensitive content, `MUST`/`NEVER` over-use |

## Templates

| Template | Use for |
|---|---|
| `templates/simple-skill.md` | Single-file SKILL.md, under 200 lines, one workflow |
| `templates/router-skill.md` | Multi-workflow skill with intake + routing + references |

---

## Workflows index

| Workflow | Purpose | Required reading |
|---|---|---|
| `workflows/create-from-scratch.md` | Build a brand-new skill end-to-end | anatomy, description-craft, progressive-disclosure, patterns |
| `workflows/iterate-and-improve.md` | Eval-driven loop: draft → test → review → refine → repeat | failure-modes, patterns, leading-words |
| `workflows/audit-existing-skill.md` | Grade a skill against the full checklist | anatomy, anti-patterns, failure-modes |
| `workflows/optimize-description.md` | Raise trigger rate without overfitting | description-craft, anti-patterns |

---

## Success criteria for *any* skill produced by this skill

A skill is ready to ship when **all** of the following hold:

- [ ] **Frontmatter valid** — name matches directory (kebab-case), description ≤ 1024 chars, third person, includes both *what* and *when*
- [ ] **Description is pushy** — lists concrete triggers including indirect phrasings the user might say
- [ ] **Description tested** — at least 3 should-trigger and 3 should-not-trigger queries pass (informally if no eval harness is available)
- [ ] **Body under ~500 lines** — depth pushed into references where it earned its way down the ladder
- [ ] **No no-ops** — every line changes behaviour vs. the default; vague exhortations replaced by leading words or deleted
- [ ] **No sprawl, sediment, duplication** — checked explicitly during the final pass
- [ ] **Completion criteria are sharp** — each step or rule is checkable; exhaustive where it matters
- [ ] **Specificity matches fragility** — fragile ops get scripts/exact commands; creative ops get principles
- [ ] **Examples present where format matters** — input/output pairs, not just prose descriptions
- [ ] **Scripts (if any) handle their own errors** — no "let the agent figure it out" punts
- [ ] **References (if any) are one level deep** from SKILL.md, named for what they hold
- [ ] **Tested on a real task** — invoked end-to-end at least once, not just structurally valid

The skill is *not* ready merely because the structure is valid. Run it.
