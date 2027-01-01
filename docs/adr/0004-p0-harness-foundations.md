# ADR 0004 — P0 harness foundations

## Status

Accepted. Implemented in `src/harness/`.

## Context

AP-Chat already owned prompt composition, execution policy, durable approvals,
shell task supervision, and exact-match file editing. The P0 plan required six
new capabilities — instruction resolution, provider-aware prompt compilation,
lifecycle hooks, two-layer permission/sandbox, process supervision, and
transactional patching — without duplicating those owners.

## Decisions

1. **Extend, do not replace.** The instruction resolver feeds the existing
   system-prompt boundary; the prompt compiler renders stable policy and
   instructions as typed components; the permission layer delegates to
   `src/execution/policy.ts`; the process supervisor wraps
   `ServerShellTaskStore`; the patch engine builds on `applyFileEdits` and
   `contentRevision`.
2. **Authority stays outside the model.** Project instructions are labelled
   `untrusted_project`; hooks may veto or observe but cannot grant; approvals
   bind to the exact operation; the sandbox constrains execution.
3. **Truthful isolation.** Capability probing reports what the host actually
   enforces. Seatbelt is treated as unavailable (deprecated upstream), Job
   Objects as process containment only, and browser workers as capability
   boundaries.
4. **Fail closed where a guarantee is required.** Elevated sandbox profiles
   refuse to launch without enforcement; PTY calls report `pty_unavailable`
   when `node-pty` cannot load instead of faking a terminal.
5. **Hook transforms are proposals.** A hook may propose changed tool input;
   the caller must revalidate schema and reauthorize before execution.
   Edit executors re-run the shared edit parser and refuse path changes.

## Consequences

- Chat (browser), server chat, server tool execution, and the browser sandbox
  executor route through the harness modules at their existing boundaries.
- Swarm and subagent paths reuse the same compiler and permission layers
  because they share the agent loop and chat executor.
- OS sandbox enforcement on Linux requires bubblewrap installed on the host;
  without it, decisions are policy-only and reported as such.
