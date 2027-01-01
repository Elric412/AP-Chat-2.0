---
name: {{kebab-case-name}}
description: {{Verb-led one-sentence what clause covering all branches.}} Use whenever the user wants to {{branch A intent}}, {{branch B intent}}, {{branch C intent}}, or {{indirect phrasings}}. Trigger words: {{comma-separated keywords}}.
---

# {{Skill Title}}

<!-- Router skill structure:
     - SKILL.md (this file): essential principles + intake + routing + indices
     - workflows/: one .md per branch with required_reading + process + criteria
     - references/: domain knowledge files loaded by workflows
     - templates/ scripts/ assets/: optional, add only when needed
-->

## Essential principles (always apply, every branch)

<!-- These bind every workflow below. Keep this section tight (3-7 principles).
     If a "principle" only applies to one branch, it's not essential — put it in that workflow. -->

### 1. {{Leading word — name the principle in a pretrained term}}

{{One paragraph explaining the principle. End with what it changes about the agent's behaviour.}}

### 2. {{Leading word}}

{{Explanation.}}

### 3. {{Leading word}}

{{Explanation.}}

---

## Intake — what do you want to do?

Ask the user *one* of these branches. If the user's opening message already named the intent clearly, skip the question and route directly.

| Branch | Workflow | When |
|---|---|---|
| **{{Branch A name}}** | `workflows/{{branch-a}}.md` | {{trigger phrasings, intents, contexts}} |
| **{{Branch B name}}** | `workflows/{{branch-b}}.md` | {{trigger phrasings}} |
| **{{Branch C name}}** | `workflows/{{branch-c}}.md` | {{trigger phrasings}} |

If intent is ambiguous, ask **one** clarifying question — never two in parallel, never fabricate a `[User]` response, wait for the actual reply.

---

## Quick reference

<!-- Compact reference info that's useful at any point in the skill. Tables, key terms, conventions. Keep brief. -->

{{Quick reference content — tables of key terms, conventions, syntax examples}}

---

## Reference index

All references are in `references/` and are one level deep from this file. Each workflow declares which it loads.

| Reference | Purpose |
|---|---|
| `{{ref-a}}.md` | {{what knowledge it holds}} |
| `{{ref-b}}.md` | {{what knowledge it holds}} |
| `{{ref-c}}.md` | {{what knowledge it holds}} |

## Templates (if used)

| Template | Use for |
|---|---|
| `templates/{{template-a}}.md` | {{output structure this template provides}} |

## Scripts (if used)

| Script | Purpose | Invocation |
|---|---|---|
| `scripts/{{script-a}}.py` | {{what it does}} | `python scripts/{{script-a}}.py <args>` |

---

## Workflows index

| Workflow | Purpose | Required reading |
|---|---|---|
| `workflows/{{branch-a}}.md` | {{what this workflow does}} | {{which refs it loads}} |
| `workflows/{{branch-b}}.md` | {{what this workflow does}} | {{which refs it loads}} |
| `workflows/{{branch-c}}.md` | {{what this workflow does}} | {{which refs it loads}} |

---

## Success criteria (universal — every branch must satisfy)

A {{skill name}} task is complete when:

- [ ] {{Universal criterion 1 — applies regardless of branch}}
- [ ] {{Universal criterion 2}}
- [ ] {{Universal criterion 3}}

<!-- Each individual workflow has its OWN success criteria in workflows/<branch>.md.
     This block here is what every branch must additionally satisfy. -->
