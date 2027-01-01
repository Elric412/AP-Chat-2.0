# Workflow: Optimize a Skill Description for Triggering

The description is the *only* part of a skill that's always loaded. It's the entire surface area Claude uses to decide whether to consult the skill. This workflow raises the trigger rate without overfitting.

## Required reading

1. `references/description-craft.md` — the full method
2. `references/anti-patterns.md` — descriptions to avoid

## Why descriptions need their own workflow

Skill triggering is a classification problem the model solves on every turn: given the user's query and the list of available skills (each shown only as `name + description`), pick which to load. The description is the entire decision surface. If it's wrong, the rest of the skill never runs.

Two failure shapes:

- **Undertriggering** — the skill exists but Claude doesn't load it for queries it should handle. The description is too narrow, too vague, or too jargon-laden.
- **Overtriggering** — the skill loads on queries it shouldn't handle, wasting tokens or producing wrong outputs. The description is too broad, or it shares keywords with adjacent domains without distinguishing.

You optimize against both, with held-out data to prevent overfitting.

## Process

### Step 1 — Collect the current description and current behaviour

Read the skill's current description. Then collect at least two concrete failure cases from the user:

- *Undertriggering cases*: "I said X, expected the skill to load, it didn't"
- *Overtriggering cases*: "I said Y, the skill loaded but shouldn't have"

If the user has only one direction of failure, the optimization still works — you just generate the missing direction's eval queries yourself.

### Step 2 — Build an evaluation set (20 queries)

Quality of eval queries determines quality of the optimized description. Bad evals → bad description. Spend time here.

**8–10 should-trigger queries:**

- Mix formal and casual phrasings of the same intent
- Include cases where the user doesn't name the skill or the file type (indirect phrasing)
- Include realistic context: file paths, column names, company names, backstory — not abstract requests
- Include some lowercase / typo / abbreviation versions
- Include uncommon but valid use cases the skill should still cover
- Include at least one case where this skill *competes* with another skill but should win

**8–10 should-not-trigger queries:**

- The valuable ones are **near-misses** — queries sharing keywords with the skill but actually needing something different
- Adjacent domains that touch on what the skill does
- Ambiguous phrasings where a naive keyword match would fire but shouldn't
- ❌ Avoid easy negatives — "write a fibonacci function" as a negative for a PDF skill tests nothing

**Bad eval query** (too abstract):
> "Extract text from PDF"

**Good eval query** (concrete, with realistic context):
> "ok so my boss just sent me this xlsx file (its in my downloads, called something like 'Q4 sales final FINAL v2.xlsx') and she wants me to add a column that shows the profit margin as a percentage. The revenue is in column C and costs are in column D i think"

### Step 3 — Split into train and test

Use a **60 / 40 train-test split**. The train set drives revisions; the test set is held out so you don't overfit to the queries you're directly optimizing against.

Stratify by `should_trigger` — both train and test should contain a mix of positive and negative cases in roughly the original proportion.

If you only have 20 queries this is ~12 train / 8 test. That's the minimum that gives meaningful signal.

### Step 4 — Score the current description

For each query: would Claude trigger the skill given only its `name + description`?

If you have a real eval harness (e.g. `claude -p` with the skill installed in a test workspace), run each query 3 times — model behaviour is nondeterministic and a single run can mislead. Compute a trigger rate per query (0.0 to 1.0).

If you don't, score by careful reading. Imagine the `available_skills` block contains *only* this skill, and judge whether the description matches the query's intent. This is less reliable than the harness but better than nothing.

A query *passes* if its trigger rate matches `should_trigger` — a should-trigger query passes when its rate ≥ 0.5; a should-not-trigger query passes when its rate < 0.5.

### Step 5 — Diagnose the failures

For each failed train-set query, ask:

| Failure shape | Likely cause | Fix direction |
|---|---|---|
| Should-trigger query didn't fire | Description too narrow, missing the user's phrasing | Broaden — add the *class* of intent, not the specific words |
| Should-not-trigger query fired | Description too broad, or shares keywords with adjacent domain | Add a "not for" / boundary clause; sharpen what *kind* of thing this skill handles |
| Mixed (passes sometimes, not others) | Description is ambiguous on this case | Choose a side explicitly and write it in |

**Critical anti-overfit rule**: don't paste the failing query's specific keywords into the description. That fixes the query but doesn't generalize. Add the *category* the query represents.

❌ Bad fix (overfit): query was "make a brief on Q4 sales" → add "make a brief on Q4 sales" to description
✅ Good fix (general): query was "make a brief on Q4 sales" → description's *when* clause needs a *summarization* intent listed

### Step 6 — Apply the description-craft principles

Rewrite the description following `references/description-craft.md`. The short version:

1. **What clause** — one sentence, lead with the verb, third person
2. **When clause** — concrete intents and phrasings the skill should fire on
3. **Indirect-phrasing coverage** — list at least two indirect ways a user might describe the task without naming it ("turn this into…", "make Claude better at…")
4. **Trigger word list** — keywords for retrieval matching
5. **Boundary clause if needed** — "not for X" when overtriggering on Y is the failure
6. **Pushy phrasing** — Claude undertriggers by default, so list the cases explicitly
7. **Hard limits** — ≤ 1024 chars, no XML, no `anthropic`/`claude`, third person throughout

### Step 7 — Re-score on both train and test

Score the new description against both sets. Track:

- Train pass rate (the optimization target — should go up)
- Test pass rate (the generalization signal — should *also* go up; if it goes down while train goes up, you're overfitting)

### Step 8 — Iterate up to ~5 times

Repeat steps 5–7 up to 5 times. Stop when:

- Train and test both reach the threshold the user wants (typically ≥ 0.8 each)
- Three consecutive iterations don't move test pass rate (you've hit the description's ceiling)
- Train rises but test drops two iterations in a row (overfitting — revert to the previous version)

### Step 9 — Select by test score, not train score

Pick the description whose **test** pass rate was highest, even if a later iteration scored higher on train. Test is the generalization signal; train is the target. Optimizing for train without holding out is how skills end up brittle in production.

### Step 10 — Apply and report

Update the skill's `description:` field with the winner. Show the user:

- Before / after diff of the description
- Train and test scores per iteration
- Which iteration won and why

## Success criteria

Description optimization is complete when:

- [ ] An eval set of ~20 realistic queries was built, stratified positive/negative, with near-miss negatives
- [ ] Train/test split (60/40) was used to prevent overfitting
- [ ] At least one optimization round was run with diagnoses tied to failure shapes
- [ ] The selected description was chosen by **test** score, not train score
- [ ] Description is ≤ 1024 chars, third person, no XML, no reserved words
- [ ] Final description was applied to the skill's frontmatter
- [ ] User saw the before/after and the per-iteration scores
