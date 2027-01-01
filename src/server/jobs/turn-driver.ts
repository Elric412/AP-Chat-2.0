/**
 * Server job turn driver.
 *
 * This is the bridge between a durable `BackgroundJob` attempt and the existing
 * Agent runtime. It does not plan, verify, or decide what to do next — it builds
 * the same `runAgent` request the chat executor builds, and lets the existing loop
 * do the work. Everything it adds is durability:
 *
 * - the model is resolved once per attempt through the router (or taken verbatim
 *   when the policy is manual) and the decision is persisted;
 * - each provider request is a durable step (see `durable-adapter.ts`);
 * - each tool invocation is a durable step, non-idempotent by default;
 * - an approval requirement parks the job instead of awaiting a Promise that only
 *   lives as long as this worker;
 * - the job's budget is metered per turn and stops the run mid-flight.
 */

import { runAgent } from '../../agent/runner';
import { composeSystemPrompt } from '../../agent/system-prompt';
import type { AgentTool, AgentEvent } from '../../agent/types';
import { getAdapter } from '../../adapters/registry';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { modelProfileFor } from '../../engine/model-profile';
import { PROVIDER_IDS, type ProviderId } from '../../types/models';
import type { ToolCall, ToolResult } from '../../types/messages';
import type { TokenUsage } from '../../types/adapters';
import { governorFor, credentialScope } from '../../engine/provider-governor';
import { isKeylessProvider } from '../../lib/model-availability';
import { estimateInvocationCostUsd } from '../../models/observation';
import {
  extractRoutingRequirements,
  resolveRoute,
  type ProviderHealthPort,
  type ProviderHealthState,
  type RouteDecisionRecord,
} from '../../models/router';
import { recordModelInvocation } from '../../models/instrumentation';
import type { ModelObservationStore } from '../../models/observation-store';
import {
  JobBudgetExhausted,
  JobWaitSignal,
  type BackgroundJob,
  type JobUsage,
} from '../../jobs/types';
import type { JobAttemptOutcome, JobTurnContext, JobTurnDriver } from '../../jobs/runner';
import type { BackgroundJobStore } from '../../jobs/store';
import type { InferenceParameters } from '../../types/parameters';
import { createDurableAdapter } from './durable-adapter';
import { serverCredentials } from '../security/credentials';
import { serverToolExecutor } from '../tools/server-tool-executor';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import { getToolContract } from '../../tools/tool-contract';
import { beginServerApniTurn, finishServerApniTurn, noteServerCorrection, promptDigestFor } from '../../apni/chat-bridge';
import { apniAdaptationForContract, contextAdviceFromContract } from '../../apni/execution-adaptation';
import { applyContextAdaptation, contextSourcesFromSnapshot } from '../../apni/context-intel';
import { resolveExecutionContract, serializeContract, orderToolsForContract } from '../../execution/contract';
import { ExecutionDiagnosticsCollector } from '../../execution/diagnostics';
import { savePendingApniOutcome, removePendingApniOutcome } from '../apni-outcome-recovery';
import { durableStore } from '../storage/durable-store';
import { rlmReportFromUsage } from '../../apni/rlm-intel';
import {
  compileContext,
  makeCandidate,
  missionContractCandidate,
  renderCompiledContext,
  serverWorkingSets,
  snapshotIdFor,
  workingSetCandidate,
  workingSetForRun,
} from '../../context-intelligence';
import { estimateJsonTokens, estimateTokens } from '../../lib/token-accounting';
import { hashContent } from '../../execution/graph';

export interface ServerJobDriverDeps {
  jobs: BackgroundJobStore;
  observations: ModelObservationStore;
}

/**
 * Provider health for eligibility.
 *
 * Reads the *existing* governor rather than keeping a second breaker: a provider
 * whose credential scope is currently paused by a Retry-After is `rate_limited`.
 * Everything else stays `unknown`, which the router treats as eligible but
 * slightly demoted — it is not evidence of failure.
 */
export function governorHealthPort(apiKeyFor: (providerId: ProviderId) => string | null): ProviderHealthPort {
  return {
    state(providerId: ProviderId): ProviderHealthState {
      if (isKeylessProvider(providerId)) return 'unknown';
      const key = apiKeyFor(providerId);
      if (!key) return 'unavailable';
      const blocked = governorFor(credentialScope(providerId, key)).blockedForMs();
      return blocked > 0 ? 'rate_limited' : 'unknown';
    },
  };
}

function resolveKey(providerId: ProviderId, userId: string): string | null {
  // The operator's environment key is used only when the user has none, exactly
  // as server chat runs already behave. Another user's stored key is never
  // reachable from here: `resolveApiKey` is scoped by `userId`.
  return serverCredentials.resolveApiKey(providerId, userId);
}

function keyedProvidersFor(userId: string): Set<ProviderId> {
  const available = new Set<ProviderId>();
  for (const providerId of Object.values(PROVIDER_IDS)) {
    if (isKeylessProvider(providerId)) continue;
    if (resolveKey(providerId, userId)) available.add(providerId);
  }
  return available;
}

function tokenTotals(usage: TokenUsage): { tokens: number; cost: number } {
  return { tokens: usage.inputTokens + usage.outputTokens + usage.thinkingTokens, cost: 0 };
}

export function createServerJobTurnDriver(deps: ServerJobDriverDeps): JobTurnDriver {
  return async (ctx: JobTurnContext): Promise<JobAttemptOutcome> => {
    const { job, attempt, recorder } = ctx;
    const config = job.config;
    const turnStartedAt = Date.now();

    // ── 1. Choose the model ──────────────────────────────────────────────
    let providerId: ProviderId;
    let modelId: string;
    let decision: RouteDecisionRecord | null = null;

    if (job.routing.mode === 'manual') {
      if (!config.providerId || !config.modelId) {
        throw new Error('This job has no pinned model and its routing policy is manual.');
      }
      providerId = config.providerId;
      modelId = config.modelId;
    } else {
      const toolCount = job.config.sandboxEnabled || job.config.webSearchEnabled ? 1 : 0;
      const requirements = extractRoutingRequirements({
        text: job.objective,
        mode: 'job',
        toolCount,
        agentMode: job.config.agentMode,
        policy: job.routing,
      });
      const keyed = keyedProvidersFor(job.userId);
      const keyCache = new Map<ProviderId, string | null>();
      const apiKeyFor = (id: ProviderId) => {
        if (!keyCache.has(id)) keyCache.set(id, resolveKey(id, job.userId));
        return keyCache.get(id) ?? null;
      };
      const routed = resolveRoute({
        userId: job.userId,
        models: MODEL_REGISTRY.map((entry) => ({ providerId: entry.providerId, modelId: entry.id })),
        requirements,
        policy: job.routing,
        credentials: { keyedProviders: keyed },
        health: governorHealthPort(apiKeyFor),
        observations: deps.observations.list({ userId: job.userId, limit: 5_000 }),
        verifications: deps.observations.listVerifications(job.userId),
        jobId: job.id,
      });
      if (!routed.selected) {
        const reason = routed.decision?.reason ?? 'No eligible model met this job\'s requirements.';
        // If something was only blocked by a missing key, name that provider so
        // the user has an action instead of a dead end. Anything else is a real
        // no-route and belongs in `needs_attention` with the explanation.
        const blockedByKey = routed.candidates.find(
          (candidate) =>
            candidate.exclusions.includes('no_credential') &&
            candidate.exclusions.every((code) => code === 'no_credential' || code === 'provider_unavailable'),
        );
        if (blockedByKey) {
          const wait = deps.jobs.createWait({
            jobId: job.id,
            attemptId: attempt.id,
            kind: 'credentials',
            toolName: null,
            toolCallId: null,
            operation: null,
            target: null,
            reason: `${reason} Adding a ${blockedByKey.providerId} key would make ${blockedByKey.modelId} eligible, and the job resumes from here.`,
            providerId: blockedByKey.providerId,
            expiresAt: null,
          });
          throw new JobWaitSignal(wait, 'waiting_credentials');
        }
        throw new Error(reason);
      }
      providerId = routed.selected.providerId;
      modelId = routed.selected.modelId;
      decision = routed.decision;
      if (decision) {
        deps.observations.saveRouteDecision(decision);
        ctx.emitEvent('route_decided', {
          decisionId: decision.id,
          mode: decision.mode,
          providerId,
          modelId,
          reason: decision.reason,
        });
      }
    }

    // ── 2. Credentials ───────────────────────────────────────────────────
    const apiKey = resolveKey(providerId, job.userId);
    if (!apiKey) {
      // Park with the provider named, so the UI can tell the user which key to
      // add. A bare thrown error would classify correctly but lose that detail.
      const wait = deps.jobs.createWait({
        jobId: job.id,
        attemptId: attempt.id,
        kind: 'credentials',
        toolName: null,
        toolCallId: null,
        operation: null,
        target: null,
        reason: `This job needs a ${providerId} API key that this account does not have. Add one and the job resumes from this step.`,
        providerId,
        expiresAt: null,
      });
      throw new JobWaitSignal(wait, 'waiting_credentials');
    }

    const profile = modelProfileFor(providerId, modelId);
    /*
     * APNI-X on the job surface. A job is an autonomous agent run, so it uses
     * the agent contract: the directive is a working-style note, the memory
     * budget only matters where a recall happens, and the withheld list can
     * only narrow the tools this job was already granted.
     */
    // Re-evaluate the persisted global switch at execution time: a job
    // created before the user turned memory off must not keep using memory.
    const liveMemoryEnabled = isServerMemoryLearningEnabled(job.userId) && job.config.memoryEnabled !== false;
    const jobAllDefinitions = serverToolExecutor.getDefinitions(
      job.config.sandboxEnabled,
      job.config.webSearchEnabled,
      'server',
      liveMemoryEnabled,
      job.config.agentMode,
    );
    noteServerCorrection(job.userId, job.conversationId, job.objective);
    const jobMemoryBudgetBaseline = (config as { memoryMaxChars?: number }).memoryMaxChars ?? 3000;
    const diagnostics = new ExecutionDiagnosticsCollector();
    const apniStartedAt = diagnostics.start();
    const apniTurn = beginServerApniTurn({
      userId: job.userId,
      tenantId: job.userId,
      conversationId: job.conversationId,
      projectId: null,
      missionId: null,
      surface: 'job',
      surfaceIdentity: 'job-turn-driver',
      category: 'orchestrate',
      complexity: 'high',
      stage: 'build',
      prompt: job.objective,
      modelId,
      providerId,
      profileId: null,
      availableTools: jobAllDefinitions.map((definition) => definition.name),
      candidateModelIds: [modelId],
      baseMemoryBudgetChars: jobMemoryBudgetBaseline,
      authorizationCeiling: job.config.sandboxEnabled ? 'workspace_write' : 'read_only',
      memoryConsent: liveMemoryEnabled,
      historyTokens: Math.ceil(job.objective.length / 4),
      contextWindowTokens: profile.contextWindow ?? 32_768,
      rlmSubcallAvailable: false,
      rlmRequested: 'auto',
    });
    const apniAdapted = apniAdaptationForContract(apniTurn, {
      baselineMemoryBudgetChars: jobMemoryBudgetBaseline,
      currentModelId: modelId,
      allowModelRecommendation: false,
      surface: 'job',
      rlmSupported: false,
      // Job context is compiled from its durable working set; there is no
      // Palimpsest recall call to narrow on this surface.
      memoryBudgetSupported: false,
      // Jobs have no skill-selection consumer to order.
      skillsSupported: false,
    });
    diagnostics.stop('apniAdaptationMs', apniStartedAt);
    const jobContractIdentity = {
      tenantId: job.userId,
      userId: job.userId,
      workspaceId: job.conversationId,
      conversationId: job.conversationId,
      sessionId: job.conversationId,
      runId: attempt.runId ?? attempt.id,
      agentId: job.id,
      surface: 'server' as const,
      mode: 'agent' as const,
      policyVersion: 'execution-policy/1',
      workspaceRevision: String(job.updatedAt),
      correlationId: attempt.id,
    };
    const contractStartedAt = diagnostics.start();
    const executionContract = resolveExecutionContract({
      identity: jobContractIdentity,
      mode: 'agent',
      surface: 'job',
      target: 'server',
      memoryEnabled: liveMemoryEnabled,
      memoryPolicySnapshot: job.config.memoryPolicySnapshot,
      memoryPreferences: job.config.memoryPreferences,
      webSearchEnabled: job.config.webSearchEnabled,
      sandboxEnabled: job.config.sandboxEnabled,
      offeredTools: jobAllDefinitions.map((definition) => ({
        name: definition.name,
        capability: definition.name === 'web_search' ? 'web_search' : definition.name,
        requiresApproval: (definition as { requiresApproval?: boolean }).requiresApproval === true,
      })),
      memoryBudgetChars: jobMemoryBudgetBaseline,
      apni: apniAdapted,
    });
    diagnostics.stop('contractPreparationMs', contractStartedAt);
    if (attempt.runId && typeof durableStore.putContractSnapshot === 'function') {
      durableStore.putContractSnapshot(attempt.runId, serializeContract(executionContract));
    }
    if (apniTurn.enabled && apniTurn.policyId !== null) {
      savePendingApniOutcome({
        id: `job:${job.id}:attempt:${attempt.id}`,
        userId: job.userId,
        surface: 'job',
        surfaceIdentity: 'job-turn-driver',
        policyId: apniTurn.policyId,
        policyFingerprint: executionContract.apni.policyFingerprint,
        taskType: apniTurn.taskType,
        complexity: 'high',
        promptDigest: promptDigestFor(job.objective),
        startedAt: turnStartedAt,
        conversationId: job.conversationId,
        missionId: null,
        jobId: job.id,
        attemptId: attempt.id,
        modelId,
        providerId,
        profileId: null,
        strategy: 'background_job',
      });
    }
    deps.jobs.updateAttempt(
      attempt.id,
      { modelId, providerId, routeDecisionId: decision?.id ?? null },
      { fence: attempt.fence },
    );
    ctx.emitEvent('progress', {
      phase: `Running on ${profile.id}`,
      via: decision ? decision.mode : 'manual',
      detail: decision?.reason ?? null,
    });

    // ── 3. Durable provider edge ─────────────────────────────────────────
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(
      (ctx.signal as { reason?: unknown }).reason ?? new Error('Job cancelled.'),
    );
    if (ctx.signal.aborted) onOuterAbort();
    else ctx.signal.addEventListener('abort', onOuterAbort, { once: true });

    const metered: { usage: JobUsage; breach: { kind: 'tokens' | 'cost' | 'turns' | 'tools'; message: string } | null } = {
      usage: {
        modelTurns: 0,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cachedTokens: 0,
        estimatedCostUsd: 0,
      },
      breach: null,
    };

    const checkMeter = (): void => {
      if (metered.breach) return;
      const tokens = metered.usage.inputTokens + metered.usage.outputTokens + metered.usage.thinkingTokens;
      if (metered.usage.modelTurns >= job.budget.maxModelTurns) {
        metered.breach = { kind: 'turns', message: `Model turn limit reached (${job.budget.maxModelTurns}).` };
      } else if (tokens >= job.budget.maxTotalTokens) {
        metered.breach = { kind: 'tokens', message: `Token limit reached (${job.budget.maxTotalTokens}).` };
      } else if (metered.usage.estimatedCostUsd >= job.budget.maxCostUsd) {
        metered.breach = { kind: 'cost', message: `Estimated cost limit reached ($${job.budget.maxCostUsd.toFixed(2)}).` };
      }
      if (metered.breach) {
        controller.abort(new Error(metered.breach.message));
        throw new JobBudgetExhausted(
          metered.breach.kind === 'tokens' ? 'total_tokens' : metered.breach.kind === 'cost' ? 'cost' : 'model_turns',
          metered.breach.message,
        );
      }
    };

    const adapter = createDurableAdapter({
      inner: getAdapter(providerId),
      recorder,
      providerId,
      modelId,
      routeDecisionId: decision?.id ?? null,
      keyPrefix: job.id,
      onTurn: (info) => {
        metered.usage.modelTurns += 1;
        if (info.usage) {
          metered.usage.inputTokens += info.usage.inputTokens;
          metered.usage.outputTokens += info.usage.outputTokens;
          metered.usage.thinkingTokens += info.usage.thinkingTokens;
          metered.usage.cachedTokens += info.usage.cachedTokens;
          const pricing = profile.pricing;
          metered.usage.estimatedCostUsd += estimateInvocationCostUsd(pricing, {
            inputTokens: info.usage.inputTokens,
            outputTokens: info.usage.outputTokens,
            thinkingTokens: info.usage.thinkingTokens,
            cachedTokens: info.usage.cachedTokens,
          });
        }
        // Passport: one observation per provider request, at the provider edge.
        // A replayed turn is recorded as its own observation only when it was a
        // real call; a replay would otherwise inflate the invocation count.
        if (!info.replayed) {
          recordModelInvocation(deps.observations, {
            userId: job.userId,
            providerId,
            modelId,
            operation: 'agent_turn',
            taskCategory: decision?.taskCategory ?? 'tool_agent',
            routeDecisionId: decision?.id ?? null,
          }, {
            usage: info.usage ?? undefined,
            latencyMs: info.latencyMs,
            status: 'ok',
          });
        }
        ctx.emit({ phase: `Model turn ${metered.usage.modelTurns}`, detail: profile.id });
        checkMeter();
      },
    });

    // ── 4. Tools, each a durable step ────────────────────────────────────
    // The contract is the single authority: its tool set already applied APNI
    // withholding and recommendations to the job's own grants.
    const definitions = orderToolsForContract(executionContract, executionContract.capabilities.tools).flatMap((name) => {
      const definition = jobAllDefinitions.find((candidate) => candidate.name === name);
      return definition ? [definition] : [];
    });
    const jobLogicalRunId = `job:${job.id}:attempt:${attempt.id}`;
    const finalizeJobFailure = (lifecycle: 'failed' | 'aborted' | 'partial'): void => {
      if (!apniTurn.enabled || apniTurn.policyId === null) return;
      finishServerApniTurn({
        userId: job.userId,
        policyId: apniTurn.policyId,
        conversationId: job.conversationId,
        projectId: null,
        missionId: null,
        category: 'orchestrate',
        complexity: 'high',
        prompt: job.objective,
        components: {
          modelId,
          providerId,
          profileId: null,
          skills: [],
          tools: [],
          strategy: 'background_job',
        },
        outcome: {
          completed: false,
          verified: false,
          verificationMethod: 'none',
          userCorrected: false,
          userAccepted: null,
          tokens: metered.usage.inputTokens + metered.usage.outputTokens + metered.usage.thinkingTokens,
          latencyMs: Math.max(0, Date.now() - turnStartedAt),
          costUsd: metered.usage.estimatedCostUsd,
          lifecycle,
        },
        startedAt: turnStartedAt,
        evidenceIds: [`job:${job.id}:attempt:${attempt.id}`],
        surfaceIdentity: 'job-turn-driver',
        runId: attempt.id,
        logicalRunId: jobLogicalRunId,
      });
      removePendingApniOutcome(jobLogicalRunId);
    };

    const tools: AgentTool[] = definitions.map((definition) => ({
      definition,
      execute: async (call: ToolCall, toolCtx): Promise<ToolResult> => {
        // Side-effect classification: a tool is only safe to repeat when BOTH the
        // registry's retryPolicy says so AND the canonical tool contract agrees
        // (safeToRetry). This keeps the kernel's and the jobs runner's view of a
        // tool's side effects from drifting apart.
        const contract = getToolContract(definition.name);
        const registryRetryable = Boolean(definition.retryPolicy?.retryable && definition.retryPolicy?.idempotent);
        const contractRetryable = contract ? contract.effects.safeToRetry : true;
        const retryable = registryRetryable && contractRetryable;
        const outcome = await recorder.tool<ToolResult>({
          stableKey: `${job.id}:tool:${call.id}`,
          name: `${definition.name}`,
          providerId,
          modelId,
          routeDecisionId: decision?.id ?? null,
          idempotencyKey: call.id,
          retryPolicy: retryable ? 'retry' : 'never',
          decode: (step) => {
            try {
              return JSON.parse(step.result ?? '') as ToolResult;
            } catch {
              return { toolCallId: call.id, output: step.result ?? '', isError: false };
            }
          },
          encode: (result) => ({
            result: JSON.stringify(result),
            usage: { ...metered.usage, modelTurns: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, estimatedCostUsd: 0, toolCalls: 1 },
          }),
          execute: async () => {
            if (!executionContract.capabilities.tools.includes(call.toolName)) {
              return { toolCallId: call.id, output: `Tool "${call.toolName}" is not authorized by this job's execution contract.`, isError: true };
            }
            if (metered.usage.toolCalls >= job.budget.maxToolCalls) {
              throw new JobBudgetExhausted(
                'tool_calls',
                `Tool call limit reached (${job.budget.maxToolCalls}).`,
              );
            }
            const result = await serverToolExecutor.executeTool(
              call,
              job.conversationId,
              attempt.runId ?? undefined,
              {
                webSearchEnabled: job.config.webSearchEnabled,
                sandboxEnabled: job.config.sandboxEnabled,
                memoryEnabled: liveMemoryEnabled && isServerMemoryLearningEnabled(job.userId),
                provider: job.config.providerId ?? null,
                model: job.config.modelId ?? null,
                executionContract,
              },
              job.config.sandboxEnabled,
              toolCtx.signal,
              job.userId,
            );
            metered.usage.toolCalls += 1;
            return result;
          },
        });
        return outcome.value;
      },
    }));

    // ── 5. Durable approval ──────────────────────────────────────────────
    const resolvedApprovals = new Map<string, 'approved' | 'denied' | 'expired' | 'cancelled' | 'provided'>();
    for (const wait of deps.jobs.listWaits(job.id)) {
      if (wait.kind === 'approval' && wait.resolvedAt !== null && wait.toolCallId && wait.resolution) {
        resolvedApprovals.set(wait.toolCallId, wait.resolution);
      }
    }
    const pendingWait: { value: ReturnType<BackgroundJobStore['createWait']> | null } = { value: null };

    const requestApproval = async (request: { call: ToolCall; reason: string }): Promise<boolean> => {
      const decided = resolvedApprovals.get(request.call.id);
      if (decided) return decided === 'approved';
      if (!pendingWait.value) {
        pendingWait.value = deps.jobs.createWait({
          jobId: job.id,
          attemptId: attempt.id,
          kind: 'approval',
          toolName: request.call.toolName,
          toolCallId: request.call.id,
          operation: request.call.toolName,
          target: null,
          reason: request.reason,
          providerId,
          expiresAt: null,
        });
      }
      // Stop the run through the abort path: `approvalDecision` swallows a throw
      // from this hook and reports a denial, so the signal is the reliable stop.
      controller.abort(new Error('Waiting for approval.'));
      return false;
    };

    // ── 6. Run the existing agent loop ───────────────────────────────────
    let emittedProgress = 0;
    const emitAgentEvent = (event: AgentEvent): void => {
      if (event.type === 'task_progress') {
        emittedProgress += 1;
        ctx.emit({ phase: event.title, detail: event.status });
      }
    };

    // A background job used to reach the loop with no system message at all,
    // and its saved system prompt was passed as `taskPlan`. That gave the model
    // the user's instructions formatted as a plan and no policy. Compose the
    // real system prompt here, as the chat executor does.
    // The job's objective is a mission contract, and its Working Set is durable
    // task state. Both enter one compiled budget with the system policy and the
    // tool schemas; nothing is appended after compilation.
    const workingSetScope = `job:${job.id}`;
    const jobWorkingSet = workingSetForRun({
      objective: job.objective,
      stage: 'build',
      existing: await serverWorkingSets.load(workingSetScope),
      workspaceRevision: job.id,
    });
    const jobCandidates = [
      makeCandidate({
        id: 'platform-policy',
        sourceType: 'system-instruction',
        content: composeSystemPrompt(config.systemPrompt ?? '', {
          mode: 'agent',
          toolNames: definitions.map((definition) => definition.name),
        }),
        trust: 'trusted-system',
        mandatory: true,
        cacheStability: 'stable',
        tokens: estimateTokens(config.systemPrompt ?? ''),
        provenance: 'system-prompt',
        selectionReason: 'background job policy',
      }),
      missionContractCandidate({
        id: job.id,
        objective: job.objective,
        revision: String(job.updatedAt),
        stage: 'build',
        owner: job.userId,
      }),
      workingSetCandidate(jobWorkingSet, { stage: 'build', owner: job.userId, scope: workingSetScope }),
      ...(executionContract.apni.directive ? [makeCandidate({
        id: 'apni-directive',
        sourceType: 'mission-state' as const,
        content: executionContract.apni.directive,
        trust: 'runtime-state' as const,
        mandatory: false,
        cacheStability: 'volatile' as const,
        tokens: estimateTokens(executionContract.apni.directive),
        provenance: 'apni',
        selectionReason: 'learned policy for this job',
      })] : []),
      makeCandidate({
        id: 'tool-schemas',
        sourceType: 'tool-schema',
        rendered: false,
        content: null,
        reference: 'provider-tool-schemas',
        trust: 'trusted-system',
        mandatory: true,
        cacheStability: 'stable',
        tokens: estimateJsonTokens(definitions),
        provenance: 'tool-registry',
        selectionReason: `${definitions.length} tool schema(s) sent on the wire`,
      }),
    ];
    const jobContextLimit = profile.contextWindow ?? 32_768;
    const configuredOutput = config.parameters.maxOutputTokens;
    const jobOutputReserve = Math.max(1024, typeof configuredOutput === 'number' ? configuredOutput : 4096);
    const jobContextAdvice = contextAdviceFromContract(executionContract.apni.contextAdvice);
    const adaptedJobCandidates = jobContextAdvice
      ? applyContextAdaptation(jobCandidates, jobContextAdvice)
      : jobCandidates;
    const contextCompileStartedAt = diagnostics.start();
    const compiledJob = compileContext({
      snapshotId: snapshotIdFor({ runId: attempt.runId ?? job.id, turnId: attempt.id, candidates: adaptedJobCandidates }),
      runId: attempt.runId ?? job.id,
      turnId: attempt.id,
      executionMode: 'background',
      providerId,
      modelId,
      contextLimit: jobContextLimit,
      outputReserve: jobOutputReserve,
      safetyMargin: Math.ceil(jobContextLimit * 0.05),
      candidates: adaptedJobCandidates,
      toolSchemaFingerprint: hashContent({ tools: definitions }),
      toolNames: definitions.map((definition) => definition.name),
      expectedTurns: 2,
      supportsCaching: false,
    });
    diagnostics.stop('contextCompilationMs', contextCompileStartedAt);
    const systemPrompt = renderCompiledContext(compiledJob);
    await serverWorkingSets.save(workingSetScope, jobWorkingSet).catch(() => {});

    let result: Awaited<ReturnType<typeof runAgent>>;
    try {
      result = await runAgent({
        executionMode: 'agent',
        provider: providerId,
        model: modelId,
        parameters: config.parameters as unknown as InferenceParameters,
        messages: [
          { role: 'system', content: [{ type: 'text', text: systemPrompt }] },
          { role: 'user', content: [{ type: 'text', text: job.objective }] },
        ],
        tools,
        context: {
          conversationId: job.conversationId,
          signal: controller.signal,
          emit: emitAgentEvent,
          runId: attempt.runId ?? null,
          observation: {
            snapshot: compiledJob.snapshot,
            executionSurface: 'server-job',
            objective: job.objective,
            userId: job.userId,
            conversationId: job.conversationId,
          },
        },
        maxIterations: config.maxIterations,
        maxToolCalls: job.budget.maxToolCalls,
        nativeTools: Boolean(profile.capabilities?.supportsFunctionCalling),
        adapter,
        ...(profile.contextWindow ? { contextWindow: profile.contextWindow } : {}),
        ...(config.agentMode ? { gym: { policy: 'when-mutated' as const } } : {}),
        requestApproval,
        resolveApiKey: async () => apiKey,
        taskId: job.id,
        agentId: null,
        signal: controller.signal,
        executionContract,
      });
    } catch (error) {
      if (error instanceof JobWaitSignal) {
        removePendingApniOutcome(jobLogicalRunId);
        throw error;
      }
      const aborted = ctx.signal.aborted || ctx.isCancelled() || error instanceof JobBudgetExhausted;
      finalizeJobFailure(aborted ? 'aborted' : 'failed');
      throw error;
    } finally {
      ctx.signal.removeEventListener('abort', onOuterAbort);
    }

    // A park is a wait, not a failure: the run stopped because the user has to
    // decide something, and the durable request is already stored.
    if (pendingWait.value) {
      throw new JobWaitSignal(pendingWait.value, 'waiting_approval');
    }
    if (metered.breach) {
      finalizeJobFailure('failed');
      throw new JobBudgetExhausted(
        metered.breach.kind === 'tokens' ? 'total_tokens' : metered.breach.kind === 'cost' ? 'cost' : 'model_turns',
        metered.breach.message,
      );
    }
    if (ctx.isCancelled()) {
      finalizeJobFailure('aborted');
      throw new Error('The job was cancelled.');
    }

    const verification = result.verification
      ? { passed: result.verification.passed, issues: result.verification.issues }
      : null;

    // The job's real usage and verification decide the episode, so the
    // self-model learns from what happened, not from what was expected.
    const outcomeReadyAt = Date.now();
    if (apniTurn.enabled && apniTurn.policyId !== null) {
      finishServerApniTurn({
        userId: job.userId,
        policyId: apniTurn.policyId,
        conversationId: job.conversationId,
        projectId: null,
        missionId: null,
        category: 'orchestrate',
        complexity: 'high',
        prompt: job.objective,
        components: {
          modelId,
          providerId,
          profileId: null,
          skills: [],
          tools: [...new Set((result.invocations ?? []).map((invocation) => invocation.toolName))],
          strategy: 'background_job',
        },
        outcome: {
          completed: true,
          verified: verification?.passed === true,
          verificationMethod: verification ? 'tests' : 'none',
          userCorrected: false,
          userAccepted: null,
          tokens: metered.usage.inputTokens + metered.usage.outputTokens + metered.usage.thinkingTokens,
          latencyMs: Date.now() - turnStartedAt,
          costUsd: metered.usage.estimatedCostUsd,
        },
        startedAt: turnStartedAt,
        evidenceIds: [`job:${job.id}:attempt:${attempt.id}`],
        surfaceIdentity: 'job-turn-driver',
        runId: attempt.id,
        logicalRunId: `job:${job.id}:attempt:${attempt.id}`,
        contextSnapshotId: compiledJob.snapshot.id,
        contextSources: contextSourcesFromSnapshot(compiledJob.snapshot.components),
        rlm: rlmReportFromUsage({
          usage: null,
          calls: [],
          advice: apniTurn.rlmRecommendation,
          contextSizeChars: 0,
          sourceCount: 0,
          independentRegions: 0,
          verified: verification?.passed === true,
          completed: true,
          costUsd: metered.usage.estimatedCostUsd,
          tokens: metered.usage.inputTokens + metered.usage.outputTokens + metered.usage.thinkingTokens,
        }),
      });
      removePendingApniOutcome(jobLogicalRunId);
    }
    diagnostics.stop('outcomeFinalizationDelayMs', outcomeReadyAt);
    try {
      const report = diagnostics.report({
        surface: 'job',
        runId: attempt.runId ?? attempt.id,
        usage: {
          providerId,
          modelId,
          tokens: metered.usage.inputTokens + metered.usage.outputTokens + metered.usage.thinkingTokens,
          toolsInvoked: (result.invocations ?? []).map((invocation) => invocation.toolName),
          resources: [
            ...(job.config.webSearchEnabled ? ['web_search'] : []),
            ...(job.config.sandboxEnabled ? ['sandbox'] : []),
            ...(liveMemoryEnabled ? ['memory'] : []),
          ],
        },
      });
      ctx.emitEvent('progress', {
        phase: 'Execution diagnostics',
        via: decision ? decision.mode : 'manual',
        detail: `Measured runtime overhead for job attempt ${attempt.id}.`,
        diagnostics: report,
      });
    } catch (error) {
      console.warn('[execution:diagnostics] failed to emit', error);
    }

    return {
      done: true,
      text: result.text,
      verification,
      // Only counters the step usage does not already carry: token and cost
      // totals were committed per model step, so returning them would double-count.
      usage: { modelTurns: 0, toolCalls: 0 },
    };
  };
}

/** Exposed for tests: which providers a user can currently reach. */
export { keyedProvidersFor, tokenTotals };
export type { BackgroundJob, JobAttemptOutcome };
