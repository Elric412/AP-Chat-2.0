# Workflow: Iterate and Improve a Skill

The eval-driven loop that turns a working draft into a production skill. Most skills get better through iteration, not first-shot perfection.

## Required reading

1. `references/failure-modes.md` — what to hunt for in transcripts and outputs
2. `references/patterns.md` — replacement patterns when something's broken
3. `references/leading-words.md` — sharper words to replace vague exhortations
4. `references/anti-patterns.md` — what *not* to add when fixing

## The core loop

```
  ┌─────────────────────────────────────────────────┐
  │                                                 │
  ▼                                                 │
draft → run on test prompts → review outputs ──────►│
                ↓                                   │
        observe + diagnose                          │
                ↓                                   │
        targeted edit (small)                       │
                └───────────────────────────────────┘
```

Small, frequent iterations beat large, infrequent rewrites. Each cycle should isolate cause and effect — change one thing, observe the delta.

## Process

### Step 1 — Establish what "better" means

Before changing anything, write down the *specific* failure you observed. Skip this and you'll fix imagined problems.

Acceptable signals:

- "On test prompt 3, Claude wrote a custom OCR script instead of using the bundled `extract.py`" → bundling exists but isn't being reached
- "Claude undertriggered on phrasings like 'turn this Word file into a brief'" → description gap
- "Claude rushed past Step 2 and produced output missing the validation pass" → premature completion (Step 2 criterion is vague)

Unacceptable signals:

- "It feels off" → not actionable; observe more
- "It's not good enough" → not actionable; define enough

**Completion criterion**: you can name the failing test prompt(s), the observed behaviour, and the hypothesis about *why* the skill produced it. No hypothesis → no edit.

### Step 2 — Generalize from the feedback

This is the single most important habit. Skills are written once and used a million times across prompts you'll never see. If you fix only the specific failing test, you overfit — the skill works for those examples and breaks on real users.

**The discipline**: for every observed failure, ask "what *class* of prompt would have the same problem?" Edit for the class, not the instance.

| Observed failure | Overfit fix (bad) | Generalized fix (good) |
|---|---|---|
| Test prompt asked for "a brief", Claude wrote a long report | Add "If user says 'brief', write ≤ 300 words" | Add a length-matching principle: "match output length to the user's framing — *brief*, *summary*, *deep dive* are calibration cues" |
| Test prompt mentioned "Acme Corp", Claude invented details | Add "Never invent details about Acme Corp" | Add a grounding principle: "ground every factual claim in provided context; flag gaps explicitly rather than filling them" |
| Claude skipped the validation step | Add "ALWAYS run validation" in all caps | Sharpen the validation step's completion criterion ("Validation script exits 0 with no warnings") + put it as a checkable bullet, not a paragraph |

ALL-CAPS shouting (ALWAYS, NEVER, CRITICAL) is a yellow flag. Today's models have strong theory of mind — if you find yourself shouting, the underlying instruction is probably under-explained or under-motivated. Explain *why* it matters and the model will do the right thing.

### Step 3 — Keep the prompt lean

Read transcripts, not just final outputs. If the skill is making the model waste turns on unproductive paths — re-reading the same reference, hesitating between two patterns, writing helper code it could have invoked — *delete* the parts of the skill causing it.

Counter-intuitive but reliable: when a skill misbehaves, the fix is often subtraction, not addition.

**Symptoms that indicate subtraction**:

- Claude reads the same reference twice in one run → that reference is too long; split it
- Claude writes a helper script across multiple test cases → bundle it as `scripts/X`; delete the prose instructions
- Claude hesitates between two approaches before picking → the skill offers too many options; pick a default with one escape hatch
- Claude restates the skill back at you before acting → too many no-ops in the body; the model is performing thoroughness

### Step 4 — Bundle repeated work into scripts

If three test cases each had Claude writing a similar `create_docx.py` or `build_chart.py`, that's a strong signal the skill should bundle the script. Write it once, put it in `scripts/`, point the skill at it.

Wins compound: every future invocation skips the code generation step, the script's behaviour is deterministic across runs, and you save tokens.

### Step 5 — Sharpen completion criteria, don't add MUSTs

When a step ends early or sloppily, the cheap fix is to **sharpen the criterion** — make it checkable, make it exhaustive where it matters. Only after that fails do you reach for the heavier tool of *hiding the next step* by splitting it into its own context (subagent, separate workflow file).

| Vague criterion (premature completion bait) | Sharpened |
|---|---|
| "Once you understand the codebase" | "Once you can name the entry point, the data flow, and the three modules that would change for this task" |
| "Process the data appropriately" | "Every row from the input CSV either appears in the output OR is logged to `skipped.csv` with a reason" |
| "Make sure the output is high quality" | (delete — this is a no-op; the model already aims for quality. If something specific is wrong, name *that*) |

### Step 6 — Verify the edit didn't regress

Re-run *every* prior passing test prompt, not just the one you fixed. The trade-off cost of an aggressive edit is silent regression elsewhere. If you have an eval harness, this is automatic; if not, run them by hand.

### Step 7 — When to stop

Stop when:

- The user says the skill is good enough for their workload
- Three consecutive iterations produced no measurable improvement
- The remaining failures are in cases the skill explicitly does not cover (write that boundary into the description so it stops triggering on them)

Do not stop when:

- The output isn't perfect on every test (perfection on the test set ≠ generalization)
- You've added a new MUST but haven't observed the underlying behaviour change
- The skill passes the structural audit but you haven't actually invoked it on the failing case again

## Quantitative evaluation (when available)

If the environment supports parallel subagents and evals:

1. Snapshot the current skill before editing (`cp -r skill/ skill-snapshot/`)
2. Spawn with-skill and baseline runs in the same turn for each test prompt
3. Grade objectively-verifiable assertions programmatically; let humans review subjective ones
4. Compute pass rate, tokens, time per configuration with mean ± stddev across runs
5. Treat the snapshot as baseline for the next iteration

If the environment doesn't (no subagents, no display, etc.): run test prompts inline, one at a time, and rely on qualitative human review. The eval harness is a nice-to-have; the *loop* is the essence.

## Success criteria

This workflow's cycle is complete when:

- [ ] At least one specific observed failure was named (with hypothesis)
- [ ] The edit addressed the *class* of failure, not the specific instance
- [ ] No new ALL-CAPS shouting was added
- [ ] Prior passing test cases still pass (no silent regression)
- [ ] The user knows whether to keep iterating or stop
