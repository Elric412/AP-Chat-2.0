# Intelligent Error Logging & Diagnostics — Design

Status: **approved design, not yet implemented.**
Date: 2026-12-01
Scope: `ap-chat` (BYOK Chat). Applies to Agent Mode on both the browser
(`src/hooks/local-chat-runner.ts`) and server (`src/server/executors/chat-executor.ts`)
execution paths, and to swarm workers.

## Intent and why

Every consequential thing Agent Mode does is currently observable only in
fragments: a `console.warn` that is gone after refresh, an IndexedDB session log
that records no timings, an in-memory status-pill list capped at 240 events, and
a SQLite journal that only compiled kernel runs write to. When a run stops
progressing, the operator has to guess which of a dozen stages failed.

The goal is a single diagnostic substrate that turns a stuck or failed Agent
Mode run into a readable, evidence-backed engineering problem: what the agent
was doing, which stage it reached, what the model/provider actually returned,
whether a tool call was parsed/validated/authorized/dispatched, whether the
result reached the model, whether continuation happened, what recovery tried and
what happened, and what to investigate next.

## Goals

1. One structured diagnostic record schema with consistent correlation ids,
   used by the agent runner, tool pipeline, planning, context/memory, swarm
   workers, recovery, and the execution kernel boundary.
2. Logs, execution events, traces/spans and metrics are separate record kinds
   over one store — not one text log with decorations.
3. Complete Agent Mode instrumentations: model request lifecycle, the twelve
   tool-call stages as distinct observations, plan/task state transitions,
   context assembly/compaction, worker lifecycle.
4. Progress/liveness monitoring that classifies *why* a run is not progressing,
   with an evidence bundle — not a generic timeout.
5. Deterministic error classification, normalization, fingerprinting, grouping,
   frequency/trend, and root-cause *facts vs. hypotheses*.
6. A Diagnostics Center in the existing settings surface: overview, log
   explorer, run inspector timeline, error inspector, trace viewer, export.
7. Durable, bounded, redacted storage on both surfaces with pagination,
   filtering and retention. Logging failure never breaks execution.
8. Cooperation with recovery, durable execution, RSI, continual learning and
   swarm — reuse, never a parallel truth.

## Non-goals

- No remote telemetry. The product promise ("nothing leaves the machine") holds.
- No OpenTelemetry SDK/collector. We adopt OTel-shaped concepts (trace/span
  ids, parent-child) but implement no new dependency.
- No AI-generated root cause presented as fact, and no automatic code or
  configuration mutation from diagnostics.
- Not a replacement for the kernel journal or the session event log. The
  journal stays authoritative for compiled runs; session events stay
  authoritative for "what the model saw".
- No synthetic/fixture records in the product UI.

## Constraints discovered in the audit

- Two execution surfaces share one agent loop (`runAgent`), so instrumentation
  belongs in the loop and must reach both. The browser surface has no server.
- The browser store is IndexedDB (`src/db/schema.ts`, currently v7); the server
  store is `node:sqlite` (`src/execution/store.ts`) or JSON
  (`src/server/storage/durable-store.ts`). Both are available; no new
  infrastructure.
- `AgentEvent` (`src/agent/types.ts`) is already the shared runtime signal
  stream, consumed by `SessionRecorder`, the swarm slice, `execution-events.ts`
  and both executors. It is the correct instrumentation seam.
- `src/agent/recovery.ts` already owns a deterministic 23-class `FailureClass`
  taxonomy. Diagnostics must consume it, not invent a competing one.
- `src/lib/error-log.ts` already implements fingerprint/count/TTL/redaction for
  uncaught failures. It becomes the ingestion boundary, not a rival store.
- 68 files call `console.*` directly. The log seam `src/lib/logger.ts` exists and
  is deliberately small.

## Decision: two stores, one schema (your call)

You chose **both surfaces with duplicated stores**. Consequences:

- `DiagnosticStore` is an interface; `BrowserDiagnosticStore` (IndexedDB) and
  `ServerDiagnosticStore` (SQLite) implement it with the same record shapes,
  query contract and cursor pagination.
- The browser is authoritative for browser-local runs; the server is
  authoritative for `/api/runs` runs. A record is never written to both.
- The UI picks its source at runtime (server API when the run server answers,
  IndexedDB otherwise) and shows which source a record came from.
- Cost: two migrations/schemas to keep in step. Mitigation: one shared
  `DiagnosticRecord` type, one shared query/filter model, and a contract test
  that runs the same fixtures against both implementations.

## Decision: instrument the shared seam, translate once

Alternative considered: sprinkle `sink.record(...)` calls at every site in the
runner. Rejected: 2,072-line runner, two surfaces, no single place to keep the
vocabulary consistent.

Alternative considered: wrap the whole runner in a proxy/interceptor. Rejected:
it cannot distinguish "parser failed" from "dispatcher failed", which is the
core requirement.

Chosen: extend the `AgentEvent` union with diagnostic-bearing variants
(`model_stage`, `tool_stage`, `plan_stage`, `context_stage`, `run_stalled`,
`recovery_attempt`), emit them at the exact runtime branch that knows the fact,
and translate them into `DiagnosticRecord`/spans in **one** bridge
(`src/diagnostics/bridge.ts`) used by both executors. Existing consumers switch
on `type` and are unaffected by new variants.

## Decision: correlation model

One `TraceContext` per agent run, minted once and passed explicitly (no
`AsyncLocalStorage` in the browser):

| Field | Meaning |
|---|---|
| `traceId` | The agent run (one user turn's execution). Minted at run start. |
| `spanId` / `parentSpanId` | An operation inside the run (model request, stream, tool attempt…). |
| `runId` | The execution container: `assistantMessageId` (browser), `DurableRun.id` (server), swarm run id. |
| `taskId` / `stepId` | `AgentTaskRuntime` task and plan step, when one exists. |
| `conversationId` | Existing conversation id. |
| `parentTraceId` | Set on a swarm worker so it can be traced to the orchestrator. |
| `kernelRunId` | Set when a compiled kernel run is involved (durable-execution bridge). |

A developer follows one task by `traceId`, then pivots to `runId`, `kernelRunId`
or `parentTraceId`. Ids are never re-minted per subsystem.

## Record kinds

1. **DiagnosticRecord** — the structured log: level (`trace|debug|info|warn|
   error|fatal`), category, event, message, correlation ids, component,
   operation, provider/model/executionRoute, `durationMs`, normalized `error`
   (name/code/message/stack truncated/cause), `metadata`. Bounded: message
   ≤ 2 000 chars, stack ≤ 4 000, ≤ 24 metadata keys, metadata values ≤ 1 000
   chars, depth ≤ 4.
2. **SpanRecord** — `spanId`, `parentSpanId`, `traceId`, kind
   (`run|context|model|stream|tool|parse|validate|authorize|dispatch|
   continuation|plan|verify|recovery|worker`), name, start/end, status,
   attributes, bounded.
3. **IncidentRecord** — grouping unit: fingerprint, category, severity score,
   first/last seen, occurrence count, affected runs/traces/components,
   status (`open|acknowledged|resolved`), developer notes, linked
   recovery attempts.
4. **RunProgressRecord** — liveness snapshot per run: last meaningful
   transition, last successful tool op, last model continuation, current active
   operation, heartbeats, step/tool deadlines, classification, evidence.

Metrics are derived by query (counts, durations, rates) over 1–4; no separate
metrics pipeline is introduced.

## Error taxonomy

Diagnostic `ErrorCategory`: `model | protocol | tool | validation | network |
persistence | runtime | context | planning | continuation | recovery |
concurrency | permission | unknown`.

Mapping is deterministic and explicit from: `recovery.FailureClass` (tool-path
authority), HTTP status, abort/timeout reason, the runtime branch that raised,
and message patterns only as a last resort. Each record preserves original +
normalized error. Root-cause analysis emits three labelled tiers —
`confirmed` (event facts present), `supported` (strong indirect evidence),
`hypothesis` (model-assisted or pattern-inferred) — and never merges them.

## Stuck detection

`src/diagnostics/progress.ts` owns a `ProgressMonitor` per run:

- stage-aware deadlines (model stream, per-tool-class execution, approval wait,
  external service, worker) rather than one global timeout;
- heartbeat on every meaningful transition (never on token deltas alone);
- detection of repeated identical tool calls/arguments, repeated identical
  failures, model turns with no actionable output, and missing continuation
  after a persisted tool result;
- classification: `slow_but_progressing | waiting_model | waiting_tool |
  waiting_approval | waiting_external | repeating_operation | deadlocked |
  missing_continuation | heartbeat_lost | unknown`, each with evidence;
- on stall: one diagnostic record + one incident + evidence bundle, then it
  asks the existing `RecoveryController` for a strategy. It never retries an
  operation whose effect is unknown or non-idempotent; the attempt and its
  outcome are recorded.

## Storage, retention, performance

- Browser: IndexedDB `diagnostic_records`, `diagnostic_spans`,
  `diagnostic_incidents` (DB v8) with indexes on `traceId`, `runId`,
  `level`, `category`, `fingerprint`, `timestamp`.
- Server: SQLite `diagnostics.db` (same tables/indexes) under the existing
  data dir, WAL, bounded writer.
- Collector: level threshold (`LOG_LEVEL`/setting), bounded ring buffer
  (5 000), batched flush (100 records / 250 ms), backpressure that sheds
  trace→debug→info first and counts shed records; `error|fatal` are never shed
  silently. Every sink call is try/caught: a diagnostics failure cannot fail a
  run.
- Retention: configurable days (default 7) and max rows (default 20 000
  browser / 200 000 server); sweep on load and on interval.
- Queries are server/IndexedDB side, cursor-paginated, never a full load.

## UI

New `diagnostics` settings tab (existing design tokens, CSS modules, lucide
icons, framer-motion — no new UI dependency):

- **Overview** — error counts by severity, open incidents, stalled runs,
  provider/model reliability, tool failure rate, recovery success rate, recent
  failures, trend sparkline.
- **Logs** — filter (level, category, component, provider, model, run, task,
  tool, time, unresolved) + full-text search over safe fields, virtualized,
  cursor-paginated, row expands to metadata/error/stack/linked events.
- **Runs** — run list → **Run Inspector**: chronological timeline where each
  entry links to its record, span and children; expand shows input/output
  metadata, duration, error, retry history, parent/child operations.
- **Errors** — grouped incidents with occurrences; **Error Inspector** shows
  what/where/when, affected run, stack, related events, previous occurrences,
  recovery attempts, status, tiered likely cause with evidence, and navigation
  to the Run Inspector.
- **Traces** — span tree/timeline showing where time went and what failed.
- Actions that actually work: copy error, copy trace id, open run, open related
  logs, export bundle (redacted JSON), mark resolved, developer notes. Replay is
  offered only for runs the existing replay path supports, and links to it
  rather than pretending to re-execute.

`ErrorLogTab` is retained and linked from Overview; global uncaught capture in
`error-log.ts` mirrors into the diagnostics store so nothing is lost.

## Real-time

Browser: the collector notifies subscribed components (same tab).
Server: `GET /api/diagnostics/stream?runId=` SSE, reusing the run SSE
subscriber accounting/keep-alive and monotonically ordered `seq` per trace;
reconnect resumes from `Last-Event-ID`; duplicate ids merge. Live timeline uses
the same records as the persisted view.

## AI-assisted investigation

`src/diagnostics/assist.ts` builds a **bounded** evidence bundle (timeline
slice, failing span subtree, related error records, prior occurrences, recovery
attempts) and produces a report with the four labelled sections: confirmed
observations, strongly supported causes, plausible hypotheses, suggested
actions. It is deterministic when no model runner is injected; when one is, the
model receives only the bundle. It never writes source, config, or promotions.

## Integration

- **Recovery** — every classification and chosen strategy is recorded; outcome
  recorded on completion; success rate derived.
- **Durable execution** — records carry `kernelRunId`; the kernel's existing
  spans/journal are linked, not duplicated. After restart the persisted
  diagnostics still explain the run.
- **RSI** — recurring, validated incident fingerprints are exportable as an
  RSI input (`src/intelligence/rsi`), gated on repeated occurrence with
  evidence.
- **Continual learning** — no automatic promotion; a resolved incident with
  verified recovery may be surfaced as a candidate only.
- **Swarm** — workers get `parentTraceId`/`taskId`; worker failure/timeout is
  traceable to the orchestrator and final verification.

## Security

Centralised redaction before persistence: key-based (authorization, apiKey,
token, password, secret, cookie…), pattern-based (existing `SECRET_PATTERNS`
extended), recursive into objects/arrays, applied to message, stack, metadata
and export. Prompts/payloads are referenced by size/hash/excerpt, never stored
whole. Server routes are tenant-scoped like existing run routes. Only runtime
code paths may create records, so external content cannot inject events.

## Phases

1. Foundation: types, ids, redaction, classification/fingerprint, collector,
   both stores + migrations, query contract, retention.
2. Instrumentation: `AgentEvent` variants + bridge; model, tool (12 stages),
   plan/task, context/memory, worker; recovery reporting.
3. Engines: progress/stuck monitor, incidents/grouping/metrics, root-cause
   evidence tiers.
4. Query + API + SSE.
5. Diagnostics Center UI.
6. Assist layer + RSI/learning hooks.
7. Tests across all of the above; typecheck, lint, build, targeted suites.

## Testing

Unit: schema/ids, redaction (nested/secret shapes), classification, fingerprint
and grouping, retention, pagination/filtering, progress classification,
span nesting, collector backpressure/no-throw.
Integration: `runAgent` against a scripted failing adapter — model failure,
stream stall, unparsable tool call, validation rejection, authorization
denial, tool execution error, tool timeout, missing continuation, plan-update
failure, persistence failure, recovery failure, worker failure — asserting the
emitted record sequence and stage distinction.
Contract: identical fixtures against both stores.
UI: filters, search, timeline ordering, live update merge, empty states, export.
Reliability: logger failure cannot fail a run; bounded memory; concurrent runs
do not mix traces; restart preserves persisted diagnostics; secrets absent from
stored and exported records.

## What is left to the builder

- Exact index set per store after measuring the real query shapes.
- Whether the SSECursor bridge belongs in `routes.ts` or its own module.
- Component decomposition of the Diagnostics tab.
- Which metadata keys are promoted to columns for cheap filtering.
- Virtualization approach for the log list (reuse existing patterns).
