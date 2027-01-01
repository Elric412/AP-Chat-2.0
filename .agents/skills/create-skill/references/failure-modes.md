# Reference: Failure Modes

The diagnostic vocabulary for what goes wrong in skills. Use these names when auditing — naming the failure is the first step to fixing it.

Most skill problems aren't unique. They're instances of one of these patterns, with one of these cures.

## Premature completion

**Symptom**: A step ends before the work is genuinely done. The model's attention slips to *being done* rather than to the work.

**Why it happens**: A vague completion criterion lets the model declare done and move on. The pull forward (visible post-completion steps, or just the natural drift toward output) is stronger than the criterion's resistance.

**Diagnosis signals**:

- Step ends on phrases like "Once you understand…", "When appropriate…", "Make sure it's good"
- Output skips a sub-task that the prose mentioned but didn't bind
- The model produces a summary instead of doing the work ("Here's what I would do…")
- Different runs of the same skill end at noticeably different points

**Cures, in order of cost**:

1. **Sharpen the criterion (cheap, local)**. Replace "understand the codebase" with "name the entry point, the data flow, and the three modules that would change for this task". Replace "process appropriately" with "every input row either appears in output OR is logged to skipped.csv with a reason". This fix is cheap because it's a single-line edit. **Try this first, every time.**

2. **Make the criterion exhaustive** where it matters. "Every modified file accounted for" beats "produce a change list".

3. **Hide the post-completion steps (expensive, structural)** — only after sharpening has failed AND you've observed the rush. Split the workflow so later steps live in a different context (subagent dispatch, separate workflow file, user-invoked hand-off). Hiding only works across a real context boundary — inline references to "we'll handle X next" don't hide anything.

## Sprawl

**Symptom**: The skill is simply too long. Not because lines are stale (that's sediment) or repeated (that's duplication), but because there are too many of them — even when every one is unique and live.

**Why it matters**: Long bodies cost readability (the model wades through more before it can act), maintainability (every extra line is one more to keep accurate), and tokens. Attention thins across the excess.

**Diagnosis signals**:

- SKILL.md over ~500 lines without progressive disclosure
- The model skips sections when running the skill (often easy to see in transcripts)
- The user takes more than a minute to find a specific rule
- Adding a new feature requires touching a dozen sections

**Cures**:

1. **Push reference material behind pointers** — domain knowledge that not every branch needs goes to `references/`. Aim to halve SKILL.md.

2. **Split by branch** — if the skill has distinct user intents (create vs audit vs ship), each gets its own workflow file. SKILL.md becomes a router; the workflows hold the depth.

3. **Split by sequence** — a long linear workflow can become two workflows hand-off — the first finishes and tells the user to invoke the second. This also defends against premature completion by hiding post-completion steps.

4. **Delete what doesn't pull weight** — see no-op.

## Sediment

**Symptom**: Stale layers nobody removed. Old API endpoints, deprecated patterns, versions of libraries that don't exist anymore, references to tools that have been replaced.

**Why it happens**: Adding feels safe; removing feels risky. So lines accumulate and you have to core down through them to find what's live.

**Diagnosis signals**:

- The skill references library versions older than ~12 months without recent verification
- Code examples use patterns the framework has since deprecated
- Process steps reference tools the team stopped using
- The skill was last edited 6+ months ago and the domain it covers has moved

**Cures**:

1. **Run the verification workflow** — for each external claim (API endpoint, CLI flag, library pattern), check whether it's still accurate. Update what's wrong, delete what's gone.

2. **Adopt a pruning discipline** — every time the skill is edited, scan one nearby section for sediment and clear it. Continuous pruning beats periodic rewrites.

3. **Replace version-specific claims with version-agnostic ones** where possible — "use the form-fill API" beats "use the v3.2 form-fill endpoint at /api/v3/forms" (the first survives; the second rots).

## Duplication

**Symptom**: The same meaning stated in more than one place. Change one place, the other goes wrong. This is the violation of **single source of truth**.

**Why it matters**: Costs maintenance, costs tokens, inflates the prominence of the duplicated meaning past its real importance on the information hierarchy.

**Diagnosis signals**:

- The same rule appears in SKILL.md, in a reference, and in a workflow's required_reading
- Two reference files cover overlapping content with slightly different phrasings
- A success criterion is stated in both the workflow and SKILL.md's overall criteria
- Editing one section breaks another that quoted it

**Cures**:

1. **Pick the canonical home** — for each duplicated meaning, decide where it should live (typically the most specific scope: workflow > reference > SKILL.md for procedural rules; the reverse for universal principles).

2. **Delete the duplicates** — replace with pointers to the canonical home if needed, or just remove silently if the canonical home is obvious from context.

3. **Distinguish from intentional repetition of a leading word** — repeating *predictability* as a token is good (it's a leading word doing its job); repeating the *definition* of predictability in two places is duplication.

## No-op

**Symptom**: A line that changes nothing because the model already does that thing by default. You pay context tokens to tell the model what it would do anyway.

**Why it's invisible**: A no-op can be perfectly relevant — the line is about a real concern the skill cares about — but it doesn't *change behaviour*. It just sits there costing tokens.

**The test**: Does this line change the model's behaviour vs. the default? If you removed it, would anything be different?

**Examples**:

| No-op (default behaviour) | Why it's a no-op | Fix |
|---|---|---|
| "Be thorough" | Model is already thorough-ish | Either delete, or upgrade to a stronger leading word like *relentless* or *no-stone-unturned* — and *only* if you can name the specific thoroughness gap |
| "Make sure the output is high quality" | Model already aims for quality | Delete. If something specific is wrong, name *that* (e.g. "every output row has a non-null `customer_id`") |
| "Think carefully before answering" | Model already does this for hard prompts | Delete unless paired with a *specific* thing to think about |
| "Don't make things up" | Model already tries not to (the failure shape is different — overconfident plausibility, not gleeful fabrication) | Delete; replace with grounding rule: "ground every factual claim in provided context; flag gaps explicitly" |
| "Be helpful" | The default is to be helpful | Delete |

**This is model-relative, not reader-relative**. Two authors disagreeing over whether a line is a no-op disagree about the default. Settle it by running the skill, not by debate.

**The relationship to leading words**: a leading word too weak to beat the default *is* a no-op. The fix is a stronger word that passes the no-op test, not a different technique. "Relentless" beats "thorough" if and only if the model treats *relentless* as more demanding than its default thoroughness.

## Option paralysis

**Symptom**: The skill lists multiple equivalent approaches without a recommendation. The model has to compare them before starting.

**Diagnosis signals**:

- "You can use pypdf, or pdfplumber, or PyMuPDF, or pdf2image, or pdfminer…"
- Phrases like "depending on your needs" without saying how to decide
- The model spends turn 1 of a task researching which option to use

**Cures**:

1. **Pick a default + one escape hatch**. "Use pdfplumber. For scanned PDFs needing OCR, use pdf2image + pytesseract." That's it. If genuinely many alternatives exist, put the catalog in a reference file pointed to only from the escape clause.

2. **Match the default to fragility** — for fragile operations (security, payments, migrations), the default should be the most conservative option. For creative work, the default can be whichever you find most pleasing.

## Voodoo constants

**Symptom**: Magic numbers in scripts or instructions with no explanation.

**Examples**:

```python
TIMEOUT = 47    # Why 47? Why not 30 or 60?
RETRIES = 5     # Why 5? Why not 3 or 10?
THRESHOLD = 0.73  # Where does 0.73 come from?
```

**Cure**: comment every constant with the reasoning, even briefly.

```python
TIMEOUT = 30        # HTTP requests typically complete within 30s; longer suggests upstream issue
RETRIES = 3         # Three balances reliability (catches transient failures) vs speed (no long waits on permanent ones)
THRESHOLD = 0.5     # Standard binary classification cutoff; lower → more permissive, higher → more conservative
```

The bar is low — even a one-sentence comment lets the future maintainer (or Claude on a future invocation) decide whether the constant is still appropriate.

## Time-sensitive content

**Symptom**: Claims tied to specific dates, versions, or moments in time. These rot.

**Examples**:

- "As of October 2024, the Stripe API supports…"
- "This skill is updated for Claude 3.5 Sonnet"
- "Use the new endpoint introduced in v3.2"

**Cure**: write version-agnostic when possible. When version-specific matters (e.g., a breaking change), put it in a reference file with a verification date stamp at the top, so the audit workflow can find and update it.

## Hybrid heading / tag inconsistency (minor)

**Symptom**: A section mixes Markdown headings and XML tags for sibling structure within the same scope.

**Why it matters**: not much. This is a cosmetic concern in most cases. The bigger issue is when the inconsistency makes the structure ambiguous — e.g., is `<example>` inside this `## Step 2` or after it?

**Cure**: pick one within a section. Use Markdown headings (`##`) for section structure (Anthropic's official examples do this). Use XML tags (`<example>`, `<rule>`) for semantic sub-blocks inside sections. Don't mix at the same level.

## How to use this catalogue during audit

Walk the skill section by section and ask, for each:

1. Does any step have a vague completion criterion? → premature completion
2. Could I delete this section without changing the skill? → sprawl or no-op
3. Is anything here repeated elsewhere with the same meaning? → duplication
4. Is any claim version-specific or dated? → sediment or time-sensitive
5. Is any line one the model would obey by default? → no-op
6. Is any choice presented as a menu without a default? → option paralysis
7. Are constants explained? → voodoo constants

Name the failure mode by its leading word. Fix it. Move on.
