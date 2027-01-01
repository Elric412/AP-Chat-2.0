# Project Brain

Project Brain is a revision-aware index of a real workspace: files, declarations, imports, and the relationships the
indexer could evidence. It is **not** a memory engine. Palimpsest remembers conversations; Project Brain reads source.

```
workspace source → inventory policy → content hash → syntax parser → graph → snapshot (index revision)
                                                                          ↓
                                     retrieval (symbol / path / lexical / dependency / tests / docs)
                                                                          ↓
                                                   context package with file + line + revision evidence
```

## What the index claims

| Claim | Confidence | Provenance |
| --- | --- | --- |
| A declaration named `X` exists at lines a–b | deterministic | `parser` |
| File A imports file B | deterministic specifier, deterministic path rule | `path-resolution` (0.95) |
| Test T covers source S | T imports S and is classified a test | `test-convention` (0.9) |
| Doc D mentions `path/to/file.ts` | the path string appears | `link-scan` (0.9) |
| File A references symbol `S` | `S`'s identifier appears in A, and A imports S's file | `identifier-scan` (0.6) |
| Doc D mentions symbol `S` | `S`'s identifier appears | `identifier-scan` (0.5) |

There is no semantic indexer (SCIP/LSIF) and no embeddings. Impact reports therefore state their blind spot: dynamic
imports, reflection and cross-package callers are invisible, so *absence of a dependent is not proof of safety*.

## Pipeline

1. **Inventory** (`inventory.ts`) — path policy first, content checks second. `node_modules`, `dist`, `build`,
   `coverage`, `.git`, virtualenvs and other derived trees are excluded; credential files are excluded **by name**
   (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials.json`, `secrets*`, …), so a secret never enters the index whatever
   its extension. Hidden files, binaries and files above the size ceiling are skipped.
2. **Hash** — SHA-256 of the file body is the change identity. A source can supply per-file fingerprints instead
   (GitHub blob SHAs), which is what lets an unchanged file be neither read nor parsed.
3. **Parse** (`parsers.ts`) — a registry of `SyntaxParser`s records its id and version on every symbol. TypeScript,
   JavaScript/JSX and Python are supported with anchored, brace/indent-bounded extraction of functions, classes,
   interfaces, types, methods, variables, enums, imports, exports and doc comments. A file that does not parse still
   yields the declarations that matched.
4. **Graph** (`graph.ts`) — `defines`, `imports`, `references`, `tested_by`, `documents`. Plain maps; no graph database.
5. **Revision check** — the source revision is read before and after the build. If it moved, the build is discarded
   (`IndexRevisionMismatchError`) rather than publishing a snapshot that mixes revisions.
6. **Publish** — one `IndexSnapshot` with a content-derived `revisionId`, written atomically.

Incremental builds reuse unchanged files' `FileRecord`, symbols and imports; parsing is skipped for them. Edges are
rebuilt from the merged data, so a change to one file cannot leave another file's relationships stale.

## Workspace sources

| Source | Contract | Notes |
| --- | --- | --- |
| `MemoryWorkspaceSource` | in-memory fixtures | tests, ephemeral analysis |
| `SandboxWorkspaceSource` | browser VFS via a two-method adapter | browser sandbox files, no worker dependency |
| `ServerWorkspaceSource` | a configured root on the Node host | containment checked twice with canonical (`realpath`) roots and requested paths; symlinks are not followed during inventory; revision is derived from actual file contents (not path+size) so same-size edits are detected |
| `GitHubWorkspaceSource` | public repository via the GitHub API | tree + raw contents, blob-sha fingerprints, truncation and rate-limit notes |

Writing stays where it already lives: sandbox tools and the execution kernel. Project Brain is read-only.

## Retrieval and context packages

`search()` combines exact symbol lookup, symbol-prefix lookup, path containment, the bounded lexical term index,
one dependency hop from the strongest hit, and the test/documentation edges. `buildContextPackage()` then selects at
most a handful of files, expands declarations for the matching symbols, includes one hop of relationships, lists the
tests that import the selected files, and reads **only the line ranges it cites**. Every excerpt carries a path, a range
and the index revision; the package declares its confidence and notes when the index is stale.

## APX integration

`createProjectBrainModule({ service, ownerId })` produces a **native** APX plugin with these capabilities:

- `project.search`, `project.symbol_lookup`, `project.find_references`, `project.related_tests`
- `project.impact_analysis`, `project.read_file`, `project.architecture`, `project.context_package`
- `project.status` (read-only) and `project.refresh_index` (idempotent write)

The module is installed per user in that user's workspace scope, and each implementation closes over `ownerId`, so a
model-supplied project id cannot cross an ownership boundary. Indexing is not performed implicitly during chat: a
project is indexed when the user or an explicit agent action asks for it.

## API

`GET/POST /api/projects`, `GET/DELETE /api/projects/:id`, `POST /api/projects/:id/index|refresh`,
`GET /api/projects/:id/{freshness,search,symbol,references,importers,impact,architecture,file,context}`.

## Environment

| Variable | Purpose |
| --- | --- |
| `PROJECT_BRAIN_ROOTS` (or `WORKSPACE_ROOTS`) | `path.delimiter`-separated roots a server workspace may live under; defaults to the process cwd |
| `GITHUB_TOKEN` | optional token for higher GitHub rate limits and private repositories |

## Tests and benchmark

`src/test/project-brain.test.ts` covers the inventory policy, symbol/import/test/documentation extraction, dependency
queries, incremental reuse, revision mismatch, cancellation, owner isolation, server-root containment and the APX
manifest. `scripts/project-brain-benchmark.ts` indexes a directory and prints real timings:

```bash
npx tsx scripts/project-brain-benchmark.ts .          # full build
npx tsx scripts/project-brain-benchmark.ts . --twice  # full + incremental
```

## Known limits

- Syntax only: no type resolution, no SCIP/LSIF, no cross-package references.
- No embedding search; retrieval is deterministic and lexical.
- Language coverage beyond TypeScript/JavaScript/Python is inventory-only (files are searchable, symbols are not).
- GitHub indexing depends on the tree API; a truncated tree is reported in the source notes.
