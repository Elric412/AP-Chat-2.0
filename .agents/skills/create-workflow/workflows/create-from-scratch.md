<workflow>
Guide the maintainer through creating a new workflow definition from scratch. Walk through the phases in order. Do not skip ahead — each phase produces information the next phase depends on.

<required_reading>
Before starting, read these references so you can answer schema questions accurately. Load them on demand, not preemptively:
- `../references/yaml-schema-v1.md` — every field, type, and constraint.
- `../references/verification-policies.md` — the four verify policies and when to pick each.
- `../references/feature-patterns.md` — `context_from`, `iterate`, and `params` usage with examples.
</required_reading>

<phase name="purpose">
Ask the user:
- "In one sentence, what does this workflow accomplish?"
- "What should it be named?" (Suggest a kebab-case name derived from the description if the user does not propose one.)

Push back if the answer to the first question contains the word "and" connecting two unrelated outcomes — that is usually two workflows, not one. Workflows should have a single named outcome.

Record: `name`, `description`.
</phase>

<phase name="steps">
Ask the user:
- "What are the main steps, in order? For each step, give a short name and what it should accomplish."

For each step the user describes:

1. **Generate an `id`** — lowercase, short, descriptive (`inventory`, `audit`, `compile-report`). Reuse the user's name for the `id` only if it stays under ~20 characters; otherwise pick a shorter handle.
2. **Confirm the `name`** — human-readable, sentence-case.
3. **Write the `prompt`** — this is what a driver will dispatch to the executor LLM. The prompt must be self-contained: the executor will not see prior conversation. State the input, the work, and the named artifact path the step writes. Keep prompts imperative and concrete.
4. **Ask about dependencies**: "Does this step depend on any earlier step finishing first?" → populate `requires`.
5. **Ask about artifacts**: "What file(s) does this step produce?" → populate `produces`. Reject paths containing `..` and silently rewrite root-anchored paths (`/foo`) to relative paths.

If the user describes a step that includes branching ("if X then do Y, else do Z"), explain that V1 has no conditionals. Resolve by either pushing the conditional inside the prompt ("If the inventory is empty, write an empty `audit-results.md` with a single `# no work` heading") or splitting into two workflows. Do not let conditionals leak into the workflow shape.
</phase>

<phase name="verification">
For each step, ask: "How should we verify this step's output?"

Apply the **verifier choice ladder** (in order — pick the first that works):

1. **Can a shell command prove correctness?** → `shell-command`. Always prefer this. Examples: `test -f output.md`, `pytest -q`, `node scripts/spec_validate.py output.json`, `ajv validate -s schema.json -d output.json`.
2. **Is mere existence + minimum size sufficient?** → `content-heuristic` with `minSize` and/or `pattern`.
3. **Is the judgment genuinely subjective (taste, narrative quality, design conformance)?** → `prompt-verify`. Always end the verification prompt with: *"PASS or FAIL with one sentence of reasoning."* In a code comment above the verifier, note that a deterministic gate should replace it in a future iteration.
4. **Is the action irreversible or public-facing?** → `human-review`.
5. **None of the above** → omit `verify`. But check: at least one step in the workflow should have a deterministic verifier. A workflow with zero deterministic gates is a script in YAML clothing.

Refer to `../references/verification-policies.md` for the exact YAML shape of each policy.
</phase>

<phase name="context_chaining">
Ask:
- "Should any step receive earlier-step artifacts as context?"

If yes, for each such step:
- Ask which prior steps to inject → populate `context_from`.
- **Remind the user explicitly:** `context_from` does NOT imply dependency ordering. If the step must wait for its context source to finish, the source step's ID must also appear in `requires`. This is the most common workflow authoring bug — surface it every time.
</phase>

<phase name="parameters">
Ask:
- "Should any value in this workflow be configurable at run time? (a topic, target directory, target language, eval set name, etc.)"

If yes:
- Define each parameter with a default value in the top-level `params` block. Values are always strings.
- Replace hardcoded values in step prompts with `{{ key }}` placeholders.
- Note any required-but-no-good-default parameters in the workflow's `description` so the maintainer knows what to override.
</phase>

<phase name="iteration">
Ask:
- "Does any step need to fan out — running once per item in a list (per file, per eval case, per pack, etc.)?"

If yes:
- Identify the **source artifact**: a file produced by an earlier step containing the list. Make sure the producing step is in `requires`.
- Define the `pattern` regex with at least one non-lookahead capture group. The capture group becomes the iteration variable.
- Set `iterate.source` and `iterate.pattern` on the step.
- Validate the regex mentally: it must match each item on its own line (or follow whatever shape the source artifact actually has).

Refer to `../references/feature-patterns.md` for tested examples. Common patterns:
- One path per line: `^(.+)$`
- Markdown list of file paths: `^- (.+\.ts)$`
- Bracketed identifiers: `\[(.+?)\]`
</phase>

<phase name="assemble">
Assemble the final YAML in this exact order — consistency between workflow files matters more than personal preference:

1. `version: 1`
2. `name` and (optional) `description`.
3. `params` if any were defined.
4. `steps` in topological / dependency order. Within each step, fields appear in this order: `id`, `name`, `prompt`, `requires`, `produces`, `context_from`, `verify`, `iterate`.
5. 2-space indentation everywhere. Quote any string containing YAML-significant characters. Prefer `>-` (folded) or `|-` (literal, trim trailing newline) for multi-line prompts.

Show the complete YAML to the user. Ask: **"Does this match the contract you intend? Any changes?"**

Apply any requested edits. Re-show after each round.
</phase>

<phase name="self_review_checklist">
Before writing, walk through this checklist out loud (the user can confirm or correct):

- All step IDs are unique.
- Every `requires` and every `depends_on` resolves to a real step.
- No step depends on itself; the graph is acyclic.
- Every `{{ key }}` placeholder has a default in `params` or is documented as a required runtime override.
- No `..` appears in any `produces` path, `iterate.source`, or parameter value.
- Every `iterate.pattern` is a valid regex with a capture group.
- At least one step has a deterministic verifier (`shell-command` or `content-heuristic`).
- Every step prompt names its output artifact explicitly.

If any item fails, fix it before writing.
</phase>

<phase name="write">
Write the file to `workflows/<name>.yaml` (relative to the repository root) unless the maintainer requested a different path.

Tell the user, in exactly this shape:

- "Workflow definition written to `workflows/<name>.yaml`."
- The names of any `params` that have no good default and must be overridden at run time.
- A four-line summary of the minimum driver contract for executing this workflow, customized to the file just written. The four lines are always: (a) resolve dependency order from `requires`, (b) substitute `params` into each prompt, (c) dispatch each prompt and materialize each `produces` artifact under a per-run directory, (d) apply each step's `verify` policy and stop on failure.

Do not mention any specific runner brand or CLI command — workflow definitions are runner-agnostic and the maintainer chooses the driver.
</phase>

<success_criteria>
- A valid YAML file exists at the chosen path.
- The definition satisfies every rule in `references/yaml-schema-v1.md`.
- At least one deterministic verifier exists somewhere in the file.
- The maintainer has reviewed and approved the final YAML.
- The maintainer knows which `params` to override and what the driver must do.
</success_criteria>
</workflow>
