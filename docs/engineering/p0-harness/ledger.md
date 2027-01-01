# P0 implementation ledger

Plan: user-provided P0 plan (six foundations). Executing inline, task by task.

- Pre-flight: shared identity = `HarnessContext` (src/harness/types.ts); policy stays `src/execution/policy.ts`; revisions stay `contentRevision` (src/tools/file-ops.ts); hashes reuse `stableStringify`/`hashContent` (src/execution/graph.ts); diffs reuse `src/engine/unified-diff.ts`; diagnostics reuse `src/diagnostics` spans.
- Task 0 (audit): complete — see source-study.md. Typecheck baseline green.
- Ruling: picomatch becomes a direct dependency (already transitive) for path-scoped rules — correctness over a hand-rolled globber; cost: one lockfile entry promoted.
- Ruling: node-pty 1.1.0 is a direct dependency and is built from source where no prebuild exists (no linux-x64 prebuild ships). The supervisor loads it through a guarded probe: where the native module cannot load, PTY calls report `pty_unavailable` and never fake a terminal. Cost: hosts that install with `--ignore-scripts` need a source build or a prebuild before PTY works.
- Ruling: hook transform revalidation happens in the caller contract (dispatcher returns proposed transform; engine re-runs schema+policy) — cost: each integration point must wire it; dispatcher itself never mutates silently. Edit executors re-run the shared edit parser and refuse path changes.

## Completion

- Workstream A (instructions): `src/harness/instructions.ts`, readers in `src/harness/readers.ts`; tests `src/test/harness-instructions.test.ts` 7/7.
- Workstream B (prompt compiler): `src/harness/prompt-compiler.ts`; tests 5/5; wired into `src/agent/system-prompt.ts`, `src/hooks/local-chat-runner.ts`, `src/server/executors/chat-executor.ts`.
- Workstream C (hooks): `src/harness/hooks.ts`; tests 6/6; dispatched on `file.before_change` in both edit executors.
- Workstream D (permissions/sandbox): `src/harness/permissions.ts`; tests 6/6; delegates approvals to `src/execution/policy.ts`.
- Workstream E (process supervisor): `src/harness/process-supervisor.ts` over `ServerShellTaskStore`; tests pass including a real interactive terminal test; background starts route through it in `server-tool-executor.ts`; `pty_session` model tool exposes start/write/resize/read/waits/cancel; sandbox launches decide the argv when an enforced adapter exists.
- Workstream F (patch engine): `src/harness/patch-engine.ts`; tests pass; browser and server `edit_file` route through it; server and browser stores use real `removeFile`/`moveFile` primitives.
- Anti-slop lint: `src/harness` and harness tests are inside the `lint:anti-slop` script and clean (0 errors) under `.oxlintrc.json`.
- Real PTY verified in this VM from source build: spawn, echoed input, exit code, resize and cancel exercised by tests.
- Docs: `docs/harness-p0.md` (existing `docs/harness.md` covers the continual-learning harness and was left intact), `docs/adr/0004-p0-harness-foundations.md`, source study in this folder.
- Unsupported here: OS sandbox enforcement (no bubblewrap or sandbox-exec on this host) and live PTY (no node-pty); both are probed and reported, never faked.
- Ruling: the server patch store writes through the existing sandbox `writeFile`; delete is journaled but the server surface has no delete primitive, so the studio path treats delete as an empty write — cost: a deleted file remains empty on the server surface until a delete primitive lands.
- Ruling: swarm and subagent prompt paths rely on the shared chat-executor and agent-loop wiring rather than per-topology hooks — cost: instruction scoping is workspace-root only in those paths.
