# typescript-pro

A skill that makes the model write **enterprise-grade, complete, functional, chaos-proven TypeScript** — for users from senior engineers to non-technical "vibe coders."

## What this skill does

- Captures vague intent ("a login page", "an API for orders") and translates it into a precise internal spec.
- Picks senior-level defaults (Zod at boundaries, branded IDs, discriminated unions, Result types, strict tsconfig, exhaustiveness checks, typed errors, error boundaries, parallel data loading).
- Self-verifies via `tsc --noEmit`, `eslint`, `madge --circular`, and tests before declaring done.
- Detects 8 task modes (greenfield, brownfield, refactor, debug, review, teach, config, migration) and shapes the output for each.

## Folder layout

```
typescript-pro/
├── SKILL.md                  ← always-loaded operating model
├── architecture.md           ← design rationale (load only when modifying the skill)
├── CHANGELOG.md
├── rules/                    ← short, focused do's and don'ts (load by tag)
│   ├── _index.md             ← rule lookup table — START HERE
│   └── *.md                  ← individual rules grouped by ts-/val-/be-/fe-/arch-/style-/perf-
├── references/               ← deeper recipes and cookbooks (load by topic)
├── agents/                   ← subagent prompts for delegated sub-tasks
├── scripts/                  ← executable verifiers and scaffolders
├── assets/                   ← drop-in starter files (tsconfig, eslint, result.ts, errors.ts, ...)
└── evals/                    ← test prompts that probe the skill
```

## Drop-in installation

Copy this folder into your skill directory. The model loads `SKILL.md` automatically; everything else is loaded on demand.

## Running the verifier

```bash
bash scripts/verify.sh                  # tsc + eslint + tests
bash scripts/verify.sh --typecheck-only # just tsc
bash scripts/verify.sh --skip-tests     # tsc + eslint only
```

## Doctor a tsconfig

```bash
npx tsx scripts/tsconfig-doctor.ts          # checks ./tsconfig.json
npx tsx scripts/tsconfig-doctor.ts other.json
```

## Scaffold a Zod-validated env

```bash
npx tsx scripts/scaffold-zod-env.ts                       # default vars
npx tsx scripts/scaffold-zod-env.ts NODE_ENV PORT DB_URL  # custom list
```

## Customize

- **Add a rule**: copy `rules/_template.md`, fill in the bad/good examples, add a row to `rules/_index.md`.
- **Add a reference**: drop a markdown file in `references/` and cross-link from `SKILL.md`'s context-loadout table.
- **Add an asset**: drop the file in `assets/`, document its purpose in `references/wow-defaults-catalog.md`.
- **Add an eval**: append to `evals/evals.json` with a realistic test prompt and assertions.

See `architecture.md` for the design principles that shape what belongs where.

## License

See `LICENSE.txt`.
