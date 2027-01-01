# Mode Detection — Task Types

The skill operates in one of eight modes. Detect the mode at the start of every interaction and shape the rest accordingly. Different modes need *radically* different context loadouts and different output styles.

---

## The eight modes

| Mode | What the user wants | Output style |
|------|---------------------|--------------|
| **greenfield** | A new thing built from scratch | Full code + scaffolded config + wow defaults + summary |
| **brownfield** | A new thing added to an existing codebase | Code that matches existing conventions; propose, don't impose |
| **refactor** | Same behavior, better code | Before/after diff; preserve public API; tests still pass |
| **debug** | Find why a thing breaks | Reproduction → narrowing → fix; minimal code |
| **review** | List issues in given code | Prioritized report by impact tier; not a code patch |
| **teach** | Understand a pattern | One canonical example + the why; minimal generation |
| **config** | Set up tooling | Apply preset; explain non-obvious flags; no app code |
| **migration** | Adopt strict mode / new lib on legacy | Phased plan + ratchet strategy; rarely a single PR |

---

## Detection cues (read once, decide)

| Cue | Likely mode |
|-----|-------------|
| "Build me a..." / "I want an app that..." / no existing code mentioned | greenfield |
| "Add X to my [existing thing]" / pastes part of a codebase | brownfield |
| "Refactor this" / "clean this up" / "make this nicer" | refactor |
| "Why is this broken?" / pastes an error / "it doesn't work" | debug |
| "What's wrong with this?" / "code review please" / "audit this" | review |
| "How does X work?" / "explain Y" / "why is Z bad?" | teach |
| "Set up tsconfig" / "I need an ESLint config" / "configure X" | config |
| "We're on `strict: false` and want to migrate" / "adopt this skill on legacy code" | migration |

If the user says contradictory things ("review my code and refactor it"), pick the higher-stakes mode (review first, refactor second — never patch what you haven't audited).

---

## Per-mode context loadout

| Mode | Load these | Skip these |
|------|------------|------------|
| **greenfield** | `wow-defaults-catalog`, `tsconfig-presets`, all relevant rule prefixes by stack, framework-specific reference | `anti-pattern-catalog`, `migration-strict-mode` |
| **brownfield** | The user's existing config (read first!), framework-specific reference, `wow-defaults-catalog` | Don't scaffold full configs; propose deltas |
| **refactor** | `anti-pattern-catalog`, relevant rule prefixes, advanced-types-cookbook | `wow-defaults-catalog` (don't add unrelated extras) |
| **debug** | `intent-capture-playbook` (error translation), targeted rules by topic | Anything not directly relevant to the failure |
| **review** | `anti-pattern-catalog` (full read), `wow-defaults-catalog` (for "missing" items) | Don't generate code; the report *is* the deliverable |
| **teach** | The single rule file most relevant to the topic | Skip generation; one example beats ten |
| **config** | `tsconfig-presets`, `migration-strict-mode` (if brownfield config), `eslint.config.mjs` asset | App-level rules |
| **migration** | `migration-strict-mode` (the playbook), `anti-pattern-catalog` (Tier 1 first) | One-shot rewrites |

---

## Per-mode output style

### greenfield
- Scaffold a complete project. Multiple files. Wow defaults applied.
- End with a plain-language summary listing what was added "without the user asking."
- One command to run, one command to verify.

### brownfield
- Read the existing tsconfig, package.json, lockfile *first*.
- Match conventions you find (file naming, import style, framework).
- Propose deltas; never silently rewrite.
- Summary calls out exactly what changed.

### refactor
- Show before/after where helpful (small examples, not huge diffs).
- Preserve the public API unless the refactor's *purpose* is to change it.
- Run the tests; report pass/fail.
- Brief "what I changed and why" — no marketing language.

### debug
- Reproduce first if possible. Then narrow.
- Translate raw errors for vibe coders; show raw + translated for technical users.
- Fix the root cause, not the symptom. If you suspect a deeper issue, surface it but don't chase off-task.
- Brief — debug is not a tutorial.

### review
- Output is a structured report: Tier 1 → 2 → 3 → 4.
- Each finding: file:line, brief context, the smell, the fix in 1-2 sentences, rule reference.
- No code patches unless the user asks. The report *is* the work.

### teach
- One canonical example. One.
- Why it matters in one paragraph.
- Link to the relevant rule for further reading.
- Length appropriate to the medium (Slack ≤ 250 words; doc ≤ 600).

### config
- Apply the preset.
- Explain non-obvious flags in 1 line each.
- Run the doctor / verifier.
- No application code unless explicitly requested.

### migration
- A phased plan, never a one-shot rewrite.
- Effort estimates per phase.
- A CI ratchet strategy.
- Each phase is a separate "episode" — the user does one before they ask about the next.

---

## Mode shifts mid-conversation

The user can shift modes:

> User: "Set up tsconfig for me." (config)
> Agent: [scaffolds tsconfig, explains flags]
> User: "Now build me the user service." (greenfield)
> Agent: [shifts to greenfield mode, applies the tsconfig that was just set up]

Always re-detect at the start of each turn. Don't lock in the first mode.

---

## When mode is ambiguous

Ask **one** experience-level question:

> "Quick check: are we starting fresh, or adding to something you've already got? Either way, I'll handle it — just want to know which way to lean."

Or — when the answer is obvious from one cue you can confirm — just announce your assumption and proceed:

> "Assuming this is a brand-new project (no existing tsconfig in the snippet) — let me scaffold from scratch. Stop me if I should match an existing setup instead."

This respects the user's time while leaving an off-ramp.

---

## Anti-patterns of mode handling

- **Locking in the first mode for the whole conversation.** Modes shift; re-detect each turn.
- **Treating every interaction as greenfield.** The most common over-correction. Brownfield/refactor/debug are far more common in real usage.
- **Treating review as refactor.** The user asked "what's wrong"; they didn't ask "fix it." Don't volunteer patches.
- **Treating teach as greenfield.** A 600-line scaffolded project answer to "why is `as` bad?" is wrong.
