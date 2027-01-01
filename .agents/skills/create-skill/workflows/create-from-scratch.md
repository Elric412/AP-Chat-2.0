# Workflow: Create a Skill From Scratch

End-to-end procedure for authoring a new skill that triggers reliably, executes predictably, and stays maintainable.

## Required reading

Load these before starting — they hold the rules and patterns this workflow relies on:

1. `references/anatomy.md` — the spec (frontmatter, body, file layout, validation)
2. `references/description-craft.md` — how to write a description that triggers
3. `references/progressive-disclosure.md` — when to push content down the ladder
4. `references/patterns.md` — concrete patterns (router, validate-fix-repeat, scripts, templates)
5. `references/leading-words.md` — the vocabulary every great skill uses

## Process

### Step 1 — Capture intent (do not skip this)

Before writing a line of SKILL.md, get explicit answers to these. Pull from the existing conversation first; only ask the user about gaps.

| Question | Why it matters |
|---|---|
| **What should this skill enable Claude to do?** | The objective — feeds into description *what* clause |
| **When should it trigger?** What user phrases / contexts / file types? | Feeds the description *when* clause and the trigger list |
| **What is the expected output?** A file, a refactor, a report, a series of edits? | Decides whether you need templates, scripts, or just prose |
| **What's the *fragility profile*?** Fragile (migrations, payments) → low freedom. Standard (file processing) → medium. Creative (writing, design) → high. | Decides specificity vs. principles |
| **Is the output objectively verifiable?** | Decides whether test cases / evals make sense, or whether human review is the only meaningful check |
| **Does this involve external APIs / CLIs that change?** | If yes, schedule re-verification; consider fetching current docs before drafting |
| **Where does it live?** Global (`~/.claude/skills/`) or project-local (`.claude/skills/`)? | Decides install path |

**Completion criterion**: you can write the description's *what* clause and *when* clause in one sentence each, from memory, without inventing detail. If you can't, ask one more clarifying round — never two questions in parallel, never a fabricated `[User]` reply.

### Step 2 — Decide structure: simple vs router

| Choose **simple skill** (single `SKILL.md`, no subdirs) when… | Choose **router pattern** (workflows/ + references/) when… |
|---|---|
| One workflow, ≤ ~200 lines | Two or more distinct user intents (create vs. audit vs. ship) |
| Small reference set, all inline | Shared domain knowledge across workflows |
| No essential principles that must not be skipped | Essential principles that *must* load every time |
| Output is a single artifact | Skill will likely grow over time |

Most production skills are routers. Most one-off skills are simple. When in doubt, start simple — you can upgrade with `workflows/audit-existing-skill.md` later.

### Step 3 — Draft the description first

The description is the *only* part of the skill that is always in context, so it's the part most worth perfecting. See `references/description-craft.md` for the full method; the short version:

1. **What clause** — one sentence, third person, what the skill does. Lead with the verb (Extracts, Authors, Generates).
2. **When clause** — explicit list of triggers: phrases, intents, file types, contexts. Be *pushy* — include indirect phrasings the user might use.
3. **Trigger word list** — concrete keywords for retrieval matching.
4. **Hard limits** — ≤ 1024 characters, no XML tags, no `anthropic` / `claude`, third person throughout.

**Check the character count immediately.** A description that's 1100 chars must be cut, not shipped.

**Completion criterion**: description fits under 1024 chars, contains both clauses, lists at least 5 concrete trigger phrases including at least 2 indirect ones, and survives the should-not-trigger near-miss test (you can name 2 queries that mention the same domain but should *not* fire).

### Step 4 — Draft the SKILL.md body

Pick the matching template:

- Simple → copy `templates/simple-skill.md`
- Router → copy `templates/router-skill.md`

Fill it in following these rules from `references/patterns.md`:

- **Lead with essential principles** if router pattern — they load every time
- **Use imperative voice** — "Extract X", not "You can extract X"
- **Provide a default with an escape hatch**, not a menu of options ("Use pdfplumber. For scanned PDFs needing OCR, use pdf2image + pytesseract")
- **Show examples where format matters** — input/output pairs beat prose descriptions
- **Sharpen every completion criterion** — checkable, exhaustive where it matters
- **Match specificity to fragility** — fragile ops get exact commands; creative ops get principles

Markdown headings (`## Step 1`) are fully supported and used in Anthropic's official examples. XML tags (`<example>`, `<rule>`) are useful for semantic sub-blocks. Don't dogmatically pick one; pick what serves clarity.

**Completion criterion**: SKILL.md is under ~500 lines; every section earns its place (no no-ops, no sprawl, no sediment); every step ends on a checkable criterion.

### Step 5 — Add bundled resources only when they earn their place

Don't create folders speculatively. Add each only when triggered:

| Folder | Add when | Cost of getting it wrong |
|---|---|---|
| `references/` | Domain knowledge multiple workflows need, OR depth that would push SKILL.md past 500 lines | Bloated SKILL.md, partial reads on deep nesting |
| `workflows/` | Two or more distinct user intents needing different references | Mixed concerns in one file, hard to maintain |
| `templates/` | Output has consistent structure across uses (plans, specs, reports) | Reinvented structure every invocation |
| `scripts/` | Same code would be rewritten across invocations, OR operation is fragile when re-derived (deploys, validators, deterministic transforms) | Token waste, inconsistency, bugs |
| `assets/` | Static files referenced in output (fonts, icons, schemas) | None — assets are cheap |

**Critical for scripts**: they run via bash, the *output* enters context but the *code* does not. This is why scripts beat inline code for deterministic operations: they save tokens AND they're reusable. But the script must handle its own errors — don't punt to Claude.

### Step 6 — Self-audit before testing

Walk the [success criteria checklist](../SKILL.md#success-criteria-for-any-skill-produced-by-this-skill) in SKILL.md. Then scan `references/failure-modes.md` and hunt explicitly for:

- **Sprawl** — any section you could delete without losing predictability?
- **Sediment** — any line that was true six months ago but isn't now?
- **Duplication** — any meaning stated in two places?
- **No-ops** — any line the model would obey by default? (Test: would removing it change behaviour?)
- **Vague completion criteria** — any step that ends on "understanding reached" or "appropriate handling"?

Delete or sharpen, don't rewrite. Most prose that fails the test should *go*, not get tightened.

### Step 7 — Test on a real task

Structural validity is necessary but not sufficient. **Invoke the skill end-to-end on at least one real task**, observing:

- Did the skill load? If not → description is undertriggering, fix per `workflows/optimize-description.md`
- Did Claude follow the intended path? If not → routing or intake is unclear
- Did the output meet the completion criteria? If not → criteria are vague or the workflow has gaps
- What did Claude *skip*? Skipped sections are signal — either they're no-ops (delete) or they're misplaced (move)

For skills with objectively verifiable output (file transforms, data extraction, code generation), draft 2-3 test prompts and consider running them. For subjective skills (writing style, design), human review is the only signal that matters.

### Step 8 — Iterate

The first version is rarely the right version. After at least one real-task test, switch to `workflows/iterate-and-improve.md` and tighten based on observed failures, not imagined ones.

## Success criteria

Skill creation is complete when:

- [ ] All 7 steps above completed in order (no skipping Step 1 or Step 7)
- [ ] Frontmatter valid: name matches directory, description ≤ 1024 chars with both clauses
- [ ] Body under ~500 lines
- [ ] Every step ends on a checkable completion criterion
- [ ] Self-audit pass: no sprawl, sediment, duplication, or no-ops found
- [ ] At least one real-task invocation succeeded
- [ ] User has been told: "It's working on the first task — expect to iterate based on real usage. Loop back here when you have observations."
