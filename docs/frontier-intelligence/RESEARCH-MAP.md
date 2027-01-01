# Research map

The source brief for this work is `AP-Chat-Frontier-Intelligence-Implementation-Prompt.md`.
It names the reference papers and documentation below. This session did **not**
re-download or re-verify them; the "AP-Chat decision" column is what the
repository already implements or what this increment adopted, and it is the only
column that is a claim about this codebase.

Where a claim below matters to a test, the test is the evidence, not the paper.

| Source (as named in the brief) | What it is used for | Limitation to keep in mind | AP-Chat decision |
|---|---|---|---|
| RefineAct (ASE 2026) | Natural-language instructions to formal predicates with pre/postconditions checked at runtime | Reported gains do not transfer automatically to a different harness and task mix | Keep the existing deterministic compiler and verifier; a model may propose fields, never authorize them |
| AgentSpec (2025) | A DSL for triggers, predicates and enforcement outside the model | A policy language is only as good as the events it can observe | `execution/policy.ts` stays the single authorization boundary; no second rule language was added |
| LLMCompiler (2023) | Dependency-aware parallel function-call graphs | Safe parallelism depends on declared effects, which most real tools do not declare | Graph execution stays bounded by `EffectSemantics`; a tool with unknown effects cannot be registered |
| ToolSandbox / τ-bench | Stateful tools, intermediate milestones, pass^k | Benchmarks assume their own environments | No benchmark numbers were measured here; the repository keeps its own benchmarks under `scripts/` |
| SWE-agent, OpenHands, Daytona | Agent-computer interface and environment separation | A worktree is not a security boundary | `src/sandbox/` keeps workspace isolation distinct from privilege isolation; documented in `docs/architecture-ownership.md` |
| OSWorld / WebArena / WebVoyager | State-based computer-use evaluation | Real websites are not reproducible | Computer use is not implemented as a live driver in this increment |
| AMA-Bench / MemoryArena | Trajectory memory and cross-session lift | Memory lift must be measured against a no-memory baseline | Palimpsest remains the memory owner; no second memory store was added |
| Temporal durable execution | Event-history replay, retries, idempotency | Retrying a whole workflow repeats side effects | Kernel retry follows `retryDecision`; unknown non-idempotent outcomes are reconciled, not replayed |
| OWASP AI Agent Security, AgentDojo | Prompt injection, least privilege, approval binding | Adversarial suites are never exhaustive | Untrusted content cannot authorize an effect (`authorizeAction` denies it) |
| Multiagent debate / LLM-as-judge reliability work | Independent proposals, order effects, judge validity | Agreement is not truth; judges share training data | No consensus engine was added in this increment; a majority vote is not treated as evidence |
| Design2Code / DCGen | Screenshot to structured design specification | Visual similarity is not behaviour | Not implemented in this increment |
| Failure-detection preprint (Aug 2026) | Telemetry-based failure prediction and alarms | Exploratory; false-alarm trade-off must be measured | Adopted only the deterministic, explainable part (`execution/failure-prediction.ts`); no statistical model |

## Decisions this increment made from the map

1. **Deterministic first.** Contradiction and scope analysis are string and
   policy rules, not model judgments, because an authorization question must not
   be answerable by the party that wants the permission.
2. **A plan cannot outlive its contract.** The verification plan is derived from
   the Intent Contract by a pure function, so a plan revision cannot drop a
   mandatory check.
3. **Prediction is advisory.** The failure predictor returns a recommendation and
   a `halt` flag. Nothing in the kernel reads it to stop a run; only the health
   report surfaces it.
4. **No new dependency.** Everything is TypeScript over existing types.
5. **An engine with no adapter is removed.** The computer operator and the
   visual comparator were deleted: this repository has no browser driver and no
   render-measurement source, so the code could not act on a real page or image.
   Keeping a driver interface with no driver would be scaffold with tests.
6. **Review uses the existing provider path.** `POST /api/intelligence/consensus`
   resolves the caller's credentials and calls the same adapters the executors
   use, so multi-model review adds no second provider integration.
