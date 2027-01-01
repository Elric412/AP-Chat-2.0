# Tier 1 reference relay

The browser sandbox runs Python and JavaScript in Web Workers. It cannot open
sockets, spawn native processes, or compile TypeScript. Those requests are
routed to a relay instead of failing with a misleading sandbox error.

This directory contains a dependency-free runner implementing the client
protocol in [`src/agent/topology/http-relay.ts`](../src/agent/topology/http-relay.ts).
It is a reference host, not a managed service.

## Run it

```bash
RELAY_TOKEN="$(openssl rand -hex 24)" \
RELAY_ORIGINS="http://localhost:3000" \
RELAY_WORKSPACE=/var/tmp/tier1 \
node relay/server.mjs
```

Then in **Settings → Agent & Execution → Tier 1**:

| Field | Value |
| --- | --- |
| Endpoint | `http://127.0.0.1:8787` |
| Token | the value of `RELAY_TOKEN` |
| Enabled | on |

Use **Test** to probe `GET /health`, then **Save**.

Requirements: Node 18+ for the relay itself; `python3` and Node on the host for
the languages you use. TypeScript runs with `node --experimental-strip-types`,
which requires Node 22.6+. Native toolchains (`cargo`, `go`, `npm`, …) are
available through shell requests if installed on the relay host.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELAY_HOST` | `127.0.0.1` | Bind address. Keep loopback unless you have a proxy. |
| `RELAY_PORT` | `8787` | Port. `0` picks a free port and prints it. |
| `RELAY_TOKEN` | empty | Bearer token. Empty means **no authentication**; a warning is printed. |
| `RELAY_ORIGINS` | empty | Comma-separated browser origins allowed by CORS, or `*`. Empty rejects every cross-origin request. |
| `RELAY_WORKSPACE` | temp dir | Workspace root. Sessions persist here, so multi-turn builds keep their files. |

## Protocol

`POST /execute`, `Authorization: Bearer <token>`:

```json
{
  "sessionId": "conversation-id",
  "language": "python",
  "code": "print('hi')",
  "timeoutMs": 120000
}
```

`language` is `python`, `javascript`, `typescript` or `shell`; shell uses
`command` instead of `code`. `sessionId` maps to a persistent workspace, so a
`npm install` in one turn is visible to `npm test` in the next.

The response is the client's `RemoteExecutionResult`:

```json
{
  "status": "success",
  "stdout": "hi\n",
  "stderr": "",
  "exitCode": 0,
  "changedFiles": ["out.txt"],
  "durationMs": 42,
  "files": [{ "path": "out.txt", "content": "hello", "encoding": "utf8" }]
}
```

Changed files are returned with their contents (text as UTF-8, binary as
base64) so the app can mirror them into the conversation's sandbox VFS and
promote viewable ones to Canvas artifacts. Files named `main.py`, `main.mjs`
and `main.ts` are the execution entrypoints and are not reported.

Limits: 1 MiB request, 256 KiB code/output, 512 KiB per returned file, 4 MiB of
returned files, 64 files per response, 300 s maximum timeout.

## Security model

This runner **executes arbitrary code with the privileges of the process that
starts it**. Treat it as a remote shell with an HTTP interface.

- Bind to `127.0.0.1` and reach it through an authenticated HTTPS proxy if it
  must be remote. The client enforces HTTPS for non-loopback endpoints, but that
  protects the browser hop, not the host.
- Always set `RELAY_TOKEN`. It is compared in constant time. The app keeps the
  token in `sessionStorage` for the current tab only, never in the global store.
- Set `RELAY_ORIGINS` to the app's origin. Empty means all browser origins are
  rejected; `curl` without an `Origin` header still works.
- Use a dedicated unprivileged account, a container, or a microVM. The runner
  has no filesystem isolation beyond a per-session directory; `shell` requests
  can read anything the account can read.
- Workspaces persist across requests for the same session. Delete
  `RELAY_WORKSPACE` to reset them; do not point it at a directory holding
  secrets.
- Timeouts kill the process group. Output and artifact sizes are capped. These
  are resource guards, not a security boundary.
