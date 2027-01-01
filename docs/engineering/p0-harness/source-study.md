# P0 harness source study

Date: 2026-12-10. Trees inspected in this checkout.

## AP-Chat baseline (verified)

- `src/agent/system-prompt.ts` — modular prompt, stable/volatile split (`buildSystemPrompt`, `buildTurnContext`, `withTurnContext`). Callers: `src/hooks/local-chat-runner.ts`, `src/server/executors/chat-executor.ts`, swarm via its own builder.
- `src/agent/context-manager.ts` — `compactTranscript`, tiers 0/1/2, safe cuts, execution facts.
- `src/lib/mode-runtime.ts` → `resolveTurnPolicy()` — authoritative per-turn policy.
- `src/tools/registry.ts` — one tool inventory; `src/agent/native.ts` renders provider schemas.
- `src/execution/policy.ts` — `authorizeAction`, `attenuatePermissions`, exact-action approvals (`approvalBindingKey`, `approvalIsUsable`). Kernel binds approvals in `src/execution/kernel.ts`.
- `src/execution/graph.ts` — `stableStringify`, `stableHash`, `hashContent` (FNV-1a, deterministic, not cryptographic).
- `src/server/shell/server-shell-tasks.ts` — `ServerShellTaskStore`: spawn, process group kill, `waitForOutput` with seq cursor, `waitForExit`, bounded output, restart marks `interrupted`.
- `src/sandbox/patch.ts` (`applySurgicalEdit`, unique-match) and `src/tools/file-ops.ts` (`applyFileEdits`, CRLF tolerant, all-or-nothing per file). Browser executor `src/sandbox/tools.ts`, server executor `src/server/tools/server-tool-executor.ts`, server manager `src/server/sandbox/server-sandbox-manager.ts`.
- `src/tools/read-ledger.ts` — read-before-write revisions in enforce mode.
- `src/engine/unified-diff.ts` — `createUnifiedDiff`, `parseUnifiedDiff`.
- `src/diagnostics/` — collector + spans (`recordSpan`), browser and server runtimes.
- Anti-slop lint: `tools/oxlint/anti-slop/` already installed, `.oxlintrc.json` enables all 15 rules at error, `lint:anti-slop` script exists (scoped to `src/lsp`).

No AGENTS.md/CLAUDE.md discovery existed in `src/`. No node-pty. No bubblewrap in this VM.

## Reference trees

### OpenCode (`refs/opencode-dev/`, MIT, Copyright (c) 2025 opencode)

- `packages/core/src/session/instructions.ts` — ancestor walk from target dir to project stop, per-directory first-match among candidate names, 512 KiB cap, in-flight claim guard released on settle, injection metadata.
- `packages/core/src/instruction-discovery.ts`, `packages/core/src/config/plugin/instruction.ts`, `packages/core/src/session/cwd-instructions.ts` — discovery and cwd instruction injection.
- `packages/core/src/permission.ts` + `permission/policy.ts` — ordered ruleset, `allow`/`deny`/`ask`, last match wins, configured denies evaluated first, path case-sensitivity options, actual-site scoping for URL approvals.
- Effect-based service layer. Not portable to AP-Chat's plain TypeScript; semantics ported, machinery not.

### Claude Code (`refs/claude-code/src/`)

- `utils/claudemd.ts` — load order managed → user → project → local; closer dirs load later (higher priority); `@path` includes with cycle prevention; `paths:` frontmatter globs scope a rule file; 40,000 char recommendation; html comment stripping.
- `utils/hooks.ts` (5,022 lines) — typed hook events (PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, ...), command/HTTP/MCP/prompt hook kinds, JSON stdin/stdout contract, exit code 2 = block.
- `utils/permissions/permissions.ts`, `pathValidation.ts`, `filesystem.ts` — permission rules over tool + path patterns; dangerous pattern detection.
- `utils/sandbox/sandbox-adapter.ts` — Seatbelt on macOS, bubblewrap on Linux/WSL2, unsandboxed on native Windows; `failIfUnavailable` prevents silent fallback.
- `utils/bash/ast.ts` (2,679 lines) — real shell AST parsing. AP-Chat keeps its simpler `parseShellCommand`; replacing it is out of scope.
- Bundled/compiled source; useful semantics, not copyable code. AP-Chat ports behavior in its own modules.

## Decisions

- Instruction precedence: platform policy (code) > current user > user-global files > project root > nested/path-scoped. Per directory, `AGENTS.override.md` > `AGENTS.md` > `CLAUDE.md`; identical hash dedupes. `CLAUDE.md` is fallback content, labelled untrusted project data, never authority.
- Globs: `picomatch` already in the tree transitively; add as a direct dependency (same major) instead of hand-rolled matching.
- PTY: `node-pty` is a native module. Platform adapter with runtime probe; unavailable = typed `pty_unavailable`, never a fake terminal.
- Sandbox: bubblewrap when `bwrap` exists on Linux; Seatbelt probe on macOS (deprecated upstream, capability-labelled); Windows Job Objects reported as process containment only. Browser VFS/worker never labelled OS isolation.
- Patch IR: unified diff via existing engine + exact-edit ops normalized into one change-set type; revisions reuse `contentRevision`; journal under a harness store directory.
- Anti-slop: new `src/harness/**` code must pass the plugin scoped lint; extend `lint:anti-slop` to cover it. Boundary parsers use zod schemas (LSP precedent), guards over known types, no `unknown` contracts.

## Rejected

- OpenCode Effect service graph, Claude Code hook JSON/command execution from project config, Codex `apply_patch` grammar as the internal format (parser adapter only), last-match-wins without immutable ceilings, copying reference code wholesale.
