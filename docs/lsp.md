# Language-server integration

AP-Chat can query real language servers for semantic evidence: hover, definitions, references, implementations, type definitions, document and workspace symbols, call hierarchy, and diagnostics. Project Brain's durable index, LSP live queries, and build/test/typecheck commands are three separate evidence sources. An LSP result never replaces the other two.

## What runs, and where

The LSP runtime is server-owned Node code under `src/lsp/` plus `src/server/lsp/`. It never runs in the browser bundle. One manager owns every client; each client is keyed by a hash of owner, project, canonical root, server id, and effective config fingerprint, so two users on the same path never share a process, document buffers, diagnostics, or cache.

Startup is lazy and single-flight: a server starts only when a matching local file is queried, and concurrent requests join the same startup promise. Idle clients stop after the idle TTL when no request is in flight.

## Diagnostics are honest

A diagnostics result carries an explicit state:

- `complete` — every attempted server answered for the current document version. Only this state (with zero items) means clean.
- `partial` — some servers answered, others timed out or failed.
- `pending` — nothing answered yet within the budget.
- `timed_out` — the deadline expired with no answer. This is **not** clean.
- `unavailable` — the runtime is disabled, serverless, or the binary is missing.
- `unsupported` — no server matches, or the workspace source cannot host a process (GitHub API, browser sandbox, memory).
- `stale` — the answer belongs to an older document version.
- `failed` — the server errored.

Empty results always report `clean: false` unless the state is `complete`.

## Which servers

`src/lsp/registry.ts` carries the built-in definitions (TypeScript, Deno, Vue, Svelte, Astro, ESLint, Oxlint, Pyright, gopls, rust-analyzer, clangd, C#, Java, Kotlin, Ruby, PHP, Swift, Dart, Bash, Lua, YAML, Terraform, Prisma, Nix, OCaml, Haskell, Elixir, Clojure, Gleam, Zig, Julia, Typst, and more). Matching is by extension plus root markers: TypeScript is suppressed inside a Deno root, and lint servers co-run with the language server.

Downloads are disabled by default. A configured server whose binary is not found reports `unavailable` with the missing command name. Custom server commands come only from trusted host configuration (environment), never from model arguments, and are rejected unless custom commands are explicitly allowed.

## Position encodings and documents

Encodings are negotiated (`utf-8`, `utf-16`, `utf-32`; default `utf-16`). Incremental sync uses the server's advertised mode; full sync falls back when needed. Document versions are monotonic, and didOpen is sent once per document per session. Writes through AP-Chat's file paths call `notifyWrite`, which re-syncs affected open documents (and sends didSave) before the next query.

## Server-originated requests

Servers are untrusted input. `workspace/configuration` returns nulls (no settings leak), `workspace/executeCommand` is denied, and `workspace/applyEdit` is validated and staged only — never applied automatically and never executed as a command. Apply staged edits through the normal change/approval path, then resync.

## Project Brain and APX

When a local workspace root is available, Project Brain exposes:

- `project.lsp_status`, `project.lsp_diagnostics`, `project.lsp_hover`, `project.lsp_definition`, `project.lsp_references`, `project.lsp_implementation`, `project.lsp_type_definition`, `project.lsp_document_symbols`, `project.lsp_workspace_symbols`, `project.lsp_call_hierarchy`

Each returns bounded, provenance-aware results with server id/version, document version, and truncation counts. Use these only when the task needs semantic precision; lexical search and the durable index remain the fallback.

## HTTP routes

Authenticated, user-scoped routes mirror the APX surface:

- `GET /api/projects/:projectId/lsp/status`
- `GET /api/projects/:projectId/lsp/diagnostics?path=&waitMs=`
- `GET /api/projects/:projectId/lsp/hover|definition|references|implementation|type-definition|call-hierarchy?path=&line=&character=`
- `GET /api/projects/:projectId/lsp/document-symbols?path=`
- `GET /api/projects/:projectId/lsp/workspace-symbols?query=`
- `POST /api/projects/:projectId/lsp/:serverId/restart`

## Configuration

Environment-driven (see `src/lsp/configuration.ts`):

- `LSP_ENABLED` — master switch (default on in the long-running server).
- `LSP_SERVERS` — JSON map of server id to `true`/`false` or a custom `{command, extensions, languageId, rootMarkers, initializationOptions, env}` object.
- Budget knobs: `LSP_MAX_PROCESSES_PER_USER`, `LSP_MAX_PROCESSES_GLOBAL`, `LSP_STARTUP_TIMEOUT_MS`, `LSP_REQUEST_TIMEOUT_MS`, `LSP_DIAGNOSTICS_TIMEOUT_MS`, `LSP_IDLE_TTL_MS`, `LSP_GRACEFUL_SHUTDOWN_MS`, `LSP_CACHE_TTL_MS`, `LSP_MAX_OPEN_DOCUMENTS`, `LSP_MAX_OUTSTANDING_REQUESTS`.

Environment passed to language servers is minimal (PATH/HOME/locale and the server's own non-secret defaults). Provider keys and database credentials are never forwarded.

## Runtime limits

Vercel and Lambda-style environments cannot own persistent child processes, so the runtime reports `unsupported_runtime` via the `unavailable` state and Project Brain keeps working without LSP. The long-running Node server shuts every client down gracefully on SIGTERM/SIGINT.

## Testing

- `npm test -- src/test/lsp.test.ts` — deterministic fake server (`scripts/fake-lsp-server.mjs`) covers transport, lifecycle, sync, diagnostics states, security, and multi-tenancy.
- `npm run bench:lsp` — cold/warm latency and RSS against the fake server.
- `npm run lsp:smoke` — opt-in smoke test against a real `typescript-language-server` when installed; skips cleanly otherwise.
- `npm run lint:anti-slop` — the anti-slop Oxlint rules over the new code.

## Deferred

Rename/code-action application (staged-edit validation exists, but there is no automatic apply path), semantic tokens, inlay hints, type hierarchy, formatting requests, pull-diagnostics refresh (the request path exists; servers must advertise it), and verified binary installation. Downloads stay disabled until an install flow with checksums is implemented.
