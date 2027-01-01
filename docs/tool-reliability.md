# Tool-call reliability in AP-Chat

This page describes the tool-call pipeline as it is implemented, what each
guarantee means, and what is still not covered.

## The pipeline

Every model-originated tool call goes through one function,
`normalizeAndValidateToolCall` (`src/agent/validate.ts`), before any executor
runs:

1. **Capture.** The raw arguments and the original tool name are kept. Nothing
   is changed before validation.
2. **Resolve.** Tool name: exact → canonical casing → explicit alias → a unique
   near-match (edit distance 1–2). A near-match is refused when the candidate
   tool has a side effect or needs approval, because a repaired name is not an
   authorization. Resolution only sees the tools offered to that surface, so a
   repair cannot widen the tool set.
3. **Validate.** Declared limits (`required`, `enum`, `items`, `nullable`,
   `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`,
   `additionalProperties: false`) plus the model-readable issue list.
4. **Repair, only after a failure.** Rules run in a fixed order on a clone:
   `omit_optional_null` → `parse_stringified_array` → `wrap_single_object` →
   `wrap_bare_string` → `normalize_degenerate_path_link` → `normalize_enum` →
   `coerce_scalar` → `apply_default`. Catalogue version: `tool-repair/2`.
   The repaired candidate is validated again; anything still invalid is
   rejected and never executed.
5. **Dispatch.** Executors receive the canonical call. They do not re-validate
   or re-normalize.

A call that is valid is returned by reference. Tests assert this with object
identity.

## What repair does not do

- It never trims a string value, so `code`, `content`, `command`, SQL and
  prompts keep their exact whitespace.
- It never parses a JSON-looking string in a content-bearing field.
- It never serializes an object into `content`, `code`, `command`, `path` or a
  URL. Those calls are rejected with the expected type.
- It never truncates a fractional number into an integer field, never reads a
  boolean as a number, and never unwraps a one-element array into a scalar.
- Numeric strings must be strict decimal literals; `0x10`, `2abc`, `Infinity`
  and unsafe integers are refused.
- Two different values under a canonical name and one of its aliases are an
  ambiguous intent: the call is rejected instead of one value being chosen.

## Intent-to-execution correspondence

`src/agent/intent-integrity.ts` captures a digest of every argument at the
canonical boundary. The sandbox dispatcher (`src/sandbox/tools.ts`) and the
server executor compare the payload they build against that digest before
executing. Fields an executor is allowed to derive (a normalized path, a MIME
type) must be declared; anything else that changed produces
`intent_execution_mismatch` and the call is refused.

## Read-before-write

`src/tools/read-ledger.ts` records, per conversation and path: revision, line
window, whether a line was clipped, and whether the whole file was observed.

- `write_file` on an existing non-empty file is refused unless the file was read
  in full at the current revision, or the call passes `overwrite: true` or a
  matching `expected_revision`.
- `edit_file` is allowed without a read (its target must match exactly), but a
  stale `expected_revision` is a conflict, never a silent overwrite.
- A repeated identical `read_file` may answer with a deduplicated pointer once;
  the next repeat returns the content again so a retry cannot loop.
- Reads report `revision`, `nextOffset`, `omittedLines`, `omittedBytes` and
  `lineTruncated`. Paths that differ only by Unicode normalization, narrow
  spaces or curly punctuation produce a "Did you mean" suggestion — never a
  silent substitution.

## Background shell

`src/server/shell/server-shell-tasks.ts`:

- `wait_output` suspends until new **stdout or stderr** arrives, not until the
  process exits. The check-before-register makes the arrival race safe, and a
  timeout always removes the waiter and its timer.
- Reads are cursor based (`offset` → `nextOffset`), per stream, with `combined`
  available. `output_seq`/`since_seq` lets a wait cover the gap between a read
  and a wait.
- Exit code, signal, timeout, cancellation and `interrupted` are reported
  honestly. SIGKILL is 137, SIGTERM 143. `grep` exit 1 is a note, not a failure.
- A timeout escalates SIGTERM → SIGKILL for the task's own process group, never
  an arbitrary pid.
- Task metadata is durable in the jobs database (`bg_shell_tasks`, the same
  SQLite handle and writer as `bg_jobs`), with the sandbox-directory file as the
  fallback when no server store is configured. On restart a task that was running
  becomes `interrupted` with an unknown-outcome note; output buffers are never
  persisted and `outputRetained` says so.
- `run_shell` backgrounds a command automatically when
  `isLongRunningShellCommand` matches a named form (`sleep`, `tail -f`, a python
  script named serve/watch/dev/daemon/loop/worker). The response carries
  `backgrounded: true` and a task id; `background: false` forces a blocking run
  and `background: true` backgrounds any single allow-listed command. Pipes,
  chains and redirects always stay in the foreground, because a background task
  is one parsed argv.

## Read window

`selectReadWindow` in `src/tools/file-ops.ts` is the only place that chooses
lines. `read_file` and `view_file` both call it, so the character ceiling, the
byte ceiling, the per-line clip and the `nextOffset` continuation rule cannot
differ between the two surfaces. A fractional `offset` or `limit` is refused with
the value that was sent instead of being floored.

## Repair policy

`configureRepairRules({ disabled, byProvider, blockedForConsequential })` turns a
named rule off. `disabled` applies everywhere; `byProvider` applies to one
canonical provider id; `blockedForConsequential` (default `coerce_scalar`) stops
a write, process or approval tool from receiving a value whose type was changed.
Server boot reads `AP_TOOL_REPAIR_DISABLED`, `AP_TOOL_REPAIR_PROVIDER_DISABLED`
(`provider=rule,rules;provider2=rule`) and
`AP_TOOL_REPAIR_WRITES_ALLOW_COERCION=1`. Unknown rule names are ignored. A
disabled rule fails the call as the schema says rather than repairing it.

## Remote results

`src/mcp/result-contract.ts` separates three outcomes the bridge used to flatten
into one thrown error: `tool_error` (the tool ran and failed — not retried),
`protocol_error` (retryable only when nothing was dispatched) and
`timeout_unknown` (the tool may have run — `uncertain`, and not retried unless
its annotations say idempotent). The bridge reports the kind, `retrySafe` and
`uncertain` with the untrusted content, and maps the failure class to the
kernel's `ToolError`.

## Telemetry

`src/diagnostics/tool-reliability.ts` counts validation outcomes, repair rules,
issue categories, execution outcomes, integrity mismatches, dedup hits and shell
wake-ups, by tool and by `provider/model`. Events carry dimensions only — no
argument values, file content or shell output. `createDiagnosticSink` writes them
to the existing diagnostic collector, which redacts and persists.

## Rollout controls

`configureToolReliability({ integrity, readLedger, dedup })`:

- `integrity: 'enforce' | 'observe' | 'off'`
- `readLedger: 'enforce' | 'observe' | 'off'`
- `dedup: boolean`

`observe` records a finding without refusing the call. `off` is the kill switch.

## Known limitations

- Provider/mode context reaches telemetry from the server chat executor, jobs,
  swarm and browser chat. A caller that omits both still lands in the
  `unknown/unknown` bucket, which is what the bucket is for.
- Shell output is retained in memory only; a restart keeps the metadata and the
  status, not the bytes.
- Auto-backgrounding is a named-list rule, not a duration measurement: a new
  shape of long-running command needs an entry in `isLongRunningShellCommand`.
- The MCP outcome kind is reported with the result; the kernel's own retry
  policy still decides what happens next.
- Binary detection uses NUL bytes and invalid-UTF-8 share, not file magic.
- The `read_file` deduplication cache is process-local and is cleared on
  compaction, not across restarts.
