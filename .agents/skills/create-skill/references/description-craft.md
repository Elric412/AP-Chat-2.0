# Reference: Description Craft

The description is the *only* part of a skill that's always in context. It's the entire surface Claude uses to decide whether to load the skill. This reference is the full method for writing one that triggers reliably without overtriggering.

## The two jobs

A description does exactly two things, and only those two:

1. **States what the skill does** — one capability sentence
2. **Lists when to use it** — concrete triggers, intents, contexts, phrasings

Everything else (how it works, structure, internals) belongs in the body, not the description. Every word in the description is paid for in always-loaded context — be ruthless.

## Anatomy of a great description

```
<verb-led what clause>. <when clause with intent categories>. <indirect-phrasing coverage>. <trigger word list>. <boundary clause if needed>.
```

### Example (this skill's own description, annotated)

> **Authors high-quality Claude Agent Skills from scratch and improves existing ones** — covers progressive-disclosure architecture, description triggering, evaluation-driven iteration, the router pattern, and the full vocabulary of skill design.
>
> ↑ *What clause: verb-led ("Authors"), one sentence of capability, third person.*
>
> **Use whenever the user wants to create / build / author / write a skill or SKILL.md, design an agent skill, package skill capabilities, draft skill frontmatter, organize references / scripts / templates / assets inside a skill, audit or grade a skill, fix a skill that fails to trigger, optimize a skill description, refactor a skill into the router pattern, or codify a recurring workflow into a reusable skill**
>
> ↑ *When clause: lists 10+ concrete intents, each genuinely distinct.*
>
> **— including indirect phrasings like "turn this into a skill", "make Claude better at X", "codify this process", or "save this as something Claude can reuse"**
>
> ↑ *Indirect-phrasing coverage: the user often won't say "skill" — list the ways they might describe the same intent.*
>
> **Trigger words: skill, SKILL.md, agent skill, claude skill, skill creator, skill description, audit skill, capture this workflow.**
>
> ↑ *Trigger word list: concrete keywords for retrieval matching.*

## The 7 rules

### 1. Lead with the verb

Front-load the description's leading word — the verb that names the skill's action. The first few tokens of the description do the heaviest work in invocation.

✅ "**Extracts** text and tables from PDF files…"
✅ "**Authors** Claude Agent Skills…"
✅ "**Generates** conventional commit messages from git diffs…"
❌ "This skill is designed to help with PDF extraction…" (verb buried)
❌ "A helper for…" (no verb — *helper* is a no-op)

### 2. Be pushy about triggering

The default failure mode of skill descriptions is **undertriggering**. Claude is generally cautious about loading skills — it errs toward handling tasks directly. If the description doesn't explicitly authorize the trigger, the skill stays cold.

Counteract by listing intents *explicitly*, including ones the user might phrase indirectly:

❌ Polite, narrow:
> "Creates landing pages."

✅ Pushy, broad:
> "Creates landing pages, marketing sites, hero sections, conversion pages, and one-pagers. Use whenever the user wants to build a website for a product launch, design a sign-up flow, write copy for a landing page, or mock up a hero section — even when they phrase it as 'make a website for X' or 'mock up a page for…' without saying 'landing page'."

### 3. Cover indirect phrasings

Real users don't speak in your skill's vocabulary. They say "turn this into a skill", not "invoke create-skill". A description that only triggers on direct keyword matches misses most real queries.

For every direct phrasing, list at least one indirect alternative:

| Direct | Indirect |
|---|---|
| "extract text from PDF" | "I need to pull the contents out of this report" / "can you read this PDF for me" |
| "create a skill" | "turn this into something Claude can reuse" / "codify this process" |
| "audit my code" | "review this for bugs" / "tell me what's wrong with this function" |

### 4. One trigger per intent, not synonyms of the same intent

A common bloat pattern: writing the same trigger three ways and calling it three triggers.

❌ Duplication (one intent, three rewordings):
> "…build features using TDD, develop with test-first methodology, asks for test-driven development…"

✅ Collapsed:
> "…build features using TDD…"

If a synonym actually changes the user-intent (e.g. "write tests" vs "write features test-first" are different), list both. If it's just a synonym for the same intent, pick one.

### 5. Add a boundary clause when overtriggering

If the skill fires on adjacent domains it shouldn't, add an explicit *not for* clause to push it away:

> "Authors Claude Agent Skills (not Claude prompts, not slash commands, not MCP servers — those are separate)."

This is rarely needed for a fresh skill but commonly needed during description-optimization rounds where overtriggering is the failure shape.

### 6. Include a trigger word list

Some implementations use keyword retrieval over descriptions, even when the underlying decision is model-driven. A concrete keyword list helps both modes:

> "Trigger words: skill, SKILL.md, agent skill, claude skill, skill creator, skill description."

Keep it short (5-15 words), concrete, and free of duplicates with the rest of the description.

### 7. Stay within 1024 characters

This is a hard spec limit. If you're at 1100, you must cut, not ship. The fastest cuts:

- Collapse synonym chains (rule 4)
- Drop identity content that's already in the body ("this skill uses progressive disclosure")
- Drop adjectives that don't change behaviour ("excellent", "comprehensive", "robust")
- Pull the trigger word list out of full sentences into a comma-separated tail

After cutting, verify the count.

## Description anti-patterns

| Anti-pattern | Example | Fix |
|---|---|---|
| **No when clause** | "Authors Claude Skills." | Add the trigger list |
| **First person** | "I can help you write skills." | Rewrite third person: "Authors skills." |
| **Second person** | "You can use this for skills." | Rewrite third person |
| **Vague verbs** | "Helps with skills." | Use a concrete verb (*Authors*, *Audits*, *Generates*) |
| **Pure jargon** | "Implements MCP skill compositional grammar via XML semantic structuring." | Translate to user language: what does the user *want*? |
| **Identity restatement** | "This skill is a skill for skills." | Cut — the model already knows it's a skill |
| **Time-sensitive** | "Updated for Claude 3.5 Sonnet (October 2024)." | Cut — will rot; if version-specific behaviour matters, put it in the body |
| **Bare commands** | "Process PDFs." | Add the *when*: "Use when the user wants to extract text or tables from PDF files…" |
| **Synonym chains** | "Creates, builds, authors, makes, develops…" | Pick one verb, list distinct *intents* instead |
| **Easy-only triggers** | "Use when the user says 'create a skill'." | Add indirect phrasings the user might actually use |

## Testing a description without an eval harness

If you don't have `claude -p` + a test workspace, you can still sanity-check a description.

Imagine yourself as Claude with only the `available_skills` block in context (just `name + description` for each skill). For each test query, ask:

1. **Is the intent in the description's when clause?** (Pass if yes)
2. **Are the user's keywords matched or implied?** (Pass if yes)
3. **Is the indirect phrasing covered if the user used one?** (Pass if yes, fail if no — even if (1) and (2) passed)

Score 6 queries (3 should-trigger, 3 should-not-trigger, including near-misses). If you can't get 6/6 by inspection, the description has structural gaps — go fix them before shipping.

For rigorous testing, see `workflows/optimize-description.md`.
