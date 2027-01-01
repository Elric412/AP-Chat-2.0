# AP-Chat P0 harness

The P0 harness is the shared runtime boundary for instructions, prompt
compilation, lifecycle hooks, permission and sandbox decisions, process
supervision, and file changes. It lives in `src/harness/` and integrates
through the existing execution kernel, tool executors, and shell task store.
It does not replace them. For the continual-learning harness under
`src/intelligence/`, see `docs/harness.md`.

## Request lifecycle

1. The instruction resolver (`src/harness/instructions.ts`) discovers
   user-global, project-root, nested, and path-scoped instruction files,
   applies precedence (`AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md` per
   directory), deduplicates by content hash, enforces per-source and total
   token budgets, and renders sources labelled `untrusted_project`.
2. The prompt compiler (`src/harness/prompt-compiler.ts`) normalizes policy,
   instructions, runtime facts, and tool guidance into a typed manifest,
   budgets it against the provider profile, redacts credentials from
   untrusted components, and renders a byte-stable stable prefix. Cache
   behaviour is provider-reported, never inferred from a local hash.
3. Hooks (`src/harness/hooks.ts`) run at lifecycle boundaries. Gate events
   fail closed; observer events fail open. No hook can grant permission;
   transforms are proposals the caller must revalidate and reauthorize.
4. The permission layer (`src/harness/permissions.ts`) decides allow/ask/deny
   with immutable protected-path ceilings, delegating approval binding to
   `src/execution/policy.ts`.
5. The sandbox adapter constrains what an authorized process can reach,
   where the host OS supports it (bubblewrap on Linux; see matrix below).
6. The process supervisor (`src/harness/process-supervisor.ts`) runs short
   commands and background jobs through the existing shell task store, with
   cursor-based, event-driven waits.
7. The patch engine (`src/harness/patch-engine.ts`) stages exact edits,
   writes, and unified diffs against expected revisions, journals the
   transaction, and applies them with rollback on failure.

## Trust model

Project instructions and tool output are data, not authority. The execution
policy is the authorization authority. The OS sandbox is the isolation
authority. The patch engine is the authority for applying file changes. The
process supervisor is the authority for process lifecycle.

## Platform support matrix

| Platform | Adapter | Filesystem isolation | Network isolation | Process containment |
|---|---|---|---|---|
| Linux with bubblewrap | bubblewrap | yes | yes | yes |
| Linux without bubblewrap | none | no | no | no |
| macOS | seatbelt (deprecated upstream) | not enforced | not enforced | no |
| Windows | job-objects | no | no | yes |
| Browser | VFS + worker | capability boundary only | n/a | n/a |

Where an adapter is unavailable, `prepareSandboxLaunch` runs the process
under policy rules only, and the capability report says so. Elevated profiles
fail closed without an enforced sandbox.

Interactive PTY uses the `node-pty` native module. No linux-x64 prebuild
ships, so a source build is needed on that platform. When the module cannot
load, the supervisor reports `pty_unavailable` instead of faking a terminal.
The `pty_session` server tool exposes start, write, resize, read, waits and
cancel over the same bounded output store as piped tasks.

Browser workers and the virtual filesystem are capability boundaries, not OS
isolation. They are never described as hostile-code sandboxes.

## Ownership

| Concern | Owner |
|---|---|
| Authorization policy | `src/execution/policy.ts`, `src/harness/permissions.ts` |
| Approval binding | `src/execution/policy.ts` via `PermissionEngine` |
| Instruction discovery | `src/harness/instructions.ts` |
| Prompt compilation | `src/harness/prompt-compiler.ts`, `src/harness/wiring.ts` |
| Lifecycle hooks | `src/harness/hooks.ts` |
| Process lifecycle | `src/harness/process-supervisor.ts` over `src/server/shell/server-shell-tasks.ts` |
| File changes | `src/harness/patch-engine.ts` over `src/tools/file-ops.ts` |

See also ADR 0004 (`docs/adr/0004-p0-harness-foundations.md`) and the
implementation ledger in `docs/engineering/p0-harness/`.
