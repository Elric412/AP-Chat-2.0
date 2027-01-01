import type { ProviderId } from '../../types/models';
import type { RunId } from '../../types/swarm/ids';
import { newGraphId, newTaskId } from '../../types/swarm/ids';
import type {
  ExplorationResult,
  OQRConfig,
  OQRConfigInput,
  OracleSet,
  PartitionDecision,
} from '../../types/swarm/oqr';
import { resolveOQRConfig } from '../../types/swarm/oqr';
import type { SwarmError } from '../../types/swarm/errors';
import type { RunEvent } from '../../types/swarm/run';
import type { SpanHandle, Tracer } from '../../diagnostics/trace';
import { normalizeError } from '../../diagnostics/classify';
import type { TaskNode } from '../../types/swarm/task-graph';
import type { AgentLLMModelTarget } from '../agent-llm';
import { TaskGraph } from '../task-graph';
import { BeliefState } from './belief-state';
import { OQRExplorer } from './explorer';
import { OracleCompiler } from './oracle-compiler';
import { PartitionOptimizer } from './partition-optimizer';

interface OracleCompilerLike {
  compile(args: { task: string; provider: ProviderId; model: string; signal: AbortSignal; apiKey?: string; onError?: (error: SwarmError) => void; fallbackModels?: AgentLLMModelTarget[]; runId?: string }, maxOracles?: number): Promise<OracleSet>;
}

interface ExplorerLike {
  explore(args: { task: string; provider: ProviderId; model: string; signal: AbortSignal; apiKey?: string; onError?: (error: SwarmError) => void; fallbackModels?: AgentLLMModelTarget[]; runId?: string }, oracleSet: OracleSet): Promise<ExplorationResult>;
}

export interface OQRRuntimeInit {
  runId: RunId;
  provider: ProviderId;
  model: string;
  apiKey?: string;
  config?: OQRConfigInput;
  oracleCompiler?: OracleCompilerLike;
  explorer?: ExplorerLike;
  tracer?: Tracer;
  parentSpan?: SpanHandle;
  /** Compatible fallback models for planning, selected from configured providers. */
  fallbackModels?: AgentLLMModelTarget[];
}

export interface OQRPlanResult {
  graph: TaskGraph;
  oracleSet: OracleSet;
  beliefState: BeliefState;
  exploration: ExplorationResult;
  partition: PartitionDecision;
  planningError?: SwarmError;
  /** Set when OQR completed without a planning error. */
  planningSource?: 'oqr' | 'oqr_degraded';
}

export class OQRRuntime {
  private readonly runId: RunId;
  private readonly provider: ProviderId;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly config: OQRConfig;
  private readonly oracleCompiler: OracleCompilerLike;
  private readonly explorer: ExplorerLike;
  private readonly tracer?: Tracer;
  private readonly parentSpan?: SpanHandle;
  private readonly fallbackModels: AgentLLMModelTarget[];

  constructor(init: OQRRuntimeInit) {
    this.runId = init.runId;
    this.provider = init.provider;
    this.model = init.model;
    this.apiKey = init.apiKey;
    this.config = resolveOQRConfig(init.config);
    this.oracleCompiler = init.oracleCompiler ?? new OracleCompiler();
    this.explorer = init.explorer ?? new OQRExplorer();
    this.tracer = init.tracer;
    this.parentSpan = init.parentSpan;
    this.fallbackModels = init.fallbackModels ?? [];
  }

  async plan(
    task: string,
    push: (event: RunEvent) => void,
    signal: AbortSignal,
  ): Promise<OQRPlanResult> {
    let planningError: SwarmError | undefined;
    const exploreAbort = new AbortController();
    const args = {
      task,
      provider: this.provider,
      model: this.model,
      signal,
      apiKey: this.apiKey,
      fallbackModels: this.fallbackModels,
      runId: String(this.runId),
      onError: (error: SwarmError) => {
        planningError ??= error;
        exploreAbort.abort();
      },
    };

    const onParentAbort = () => exploreAbort.abort();
    if (signal.aborted) exploreAbort.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });

    let oracleSet: OracleSet;
    let exploration: ExplorationResult = {
      summary: 'Skipped exploration after planning error.',
      regions: [{ id: 'r1', title: 'Implementation', objective: task, workScore: 10 }],
      boundaries: [],
      unresolvedQuestions: [],
    };

    const startOracle = () => {
      if (!this.config.oracleCompilation.enabled) return Promise.resolve(disabledOracleSet(task));
      const oracleSpan = this.tracer?.startSpan('swarm.planner.model_call', 'model', {
        ...(this.parentSpan ? { parent: this.parentSpan } : {}),
        attributes: { plannerPhase: 'oracle_compile', provider: this.provider, model: this.model },
      });
      return this.oracleCompiler.compile(args, this.config.oracleCompilation.maxOracles).then((set) => {
        this.tracer?.endSpan(oracleSpan, planningError ? 'error' : 'ok', {
          oracleCount: set.oracles.length,
          concurrent: true,
        }, planningError);
        return set;
      }).catch((error) => {
        exploreAbort.abort();
        this.tracer?.endSpan(oracleSpan, 'error', { concurrent: true }, error);
        throw error;
      });
    };

    try {
      const oraclePromise = startOracle();
      // Give a synchronous compile failure (for example a missing credential)
      // one microtask to report before exploration starts. Successful provider
      // calls still run oracle compilation and exploration concurrently.
      await Promise.resolve();
      if (signal.aborted) exploreAbort.abort();

      let explorationPromise: Promise<ExplorationResult>;
      if (planningError || signal.aborted || exploreAbort.signal.aborted) {
        explorationPromise = Promise.resolve(exploration);
      } else {
        const exploreSpan = this.tracer?.startSpan('swarm.planner.model_call', 'model', {
          ...(this.parentSpan ? { parent: this.parentSpan } : {}),
          attributes: { plannerPhase: 'explore', provider: this.provider, model: this.model },
        });
        explorationPromise = this.explorer.explore(
          { ...args, signal: exploreAbort.signal },
          disabledOracleSet(task),
        ).then((result) => {
          this.tracer?.endSpan(exploreSpan, planningError ? 'cancelled' : 'ok', { regions: result.regions.length });
          return result;
        }).catch((error) => {
          const planningFailure: SwarmError = isSwarmError(error)
            ? error
            : {
                kind: 'internal',
                message: error instanceof Error ? error.message : String(error),
                normalized: normalizeError(error, {
                  component: 'swarm-oqr-explorer',
                  operation: 'swarm.planner.model_call',
                  stage: 'exploration',
                  details: { provider: this.provider, model: this.model, plannerPhase: 'explore' },
                }),
              };
          args.onError?.(planningFailure);
          this.tracer?.endSpan(exploreSpan, 'error', {}, error);
          return {
            summary: 'Skipped exploration after planning error.',
            regions: [{ id: 'r1', title: 'Implementation', objective: task, workScore: 10 }],
            boundaries: [],
            unresolvedQuestions: [],
          };
        });
      }

      [oracleSet, exploration] = await Promise.all([oraclePromise, explorationPromise]);
    } finally {
      signal.removeEventListener('abort', onParentAbort);
    }

    push({ type: 'oqr_oracles_compiled', oracleCount: oracleSet.oracles.length });

    const beliefState = new BeliefState(oracleSet.oracles);
    push({ type: 'oqr_belief_updated', residualRisk: beliefState.residualRisk() });

    push({ type: 'oqr_exploration_started' });
    if (planningError) {
      exploration = {
        summary: 'Skipped exploration after planning error.',
        regions: [{ id: 'r1', title: 'Implementation', objective: task, workScore: 10 }],
        boundaries: [],
        unresolvedQuestions: [],
      };
    }
    push({ type: 'oqr_exploration_completed', regions: exploration.regions.length });

    const partition = new PartitionOptimizer(this.config.partition).decide(exploration);
    push({
      type: 'oqr_partition_decision',
      decision: partition.kind,
      branches: partition.kind === 'fork' ? partition.regions.length : 1,
      reason: partition.reason,
    });

    if (partition.kind === 'fork') {
      for (const contract of partition.contracts) push({ type: 'oqr_contract_created', contractId: contract.id });
    }

    return {
      graph: this.buildGraph(task, oracleSet, exploration, partition),
      oracleSet,
      beliefState,
      exploration,
      partition,
      ...(planningError ? { planningError, planningSource: 'oqr_degraded' as const } : { planningSource: 'oqr' as const }),
    };
  }

  private buildGraph(
    task: string,
    oracleSet: OracleSet,
    exploration: ExplorationResult,
    partition: PartitionDecision,
  ): TaskGraph {
    const graph = new TaskGraph(newGraphId(), this.runId);
    const globalCriteria = oracleSet.oracles.filter((oracle) => oracle.required).map((oracle) => oracle.description);

    if (partition.kind === 'single') {
      graph.addNode(this.node({
        title: 'OQR Implementation',
        instruction: [
          `Complete the user's task: ${task}`,
          `Shared exploration: ${exploration.summary}`,
          `Acceptance oracles:\n${renderList(globalCriteria)}`,
          `Partition decision: width 1. ${partition.reason}`,
        ].join('\n\n'),
        objective: task,
        successCriteria: globalCriteria,
      }));
      return graph;
    }

    for (const region of partition.regions) {
      const relevantContracts = partition.contracts.filter((contract) => contractRegions(contract.boundary).includes(region.id));
      const contractText = relevantContracts.length > 0
        ? relevantContracts.map((contract) => `Contract ${contract.id}: ${contract.description}`).join('\n')
        : 'No cross-region contract applies directly to this branch.';
      const localCriteria = [
        `Complete this region objective: ${region.objective}`,
        ...relevantContracts.map((contract) => `Preserve contract ${contract.id}: ${contract.description}`),
      ];

      graph.addNode(this.node({
        title: region.title,
        instruction: [
          `User task: ${task}`,
          `Shared exploration: ${exploration.summary}`,
          `Your region objective: ${region.objective}`,
          `Contracts:\n${contractText}`,
          `Global acceptance oracles (context only; final acceptance evaluates these across the combined result):\n${renderList(globalCriteria)}`,
          'Stay inside this region. Treat contracts as shared compatibility requirements; do not silently redefine them.',
        ].join('\n\n'),
        objective: region.objective,
        successCriteria: localCriteria,
      }));
    }
    return graph;
  }

  private node(input: { title: string; instruction: string; objective: string; successCriteria: string[] }): TaskNode {
    return {
      id: newTaskId(),
      runId: this.runId,
      title: input.title,
      instruction: input.instruction,
      status: 'pending',
      depth: 0,
      dependsOn: [],
      assignedAgentId: null,
      suggestedSkillId: null,
      agentRole: 'OQR Implementer',
      agentSystemPrompt: 'You are an implementation worker inside OQR. Use the shared exploration and contracts as fixed context. Produce evidence for your region criteria and avoid uncontracted cross-region changes.',
      result: null,
      error: null,
      tokenUsage: null,
      startedAt: null,
      finishedAt: null,
      contract: {
        objective: input.objective,
        role: 'OQR Implementer',
        successCriteria: input.successCriteria,
        provenance: { createdBy: 'planner', depth: 0, reason: 'OQR explore-before-fork plan' },
      },
    };
  }
}

function isSwarmError(value: unknown): value is SwarmError {
  return Boolean(value && typeof value === 'object' && 'kind' in value && typeof (value as { kind?: unknown }).kind === 'string');
}

function disabledOracleSet(task: string): OracleSet {
  return { specDigest: task, oracles: [], createdAt: Date.now() };
}

function renderList(items: string[]): string {
  return items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : '- none';
}

function contractRegions(boundary: string): string[] {
  return boundary.split('->').map((part) => part.trim()).filter(Boolean);
}
