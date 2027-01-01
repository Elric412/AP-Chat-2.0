# Reference: Patterns

Concrete patterns for organizing skill content. Pick the pattern that fits your skill's complexity and the task's fragility — don't apply all of them to every skill.

## Pattern: Simple skill (single SKILL.md)

**When**: One workflow, ≤ ~200 lines, no domain knowledge that needs to be reused across paths.

**Shape**:

```yaml
---
name: my-skill
description: <what + when, with triggers>
---

## Objective
<one paragraph of what this skill enables>

## Quick start
<minimal working example or the first thing to do>

## Process
1. <Step 1 with checkable criterion>
2. <Step 2 with checkable criterion>
3. <Step 3 with checkable criterion>

## Success criteria
- [ ] <criterion 1>
- [ ] <criterion 2>
```

**When NOT to use**: when you find yourself wanting a second workflow file. That's the signal to upgrade to the router pattern *before* the simple skill bloats.

## Pattern: Router skill (multi-workflow)

**When**: Two or more distinct user intents need different procedures, or essential principles must load every time, or the skill is expected to grow.

**Shape**:

```yaml
---
name: my-skill
description: <what + when, with triggers covering ALL branches>
---

## Essential principles (always apply)
<rules that bind every branch — these are the unavoidable ones>

## Intake — what do you want to do?
<one question listing the branches>

## Routing
| Branch | Workflow |
|---|---|
| <intent A> | `workflows/a.md` |
| <intent B> | `workflows/b.md` |

## Reference index
<table of references and their purposes>

## Workflows index
<table of workflows and what each does>

## Success criteria
<universal — what every branch must produce to be done>
```

Each workflow file then has its own `required_reading`, process, and success criteria.

**Why essential principles go inline, not in a separate file**: a reference file can be skipped. The body of SKILL.md cannot. Principles that *must* apply every time live here.

## Pattern: Default + escape hatch (vs. option paralysis)

**When**: Multiple technically-valid approaches exist, but listing them all causes the model to research and compare before starting.

**Shape**:

> Use pdfplumber for text extraction:
>
> ```python
> import pdfplumber
> with pdfplumber.open("file.pdf") as pdf:
>     text = pdf.pages[0].extract_text()
> ```
>
> For scanned PDFs requiring OCR, use pdf2image + pytesseract instead.

**Why it works**: 95% of cases go through the default; 5% take the escape hatch. The model doesn't compare options — it follows the default unless the named exception triggers.

**When NOT to use**: when the choice genuinely depends on context the user must provide. Then ask once and route, don't write a paralysis menu.

## Pattern: Validate-fix-repeat

**When**: The skill produces output that can be programmatically validated, AND validation errors are recoverable.

**Shape**:

```
Step N: Apply changes
Step N+1: Run scripts/validate.py
  - Exit code 0 → continue
  - Exit code non-zero → read error message, fix, re-run validate.py
  - Only continue when validation passes
Step N+2: Continue with next step
```

**Why it works**: the model gets a deterministic, verbose error message it can react to specifically — not a vague "something failed". Verbose validator output ("Field 'signature_date' not found. Available: customer_name, order_total, signature_date_signed") lets the model fix in one cycle, where vague output ("Invalid field") would force guessing.

**Critical**: the validator script must produce errors specific enough to be actionable. See the validation rule below.

## Pattern: Plan-validate-execute

**When**: The end operation is fragile or irreversible (migrations, payments, deploys, destructive file ops). You want a plan you can verify before executing.

**Shape**:

```
Step 1: Analyze inputs and requirements
Step 2: Write changes.json with the full plan
Step 3: Validate the plan with scripts/validate_plan.py
  - Fix errors, re-validate, repeat
Step 4: Only when plan validates: apply with scripts/apply_changes.py
Step 5: Verify the actual changes match the plan
```

**Why it works**: the plan is cheap to iterate on; the execution is expensive (or destructive). Pull the iteration to the cheap side.

## Pattern: Checklist tracker (for long workflows)

**When**: ~5+ sequential steps that must be completed in order, with risk of skipping or losing place.

**Shape** — instruct the model to copy a checklist and check items as it goes:

```
Copy this checklist into the conversation and update as you complete each step:

Task progress:
- [ ] Step 1: <name>
- [ ] Step 2: <name>
- [ ] Step 3: <name>
- [ ] Step 4: <name>
- [ ] Step 5: <name>

Step 1: <details>
Step 2: <details>
...
```

**Why it works**: the visible checklist is a self-imposed completion criterion for the workflow as a whole, harder to ignore than a final summary check. It also enables resumption if the conversation is interrupted.

## Pattern: Conditional branching within a workflow

**When**: A workflow handles related variants (creation vs editing the same artifact, simple case vs complex case).

**Shape**:

```
Step 1: Determine the variant
  - Creating new content → follow Creation path (Steps 2A–4A)
  - Editing existing content → follow Editing path (Steps 2B–4B)

Creation path (2A): <steps>
Editing path (2B): <steps>
```

**When NOT to use**: when the variants are genuinely different enough that each deserves its own workflow file. The branching pattern is for variants that share most steps; if 80% of the steps differ, split into two workflows.

## Pattern: Examples over descriptions (when format matters)

**When**: The output has a format that's hard to describe precisely in prose (commit message conventions, code style, document structure).

**Shape**:

```
## Commit message format
Generate commit messages following these examples:

### Example 1
Input: Added user authentication with JWT tokens
Output:
  feat(auth): implement JWT-based authentication

  Add login endpoint and token validation middleware

### Example 2
Input: Fixed bug where dates displayed incorrectly in reports
Output:
  fix(reports): correct date formatting in timezone conversion

  Use UTC timestamps consistently across report generation

Follow this style: type(scope): brief description, then detailed explanation.
```

**Why it works**: examples convey nuances prose can't — exact spacing, capitalization, punctuation, tone, level of detail. The model pattern-matches more reliably from 2-3 examples than from a paragraph of style description.

**Rule of thumb**: 2-3 examples for moderate variation; 5+ when edge cases matter. Don't bloat with redundant examples.

## Pattern: Strict template (when structure must be exact)

**When**: Output must conform to a fixed structure used downstream (compliance reports, formal specs, regulated documents).

**Shape** — provide the template and require it:

```
ALWAYS use this exact structure:

# [Title]

## Executive summary
[1-2 paragraphs]

## Key findings
- Finding 1
- Finding 2
- Finding 3

## Recommendations
1. <recommendation>
2. <recommendation>
```

**When NOT to use**: when the output is exploratory or context-dependent. Then provide a *flexible* template ("here's a sensible default; adapt sections as needed") and trust the model.

## Pattern: Bundled script vs. inline code

**Use a bundled script when**:

- The same code would be re-derived across invocations
- The operation is deterministic and you want it exactly repeatable
- The validation/transformation is intricate and error-prone to rewrite
- The script's output is more useful in context than the script's code

**Use inline code in the skill when**:

- The code is short (under ~10 lines) and likely needs adapting per use
- It's an example, not an operation
- The model genuinely needs to see the algorithm to reason about it

**Critical for bundled scripts** — the script must handle its own errors:

✅ Good (handles, communicates, suggests):
```python
def load_file(path):
    try:
        with open(path) as f:
            return f.read()
    except FileNotFoundError:
        available = list(Path(path).parent.glob("*"))
        print(f"Error: {path} not found. Available files in {Path(path).parent}: {[p.name for p in available]}", file=sys.stderr)
        sys.exit(1)
```

❌ Bad (punts to Claude):
```python
return open(path).read()  # crashes; Claude must guess from the traceback
```

## Pattern: Verbose validation errors

When writing validator scripts, error messages must let Claude fix the issue in *one* cycle, not three.

**Levels of validation error quality**:

| Quality | Example | What Claude can do |
|---|---|---|
| ❌ Useless | `"Invalid"` | Guess randomly |
| ⚠ Bare minimum | `"Invalid field"` | Know it's a field, guess which |
| ✅ Specific | `"Field 'signature_date' not found"` | Know the exact field, but not what's valid |
| ✅✅ Specific + options | `"Field 'signature_date' not found. Available: customer_name, order_total, signature_date_signed"` | Pick the right field in one shot |
| ✅✅✅ Specific + options + suggestion | `"Field 'signature_date' not found. Did you mean 'signature_date_signed'? Available: customer_name, order_total, signature_date_signed"` | Apply the fix without thinking |

Aim for the third tier or better. The cost of writing the verbose version is paid once; the savings compound across every invocation.

## Pattern: Subagent dispatch (when premature completion can't be cured locally)

**When**: A step is irreducibly fuzzy (you've tried to sharpen the criterion and can't) AND you observe the model rushing past it because the next step is visible.

**Shape**: split the workflow into two, with a real context boundary between. The first finishes; the user (or a subagent) invokes the second. The next step is genuinely out of context, so it can't pull the current one short.

**Why this is a last resort**: it's structurally expensive (two workflows to maintain instead of one) and only works across a real context boundary — inline references to "we'll handle X next" don't hide anything from the model and don't help.

**Always try sharpening the criterion first.** Most premature-completion cases are sharpenable.
