# Palimpsest Memory Intelligence 2.0 — Research Notes

Status key: **[established]** peer-reviewed cognitive science finding; **[analogy]** engineering analogy
from that finding; **[speculative]** design idea not validated empirically.

## 1. Complementary Learning Systems (CLS)
- Hippocampus rapidly encodes specific episodes; neocortex slowly extracts statistical structure and
  schemas through interleaved replay. **[established]**
- Direct hippocampal-to-neocortical transfer without replay causes catastrophic interference;
  interleaved replay is required for stable integration. **[established]**
- Palimpsest application **[analogy]**: keep the append-only episodic ledger separate from derived semantic
  beliefs/patterns; only promote derived rows through audited consolidation (sleep/Dream) and require
  independent evidence. Expect benefit: no single episode becomes a global rule. Cost: medium (exists).
  Risk: replay quality limits semantic quality.

## 2. Pattern separation and pattern completion
- The dentate gyrus decorrelates similar inputs (pattern separation); CA3 completes memories from partial
  cues (pattern completion). Over-generalisation from similar cues is a known failure mode. **[established]**
- Entity/project identity is an explicit contextual tag, not a similarity score. **[analogy]**
- Palimpsest application **[analogy]**: hard applicability gate before ranking; project identity from
  authoritative metadata or explicit user mention; explicit entity resolution; no inference from task
  similarity ("coding task" does not imply a specific project). Benefit: eliminates cross-project
  contamination. Cost: medium. Risk: over-strict gates hide memory the user expected; mitigated by explicit
  mention activation and calibrated abstention.

## 3. Working memory and executive control
- Prefrontal goals bias which long-term representations enter working memory; goal-irrelevant items are
  suppressed proactively. **[established]**
- Palimpsest application **[analogy]**: MemoryActivationContext is the executive controller. Current user
  instruction outranks historical associations. Benefits: fewer false activations. Cost: low.

## 4. Sleep, replay, systems consolidation
- Replay during sleep supports consolidation, schema integration and selective strengthening; forgetting
  and reconsolidation are active processes. **[established]**
- Palimpsest application **[analogy]**: Dream replays new experiences incrementally, validates evidence,
  detects contradictions/stale state, consolidates, and maintains project views. Retaining an experience
  and maintaining its current relevance are separate. Cost: medium-high. Risk: over-consolidation; guarded
  by deterministic validators, rollback and checkpoints.

## 5. Forgetting and adaptive retention
- Forgetting is adaptive: accessibility decays faster than factual validity; interference and retrieval
  competition matter. **[established]**
- Palimpsest application **[analogy]**: separate dimensions (validity, confidence, activation, utility,
  retention, freshness) and lifecycle states (active, dormant, archived, expired, superseded, disputed,
  retracted). Old-but-valid facts become dormant, not false. Cost: medium.

## 6. External AI memory systems
- MemGPT/Letta: hierarchical memory tiers with paging and explicit memory management. **[established
  engineering]**
- Mem0: extraction, update and conflict resolution (add/update/delete), graph memory, decoupled vector/graph
  stores. **[established engineering]**
- Google Memory Bank: scoped (user/project) summaries and forgetting curves with importance-weighted
  decay. **[established engineering]**
- OpenAI ChatGPT memory/Dream: user-visible memory controls, project-scoped memory, background
  consolidation. **[established engineering]**
- Anthropic agent memory: hierarchical memory files, context editing, scoped retrieval. **[established
  engineering]**
- LongMemEval / LoCoMo: long-term conversational memory benchmarks measuring information extraction,
  multi-session reasoning, temporal reasoning, knowledge updates and abstention. **[established benchmarks]**
- Adoption in Palimpsest: reuse the existing ledger/tiers/utility/Dream scaffolding; add explicit semantic
  applicability (storage scope != semantic scope), hard gates, calibrated abstention, separate lifecycle
  dimensions, conservative outcome attribution, audited Dream checkpoints, project knowledge views,
  health diagnostics and adversarial contamination tests. Do not add a second store or framework.
