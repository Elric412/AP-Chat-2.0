---
name: {{kebab-case-name}}
description: {{Verb-led one-sentence what clause.}} Use when {{concrete intents, file types, contexts}}, including indirect phrasings like {{"X", "Y"}}. Trigger words: {{comma-separated keywords}}.
---

# {{Skill Title}}

<!-- Body recommendations:
     - Under ~500 lines total
     - Forward slashes in all paths
     - Imperative voice ("Extract X", not "You should extract X")
     - Markdown headings (##) or XML tags (<rule>, <example>) — pick what serves clarity; don't mix at the same level within a section
-->

## Objective

{{One short paragraph of what this skill enables Claude to do and why it exists. Don't restate the description — explain the underlying purpose. What problem does this solve that the default model can't do well?}}

## Quick start

{{The minimum viable example. If the skill produces output, show one. If the skill runs a process, show the first command. Get Claude productive in the first 10 lines.}}

```{{language}}
{{minimal working example}}
```

## Process

### Step 1 — {{Action verb + object}}

{{What to do, and why it matters. Use concrete language; avoid "appropriate", "as needed", "where it makes sense".}}

**Completion criterion**: {{a checkable condition — the agent can tell done from not-done without judgment}}.

### Step 2 — {{Action verb + object}}

{{What to do.}}

**Completion criterion**: {{checkable condition}}.

### Step 3 — {{Action verb + object}}

{{What to do.}}

**Completion criterion**: {{checkable condition}}.

## Patterns

<!-- Optional section: include input/output examples, common patterns, edge cases — but only if they change behaviour. Don't add examples for the sake of showing examples. -->

### Example 1

Input:
```
{{example input}}
```

Output:
```
{{example output}}
```

### Example 2

Input:
```
{{example input}}
```

Output:
```
{{example output}}
```

## Anti-patterns

<!-- Optional: name 2-4 mistakes Claude tends to make on this task and how to avoid them. Use this when you've observed a specific failure pattern; don't speculate. -->

- **{{Anti-pattern 1}}** — {{why it fails}} → {{what to do instead}}
- **{{Anti-pattern 2}}** — {{why it fails}} → {{what to do instead}}

## Success criteria

The skill is done with the user's task when:

- [ ] {{Checkable criterion 1 — tied to the deliverable, not the process}}
- [ ] {{Checkable criterion 2}}
- [ ] {{Checkable criterion 3}}

<!-- Tips on filling this in:
     - "User confirms it's good" is NOT a good criterion (subjective, unverifiable)
     - "Output file exists and is non-empty" is OK but weak
     - "Every input row appears in output OR is logged to skipped.csv with a reason" is strong (exhaustive + checkable)
     - Match the criterion's specificity to the skill's fragility
-->
