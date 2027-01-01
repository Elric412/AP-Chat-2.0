# Reference: Leading Words

A **leading word** is a compact concept already in the model's pretraining that the agent *thinks with* while running the skill. Repeated across the skill as a single token (never as a sentence), it accumulates a distributed definition and anchors a whole region of behaviour in the fewest possible tokens.

Leading words are the single highest-leverage technique in skill authoring. They're how 30 lines of careful prose collapses into one well-chosen pretrained word.

## Why they work

The model already holds rich priors around well-worn pretrained concepts: *tracer bullets*, *fog of war*, *red* tests, *tight* loops, *legwork*, *lesson*. Each of these names a *cluster* of behaviour the model already knows.

When you use one in a skill, you recruit those priors for free — no definition tokens needed. When you *repeat* it as a token across the skill, attention amplifies: every time the word appears, the model reaches for the same cluster of behaviour. The result is **predictability** in the fewest tokens.

Coining your own works *if* you define it clearly, but a made-up word recruits no priors — you pay in definition tokens what a pretrained word gives free. **Always reach for an existing pretrained word first.**

## How they serve predictability twice

### In the body — anchors execution

The word names a region of behaviour the model should keep entering. Every time it appears in the skill, the model retrieves the cluster and acts inside it.

Example: a TDD skill that uses *red* and *green* as leading words. The model thinks "is the loop red?" (is there a failing test?) on every iteration — far sharper than "verify the test is in a failing state". The pretrained word collapses a check into a binary state the model can name.

### In the description — anchors invocation

When the same word lives in the user's prompts, the team's docs, and the codebase, the agent links that shared language to the skill and fires it more reliably. The triggering word and the execution word being the *same* word doubles its leverage.

Word the description with the leading words **the user actually uses** when they want the skill, not the words the skill author finds elegant. If your team says "spike" but the description says "exploratory implementation", the skill won't fire on team queries.

## Leading words used in this skill

These are the words that anchor this skill's behaviour. They appear throughout SKILL.md and the workflows, building distributed definitions as they accumulate.

| Word | What it names | Where it bites |
|---|---|---|
| **Predictability** | The root virtue: same process every run, not same output | Skill purpose framing |
| **Progressive disclosure** | The 3-level loading architecture | Structure decisions |
| **Branch** | A distinct way the skill can be invoked | Router decisions, intake design |
| **Completion criterion** | The condition that tells the agent a step is done | Step design, premature-completion defence |
| **Legwork** | Within-step digging — reading files, exploring, gathering | Demanding criteria, fighting thin output |
| **Premature completion** | Ending a step before it's genuinely done | Diagnosis, criterion sharpening |
| **No-op** | An instruction the model would obey by default | Pruning, body trimming |
| **Sprawl** | Length itself, even when every line is unique and live | Splitting, pruning |
| **Sediment** | Stale layers that accumulate without removal | Auditing, pruning |
| **Duplication** | The same meaning in more than one place | Single source of truth enforcement |
| **Single source of truth** | The one authoritative place a meaning lives | Refactoring, change discipline |

## Generating your own leading words for a new skill

Step 1: **List the behaviours you want the skill to predictably anchor on.** Verbs and states.

Step 2: **For each, search your priors for a pretrained word that names it.** Try idiom, military, sports, science, programming culture. The richer the priors, the better.

Step 3: **Apply the no-op test.** Would using this word change the model's behaviour vs. the default? If "be thorough" is the candidate but the model is already thorough-ish, the word is too weak — try *relentless*, *exhaustive*, or *no-stone-unturned*. A leading word that fails the no-op test isn't a leading word, it's noise.

Step 4: **Use the word consistently.** Once you pick *tracer bullet*, every instance of partial-implementation-as-direction-finder gets that word — never *spike*, *prototype*, or *POC* for the same concept. Inconsistency reverses the benefit.

Step 5: **Use it in the description if it triggers invocation.** If the skill is about TDD and your team says "red-green refactor", put *red-green* in the description. The shared word doubles as discovery hook and execution anchor.

## When *not* to invent

If no pretrained word fits a concept you want to anchor, **don't coin one for the sake of it**. A coined term you define in a sentence costs more tokens than just writing the rule out — *and* the model has to translate the coined term back to behaviour every time it appears. You're paying twice.

Coin only when:

1. The concept is genuinely novel and you'll use it more than five times in the skill
2. There's no pretrained word that fits — you've searched and come up empty
3. You can define it in under 20 words and you place that definition once, prominently

Examples of legitimate coining (from external skills):

- `tracer bullet` — pretrained from *The Pragmatic Programmer*, names "narrow end-to-end implementation as direction-finder"
- `fog of war` — pretrained from games, names "hide post-completion steps so attention doesn't slip"
- `tight loop` — pretrained from programming, names "fast, deterministic, low-overhead"

Notice: all are *recruited*, not coined. They lived in pretraining first.

## The single sharpest leading-word habit

When you find yourself writing a phrase like:

> "be fast, deterministic, and have low overhead"

Stop. That's three adjectives doing the work of one pretrained word. Replace with:

> "make the loop **tight**"

You save tokens AND get a sharper hook. Every time *tight loop* appears later in the skill, the model retrieves the same cluster.

Hunt for these collapse opportunities everywhere. They're abundant in any skill that's been added to without pruning. The collapse rule of thumb:

> A triad of adjectives, or a sentence-long gesture at one idea, is a passage begging to collapse into a single pretrained token.
