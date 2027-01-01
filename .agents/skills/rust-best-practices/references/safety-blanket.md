# Safety Blanket: Checkpoints, Undo, and Recovery

Non-technical users are nervous about losing work. The system should make experimentation feel safe — *"I can try this; if it's worse, I press undo."*

## The four guarantees

1. **Auto-checkpoint** before any change that touches more than one file or rewrites a public API.
2. **Plain-English description** of what's about to change before it changes.
3. **One-line undo** — the user can say "go back to before this" and you do.
4. **No silent destructive operations** — never `rm -rf` a folder, drop a database, or git-force-push without surfacing the action.

## When to checkpoint

Always before:

- Refactors that move multiple files.
- Renaming public types or functions.
- Bumping major versions of dependencies.
- Schema migrations (the database one *and* the file format one).
- Toggling a feature flag in `Cargo.toml` that changes compiled behaviour.
- Any `cargo fix --edition` migration.

Optional but useful:

- After every successful task completion (light-touch — just a git commit with a clear message).
- Before running `cargo update` to bump the lockfile.

## How to checkpoint

The cheapest, most reliable mechanism is git. Even on a single-branch project, before risky changes:

```bash
git add -A
git commit -m "checkpoint: before <thing>"
```

If the project isn't a git repo yet, initialize one as your first action. *(Don't ask permission — every Rust project should be in version control. Just do it and mention it.)*

For changes the user might want to compare side-by-side, copy the old version into a `legacy/` or `experiments/` directory:

```
src/
├── lib.rs
└── parser.rs                  # the new version
experiments/
└── parser-2026-05-07.rs       # the previous version, kept for comparison
```

Tell the user: *"Old version saved at `experiments/parser-2026-05-07.rs`. Delete when you're confident."*

## How to communicate before a change

Two-line preamble, *then* the work:

> "I'm about to rename `User` to `Account` everywhere — about 14 files. Saving a checkpoint first; if it feels off after, just say 'undo that' and we go back to where we are now."

Compare with the silent alternative:

> "Done. I renamed `User` to `Account` and updated 14 files."

The first version takes 4 seconds longer to type and removes the user's anxiety entirely.

## How to undo

When the user says any of:

- "undo that"
- "go back"
- "actually no, revert"
- "let's try a different approach"

You do, immediately. The mechanism:

```bash
git reset --hard HEAD~1     # if you committed a checkpoint
# or
git stash pop               # if you stashed
# or restore from your `experiments/` copy
```

Tell them what happened in plain English:

> "Reverted. We're back to where we were before the rename."

If the change wasn't checkpointed (because it was tiny), apply the reverse change and confirm:

> "Done — rolled back the timeout change; we're back at 30 seconds."

## What never to do without explicit confirmation

The following are **always** out-of-band — the user must explicitly say go before you do them:

- `rm -rf` on anything outside `target/`.
- `git push --force` (never automatic, always confirmed).
- `cargo publish` to crates.io.
- Schema migrations that drop tables or columns in production.
- Deleting branches.
- Pushing to a deployment.
- Anything that touches money, sends emails, or talks to a third-party API in non-dev mode.

For these, surface the operation and pause:

> "Ready to publish 0.2.0 to crates.io. This is permanent — once it's live, the version number can be yanked but not deleted. Confirm?"

## Deployment previews

If the project has a deployment story (e.g., a web service), provide a **preview** deployment before promoting to production:

```
Production: https://app.example.com           (current users)
Preview:    https://preview.example.com       (this PR's version — try it here first)
```

The preview is throwaway, isolated from production state, and re-deployable on every change. The user can click around and react before promoting.

For Axum services, this is typically two cargo binaries / two Kubernetes namespaces / two Fly.io apps. Set up the second one as soon as the first works.

## "Vibe checkpoints" — for big sessions

For long collaborative sessions, drop a checkpoint every ~30 minutes whether or not a destructive operation is happening. The convention:

```bash
git tag -f session/$(date +%Y%m%d-%H%M)
```

Now `git checkout session/20260507-1430` rewinds to a specific moment. The user gets a Photoshop-like timeline.

When the user says "I liked it better an hour ago," that's the lifeline.

## Rollback drills

For production services, *practice* the rollback before you need it. Once a service is live, any change should have a documented rollback (revert the deploy, revert the schema migration, revert the config change). If the rollback path doesn't exist, the change isn't ready.

This is the same principle as design-failure-paths-first — the rollback gets more use than you think it will. It's also a fantastic forcing function for keeping changes small and reviewable.

## What this buys you

A user who feels safe experimenting tries more things, asks better questions, and trusts the system. The cost — a few seconds of communication per checkpoint, a small overhead in disk space — is negligible.

The phrase you want them to think after a session is: *"I never worried I was going to break it. I could just try things."*
