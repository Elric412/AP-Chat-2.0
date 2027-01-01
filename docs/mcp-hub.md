# MCP Ecosystem Hub

The hub connects ap-chat to external [Model Context Protocol](https://modelcontextprotocol.io) servers. It is not an
integrations settings page: a connected server's tools become **external APX providers**, and every invocation runs
through the execution kernel with the same grants, scopes and evidence as a first-party capability.

```
MCP server → MCP client (transport) → normalizer → APX external plugin → registry generation → kernel dispatch
```

## What is implemented

| Concern | Where | Behaviour |
| --- | --- | --- |
| Streamable HTTP transport | `src/mcp/transport.ts` | POST JSON-RPC; JSON or SSE responses; session id; protocol version header; redirect policy; size ceilings; timeouts; abort |
| stdio transport | `src/mcp/transport.ts` | Node-host child process, newline-delimited JSON-RPC, restricted env, contained cwd, lifetime cap, SIGTERM→SIGKILL |
| Protocol client | `src/mcp/client.ts` | `initialize` negotiation across `2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`; paginated `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`; `tools/call`, `resources/read`, `prompts/get`, `ping`; `notifications/cancelled`; list-changed notifications |
| Normalization | `src/mcp/normalize.ts` | Deterministic `${serverId}__${toolName}` names, schema validation, security-relevant fingerprints |
| Connection manager | `src/mcp/manager.ts` | add/configure/connect/disconnect/enable/disable/remove/test/refresh/approve/revoke; health; diagnostics; idempotent connect per config version |
| APX bridge | `src/mcp/apx-bridge.ts` | Builds an `external` plugin manifest + adapter; one capability per approved tool; version derived from the approved surface |
| Server API | `src/server/mcp/routes.ts` | `/api/mcp/*`, credential writes are write-only |
| UI | `src/components/mcp/McpHub.tsx` | Servers, capabilities, approval state, change notices, diagnostics, add-server form; rendered inside the APX Fabric |

## Protocol version note

The published `@modelcontextprotocol/sdk` is 1.x and brings ~4.5 MB of transport surface. This repository's lockfile is
out of sync with `package.json` at HEAD, so adding a dependency would require regenerating a lockfile that is already
inconsistent. The client is therefore implemented in-repo against the specification, which also keeps the browser
bundle free of a Node-oriented SDK. `McpClient`/`McpTransport` are the seam: swapping in the official SDK means
implementing `McpTransport` once.

## Transports

**Streamable HTTP** is the primary transport. The client sends one JSON-RPC message per POST, accepts
`application/json` or `text/event-stream`, remembers `Mcp-Session-Id`, sends `MCP-Protocol-Version` after negotiation,
and treats 404/410 as an expired session. SSE frames are parsed incrementally and must terminate in the response for the
request id; progress notifications are dispatched to listeners.

**Legacy HTTP+SSE** is deliberately not enabled (`http-sse-legacy` is rejected at the API). It is a compatibility path to
add behind the same interface, never the default.

**stdio** only runs on the Node host and only when `MCP_ALLOW_STDIO=true`. The command is never shell-interpreted, args
that look like shell syntax are rejected, the environment is an allowlist (`PATH`, `LANG`, `LC_ALL`, `TZ`, `HOME` by
default) with linker-injection names (`LD_PRELOAD`, `NODE_OPTIONS`, `PYTHONPATH`, …) refused, and the working directory
must live under `MCP_STDIO_ROOTS`.

## Security model

- **Discovery is not trust.** A tool is stored with a fingerprint over its name, description, input/output schema and
  the security-relevant annotations. An approval records the exact fingerprints the user saw; any change makes the
  capability `changed` and unapproved, and `approvedTools()` returns nothing until re-approval.
- **Credentials by reference.** A server record stores `credentialRef` only. Values live in `data/mcp/credentials.json`
  (mode 0600) or the host environment. Header names that look like credentials are rejected at configuration time.
  API responses expose `hasCredential`, never the value.
- **Network policy.** `http`/`https` only, no userinfo, no fragments; loopback, link-local, RFC1918, CGNAT, IPv6
  ULA/link-local and `.internal`/`.local` hosts are refused unless the server opts into `allowPrivateNetwork`. Redirect
  targets are re-validated and an https→http downgrade is refused.
- **Nothing auto-installs.** Discovery never creates an APX instance. Installation requires an approved snapshot and an
  explicit request; the supervisor then grants exactly the manifest's permissions after review.
- **Untrusted output.** Tool results carry `untrusted: true`, are revalidated against the local output contract, and are
  bounded before display. Remote prompts are labelled `external-untrusted` and cannot alter system policy.

## Environment

| Variable | Purpose |
| --- | --- |
| `MCP_ALLOW_STDIO` | `true` enables local stdio servers |
| `MCP_STDIO_ROOTS` | `path.delimiter`-separated directories a stdio cwd may live under |
| `MCP_ALLOWED_HOSTS` | Extra exact hostnames considered public |
| `MCP_REQUEST_TIMEOUT_MS` | Per-request budget (default 30000) |

## Tests

`src/test/mcp.protocol.test.ts` runs a real HTTP MCP server (`src/test/support/fake-mcp-server.ts`) and exercises
negotiation, session headers, pagination, resources, prompts, SSE responses, cancellation, credential rejection and
timeouts. `src/test/mcp.hub.test.ts` covers lifecycle, duplicate prevention, schema-change invalidation, credential
storage, SSRF policy, stdio environment restriction and the APX manifest bridge.

## Known limits

- Server-initiated SSE streams (`GET`) and `resources/subscribe` are not opened; list-changed notifications mark the
  server degraded and prompt a refresh instead.
- OAuth 2.1 interactive authorization is not implemented; protected servers use a bearer credential reference.
- The legacy HTTP+SSE transport is not enabled.
