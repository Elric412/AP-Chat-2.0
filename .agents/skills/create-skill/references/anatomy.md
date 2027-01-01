# Reference: Skill Anatomy — The Specification

The complete spec for what a skill *is*, drawn from Anthropic's official Agent Skills documentation and the AgentSkills.io open standard. Hard limits are marked **(spec)**; recommendations are marked **(rec)**.

## Directory layout

```
skill-name/                          # the directory IS the skill
├── SKILL.md                         # required — the only required file
├── workflows/                       # optional — multi-step procedures
│   ├── workflow-a.md
│   └── workflow-b.md
├── references/                      # optional — domain knowledge files
│   ├── reference-a.md
│   └── reference-b.md
├── templates/                       # optional — output structures to copy + fill
│   └── template-a.md
├── scripts/                         # optional — executable code
│   ├── helper.py
│   └── deploy.sh
└── assets/                          # optional — static files used in output
    ├── icon.png
    └── style.css
```

**Install locations** (Claude Code / GSD conventions):

| Scope | Path | Available where |
|---|---|---|
| Global | `~/.claude/skills/<name>/` or `~/.agents/skills/<name>/` | Every session |
| Project-local | `.claude/skills/<name>/` or `.agents/skills/<name>/` | Only when working in that project; committable to version control |

`SKILL.md` filename is **case-sensitive** — `Skill.md` or `skill.md` won't be picked up.

## Frontmatter (YAML)

The YAML block at the top of `SKILL.md` is the *only* part always loaded in the system prompt at session start. Every other consideration about the description follows from this.

### Required fields

```yaml
---
name: kebab-case-name
description: What it does. When to use it.
---
```

### `name` — hard limits (spec)

- **≤ 64 characters**
- **Lowercase letters, numbers, hyphens only** — no underscores, no uppercase, no spaces
- **No XML tags**
- **Cannot contain reserved words**: `anthropic`, `claude`
- **Must match the skill directory name exactly** — `name: my-skill` requires the directory `my-skill/`

**Naming convention** (rec): use **verb-noun** form to clarify intent:

| Verb | Use for | Examples |
|---|---|---|
| `create-` | Authoring tools | `create-skill`, `create-landing-page`, `create-test-fixture` |
| `manage-` | Long-running services / resources | `manage-stripe`, `manage-aws-lambdas` |
| `setup-` | Configuration / integration | `setup-meta-tracking`, `setup-postgres` |
| `generate-` | Output generation | `generate-commit-message`, `generate-icon` |
| `process-` | Data transformation | `process-pdfs`, `process-csv-imports` |
| `build-` | Compile / assembly | `build-macos-app`, `build-changelog` |

**Bad names** (rec):
- ❌ `helper` — vague, no domain signal
- ❌ `utils` — generic, won't trigger reliably
- ❌ `pdf-stuff` — informal, no verb
- ❌ `PDF_Processor` — uppercase + underscore both invalid

### `description` — hard limits (spec) + recommendations (rec)

**Hard limits (spec):**

- **Non-empty**
- **≤ 1024 characters**
- **No XML tags**
- **No reserved words** (`anthropic`, `claude`)

**Recommendations (rec):**

- **Third person throughout** — "Authors X", not "I author X" or "You can author X". First-/second-person descriptions break the metadata pattern Claude expects.
- **States both what AND when** — the *what* tells Claude what the skill does; the *when* tells Claude when to load it. Either alone is insufficient.
- **Pushy** — Claude has a tendency to undertrigger. List specific intents and indirect phrasings the user might use. See `description-craft.md`.
- **Concrete triggers, not abstract category names** — "Use when working with Excel files, spreadsheets, or .xlsx files" beats "Use for data tasks".

**Combined description budget** (rec): there is an undocumented but observed combined-description budget (~15k chars total across *all* installed skills) above which some skills get dropped from context. Keep individual descriptions tight even though the per-skill limit is 1024 — the system-wide budget bites first when many skills are installed.

### Optional fields (some implementations support)

- `disable-model-invocation: true` — strips the description from the agent's reach, making the skill *user-invoked only* (typed by the human). Trades agent discovery for zero context load. Use for skills that should *never* fire autonomously.
- `compatibility:` — lists required tools or dependencies (rarely needed; usually documented in body instead).

## Body — the SKILL.md content

Everything after the second `---` closing the frontmatter.

### Recommendations (rec) — not hard limits

- **Under ~500 lines / 5,000 words** for the body. Long bodies cause Claude to skim or pick wrong sections. Split into references when approaching this limit.
- **Lead with the most important content** — for router skills, that's essential principles + intake. For simple skills, that's the quick-start example.
- **Headings**: Anthropic's official examples use Markdown headings (`## Step 1`). XML tags (`<example>`, `<rule>`, `<workflow>`) are also widely used and useful for semantic sub-blocks. Use whichever serves clarity within a given section — don't dogmatically pick one.
- **Forward slashes in paths**, always. Windows backslashes break cross-platform compatibility and look wrong to the model.
- **Imperative voice** — "Extract the text", not "You should extract the text". Saves tokens and reads as direct instruction.

### What goes in each level of progressive disclosure

| Where | Holds | Costs | Loads when |
|---|---|---|---|
| Frontmatter | `name`, `description` | Always-in-context (~100 tokens) | Session start |
| SKILL.md body | Principles, intake/routing for routers, quick-start for simple skills | One-shot at trigger (<5k tokens) | Skill is loaded |
| `references/*.md` | Domain knowledge, patterns, examples | Per-file at point-of-use | A workflow declares it in `required_reading`, or SKILL.md links to it |
| `workflows/*.md` | Step-by-step procedures for distinct user intents | Per-file at point-of-use | Router selects it |
| `templates/*.md` | Output structures to copy + fill | Per-file at point-of-use | A workflow points at it |
| `scripts/*` | Executable code | Output only (code never enters context) | A workflow tells Claude to run it |
| `assets/*` | Static files referenced in output | Whatever the format imposes | Used in output, not read into context |

### Scripts — the most underused lever

Scripts are special: when Claude runs `python scripts/extract.py`, the script's source code **never enters the context window** — only its stdout/stderr does. This means a 500-line validator costs zero context tokens but gives Claude a deterministic, verbose error message to react to.

Use scripts for:

- **Deterministic transforms** (format conversion, file munging)
- **Validation** (verbose errors with suggestions and available options)
- **Operations that would be fragile to re-derive each turn** (deploy, sign, encrypt)
- **Anything you'd want to be exactly repeatable**

Scripts must **handle their own errors** — never write `open(path).read()` that punts a `FileNotFoundError` to Claude. The script's error messages are the only context Claude gets back; they should be specific, actionable, and show available options:

✅ `"Field 'signature_date' not found. Available fields: customer_name, order_total, signature_date_signed"`
❌ `"Invalid field"`

## Validation checklist (use this verbatim before shipping)

**Spec-level (hard fails):**

- [ ] `SKILL.md` exists, capitalized exactly
- [ ] Opening `---` then YAML then closing `---` at the top
- [ ] `name:` and `description:` present
- [ ] `name` ≤ 64 chars, kebab-case-only, no reserved words, matches directory
- [ ] `description` ≤ 1024 chars, non-empty, no XML tags, no reserved words
- [ ] No file path uses backslashes

**Recommendation-level (warns):**

- [ ] Description in third person
- [ ] Description contains both *what* and *when*
- [ ] Description lists indirect / pushy trigger phrasings
- [ ] Body under ~500 lines
- [ ] References (if any) are one level deep from SKILL.md
- [ ] Scripts (if any) handle their own errors
- [ ] No hardcoded credentials in scripts
- [ ] Every step ends on a checkable completion criterion
