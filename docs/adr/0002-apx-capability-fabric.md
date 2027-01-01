# ADR 0002 — APX capability fabric on the execution kernel

Status: accepted (2026-11-14)
Context: implementing APX 2.0 in the ap-chat repository.

## Decision

Build APX as `src/apx`, a host-governed capability fabric layered on the
existing execution kernel. Every APX invocation is a normal kernel tool
dispatch; every durable fact is a kernel journal entry. APX owns only its
inventory: artifacts, instances, grants, registry generations and diagnostics
in `data/apx/state.json`.

The five concepts stay separate: artifact, instance, capability, provider,
invocation. A provider is registered as a deterministic kernel tool
(`apx.<plugin>.<capability>.v<version>`), so the kernel's existing snapshot and
pinning machinery applies without a second durable engine.

## Why not a separate plugin runtime

- The repository already owns execution authority, policy, approvals, durable
  attempts, verification, replay and scheduling in `src/execution`. A second
  runtime would duplicate all of them and create two sources of truth.
- Declarative workflows compile to the existing `CompileResult` contract and are
  validated by the existing graph validator; this reuses the durable kernel,
  verifier and replay studio unchanged.
- Registry generations are committed in the host, not the kernel: the kernel
  remains small and unaware of plugin lifecycle.

## Why declarative is the default

Arbitrary dynamic code cannot be isolated in this deployment. Loading generated
JavaScript would create an unenforceable security claim. Declarative workflows
are validated data interpreted by the host, can be permission-checked before
installation, and fit the existing capability factory. Native code remains
available only as an explicitly trusted `developer` runtime.

## Consequences

- Kernel changes are minimal: `ToolRegistry.unregister`, an `apx_snapshot`
  journal kind, and an `apxSnapshot` option written in the run-creation
  transaction.
- Pinning is implementation pinning. Old runs retain tool ids/versions while
  grants are re-evaluated live, so revocation applies to older runs.
- Registry generations are immutable; updates stage services and providers
  locally and publish atomically. Failed candidates never become authoritative.
- `FileApxStore` is single-process. Horizontal scaling must add a database lease
  and transactional inventory before APX is deployed on multiple hosts.
- Native plugins are trusted code in-process. APX bounds authority, not memory.
  Documentation and tests must not describe them as sandboxed.
- No artifact download path exists. Adding one requires manifest signing,
  provenance and dependency-lock review first.
