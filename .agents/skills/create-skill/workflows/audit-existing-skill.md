# Workflow: Audit an Existing Skill

Grade a skill against the full quality bar. Outputs a specific, actionable report — not a vibe check.

## Required reading

1. `references/anatomy.md` — the spec the skill must satisfy
2. `references/anti-patterns.md` — the catalogue of what to flag
3. `references/failure-modes.md` — the diagnostic vocabulary

## Process

### Step 1 — Locate and load the skill

```bash
# Global skills
ls ~/.claude/skills/ 2>/dev/null
ls ~/.agents/skills/ 2>/dev/null

# Project-local
ls .claude/skills/ 2>/dev/null
ls .agents/skills/ 2>/dev/null
```

Read the entire skill: `SKILL.md` + every `workflows/*.md` + every `references/*.md` + every `scripts/*` + every `templates/*`. Don't audit from the SKILL.md alone — the rot is usually in the corners.

### Step 2 — Run the structural checklist

Mark each ✅ pass / ❌ fail / ⚠ warn:

**Frontmatter**

- [ ] `name:` present, lowercase + numbers + hyphens only, ≤ 64 chars, matches directory exactly
- [ ] `name:` does not contain `anthropic` or `claude` as reserved words
- [ ] `description:` present, ≤ 1024 chars, no XML tags
- [ ] `description:` written in third person ("Authors X", not "I author X" or "You can author X")
- [ ] `description:` states both **what** the skill does **and when** to use it

**Body**

- [ ] SKILL.md under ~500 lines
- [ ] All file paths use forward slashes
- [ ] Required tags or sections present (objective / purpose, body, success criteria)
- [ ] All XML tags (if used) properly closed
- [ ] Markdown headings or XML tags used consistently within a section (no mid-section style shifts)

**Router pattern (if multi-file)**

- [ ] Essential principles inline in SKILL.md (NOT in a separate file — they'd get skipped)
- [ ] Intake question present, asks exactly one round, doesn't fabricate `[User]` replies
- [ ] Routing table maps user responses → workflow files
- [ ] Every referenced workflow file exists
- [ ] Every referenced reference file exists
- [ ] References are one level deep from SKILL.md (no `SKILL.md → ref-a.md → ref-b.md` chains)

**Workflows (if present)**

- [ ] Each has a `required_reading` section listing references it loads
- [ ] Each has a step-by-step process section
- [ ] Each step ends on a **checkable** completion criterion
- [ ] Each workflow has its own success criteria

**Scripts (if present)**

- [ ] Each script has a usage comment at the top
- [ ] Scripts handle their own errors (no `open(path).read()` that punts to Claude)
- [ ] No hardcoded credentials or API keys
- [ ] Forward-slash paths
- [ ] Idempotent where the operation allows (safe to re-run)

### Step 3 — Run the content quality checklist

Walk the body section by section and flag:

| Failure mode | What to look for | Severity |
|---|---|---|
| **Sprawl** | Sections you could delete without changing the skill's behaviour | High |
| **Sediment** | Lines true once but stale now (dates, API endpoints, version numbers, framework idioms) | High |
| **Duplication** | The same meaning stated in two places — change one, the other goes wrong | High |
| **No-op** | Lines the model already obeys by default ("be thorough" when it's already thorough-ish) | Medium |
| **Vague completion criterion** | "Once you understand", "when appropriate", "make sure it's good" | High — invites premature completion |
| **Option paralysis** | A menu of approaches instead of a default + one escape hatch | Medium |
| **All-caps shouting** | MUST, NEVER, ALWAYS, CRITICAL used heavily without explained *why* | Medium — yellow flag for missing motivation |
| **Voodoo constants** | `RETRIES = 5` with no comment explaining why | Low |
| **Time-sensitive claims** | "As of 2024, the API supports…" | Medium — will go stale |
| **Deeply nested references** | `SKILL.md → advanced.md → details.md → examples.md` | High — Claude reads partially |
| **Vague triggers** | Description that doesn't list concrete user phrasings | High — undertriggering |
| **Inconsistent terminology** | Mixing "field" / "box" / "element" / "control" for the same concept | Medium |

### Step 4 — Run the triggering check

Even a structurally perfect skill is useless if Claude doesn't load it. Sanity-check the description:

1. Generate 3 should-trigger phrasings (one direct, one indirect, one near-miss in your favour)
2. Generate 3 should-not-trigger phrasings (adjacent domain, accidental keyword overlap, the *easy* negative)
3. If a real eval harness is available, run them; otherwise score them by reading the description aloud and asking "would Claude reach for this skill given the available_skills list and this query?"

Failures here go to `workflows/optimize-description.md`.

### Step 5 — Generate the report

Structure:

```
## Audit Report: <skill-name>

### Score: X / Y criteria passing

### Passing
- <list of passes — concise, one line each>

### Issues found (ordered by severity)

#### High-severity
1. **<issue name>**: <one-line description>
   Evidence: <quote the offending line or section>
   Fix: <specific edit to make>

#### Medium-severity
…

#### Low-severity
…

### Recommendation
<one paragraph: ship as-is / minor edits needed / significant rework needed>
```

Be specific. Quote the offending lines verbatim. Suggest fixes that are *concrete edits*, not "consider improving X".

### Step 6 — Offer to fix

Ask the user one question:

> Found N high-severity, M medium-severity issues. Want me to:
> 1. Apply all fixes
> 2. Review each fix one-by-one before applying
> 3. Stop here (just the report)

If fixing, apply changes one at a time and re-run the relevant checklist line after each. Don't batch — silent regressions hide in batches.

## Success criteria

Audit is complete when:

- [ ] Every file in the skill was read (not just SKILL.md)
- [ ] Structural checklist scored
- [ ] Content quality checklist scored with quoted evidence
- [ ] Triggering check run (formal or informal)
- [ ] Report delivered with specific fixes per issue
- [ ] User has chosen whether to fix and the chosen fixes are applied
