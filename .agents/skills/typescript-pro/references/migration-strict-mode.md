# Migration to Strict Mode (Brownfield Playbook)

Adopting this skill on a legacy codebase with `// @ts-ignore` everywhere is *not* a "flip the switch" operation. This is the phased plan.

---

## Why phased

If you set `strict: true` on a 50 KLOC codebase that's been in `noImplicitAny: false` mode, expect ~thousands of errors. Fixing them in one sitting is impossible; you also can't ship code while the build is broken. The plan is to **enable strict mode behind a flag, fix files incrementally, and gate CI on no regressions**.

---

## Phase 0 — Measure

Before changing anything, count the work:

```bash
# Count current implicit-any sites with strict mode
npx tsc --noEmit --strict 2>&1 | grep -c 'error TS'
```

Save this number. It's your baseline. Every PR's job is to lower it (or at minimum, not raise it).

---

## Phase 1 — Add ratchet flags one at a time

`strict: true` is a meta-flag covering 9 sub-flags. Enable in this order, with one PR per flag:

| Order | Flag | Why this order |
|-------|------|----------------|
| 1 | `noImplicitAny` | Catches the largest class of issues; everything else builds on it |
| 2 | `strictNullChecks` | The biggest behavioral change; do it once and never go back |
| 3 | `strictFunctionTypes` | Lower-frequency issues; usually small fix |
| 4 | `strictBindCallApply` | Almost-no-op for most codebases |
| 5 | `strictPropertyInitialization` | Mostly affects classes; manageable in chunks |
| 6 | `noImplicitThis` | Rare in modern code |
| 7 | `alwaysStrict` | Trivial |
| 8 | `useUnknownInCatchVariables` | Forces a deliberate narrow at every catch |
| 9 | `exactOptionalPropertyTypes` | Tightest semantic change; do last |

For each flag:
1. Enable it locally.
2. Generate a list of error sites.
3. Either fix them in one PR (if <50) or use **`@ts-expect-error` with a comment** to silence and ratchet down over time.
4. Add a CI check that runs `tsc` and fails on regressions.

---

## Phase 2 — Tighten with `noUncheckedIndexedAccess`

This is the single most impactful flag *not* in `strict: true`. Treat it as a separate phase because it floods the codebase with `T | undefined` annotations.

```jsonc
"noUncheckedIndexedAccess": true
```

Fix sites with: optional chaining + `??` fallback, or `if (arr[i] !== undefined)` guards, or branded "guaranteed-non-empty array" types.

---

## Phase 3 — Replace `any`/`as` at boundaries

Now go after the targeted offenders the skill cares about most:

```bash
rg ': any\b' src/ | wc -l         # how many explicit anys
rg ' as [A-Z]\w+;' src/ | wc -l   # how many casts
```

Each one is a candidate for a Zod schema at a boundary. Do this in order of blast radius:

1. **HTTP boundary** — every `req.body`, `req.query`, `req.params` reader.
2. **Database boundary** — every raw query result.
3. **Third-party API boundary** — every `await res.json()`.
4. **Storage boundary** — `localStorage`, `sessionStorage`, queue, cache.
5. **Internal `any`** — last; usually a smell of a missing type elsewhere.

Each replacement is a small PR with: schema, parse call, type derivation. Tests should already pass — if they don't, the schema doesn't match production data and that's a *separate* find.

---

## Phase 4 — Replace `enum`, `!`, hand-rolled state types

The remaining wow defaults are mostly mechanical:

- `enum X { A = 'a' }` → `as const` object + `ValueOf<typeof X>` type. Drop the runtime emit.
- `!` non-null assertions → guards or fallbacks (per `ts-no-non-null-assertion.md`).
- `{ data?, error?, loading? }` → discriminated union with `status` literal.
- `function getUser(id: string)` → branded `UserId` after a Zod parse at the boundary.

Each can be its own incremental PR.

---

## Phase 5 — Add `@typescript-eslint/recommended-type-checked`

Once strict mode is in, ESLint with type-checked rules adds another layer. Start with the skill's `assets/eslint.config.mjs`. Same incremental approach: fix or ratchet.

---

## The CI ratchet

While migrating, your CI must enforce "no regressions." The simplest:

```bash
# .github/workflows/ts.yml
- name: Type check
  run: npx tsc --noEmit
  # If --strict is on, this is binary. If you're still ratcheting:
- name: Count errors
  run: |
    COUNT=$(npx tsc --noEmit 2>&1 | grep -c 'error TS' || true)
    BASELINE=$(cat .ts-error-baseline)
    if [ "$COUNT" -gt "$BASELINE" ]; then
      echo "TS errors increased: $BASELINE → $COUNT"
      exit 1
    fi
```

Update `.ts-error-baseline` only when you've reduced the count.

---

## Anti-patterns during migration

- **Casting away the problem.** `as unknown as Foo` is a regression, not a fix.
- **Disabling rules globally.** Use `// eslint-disable-next-line` with a comment explaining why; never `eslint-disable` for a whole file.
- **"Big bang" PRs.** A 2000-line strict-mode PR is unreviewable. Slice by domain.
- **Skipping the test pass.** When you change a type, run the tests. If they don't fail and the runtime would, the test coverage is the real issue.

---

## Estimated effort

For a 50 KLOC codebase coming from `strict: false`:

- Phase 1–2 (strict + noUncheckedIndexedAccess): 2–6 weeks of one engineer half-time.
- Phase 3 (boundary Zod): 1–4 weeks, can run in parallel.
- Phase 4 (mechanical replacements): 1–2 weeks, can ride along with feature work.

Total realistic: 1–3 months of partial focus. Worth it. Codebases under strict mode genuinely feel different.
