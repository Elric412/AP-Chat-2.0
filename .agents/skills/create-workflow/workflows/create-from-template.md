<workflow>
Guide the maintainer through creating a workflow by adapting a template. Templates exist so the common 70% of a workflow is never authored from scratch.

<required_reading>
Read these on demand as you customize:
- `../references/yaml-schema-v1.md` — every field, type, and constraint.
- `../references/verification-policies.md` — the four verify policies.
- `../references/feature-patterns.md` — `context_from`, `iterate`, and `params` patterns.
</required_reading>

<phase name="choose_template">
List the available templates in `templates/`:

1. **`workflow-definition.yaml`** — Blank scaffold with every field shown as a comment. Best for: starting with the full schema visible and filling in the blanks.
2. **`eval-sweep.yaml`** — Inventory eval cases, fan out a run-and-grade across each one, compile a consolidated report. Demonstrates `iterate`, `shell-command` verification, `prompt-verify` for the rollup, and `params` for the eval target. Best for: any "run this check against every X" maintenance job.
3. **`style-pack-ingestion.yaml`** — Validate a new style-pack candidate, generate its profile card, and gate registration. Demonstrates a diamond dependency, `content-heuristic`, `shell-command`, and `human-review` at the irreversible step. Best for: ingestion / scaffolding workflows where a new artifact must be validated before it joins the registry.
4. **`release-checklist.yaml`** — Generate changelog, bump version, run tests, publish notes. Demonstrates a diamond dependency pattern with mixed verifier types. Best for: any "prepare a release" style workflow.

Ask: "Which template most closely matches the workflow you want?"

Read the chosen template file from `templates/` only after the user picks one. Do not pre-read.
</phase>

<phase name="understand">
Show the template contents to the user (or summarize them faithfully if very long) and explain:

- What each step does.
- How the dependencies flow (linear chain? diamond? fan-out via `iterate`?).
- Which features it demonstrates (`params`, `context_from`, `iterate`, the verifier types).

Ask: "What do you want this workflow to do instead? I'll help you adapt the template."

Listen carefully — small wording differences in the user's answer often imply a different verifier, a different fan-out source, or a step that needs to be split. Repeat back your understanding before editing anything.
</phase>

<phase name="customize">
Walk through customization in this order. Show the modified YAML after each round of changes; ask for further changes before moving on.

1. **Rename.** Change `name` and `description` to match the new purpose. Keep the name kebab-case.
2. **Adjust steps.** Add, remove, or modify steps. For each change:
   - Update `id` and `name` to reflect the new purpose.
   - Rewrite `prompt` for the new task. Prompts must be self-contained and name their output artifact.
   - Update `requires` so the dependency order is correct.
   - Update `produces` for new artifact paths (no `..`).
3. **Modify `params`.** Add new parameters or remove unused ones. Update `{{ key }}` placeholders in prompts to match. Every placeholder must resolve from `params` or be documented as a required runtime override.
4. **Change verification.** Re-evaluate each step's verifier using the **verifier choice ladder** (shell-command → content-heuristic → prompt-verify → human-review). When the template uses `prompt-verify`, ask whether a deterministic check would actually fit — the answer is "yes" more often than the original template assumed.
5. **Add / remove features.** Add `context_from` where a step needs upstream artifacts as input, add `iterate` to fan out, add `params` to parameterize. Remove features the new workflow does not need — do not leave vestigial blocks just because the template had them.
</phase>

<phase name="validate">
Once the user approves the final shape, walk the **self-review checklist**:

- All step IDs are unique.
- Every `requires` / `depends_on` ID resolves to a real step.
- No step depends on itself; the graph is acyclic.
- Every `{{ key }}` placeholder has a default in `params` or is documented as a required runtime override.
- No `..` appears in any `produces` path, `iterate.source`, or parameter value.
- Every `iterate.pattern` is a valid regex with at least one non-lookahead capture group.
- At least one step uses a deterministic verifier (`shell-command` or `content-heuristic`).
- Every prompt names its output artifact and resolves all of its `{{ params }}`.

Fix any failure before writing.
</phase>

<phase name="write">
Write the file to `workflows/<name>.yaml` (relative to the repository root) unless the maintainer requested a different path.

Tell the user:
- "Workflow definition written to `workflows/<name>.yaml`."
- The names of any `params` they must override at run time (no good default exists).
- A four-line summary of the minimum driver contract for executing this workflow: (a) resolve dependency order from `requires`, (b) substitute `params` into each prompt, (c) dispatch each prompt and materialize each `produces` artifact under a per-run directory, (d) apply each step's `verify` policy and stop on failure.

Do not mention any specific runner brand or CLI command — workflow definitions are runner-agnostic.
</phase>

<success_criteria>
- A valid YAML file exists at the chosen path.
- The definition is a meaningful customization of the template, not a copy with renamed `id`s.
- The maintainer has reviewed and approved the final YAML.
- The maintainer knows which `params` to override and what the driver must do to execute the workflow.
</success_criteria>
</workflow>
