# Semantic retrieval in Project Brain

Project Brain can use an optional local retrieval service next to its structural
index. The structural index, symbol search, LSP and context packages stay
authoritative. The retrieval service only adds *discovery*: candidate files and
line ranges that are then verified through the Project Brain reader.

## What runs

- One long-lived child process per host, launched as
  `zg server --stdio --mcp-toolset agent` and spoken to over the existing MCP
  client and stdio transport.
- The host never downloads, installs or upgrades the executable. A missing or
  incompatible binary is reported as availability, not as a broken chat.
- Tested version: `0.3.1`. Accepted range: `>=0.3.1 <0.4.0`. An installed
  version outside that range is reported and left alone.
- Index creation runs the CLI: `zg index <root> --embedding <model>`, as a
  background job with progress, cancel and drop.

## Configuration

| Variable | Meaning |
| --- | --- |
| `APCHAT_SEMANTIC_BIN` | Absolute path or PATH name of the executable. `ZVEC_GREP_BIN` is accepted as an alias; otherwise `zg` is looked up on `PATH`. |
| `APCHAT_SEMANTIC_ALLOW_STDIO` | `true` allows a local child process. `MCP_ALLOW_STDIO=true` also allows it. |
| `APCHAT_SEMANTIC_ENABLED` | `false` is a hard off switch, even when the other variables are set. |

Serverless deployments (Vercel, AWS Lambda, Netlify, Cloudflare Pages) and
browser sessions report the provider as not configured. Only a
`ServerWorkspaceSource` — a directory on this host — can be indexed. GitHub,
sandbox and memory workspaces keep structural retrieval only.

## Ownership and consent

- The service resolves the project through Project Brain and takes the root from
  the workspace source. No model, query or request body supplies a root.
- A project owned by another user is refused before any file or process is read.
- Creating an index needs an explicit confirmation. A remote embedding model
  needs a second, separate approval because query text and file content then
  leave the host.
- AP-Chat never runs `auth grant` and never collects credentials. A user-input
  form from the service that asks for a password, token or key is refused as a
  whole.

## User decisions during a search

A search can raise a decision request (`elicitation/create`) from the service,
for example "allow remote embedding for this workspace?". AP-Chat answers it
from the permission the user already recorded for the project:

- remote embedding approved for this project, and the form offers an allow
  choice: the listed allow choice is sent;
- no approval, or a form with no usable choice: a decline or cancel is sent,
  and the search reports why it did not answer;
- a form that asks for a credential: refused, and nothing is sent.

The answer is checked against the requested form first. Undeclared fields are
dropped, so the service receives only what it declared.

## Result handling

- Both structured and compact text results are parsed. A path is re-resolved
  against the canonical root; absolute paths, drive letters, UNC paths and
  `..` segments are refused, not repaired.
- Line ranges are validated and bounded. A malformed item is dropped with a
  note.
- Exact lookups skip semantic retrieval. Mixed requests keep deterministic
  findings and use semantic hits as an additional route.
- The top semantic hits are re-read through Project Brain before they reach a
  model. An unreadable range is reported as unverified, never silently dropped.
- A stale index lowers confidence; it does not hide results.

## Tests

- `npx vitest run src/test/mcp-elicitation.test.ts` — request parsing, credential
  refusal, answer checking, server-initiated decisions, and the round trip with
  a fixture server.
- `npx vitest run src/test/semantic-retrieval.test.ts` — version gate, routing,
  fusion, path checks, ownership, index lifecycle and fallback.

## Known limits

- The tests use fixture servers, not the real executable. Retrieval quality and
  index cost on a real workspace are unmeasured here.
- Per-file indexing progress and storage size are not available from the
  current native output, so those fields stay empty.
- Remote-embedding decisions are answered from the recorded project consent; a
  service that asks a question AP-Chat cannot derive from that consent is
  declined and reported.
