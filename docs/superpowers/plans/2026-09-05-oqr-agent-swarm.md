# OQR Agent Swarm MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in OQR planning/control-plane runtime that explores once, gates fan-out by contractability, shares cognitive queries, tracks oracle risk, and preserves legacy swarm behavior.

**Architecture:** `Orchestrator` remains the lifecycle owner. OQR is isolated under `src/swarm/oqr/` and returns the existing `TaskGraph`; legacy mode remains the default. New primitives are deterministic and independently testable, while LLM-facing oracle/explorer adapters use the existing `runAgentLLM` + schema-validation pattern already used by the decomposer.

**Tech Stack:** TypeScript 5.8, Vitest 3, Zod 3, existing swarm AgentLLM/TaskGraph/RunEvent infrastructure.

**Spec:** `docs/superpowers/specs/2026-09-05-oqr-agent-swarm-design.md`

## Global Constraints

- `executionMode` defaults to `legacy`.
- Do not introduce a second workflow DAG.
- OQR explores before it forks.
- Uncertain or non-contractable cuts stay width 1.
- Oracles/contracts are structured data, never eval'd model code.
- Heavy indexing/sandbox/portfolio infrastructure is deferred.

---

### Task 1: OQR types and deterministic primitives

**Files:**
- Create: `src/types/swarm/oqr.ts`
- Create: `src/swarm/oqr/query-cache.ts`
- Create: `src/swarm/oqr/belief-state.ts`
- Create: `src/swarm/oqr/partition-optimizer.ts`
- Create: `src/swarm/oqr/conflict-radar.ts`
- Create: `src/swarm/oqr/voi-scheduler.ts`
- Test: `src/test/oqr-primitives.test.ts`

**Interfaces:**
- Produces `OQRConfig`, `Oracle`, `ExplorationResult`, `PartitionDecision`, `ConflictResource`, `OQRAction`, cache/belief/radar/scheduler classes.

- [ ] **Step 1: Write failing tests** covering single-flight cache reuse, invalidation, conservative partitioning, residual-risk math, mandatory VOI actions, and sticky conflict leases.
- [ ] **Step 2: Run `bun run test -- src/test/oqr-primitives.test.ts`** and confirm failures are due to missing OQR modules.
- [ ] **Step 3: Implement the minimal deterministic primitives** with no LLM dependencies.
- [ ] **Step 4: Run `bun run test -- src/test/oqr-primitives.test.ts`** and confirm green.
- [ ] **Step 5: Commit** `feat: add OQR control-plane primitives`.

### Task 2: Oracle compiler and width-1 explorer

**Files:**
- Create: `src/swarm/oqr/oracle-compiler.ts`
- Create: `src/swarm/oqr/explorer.ts`
- Test: `src/test/oqr-planning.test.ts`

**Interfaces:**
- Consumes existing `runAgentLLM`, `buildSimpleMessages`, `safeParseJson`, provider/model config.
- Produces `OracleCompiler.compile()` and `OQRExplorer.explore()` with schema-validated fallback behavior.

- [ ] **Step 1: Write failing tests** for valid structured output and malformed-output fallback.
- [ ] **Step 2: Run the targeted test** and confirm red.
- [ ] **Step 3: Implement compiler/explorer** using Zod schemas and existing AgentLLM conventions.
- [ ] **Step 4: Run the targeted test** and confirm green.
- [ ] **Step 5: Commit** `feat: add OQR oracle compilation and exploration`.

### Task 3: OQR planner runtime

**Files:**
- Create: `src/swarm/oqr/oqr-runtime.ts`
- Create: `src/swarm/oqr/index.ts`
- Modify: `src/types/swarm/run.ts`
- Test: `src/test/oqr-runtime.test.ts`

**Interfaces:**
- Produces `OQRRuntime.plan(task, push, signal)` returning `{ graph, oracleSet, beliefState, partition }`.
- Adds typed `RunEvent` variants for OQR planning/risk/cache/conflict observability.

- [ ] **Step 1: Write failing tests** proving oracle compilation precedes exploration, exploration precedes partition, and non-contractable proposals remain single-node.
- [ ] **Step 2: Run targeted tests** and confirm red.
- [ ] **Step 3: Implement graph construction** using the existing `TaskGraph`, `newGraphId`, and `newTaskId`.
- [ ] **Step 4: Run targeted tests** and confirm green.
- [ ] **Step 5: Commit** `feat: add OQR planning runtime`.

### Task 4: Legacy-safe orchestrator integration

**Files:**
- Modify: `src/types/swarm/run.ts`
- Modify: `src/swarm/orchestrator.ts`
- Test: `src/test/oqr-orchestrator.test.ts`

**Interfaces:**
- Adds optional `executionMode?: 'legacy' | 'oqr'` and `oqr?: Partial<OQRConfig>` to `OrchestratorConfig`/default options.
- OQR mode replaces only the route/decompose planning section; both paths converge on the existing TaskGraph execution loop.

- [ ] **Step 1: Write failing tests** proving default config is legacy and OQR mode emits OQR planning events before graph execution.
- [ ] **Step 2: Run targeted tests** and confirm red.
- [ ] **Step 3: Add the minimal orchestrator branch** without changing existing legacy code semantics.
- [ ] **Step 4: Run targeted + existing swarm tests** and confirm green.
- [ ] **Step 5: Commit** `feat: integrate OQR as opt-in swarm mode`.

### Task 5: Verification and review

**Files:** all branch changes.

- [ ] **Step 1: Run** `bun run test`.
- [ ] **Step 2: Run** `bun run lint`.
- [ ] **Step 3: Run** `bun run build`.
- [ ] **Step 4: Review the full diff** against the spec: no duplicate DAG, legacy default preserved, explore-before-fork enforced, no speculative infrastructure.
- [ ] **Step 5: Open a draft PR** documenting verified results and explicit Phase 2 limitations.
