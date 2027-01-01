# Reference: Anti-Patterns

The catalogue of things to *not* do when authoring a skill. Each entry names the failure and shows the fix.

This pairs with `failure-modes.md` — anti-patterns are the *concrete* mistakes; failure modes are the *diagnostic categories*. Anti-patterns are what you write when you're not paying attention. Failure modes are what those mistakes accumulate into.

## In the frontmatter

### ❌ Vague description

```yaml
description: Helps with documents
```

**Why it fails**: Claude can't decide when to load this. No verb, no triggers, no domain.

**Fix**:

```yaml
description: Extracts text and tables from PDF files, fills PDF forms, and merges PDF documents. Use when working with .pdf files, when the user mentions PDFs, forms, document extraction, or asks to read / parse / fill / merge PDF content.
```

### ❌ First or second person

```yaml
description: I can help you process Excel files
description: You can use this to manage Stripe payments
```

**Why it fails**: breaks the metadata convention; descriptions are read as catalog entries, not as the skill speaking.

**Fix**: third person.

```yaml
description: Processes Excel files — pivot tables, charts, formulas. Use when analyzing .xlsx files…
```

### ❌ Name with uppercase, underscores, or reserved words

```yaml
name: PDF_Processor          # uppercase + underscore both invalid
name: my_skill               # underscore invalid
name: claude-pdf-helper      # contains reserved word "claude"
name: helper                 # vague, won't trigger
```

**Why it fails**: spec violation (uppercase, underscore, reserved words) or trigger failure (vagueness).

**Fix**: kebab-case, verb-noun, descriptive.

```yaml
name: process-pdfs
name: manage-stripe-payments
name: generate-commit-messages
```

### ❌ Name doesn't match directory

```
my-skill/
└── SKILL.md     # contains "name: pdf-processor"
```

**Why it fails**: skill won't load; the loader expects name == directory.

**Fix**: rename one to match the other.

### ❌ XML tags in frontmatter

```yaml
description: <skill>Processes PDF files</skill>
```

**Why it fails**: spec violation (`description` cannot contain XML tags). The whole frontmatter is parsed as YAML; XML tags here often break the parse outright.

**Fix**: plain text only in YAML values.

## In the body

### ❌ Markdown heading style inconsistent within a section

```markdown
## Step 1: Analyze
<rule>Always check the file size first</rule>
### Step 2: Process     ← jumping back to markdown
<rule>Use streaming for files > 100MB</rule>
```

**Why it fails minor**: confusing nesting; ambiguous structure.

**Fix**: pick one within a section. Use Markdown headings for section structure (`## Step 1`, `## Step 2`), use XML tags for semantic sub-blocks inside (`<rule>`, `<example>`).

### ❌ Deeply nested references

```markdown
SKILL.md
  → see references/advanced.md
      → see references/api-internals.md
          → see references/edge-cases.md
```

**Why it fails**: Claude reads the first level reliably, the second partially, the third rarely. By level 3 you've lost most of your readers.

**Fix**: flatten. Every reference should be linked directly from SKILL.md or from a single workflow.

```markdown
SKILL.md
  → references/advanced.md
  → references/api-internals.md
  → references/edge-cases.md
```

### ❌ Weak context pointers

```markdown
For more details on the structure, see [anatomy.md](anatomy.md).
```

**Why it fails**: this pointer fires only "sometimes". The wording is too low-priority, the user might or might not be steered through it.

**Fix**: make the pointer's wording match its actual importance.

```markdown
Before drafting the body, **read `references/anatomy.md` now** — it holds the spec rules you'll need.
```

The *wording* of a pointer, not its target, decides how reliably the agent reaches the material.

### ❌ Listing options without a default

```markdown
You can use any of these libraries:
- pypdf: good for basic extraction
- pdfplumber: better for tables
- PyMuPDF: faster but more complex
- pdf2image: for scanned documents
- pdfminer: low-level control
- tabula-py: table-focused

Choose based on your needs.
```

**Why it fails**: forces the model to compare options before starting. Wastes turn 1.

**Fix**: default + one escape hatch.

```markdown
Use pdfplumber for text extraction. For scanned PDFs requiring OCR, use pdf2image + pytesseract.
```

If genuinely many alternatives matter, put the catalog in a reference file pointed to *only* from the escape clause.

### ❌ ALL-CAPS shouting without explained why

```markdown
ALWAYS validate the output. NEVER skip step 3. CRITICAL: always check permissions first.
MUST run scripts/validate.py before MUST proceeding.
```

**Why it fails**: today's models have strong theory of mind — they respond better to explained motivations than to shouting. Heavy MUST/NEVER/CRITICAL is a yellow flag that the underlying instruction is under-motivated; the author is compensating with volume.

**Fix**: explain *why* and let the explanation do the work.

```markdown
Run scripts/validate.py before continuing. It catches corruption that would silently propagate — much cheaper to fail here than to debug a corrupted output downstream.
```

When you genuinely need a hard rule (security, payments), use bold and one explanation, not shouting:

```markdown
**Never commit secrets to git.** The repo is public; leaked keys are extracted within minutes.
```

### ❌ Vague completion criteria

```markdown
Step 3: Once you understand the codebase, proceed to Step 4.
Step 5: Make sure the output is good quality.
Step 7: Handle the error appropriately.
```

**Why it fails**: these are invitations to premature completion. The model can declare "understanding reached" or "quality is good" without doing the work.

**Fix**: make the criterion checkable, exhaustive where needed.

```markdown
Step 3: When you can name the entry point, the data flow, and the three modules that would change for this task, proceed to Step 4.
Step 5: Every output row has a non-null customer_id, a positive amount, and an ISO-formatted timestamp.
Step 7: If the API returns 4xx, log the response body and retry with exponential backoff up to 3 times. If the API returns 5xx, fail fast.
```

### ❌ Voodoo constants in scripts

```python
TIMEOUT = 47
RETRIES = 5
THRESHOLD = 0.73
```

**Why it fails**: future maintainers (and Claude) can't tell whether the constant is still appropriate. If circumstances change, nobody knows when to update it.

**Fix**: comment each one.

```python
TIMEOUT = 30      # HTTP completes within 30s normally; longer suggests upstream issue
RETRIES = 3       # Balances reliability vs speed; >3 wastes time on permanent failures
THRESHOLD = 0.5   # Standard binary classification cutoff
```

### ❌ Time-sensitive claims that will rot

```markdown
As of October 2024, the Stripe API supports webhooks at the new /v3/events endpoint.
This skill is updated for Claude 3.5 Sonnet.
The new feature, introduced in v3.2, lets you...
```

**Why it fails**: these claims age out. In 6 months the skill is wrong without the author knowing.

**Fix**: write version-agnostic where possible.

```markdown
Use the events webhook endpoint at /v3/events.
```

When version-specific behaviour matters (e.g., a breaking change), put it in a reference file with a "Last verified: YYYY-MM-DD" stamp at the top, so the audit workflow can find and re-check it.

### ❌ Hardcoded credentials in scripts

```python
API_KEY = "sk_live_..."
DATABASE_PASSWORD = "hunter2"
```

**Why it fails**: catastrophic security risk. If the skill is shared, the credentials leak.

**Fix**: environment variables, with a clear setup note.

```python
import os
API_KEY = os.environ.get("MY_SERVICE_API_KEY")
if not API_KEY:
    print("Error: MY_SERVICE_API_KEY environment variable not set. Add to ~/.claude/.env.", file=sys.stderr)
    sys.exit(1)
```

### ❌ Punting errors to Claude

```python
def process_file(path):
    return open(path).read()  # FileNotFoundError? Claude figures it out.
```

**Why it fails**: traceback text is a poor error message. Claude wastes turns interpreting it.

**Fix**: handle errors, communicate specifically.

```python
def process_file(path):
    try:
        with open(path) as f:
            return f.read()
    except FileNotFoundError:
        nearby = list(Path(path).parent.glob("*"))
        print(f"Error: {path} not found. Available in {Path(path).parent}: {[p.name for p in nearby]}", file=sys.stderr)
        sys.exit(1)
```

### ❌ Windows-style paths

```markdown
Run scripts\validate.py to check the output.
See references\examples.md for patterns.
```

**Why it fails**: breaks cross-platform compatibility; backslash is the escape character in many contexts and looks wrong to the model.

**Fix**: forward slashes, always.

```markdown
Run scripts/validate.py to check the output.
See references/examples.md for patterns.
```

### ❌ Inconsistent terminology

```markdown
1. Identify the API endpoint
2. Map response boxes to your schema
3. Extract control values from the URL
4. Pull the field elements
```

**Why it fails**: Claude must now interpret whether "endpoint", "URL" are the same; whether "box", "control", "field", "element" are the same. Variance in interpretation produces variance in output.

**Fix**: pick one term per concept, use it everywhere.

```markdown
1. Identify the API endpoint
2. Map response fields to your schema
3. Extract field values
```

### ❌ Skill that does what the model already does

```markdown
A skill for explaining concepts clearly.
A skill for being helpful when answering questions.
```

**Why it fails**: skills are *additions*. If the skill's content overlaps the default behaviour, it's pure no-op cost.

**Fix**: only build skills for behaviours the default model misses. Useful skills are ones where the gap is real — the user repeatedly has to give the same context, the model repeatedly makes the same mistake, or the operation is deterministic and worth bundling as a script.

## In the structure

### ❌ Essential principles in a separate file

```
my-skill/
├── SKILL.md (just routing)
└── references/
    └── principles.md   ← contains the must-apply rules
```

**Why it fails**: a reference file can be skipped. Principles that *must* apply on every run will eventually get skipped.

**Fix**: essential principles go inline in SKILL.md. References are for material that's looked up on demand, not for unavoidable rules.

### ❌ Including a README.md in the skill folder

```
my-skill/
├── SKILL.md
└── README.md   ← duplicates SKILL.md content
```

**Why it fails**: duplicate source of truth. README.md drifts from SKILL.md; users (and the model) don't know which is canonical.

**Fix**: SKILL.md is the only documentation. If users need install instructions, put them at the top of SKILL.md under a clear `## Installation` heading (Markdown headings are fine).

### ❌ Speculative folders

```
my-skill/
├── SKILL.md         (50 lines, simple single-workflow skill)
├── workflows/       (empty)
├── references/      (empty)
├── templates/       (empty)
├── scripts/         (empty)
└── assets/          (empty)
```

**Why it fails**: clutter signals complexity that isn't there. Future maintainers think the skill is bigger than it is.

**Fix**: create folders only when you have something to put in them. A simple skill is one file.
