/**
 * Dedicated Research runtime.
 *
 * A research run never enters the chat agent loop. It executes the same
 * deterministic research engine as the browser runner, with server-durable
 * checkpoints, and emits its real events over the existing run event stream.
 */

import type { DurableRun } from '../types';
import type { ContentPart, MessageNode, ToolCall, ToolResult, WebSearchResult } from '../../types/messages';
import { runManager } from '../runtime/run-manager';
import { durableStore } from '../storage/durable-store';
import { serverResearchRunStore } from '../storage/research-store';
import { serverContextArchiveStore } from '../storage/context-archive';
import { serverCredentials } from '../security/credentials';
import { getAdapter } from '../../adapters/registry';
import { resolveModelEntry } from '../../constants/model-registry';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { resolveParameters } from '../../engine/parameter-resolver';
import { uuidv7 } from '../../lib/uuid';
import { WebEngine } from '../../web/engine';
import { createWebResearchPort } from '../../web/research-port';
import { createPlatformResearchPort } from '../../sources/research-port';
import { TIER_CAPS } from '../../web/budget';
import { ResearchEngine } from '../../research/engine';
import { assessSearchReadiness } from '../../web/search-readiness';
import { createServerSearchKeyResolver } from '../web/search-service';
import { serverMemoryService } from '../../memory/palimpsest/server-service';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import { resolveMemoryEnabled } from '../../memory/policy';
import { applyMemoryPolicy } from '../../memory/memory-service';
import { createResearchModel } from '../../research/model-adapter';
import { toResearchMetadata } from '../../research/metadata';
import { evaluateResearchOutcome } from '../../research/outcome';
import {
  researchApniSignals,
  researchEffectivenessOutcome,
  researchEvidenceQuality,
  researchLearningOutcome,
  researchRlmSignals,
  researchSkillSignal,
  researchVerificationSatisfied,
} from '../../research/outcome-signals';
import { enforceResearchSearch } from '../../research/policy';
import { reasoningDiagnostics, resolveReasoningConfiguration } from '../../reasoning';
import { composeArticleFromDossier } from '../../research/article';
import { RunError } from '../runtime/run-error';
import { budgetFor, runKindOf } from '../runtime/run-lifecycle';
import { resolveExecutionContract, serializeContract } from '../../execution/contract';
import { apniAdaptationForContract, contextAdviceFromContract } from '../../apni/execution-adaptation';
import { ExecutionDiagnosticsCollector } from '../../execution/diagnostics';
import { resolveExecutionEnvelope, serializeEnvelope } from '../../execution/envelope';
import { describeEffectiveProfile } from '../../profiles/resolve';
import { assertModelPolicyForProfile, resolveRequestedProfileForServer } from '../../profiles/enforcement';
import { beginServerApniTurn, finishServerApniTurn, noteServerCorrection } from '../../apni/chat-bridge';
import { applyContextAdaptation, contextSourcesFromSnapshot } from '../../apni/context-intel';
import { rlmReportFromUsage } from '../../apni/rlm-intel';
import {
  collectContext,
  compileContext,
  makeCandidate,
  missionContractCandidate,
  palimpsestRetrievalSource,
  renderCompiledContext,
  serverWorkingSets,
  snapshotIdFor,
  workingSetCandidate,
  workingSetForRun,
} from '../../context-intelligence';
import { contextCandidatesForMode } from '../../context-intelligence/mode-adapters';
import { createLearningEvent, InMemoryLearningDispatcher } from '../../execution/learning-events';
import { estimateTokens } from '../../lib/token-accounting';
import { hashContent } from '../../execution/graph';
import { activeResearchStrategy } from '../../intelligence/rsi/consumers';
import { categorizeGoal } from '../../intelligence/text';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { memoryTagFor } from '../../memory/engine';
import { finalizeContractEffectiveness } from '../../execution/effectiveness';
import { createTraceContext } from '../../diagnostics/ids';
import { getServerDiagnosticCollector } from '../../diagnostics/server-runtime';
import { createTracer } from '../../diagnostics/trace';
import { normalizeError } from '../../diagnostics/classify';
import { researchModeSystemPrompt } from '../../prompts/mode-prompts';
import { loadSkillLibrary, selectSkills, type LoadedSkill } from '../skills/loader';
import { renderSkillCompositionDirectives } from '../../engine/skill-composer';
import { recordSkillLoaded, recordSkillOutcome } from '../../builtins/telemetry';

function operationalPlanSteps(planStrategy: string | null | undefined): string[] {
  return planStrategy ? [`research-plan:${planStrategy}`] : [];
}

export async function executeResearchRun(run: DurableRun, abortSignal: AbortSignal): Promise<void> {
  const profile = run.config.researchProfile === 'deep' ? 'deep' : 'normal';
  const diagCollector = getServerDiagnosticCollector();
  const diagTrace = createTraceContext({
    runId: run.id,
    conversationId: run.conversationId,
    userId: run.userId,
    source: 'server',
  });
  const tracer = createTracer(diagCollector, diagTrace, {
    component: 'research-executor',
    operation: 'research',
    provider: run.config.providerId ?? null,
    model: run.config.modelId ?? null,
    executionRoute: 'server:research',
  });
  const runKind = profile === 'deep' ? 'research-deep' : 'research';
  const contractIdentity = {
    tenantId: run.userId,
    userId: run.userId,
    workspaceId: run.conversationId,
    conversationId: run.conversationId,
    sessionId: run.conversationId,
    runId: run.id,
    agentId: run.id,
    surface: 'server' as const,
    mode: 'research' as const,
    policyVersion: 'execution-policy/1',
    workspaceRevision: '0',
    correlationId: run.id,
  };
  const rawInput = run.input as unknown;
  const objective = (
    typeof rawInput === 'string'
      ? rawInput
      : typeof rawInput === 'object' && rawInput !== null
        ? (rawInput as { text?: string; objective?: string; prompt?: string }).text ??
          (rawInput as { text?: string; objective?: string; prompt?: string }).objective ??
          (rawInput as { text?: string; objective?: string; prompt?: string }).prompt ??
          ''
        : ''
  ).trim();
  if (!objective) throw new Error('Research requires a question to investigate.');

  const resolvedModel = resolveModelEntry(run.config.modelId, run.config.providerId);
  const model = resolvedModel.model;
  const resolvedModelId = model.id;
  const providerId = resolvedModel.fellBack
    ? model.providerId
    : (run.config.providerId || model.providerId || 'google');
  /*
   * APNI-X learns from research runs too: the same compiler, the same consent
   * rules and the same outcome recorder as chat. The research engine builds its
   * own prompts, so this surface records evidence and a retrieval budget rather
   * than injecting a style directive into a prompt it does not compose.
   */
  noteServerCorrection(run.userId, run.conversationId, objective);
  const researchMemoryBudgetBaseline = Math.min(run.config.memoryMaxChars ?? 1600, 1600);
  const diagnostics = new ExecutionDiagnosticsCollector();
  const apniStartedAt = diagnostics.start();
  const apniTurn = beginServerApniTurn({
    userId: run.userId,
    tenantId: run.userId,
    conversationId: run.conversationId,
    projectId: null,
    missionId: null,
    surface: 'research',
    surfaceIdentity: 'research-executor',
    category: 'research',
    complexity: profile === 'deep' ? 'high' : 'medium',
    stage: 'explore',
    prompt: objective,
    modelId: resolvedModelId,
    providerId,
    profileId: run.config.profileId ?? null,
    availableTools: [],
    candidateModelIds: [resolvedModelId],
    baseMemoryBudgetChars: researchMemoryBudgetBaseline,
    authorizationCeiling: 'read_only',
    memoryConsent: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
    historyTokens: Math.ceil(objective.length / 4),
    contextWindowTokens: model.contextWindow ?? 32_768,
    rlmSubcallAvailable: true,
    rlmRequested: run.config.intelligence?.rlm ?? 'auto',
  });
  const apniAdapted = apniAdaptationForContract(apniTurn, {
    baselineMemoryBudgetChars: researchMemoryBudgetBaseline,
    currentModelId: resolvedModelId,
    allowModelRecommendation: false,
    surface: 'research',
    rlmSupported: false,
    skillsSupported: true,
  });
  diagnostics.stop('apniAdaptationMs', apniStartedAt);
  const contractStartedAt = diagnostics.start();
  const executionContract = resolveExecutionContract({
    identity: contractIdentity,
    mode: 'research',
    surface: 'research',
    target: 'server',
    memoryEnabled: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
    memoryPolicySnapshot: run.config.memoryPolicySnapshot,
    memoryPreferences: run.config.memoryPreferences,
    webSearchEnabled: true,
    sandboxEnabled: false,
    runKind,
    runBudget: budgetFor(runKind),
    memoryBudgetChars: researchMemoryBudgetBaseline,
    apni: apniAdapted,
  });
  diagnostics.stop('contractPreparationMs', contractStartedAt);
  if (typeof durableStore.putContractSnapshot === 'function') durableStore.putContractSnapshot(run.id, serializeContract(executionContract));
  run.contractSnapshot = serializeContract(executionContract);
  run.executionContract = run.contractSnapshot;
  const executionEnvelope = resolveExecutionEnvelope({ identity: contractIdentity, mode: 'research', executionMode: 'research', target: 'server', turnId: run.id, contract: executionContract, context: {}, evidenceRefs: [] });
  if (typeof durableStore.putEnvelopeSnapshot === 'function') durableStore.putEnvelopeSnapshot(run.id, serializeEnvelope(executionEnvelope));
  run.executionEnvelopeSnapshot = serializeEnvelope(executionEnvelope);
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'execution_contract',
    message: executionContract.fingerprint,
    contract: {
      fingerprint: executionContract.fingerprint,
      mode: executionContract.mode,
      surface: executionContract.surface,
      apni: {
        enabled: executionContract.apni.enabled,
        mode: executionContract.apni.mode,
        policyId: executionContract.apni.policyId,
        memoryBudgetChars: executionContract.memoryBudgetChars,
        withheldTools: executionContract.apni.withheldTools,
        recommendedTools: executionContract.apni.recommendedTools,
        recommendedSkills: executionContract.apni.recommendedSkills,
        adaptations: executionContract.apni.adaptations,
      },
      capabilities: { tools: executionContract.capabilities.tools },
    },
  } as unknown as Record<string, unknown>);
  let executionDiagnosticsEmitted = false;
  const emitExecutionDiagnostics = (input: { toolsInvoked: readonly string[]; tokens: number | null }): void => {
    if (executionDiagnosticsEmitted) return;
    executionDiagnosticsEmitted = true;
    try {
      const report = diagnostics.report({
        surface: 'research',
        runId: run.id,
        usage: {
          providerId,
          modelId: resolvedModelId,
          tokens: input.tokens,
          toolsInvoked: input.toolsInvoked,
          resources: ['research_engine', 'web_search'],
        },
      });
      runManager.appendEvent(run.id, 'run_progress', {
        runId: run.id,
        status: 'execution_diagnostics',
        diagnostics: report,
      } as unknown as Record<string, unknown>);
    } catch (error) {
      console.warn('[execution:diagnostics] failed to emit', error);
    }
  };
  const adapter = getAdapter(providerId);
  const apiKey = serverCredentials.resolveApiKey(
    providerId,
    run.userId,
    run.config.credentials,
    run.config.apiKey,
  );

  // A research run without a model used to continue silently and deliver a
  // template digest. Fail with an actionable code instead: the worker pauses
  // the run, and the client can resume once a key is supplied.
  if (!adapter) {
    throw new RunError('PROVIDER_UNAVAILABLE', `No adapter is registered for provider "${providerId}".`);
  }
  if (!apiKey && providerId !== 'ollama') {
    throw new RunError(
      'CREDENTIALS_MISSING',
      `No API key for ${providerId}. Open Settings → API Keys, add one, then press Resume.`,
    );
  }

  const requestedProfile = resolveRequestedProfileForServer({
    profileId: run.config.profileId,
    profileSnapshot: run.config.profileSnapshot,
    policy: { maxAuthority: 'read_only' },
  });
  const effectiveProfile = requestedProfile.effective;
  assertModelPolicyForProfile(effectiveProfile, resolvedModelId, providerId);

  const parameters = {
    ...resolveParameters(run.config.parameters ?? {}, model),
    stopSequences: Array.isArray(run.config.parameters?.stopSequences)
      ? run.config.parameters.stopSequences
      : DEFAULT_PARAMETERS.stopSequences,
  };

  // Reasoning metadata for the durable run: the advisor calls built from these
  // same parameters carry the protocol and the native effort.
  const reasoning = resolveReasoningConfiguration({
    providerId,
    modelId: resolvedModelId,
    mode: 'research',
    thinkingEnabled: parameters.thinkingEnabled,
    thinkingLevel: parameters.thinkingLevel,
    userText: objective,
  });
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    progress: 0,
    status: 'reasoning',
    reasoning: reasoningDiagnostics(reasoning),
  });
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'p1_profile',
    profileId: effectiveProfile.profileId,
    profileVersion: effectiveProfile.profileVersion,
    profileFingerprint: effectiveProfile.fingerprint,
    authority: effectiveProfile.authority,
    effective: describeEffectiveProfile(effectiveProfile),
  } as unknown as Record<string, unknown>);
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'p1_route',
    requested: run.config.modelId || resolvedModelId,
    physical: `${providerId}/${resolvedModelId}`,
    providerId,
    modelId: resolvedModelId,
    reason: 'research engine advisor route',
  } as unknown as Record<string, unknown>);

  // Backend enforcement: a manipulated client preference cannot turn search
  // off for a research run. The effective configuration is always enabled;
  // this is independent of the composer and of the persisted request.
  const searchPolicy = enforceResearchSearch(run.config.webSearchEnabled);
  const webSearchForced = searchPolicy.forced;

  const assistantMessageId =
    (run.input as { placeholderMessageId?: string }).placeholderMessageId || uuidv7();
  const startedAt = Date.now();

  runManager.appendEvent(run.id, 'message_start', {
    runId: run.id,
    messageId: assistantMessageId,
    role: 'assistant',
    modelId: run.config.modelId,
    timestamp: startedAt,
  });

  const call: ToolCall = {
    id: uuidv7(),
    toolName: 'web_research',
    // The research checkpoint uses the durable server run id, so a reloaded
    // message can fetch the investigation even after the SSE connection ends.
    arguments: { objective, profile, webSearch: 'required', researchRunId: run.id },
    status: 'executing',
  };
  const initialNode: MessageNode = {
    id: assistantMessageId,
    conversationId: run.conversationId,
    parentId: run.input.parentId,
    branchId: assistantMessageId,
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: [],
    model: run.config.modelId,
    provider: providerId,
    parameters,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: startedAt,
    latency: null,
    status: 'streaming',
    toolCalls: [call],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: Date.now(),
    _deleted: false,
  };
  durableStore.putMessage(initialNode);
  const initialConv = durableStore.getConversation(run.conversationId);
  if (initialConv) {
    initialConv.activeLeafId = assistantMessageId;
    initialConv.updatedAt = Date.now();
    durableStore.putConversation(initialConv);
  }
  runManager.appendEvent(run.id, 'tool_call_start', {
    runId: run.id,
    messageId: assistantMessageId,
    toolCall: call,
  });

  if (webSearchForced) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      message: 'Web search was forced on because Research mode requires it.',
    });
  }

  const web = new WebEngine({
    conversationId: `research:${run.id}`,
    caps: profile === 'deep' ? TIER_CAPS[4] : TIER_CAPS[3],
    searchContext: {
      userId: run.userId,
      credentials: run.config.credentials,
    },
    emit: (event) => {
      runManager.appendEvent(run.id, 'run_progress', {
        runId: run.id,
        status: 'running',
        message: event.type,
        web: event,
      });
    },
  });

  const researchStrategy = process.env.AP_INTELLIGENCE !== 'off'
    ? await activeResearchStrategy(
      serverIntelligenceStore,
      memoryTagFor(run.userId),
      categorizeGoal(run.input.text || ''),
    ).catch(() => ({ directive: '', applied: [], strategies: [] }))
    : { directive: '', applied: [], strategies: [] };
  if (researchStrategy.applied.length > 0) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      message: 'research_strategy_artifacts',
      artifactRefs: researchStrategy.applied,
    });
  }
  // Research skills come from the same router and composer as chat/agent.
  // Selection is bounded and optional: a missing library or no match never
  // blocks a research run. Companion files stay on disk for on-demand reads.
  let researchSkills: LoadedSkill[] = [];
  let researchSkillDirectives = '';
  try {
    const researchLibrary = loadSkillLibrary({ userId: run.userId }).skills;
    const researchSelection = selectSkills(researchLibrary, `${objective} ${profile} research evidence synthesis`, undefined, {
      mode: 'research',
      capabilities: ['web_search', 'agent_delegation', 'task_runtime'],
      conversationId: run.conversationId,
      executionId: run.id,
      source: 'research-executor',
    });
    researchSkills = researchSelection.selected.slice(0, 3);
    researchSkillDirectives = researchSelection.composition
      ? renderSkillCompositionDirectives(researchSelection.composition)
      : '';
    for (const skill of researchSkills) {
      recordSkillLoaded(
        { skillId: skill.id, packageId: skill.packageId, conversationId: run.conversationId, executionId: run.id },
        { mode: 'research', source: 'research-executor' },
      );
    }
  } catch {
    researchSkills = [];
  }
  const researchSkillBlock = researchSkills.length > 0
    ? [
        '## Selected research skills (apply in this order; report unsupported operations instead of simulating them)',
        ...researchSkills.map((skill) => {
          const warnings = skill.compatibilityWarnings?.length
            ? `\nCompatibility limitations:\n${skill.compatibilityWarnings.map((warning) => `- ${warning}`).join('\n')}`
            : '';
          return `<skill name="${skill.name}" id="${skill.id}">\n${skill.instructions}\n</skill>${warnings}`;
        }),
        researchSkillDirectives,
      ].filter(Boolean).join('\n\n')
    : '';
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'skills_selected',
    skills: researchSkills.map((skill) => ({ id: skill.id, name: skill.name, packageId: skill.packageId ?? null })),
    tokenEstimate: Math.ceil(researchSkillBlock.length / 4),
  } as unknown as Record<string, unknown>);
  const modelSpan = tracer.startSpan('research.model.initialize', 'parse', {
    provider: providerId,
    model: resolvedModelId,
    attributes: {
      hasAdapter: Boolean(adapter),
      hasApiKey: Boolean(apiKey),
      profile,
      hasPersonalization: Boolean(run.config.systemPrompt || researchStrategy.directive),
    },
  });
  let researchModel: ReturnType<typeof createResearchModel>;
  const researchObservation: { current?: import('../../agent/model-observation').RequestObservationContext; turnIndex: number } = { turnIndex: 0 };
  try {
    researchModel = createResearchModel({
      adapter,
      apiKey: apiKey ?? '',
      modelId: resolvedModelId,
      parameters,
      signal: abortSignal,
      observation: researchObservation,
      // The durable research run was created with the same personalization the
      // browser route sends, so a research answer follows the user's traits and
      // instructions on both surfaces.
      personalization: [run.config.systemPrompt ?? '', researchStrategy.directive, researchSkillBlock].filter(Boolean).join('\n\n') || null,
      corePrompt: researchModeSystemPrompt(),
    });
    tracer.endSpan(modelSpan, 'ok', { provider: providerId, model: resolvedModelId });
  } catch (error) {
    const normalized = normalizeError(error, {
      component: 'research-executor',
      operation: 'research.model.initialize',
      stage: 'planning',
      branch: 'provider',
      details: { provider: providerId, model: resolvedModelId, profile },
    });
    tracer.endSpan(modelSpan, 'error', { provider: providerId, model: resolvedModelId }, error);
    tracer.record({
      level: 'error',
      category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'provider',
      event: 'research.model.initialize_failed',
      message: `Research model initialization failed: ${normalized.message}`,
      operation: 'research.model.initialize',
      normalizedError: normalized,
      metadata: normalized.details,
    });
    throw error;
  }

  const engine = new ResearchEngine({
    tools: createPlatformResearchPort(createWebResearchPort(web)),
    store: serverResearchRunStore,
    model: researchModel,
    tracer,
    archiveStore: serverContextArchiveStore,
    contextWindow: model.contextWindow ?? undefined,
    emit: (event) => {
      runManager.appendEvent(run.id, 'run_progress', {
        runId: run.id,
        status: 'running',
        message: event.message,
        research: event,
      });
    },
  });

  const contextSpan = tracer.startSpan('research.context.prepare', 'dispatch', {
    attributes: {
      profile,
      memoryRequested: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
      objectiveChars: objective.length,
      contextWindow: model.contextWindow ?? 32_768,
    },
  });
  const contextStartedAt = Date.now();
  let compiledResearch: ReturnType<typeof compileContext>;
  let researchContext: string;
  try {
  const memoryEnabled = resolveMemoryEnabled(run.config.memoryEnabled)
    && isServerMemoryLearningEnabled(run.userId)
    && effectiveProfile.memory.scope !== 'none'
    && executionContract.memory.recallAllowed;
  const recallStartedAt = diagnostics.start();
  const memory = memoryEnabled
    ? await applyMemoryPolicy(serverMemoryService(run.userId), executionContract.memory).recall({
        text: objective,
        mode: 'research',
        sessionId: run.conversationId,
        budgetChars: executionContract.memoryBudgetChars ?? researchMemoryBudgetBaseline,
        activation: {
          conversationId: run.conversationId,
          sessionId: run.conversationId,
          executionMode: 'research',
          objective,
        },
      }).catch(() => null)
    : null;
  diagnostics.stop('memoryRetrievalMs', recallStartedAt);
  // Research used to hand the engine one memory string. Its objective, task
  // state and recalled memory now enter one compiled budget, and the memory
  // adapter runs through progressive retrieval instead of a direct append.
  const researchScope = `research:${run.id}`;
  const researchWorkingSet = workingSetForRun({
    objective,
    stage: 'explore',
    existing: await serverWorkingSets.load(researchScope),
    workspaceRevision: run.id,
  });
  const researchRetrieval = await collectContext({
    sources: [palimpsestRetrievalSource({
      recall: async () => (memory?.block ? { block: memory.block, tokens: memory.tokens } : null),
    }, { scope: 'personal' })],
    need: { text: objective, limit: 4 },
    limit: 4,
    stage: 'explore',
    owner: run.userId,
    scope: researchScope,
  });
  const researchCandidates = [
    missionContractCandidate({
      id: run.id,
      objective,
      revision: String(run.updatedAt),
      stage: 'explore',
      owner: run.userId,
    }),
    workingSetCandidate(researchWorkingSet, { stage: 'explore', owner: run.userId, scope: researchScope }),
    ...researchRetrieval.candidates,
    ...contextCandidatesForMode('research', { researchObjective: objective }),
    ...(researchSkillBlock ? [makeCandidate({
      id: 'research-skills',
      sourceType: 'skill' as const,
      content: researchSkillBlock,
      trust: 'verified-evidence' as const,
      mandatory: false,
      cacheStability: 'volatile' as const,
      tokens: estimateTokens(researchSkillBlock),
      provenance: 'research-skills',
      selectionReason: 'skills selected by the shared skill router for this research objective',
    })] : []),
    ...(executionContract.apni.directive ? [makeCandidate({
      id: 'apni-directive',
      sourceType: 'mission-state' as const,
      content: executionContract.apni.directive,
      trust: 'runtime-state' as const,
      mandatory: false,
      cacheStability: 'volatile' as const,
      tokens: estimateTokens(executionContract.apni.directive),
      provenance: 'apni',
      selectionReason: 'learned policy for this research run',
    })] : []),
    makeCandidate({
      id: 'research-profile',
      sourceType: 'execution-contract',
      content: `Research profile: ${profile}. Cite sources; do not assert a fact without evidence.`,
      trust: 'trusted-system',
      mandatory: true,
      cacheStability: 'stable',
      tokens: estimateTokens(`Research profile: ${profile}. Cite sources; do not assert a fact without evidence.`),
      provenance: 'research-policy',
      selectionReason: 'the research execution contract',
    }),
  ];
  const researchLimit = resolveModelEntry(resolvedModelId, providerId).model.contextWindow ?? 32_768;
  const researchContextAdvice = contextAdviceFromContract(executionContract.apni.contextAdvice);
  const adaptedResearchCandidates = researchContextAdvice
    ? applyContextAdaptation(researchCandidates, researchContextAdvice)
    : researchCandidates;
  const contextCompileStartedAt = diagnostics.start();
  compiledResearch = compileContext({
    snapshotId: snapshotIdFor({ runId: run.id, turnId: call.id, candidates: adaptedResearchCandidates }),
    runId: run.id,
    turnId: call.id,
    executionMode: 'research',
    providerId,
    modelId: resolvedModelId,
    contextLimit: researchLimit,
    outputReserve: Math.max(1024, parameters.maxOutputTokens ?? 4096),
    safetyMargin: Math.ceil(researchLimit * 0.05),
    candidates: adaptedResearchCandidates,
    toolSchemaFingerprint: hashContent({ tools: [] }),
    toolNames: [],
    expectedTurns: 2,
    supportsCaching: false,
  });
  diagnostics.stop('contextCompilationMs', contextCompileStartedAt);
  researchObservation.current = {
    snapshot: compiledResearch.snapshot,
    executionSurface: 'server-research',
    objective,
    userId: run.userId,
    conversationId: run.conversationId,
  };
  researchContext = renderCompiledContext(compiledResearch);
  await serverWorkingSets.save(researchScope, researchWorkingSet).catch(() => {});
  tracer.endSpan(contextSpan, 'ok', {
    contextChars: researchContext.length,
    candidates: adaptedResearchCandidates.length,
    selected: compiledResearch.snapshot.components.length,
    recalledMemory: Boolean(memory?.block),
    durationMs: Date.now() - contextStartedAt,
  });
  } catch (error) {
    const normalized = normalizeError(error, {
      component: 'research-executor',
      operation: 'research.context.prepare',
      stage: 'planning',
      branch: 'context',
      details: { profile, objectiveChars: objective.length },
    });
    tracer.endSpan(contextSpan, 'error', { profile, durationMs: Date.now() - contextStartedAt }, error);
    tracer.record({
      level: 'error',
      category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'planning',
      event: 'research.context.prepare_failed',
      message: `Research context preparation failed: ${normalized.message}`,
      operation: 'research.context.prepare',
      normalizedError: normalized,
      metadata: normalized.details,
    });
    throw error;
  }
  // Check whether a real search path exists before the investigation spends
  // its budget. A valid LLM key does not imply a configured search provider;
  // free fallback backends keep the run ready when no paid key is present.
  const readinessSpan = tracer.startSpan('research.search.readiness', 'validate', {
    attributes: { profile, userId: run.userId },
  });
  const readinessStartedAt = Date.now();
  let searchReadiness: Awaited<ReturnType<typeof assessSearchReadiness>>;
  try {
    searchReadiness = await assessSearchReadiness({
      keyResolver: createServerSearchKeyResolver(run.userId, run.config.credentials),
    });
    tracer.endSpan(readinessSpan, searchReadiness.ready ? 'ok' : 'error', {
      ready: searchReadiness.ready,
      missingCapabilities: searchReadiness.missingCapabilities.slice(0, 5),
      durationMs: Date.now() - readinessStartedAt,
    });
  } catch (error) {
    const normalized = normalizeError(error, {
      component: 'research-executor',
      operation: 'research.search.readiness',
      stage: 'planning',
      branch: 'search',
      details: { profile },
    });
    tracer.endSpan(readinessSpan, 'error', { profile, durationMs: Date.now() - readinessStartedAt }, error);
    tracer.record({
      level: 'error',
      category: normalized.recovery?.action === 'fix_contract' ? 'immutable_mutation' : 'search',
      event: 'research.search.readiness_failed',
      message: `Research search readiness check failed: ${normalized.message}`,
      operation: 'research.search.readiness',
      normalizedError: normalized,
      metadata: normalized.details,
    });
    throw error;
  }
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'search_readiness',
    readiness: searchReadiness,
  } as unknown as Record<string, unknown>);
  if (!searchReadiness.ready) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      message: `No usable web-search path was detected (${searchReadiness.missingCapabilities.join(', ')}); the investigation will report this failure honestly.`,
    });
  }
  const outcome = await engine.start(
    {
      objective,
      profile,
      conversationId: run.conversationId,
      runId: run.id,
      userId: run.userId,
      context: researchContext,
    },
    { signal: abortSignal },
  );

  if (!outcome.ok) {
    const failedCall: ToolCall = { ...call, status: 'failed' };
    const partialDossier = outcome.run?.dossier;
    // A timeout, an abort or a provider fault is not "no usable sources".
    // Compose whatever evidence exists, labelled with the real reason, instead
    // of throwing the investigation away and blaming the search.
    const partial = partialDossier
      ? await composeArticleFromDossier(partialDossier, { model: researchModel, maxSections: 3 })
      : null;
    const copy = abortSignal.aborted
      ? `Ran out of time. This is a partial report built from the evidence gathered so far. (${outcome.error})`
      : partialDossier && partialDossier.sources.length === 0
        ? `No usable sources were retrieved. (${outcome.error})`
        : outcome.error;
    const report = [
      '> ⚠️ Research stopped early.',
      `> ${copy.replace(/\n/g, '\n> ')}`,
      '',
      partial?.markdown ?? '',
    ].join('\n').trim();
    const errorResult: ToolResult = {
      toolCallId: call.id,
      output: `Research failed: ${outcome.error}`,
      isError: true,
      ...(outcome.run ? { research: toResearchMetadata(outcome.run) } : {}),
    };
    runManager.appendEvent(run.id, 'tool_call_result', {
      runId: run.id,
      result: errorResult,
    });
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'failed',
      message: `Research failed: ${outcome.error}`,
    });
    // The state machine owns the lifecycle. A run the user cancelled (or one a
    // reaper handed to another worker) keeps that state, and only a real
    // transition announces a failure.
    const failureUpdate: Partial<DurableRun> = {
      error: outcome.error,
      output: {
        text: report,
        finalMessageId: assistantMessageId,
        toolCalls: [failedCall],
        toolResults: [errorResult],
      },
    };
    const failedRun = runManager.transitionRun(run.id, 'failed', failureUpdate);
    const finishedAt = failedRun?.finishedAt ?? Date.now();
    if (failedRun) {
      runManager.appendEvent(run.id, 'run_failed', {
        runId: run.id,
        error: outcome.error,
        ...(outcome.errorDetails ? { errorDetails: outcome.errorDetails } : {}),
        ...(outcome.run?.lastFailure ? { failureDiagnostic: outcome.run.lastFailure } : {}),
        finishedAt,
      });
    }

    runManager.appendEvent(run.id, 'text_delta', {
      runId: run.id,
      delta: report,
      fullText: report,
    });

    const content: ContentPart[] = [{ type: 'text', text: report }];
    const finalNode: MessageNode = {
      id: assistantMessageId,
      conversationId: run.conversationId,
      parentId: run.input.parentId,
      branchId: assistantMessageId,
      childIds: [],
      activeChildIndex: 0,
      role: 'assistant',
      content,
      model: run.config.modelId,
      provider: providerId,
      parameters,
      tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
      costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
      timestamp: startedAt,
      latency: Date.now() - startedAt,
      // A cancelled investigation was not a fault, and a partial dossier is
      // real evidence: neither should be shown as a hard error.
      status: abortSignal.aborted ? 'cancelled' : partialDossier ? 'partial' : 'error',
      toolCalls: [failedCall],
      toolResults: [errorResult],
      thinkingContent: null,
      blocks: [{ type: 'text', id: uuidv7(), text: report }],
      attachmentIds: [],
      webSearchResults: [],
      artifactRefs: [],
      comparisonId: null,
      summaryRefs: [],
      metadata: { pinned: false, bookmarked: false },
      _clock: Date.now(),
      _deleted: false,
    };
    durableStore.putMessage(finalNode);
    const conv = durableStore.getConversation(run.conversationId);
    if (conv) {
      conv.activeLeafId = assistantMessageId;
      conv.updatedAt = Date.now();
      durableStore.putConversation(conv);
    }
    runManager.appendEvent(run.id, 'message_complete', { runId: run.id, message: finalNode });
    const outcomeReadyAt = Date.now();
    if (apniTurn.enabled && apniTurn.policyId !== null) {
      finishServerApniTurn({
        userId: run.userId,
        policyId: apniTurn.policyId,
        conversationId: run.conversationId,
        projectId: null,
        missionId: null,
        category: 'research',
        complexity: profile === 'deep' ? 'high' : 'medium',
        prompt: objective,
        components: {
          modelId: resolvedModelId,
          providerId,
          profileId: run.config.profileId ?? null,
          skills: researchSkills.map((skill) => skill.name),
          tools: ['research'],
          strategy: runKind,
        },
        outcome: {
          completed: false,
          verified: false,
          verificationMethod: 'none',
          userCorrected: false,
          userAccepted: null,
          tokens: 0,
          latencyMs: Math.max(0, Date.now() - startedAt),
          costUsd: 0,
          lifecycle: abortSignal.aborted ? 'aborted' : partialDossier ? 'partial' : 'failed',
        },
        startedAt,
        evidenceIds: [`run:${run.id}`],
        surfaceIdentity: 'research-executor',
        runId: run.id,
        logicalRunId: `research:${run.id}`,
        rlm: rlmReportFromUsage({
          usage: null,
          calls: [],
          advice: apniTurn.rlmRecommendation,
          contextSizeChars: 0,
          sourceCount: outcome.run?.evidence?.sources.length ?? 0,
          independentRegions: 0,
          verified: false,
          completed: false,
          costUsd: 0,
          tokens: 0,
        }),
      });
    }
    const partialAssessment = evaluateResearchOutcome(outcome.run, {
      aborted: abortSignal.aborted,
      failed: true,
    });
    await finalizeContractEffectiveness({
      store: serverIntelligenceStore,
      scope: memoryTagFor(run.userId),
      contract: executionContract,
      surface: 'research',
      surfaceIdentity: 'research-executor',
      runId: run.id,
      logicalRunId: `research:${run.id}`,
      category: 'research',
      outcome: abortSignal.aborted ? 'aborted' : 'failed',
      verificationPassed: false,
      toolSequence: ['research'],
      elapsedMs: Math.max(0, Date.now() - startedAt),
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      claimCoverage: partialAssessment.claimCoverage,
      // Partial work may still have traceable citations; it is never verified.
      citationVerified: partialAssessment.citationIntegrity === 'verified',
      contradictionsResolved: partialAssessment.contradictionsResolved,
      planSteps: operationalPlanSteps(apniTurn.planStrategy),
    });
    diagnostics.stop('outcomeFinalizationDelayMs', outcomeReadyAt);
    emitExecutionDiagnostics({ toolsInvoked: [], tokens: null });
    return;
  }

  const research = outcome.run;
  // Sections stream as they are written, so the article appears during the
  // run instead of arriving as one block after everything else.
  let streamed = 0;
  const article = research.dossier
    ? await composeArticleFromDossier(research.dossier, {
      model: researchModel,
      signal: abortSignal,
      ...(profile === 'deep' ? { maxSections: 12 } : {}),
      onSection: (markdown) => {
        const delta = markdown.slice(streamed);
        streamed = markdown.length;
        if (delta) {
          runManager.appendEvent(run.id, 'text_delta', { runId: run.id, delta, fullText: markdown });
        }
      },
    })
    : null;
  for (const warning of article?.warnings ?? []) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      message: warning,
    });
  }
  const degradedBanner = article && !article.usedModel
    ? '> ⚠️ No language model completed a writing call, so this is an evidence digest rather than a synthesised analysis.\n\n'
    : '';
  const report = `${degradedBanner}${article?.markdown
    ?? `# Research — ${objective}\n\nThe investigation ended without a synthesized report.`}`;
  const completedCall: ToolCall = { ...call, status: 'completed' };
  const citations: WebSearchResult[] = (research.dossier?.sources ?? []).slice(0, 40).map((source) => ({
    title: source.title,
    url: source.url,
    snippet: `${source.category} · ${source.independence}`,
    source: source.domain,
    fetchedAt: Date.now(),
  }));
  const result: ToolResult = {
    toolCallId: call.id,
    output: report,
    isError: false,
    research: toResearchMetadata(research),
    ...(citations.length > 0 ? { searchResults: citations } : {}),
  };

  runManager.appendEvent(run.id, 'tool_call_result', { runId: run.id, result });
  // Only the remainder: sections already streamed must not be sent twice.
  const remainder = report.slice(streamed);
  if (remainder) {
    runManager.appendEvent(run.id, 'text_delta', {
      runId: run.id,
      delta: remainder,
      fullText: report,
    });
  }

  const content: ContentPart[] = [{ type: 'text', text: report }];
  const finalNode: MessageNode = {
    id: assistantMessageId,
    conversationId: run.conversationId,
    parentId: run.input.parentId,
    branchId: assistantMessageId,
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content,
    model: run.config.modelId,
    provider: providerId,
    parameters,
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: startedAt,
    latency: Date.now() - startedAt,
    status: abortSignal.aborted ? 'error' : 'complete',
    toolCalls: [completedCall],
    toolResults: [result],
    thinkingContent: null,
    blocks: [{ type: 'text', id: uuidv7(), text: report }],
    attachmentIds: [],
    webSearchResults: citations,
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: { pinned: false, bookmarked: false },
    _clock: Date.now(),
    _deleted: false,
  };

  durableStore.putMessage(finalNode);
  const conv = durableStore.getConversation(run.conversationId);
  if (conv) {
    conv.activeLeafId = assistantMessageId;
    conv.updatedAt = Date.now();
    durableStore.putConversation(conv);
  }

  runManager.appendEvent(run.id, 'message_complete', { runId: run.id, message: finalNode });
  durableStore.updateRun(run.id, {
    output: {
      text: report,
      finalMessageId: assistantMessageId,
      toolCalls: [completedCall],
      toolResults: [result],
      citations,
    },
  });
  // One deterministic classification feeds every downstream consumer: skills,
  // APNI, RLM, effectiveness and continual learning.
  const assessment = evaluateResearchOutcome(research, { aborted: abortSignal.aborted });
  const consumerContext = { executedOk: outcome.ok, aborted: abortSignal.aborted };
  const researchEvidenceVerified = researchVerificationSatisfied(assessment, consumerContext);
  const apniSignals = researchApniSignals(assessment, consumerContext);
  const rlmSignals = researchRlmSignals(assessment, consumerContext);
  const skillSignal = researchSkillSignal(assessment, consumerContext);
  for (const skill of researchSkills) {
    recordSkillOutcome(
      skillSignal,
      { skillId: skill.id, packageId: skill.packageId, conversationId: run.conversationId, executionId: run.id },
      { mode: 'research', verified: researchEvidenceVerified },
    );
  }
  const outcomeReadyAt = Date.now();
  if (apniTurn.enabled && apniTurn.policyId !== null) {
    finishServerApniTurn({
      userId: run.userId,
      policyId: apniTurn.policyId,
      conversationId: run.conversationId,
      projectId: null,
      missionId: null,
      category: 'research',
      complexity: profile === 'deep' ? 'high' : 'medium',
      prompt: objective,
      components: {
        modelId: resolvedModelId,
        providerId,
        profileId: run.config.profileId ?? null,
        skills: researchSkills.map((skill) => skill.name),
        tools: ['research'],
        strategy: runKind,
      },
      outcome: {
        // Completion and verification are independent signals: a run can
        // execute successfully while its findings stay provisional.
        completed: apniSignals.completed,
        verified: apniSignals.verified,
        verificationMethod: apniSignals.verificationMethod,
        userCorrected: false,
        userAccepted: null,
        tokens: 0,
        latencyMs: Date.now() - startedAt,
        costUsd: 0,
        lifecycle: apniSignals.lifecycle,
      },
      startedAt,
      evidenceIds: [`run:${run.id}`],
      surfaceIdentity: 'research-executor',
      runId: run.id,
      logicalRunId: `research:${run.id}`,
      contextSnapshotId: compiledResearch.snapshot.id,
      contextSources: contextSourcesFromSnapshot(compiledResearch.snapshot.components),
      research: (() => {
        const evidenceState = outcome.run?.evidence;
        const sources = evidenceState?.sources ?? [];
        // Citation integrity (traceable citations) is reported separately
        // from claim verification (independently verified claims).
        return {
          searchStrategy: profile,
          sources: sources.length,
          citationsVerified: assessment.traceableCitations,
          sourceKinds: [...new Set(sources.map((source) => source.category))],
          failedSearchPaths: outcome.run?.usage?.openFailures ?? 0,
          evidenceQuality: researchEvidenceQuality(assessment),
        };
      })(),
      rlm: rlmReportFromUsage({
        usage: null,
        calls: [],
        advice: apniTurn.rlmRecommendation,
        contextSizeChars: 0,
        sourceCount: outcome.run?.evidence?.sources.length ?? 0,
        independentRegions: 0,
        verified: rlmSignals.verified,
        completed: rlmSignals.completed,
        costUsd: 0,
        tokens: 0,
      }),
    });
    await finalizeContractEffectiveness({
      store: serverIntelligenceStore,
      scope: memoryTagFor(run.userId),
      contract: executionContract,
      surface: 'research',
      surfaceIdentity: 'research-executor',
      runId: run.id,
      logicalRunId: `research:${run.id}`,
      category: 'research',
      outcome: researchEffectivenessOutcome(assessment, consumerContext),
      verificationPassed: researchVerificationSatisfied(assessment, consumerContext),
      toolSequence: ['research'],
      elapsedMs: Math.max(0, Date.now() - startedAt),
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      claimCoverage: assessment.claimCoverage,
      // Citation traceability is its own dimension, never proof of verification.
      citationVerified: assessment.citationIntegrity === 'verified',
      contradictionsResolved: assessment.contradictionsResolved,
      requirementsSatisfied: assessment.completion.evaluated ? assessment.completion.complete : null,
      planSteps: operationalPlanSteps(apniTurn.planStrategy),
    });
    try {
      const learningDispatcher = new InMemoryLearningDispatcher();
      const learningEvent = createLearningEvent({
        runId: run.id,
        logicalRunId: run.id,
        executionMode: 'research',
        contractFingerprint: executionContract.fingerprint,
        // Execution success and research verification are recorded distinctly.
        outcome: researchLearningOutcome(assessment, consumerContext),
        eligibility: { ...executionContract.learning },
        evidenceRefs: [`run:${run.id}`],
        attributes: {
          evidenceOutcome: assessment.evidenceOutcome,
          lifecycle: assessment.lifecycle,
          citationIntegrity: assessment.citationIntegrity,
          verificationSatisfied: researchEvidenceVerified,
        },
      });
      void learningDispatcher.dispatch(learningEvent);
    } catch (error) {
      console.warn('[learning] dispatch failed; run remains complete', error);
    }
  }
  diagnostics.stop('outcomeFinalizationDelayMs', outcomeReadyAt);
  emitExecutionDiagnostics({ toolsInvoked: ['research'], tokens: null });
}
