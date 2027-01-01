import type { DurableRun } from '../types';
import type { MessageNode, ContentPart } from '../../types/messages';
import { runManager } from '../runtime/run-manager';
import { durableStore } from '../storage/durable-store';
import { serverCredentials } from '../security/credentials';
import { serverToolExecutor } from '../tools/server-tool-executor';
import { orchestrateWorkspaceForRun } from '../workspace/workspace-orchestrator';
import { workspaceService } from '../workspace/workspace-service';
import { Orchestrator, defaultSwarmConfig, type SwarmWorkspacePort } from '../../swarm/orchestrator';
import { getMcpRuntime } from '../mcp/routes';
import { buildConversationDigest } from '../../swarm/context';
import { resolveServerDesignContext, validateDesignRunContext } from '../../design-systems/server-repository';
import { describeDesignSelection } from '../../design-systems/context';
import { constraintSummary } from '../../design-systems/constraints';
import { createDesignOutcomeRecord } from '../../design-systems/outcomes';
import { verifyDesignArtifactsWithRender } from '../../design-systems/render';
import { getServerDesignOutcomeStore } from '../design-outcomes-store';
import { serverMemoryService } from '../../memory/palimpsest/server-service';
import { isServerMemoryLearningEnabled } from '../memory-capability';
import { resolveMemoryEnabled } from '../../memory/policy';
import { applyMemoryPolicy } from '../../memory/memory-service';
import type { RunEvent as SwarmRunEvent } from '../../types/swarm/run';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { resolveModelId } from '../../constants/model-registry';
import { uuidv7 } from '../../lib/uuid';
import { ExperienceLedger, buildExperience } from '../../intelligence/learning/collector';
import { LessonEngine } from '../../intelligence/learning/lessons';
import { MemoryRetriever } from '../../intelligence/learning/memory';
import { RsiEngine } from '../../intelligence/rsi/engine';
import { applyPatchToOverrides, renderHarnessBlock, resolveHarness } from '../../intelligence/rsi/catalog';
import { activeSwarmRecipe } from '../../intelligence/rsi/consumers';
import { clampSettings, DEFAULT_INTELLIGENCE_SETTINGS } from '../../intelligence/settings';
import { permissionsForMode } from '../../intelligence/rsi/triggers';
import { categorizeGoal } from '../../intelligence/text';
import type { HarnessKnob } from '../../intelligence/types';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { createServerRsiReflector } from '../agent/rsi-reflector';
import { memoryTagFor } from '../../memory/engine';
import type { InferenceParameters } from '../../types/parameters';
import { reasoningDiagnostics, resolveReasoningConfiguration } from '../../reasoning';
import { RunError } from '../runtime/run-error';
import { budgetFor } from '../runtime/run-lifecycle';
import { resolveExecutionContract, serializeContract, attenuateContract, SharedBudgetAccountant, orderToolsForContract } from '../../execution/contract';
import { contextCandidatesForMode } from '../../context-intelligence/mode-adapters';
import { createLearningEvent, InMemoryLearningDispatcher } from '../../execution/learning-events';
import { finalizeContractEffectiveness } from '../../execution/effectiveness';
import { resolveExecutionEnvelope, serializeEnvelope } from '../../execution/envelope';
import { createTraceContext } from '../../diagnostics/ids';
import { getServerDiagnosticCollector } from '../../diagnostics/server-runtime';
import { loadSkillLibrary, toAppSkill } from '../skills/loader';
import { recordSkillOutcome } from '../../builtins/telemetry';
import { createTracer } from '../../diagnostics/trace';
import { normalizeError } from '../../diagnostics/classify';
import type { SwarmError } from '../../types/swarm/errors';
import { describeEffectiveProfile } from '../../profiles/resolve';
import { assertModelPolicyForProfile, resolveRequestedProfileForServer } from '../../profiles/enforcement';
import { beginServerApniTurn, existingServerApniEngine, finishServerApniTurn, noteServerCorrection } from '../../apni/chat-bridge';
import { apniAdaptationForContract, contextAdviceFromContract } from '../../apni/execution-adaptation';
import { ExecutionDiagnosticsCollector } from '../../execution/diagnostics';
import { applyContextAdaptation } from '../../apni/context-intel';
import { rlmReportFromUsage } from '../../apni/rlm-intel';
import {
  projectChildContext,
  serverWorkingSets,
  workingSetForRun,
} from '../../context-intelligence';

export async function executeSwarmRun(
  run: DurableRun,
  abortSignal: AbortSignal,
): Promise<void> {
  const modelId = resolveModelId(run.config.modelId) || 'gemini-3.1-flash-lite';
  const providerId = (run.config.providerId || 'google') as import('../../types/models').ProviderId;

  // Resolve caller's key or permitted environment fallback (e.g. shared Gemini key in AI Studio)
  const resolvedKey = serverCredentials.resolveApiKey(
    providerId,
    run.userId,
    run.config.credentials,
    run.config.apiKey,
  );
  const apiKey = resolvedKey && resolvedKey.trim() ? resolvedKey.trim() : undefined;
  // Without a key every sub-agent call fails, one by one, and the swarm ends
  // with a generic "no final output". Fail once, with the fix in the message.
  if (!apiKey && providerId !== 'ollama') {
    throw new RunError(
      'CREDENTIALS_MISSING',
      `No API key for ${providerId}. Open Settings → API Keys, add one, then press Resume.`,
    );
  }
  // Least privilege, same rule as chat runs: an omitted flag is not consent.
  // Sub-agents only receive a capability the user actually switched on.
  const sandboxEnabled = run.config.sandboxEnabled === true;
  const webSearchEnabled = run.config.webSearchEnabled === true;
  const requestedProfile = resolveRequestedProfileForServer({
    profileId: run.config.profileId,
    profileSnapshot: run.config.profileSnapshot,
    policy: { maxAuthority: sandboxEnabled ? 'workspace_write' : 'read_only' },
  });
  const effectiveProfile = requestedProfile.effective;
  assertModelPolicyForProfile(effectiveProfile, modelId, providerId);
  // APNI learns from swarm runs as its own surface (strategy `swarm`): the run
  // outcome and its real cost feed the self-model, and a correction in the
  // prompt is credited to the previous answer, not this run.
  noteServerCorrection(run.userId, run.conversationId, run.input.text);
  const swarmMemoryBudgetBaseline = Math.min(run.config.memoryMaxChars ?? 1800, 1800);
  const baselineSwarmCapabilities = [
    ...(webSearchEnabled ? ['web_search'] : []),
    ...(sandboxEnabled ? ['code', 'files'] : []),
  ];
  const diagnostics = new ExecutionDiagnosticsCollector();
  const apniStartedAt = diagnostics.start();
  const apniTurn = beginServerApniTurn({
    userId: run.userId,
    tenantId: run.userId,
    conversationId: run.conversationId,
    projectId: null,
    missionId: null,
    surface: 'swarm',
    surfaceIdentity: 'swarm-executor',
    category: 'orchestrate',
    complexity: 'high',
    stage: 'plan',
    prompt: run.input.text,
    modelId,
    providerId,
    profileId: effectiveProfile.profileId,
    availableTools: baselineSwarmCapabilities,
    candidateModelIds: [modelId],
    baseMemoryBudgetChars: swarmMemoryBudgetBaseline,
    authorizationCeiling: effectiveProfile.authority,
    memoryConsent: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
    historyTokens: Math.ceil(run.input.text.length / 4),
    rlmSubcallAvailable: false,
    rlmRequested: 'auto',
  });
  const apniAdapted = apniAdaptationForContract(apniTurn, {
    baselineMemoryBudgetChars: swarmMemoryBudgetBaseline,
    currentModelId: modelId,
    allowModelRecommendation: false,
    surface: 'swarm',
    rlmSupported: false,
    skillsSupported: true,
  });
  diagnostics.stop('apniAdaptationMs', apniStartedAt);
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
    requested: run.config.modelId || modelId,
    physical: `${providerId}/${modelId}`,
    providerId,
    modelId,
    reason: 'agent swarm orchestrator route',
  } as unknown as Record<string, unknown>);
  if (!sandboxEnabled && !webSearchEnabled) {
    // Sub-agents with no capabilities look "broken": they cannot read, search
    // or run anything. Say so at the start instead of letting them flounder.
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'capabilities',
      message: 'No tools are enabled for this swarm: sub-agents can only reason. Enable Web Search and/or the Sandbox to let them investigate and act.',
    });
  }
  const parentParameters = run.config.parameters ?? {};
  // Sub-agents share the parent run's workspace; provision or reuse it before
  // any child starts so every child operates in one verified environment.
  const swarmWorkspace = await orchestrateWorkspaceForRun({
    userId: run.userId,
    conversationId: run.conversationId,
    runId: run.id,
    projectId: run.config.projectId ?? null,
    objective: run.input.text,
    mode: sandboxEnabled ? 'agent' : 'chat',
    workspaceGranted: sandboxEnabled,
  });
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    status: 'workspace_lifecycle',
    workspace: {
      state: swarmWorkspace.state,
      ready: swarmWorkspace.ready,
      workspaceId: swarmWorkspace.workspaceId,
      revision: swarmWorkspace.revision,
      runtimeSessionId: swarmWorkspace.runtimeSessionId,
      provisioned: swarmWorkspace.provisioned,
      reused: swarmWorkspace.reused,
      lazy: swarmWorkspace.lazy,
      reason: swarmWorkspace.reason,
    },
  } as unknown as Record<string, unknown>);
  const contractIdentity = {
    tenantId: run.userId,
    userId: run.userId,
    workspaceId: swarmWorkspace.workspaceId ?? `conversation:${run.conversationId}`,
    conversationId: run.conversationId,
    sessionId: run.conversationId,
    runId: run.id,
    agentId: run.id,
    surface: 'server' as const,
    mode: 'swarm' as const,
    policyVersion: 'execution-policy/1',
    workspaceRevision: swarmWorkspace.revision ?? 'absent',
    correlationId: run.id,
  };
  const requestedSwarmConcurrency = (() => {
    const raw = (run.config.swarmConfig as { maxConcurrency?: unknown } | undefined)?.maxConcurrency;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.min(12, Math.floor(raw)) : 6;
  })();
  const toolCapabilityFor = (name: string): string => (name === 'web_search' ? 'web_search' : name);
  const contractStartedAt = diagnostics.start();
  const executionContract = resolveExecutionContract({
    identity: contractIdentity,
    mode: 'swarm',
    surface: 'swarm',
    target: 'server',
    memoryEnabled: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
    memoryPolicySnapshot: run.config.memoryPolicySnapshot,
    memoryPreferences: run.config.memoryPreferences,
    webSearchEnabled,
    sandboxEnabled,
    offeredTools: baselineSwarmCapabilities.map((name) => ({
      name,
      capability: toolCapabilityFor(name),
      requiresApproval: false,
    })),
    maxParallelism: requestedSwarmConcurrency,
    maxChildAgents: requestedSwarmConcurrency * 2,
    maxChildDepth: 3,
    runKind: 'swarm',
    runBudget: budgetFor('swarm'),
    memoryBudgetChars: swarmMemoryBudgetBaseline,
    apni: apniAdapted,
  });
  diagnostics.stop('contractPreparationMs', contractStartedAt);
  if (typeof durableStore.putContractSnapshot === 'function') durableStore.putContractSnapshot(run.id, serializeContract(executionContract));
  run.contractSnapshot = serializeContract(executionContract);
  run.executionContract = run.contractSnapshot;
  const executionEnvelope = resolveExecutionEnvelope({ identity: contractIdentity, mode: 'swarm', executionMode: 'swarm', target: 'server', turnId: run.id, contract: executionContract, context: {}, evidenceRefs: [] });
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
        surface: 'swarm',
        runId: run.id,
        usage: {
          providerId,
          modelId,
          tokens: input.tokens,
          toolsInvoked: input.toolsInvoked,
          resources: [
            ...(webSearchEnabled ? ['web_search'] : []),
            ...(sandboxEnabled ? ['sandbox'] : []),
            ...(isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false ? ['memory'] : []),
          ],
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
  const isSwarmCapability = (name: string): name is 'web_search' | 'code' | 'files' => name === 'web_search' || name === 'code' || name === 'files';
  const effectiveSwarmCapabilities = orderToolsForContract(executionContract, executionContract.capabilities.tools).filter(isSwarmCapability);

  // The swarm preserves the parent's selected effort as its default. Children
  // inherit it through the config; management calls keep their own defaults.
  const reasoning = resolveReasoningConfiguration({
    providerId,
    modelId,
    mode: 'swarm',
    thinkingEnabled: parentParameters.thinkingEnabled === true,
    thinkingLevel: parentParameters.thinkingLevel as InferenceParameters['thinkingLevel'] | undefined,
    userText: run.input.text,
  });
  runManager.appendEvent(run.id, 'run_progress', {
    runId: run.id,
    progress: 0,
    status: 'reasoning',
    reasoning: reasoningDiagnostics(reasoning),
  });

  const cfg = defaultSwarmConfig(providerId, modelId, {
    conversationId: run.conversationId,
    capabilities: effectiveSwarmCapabilities,
    apiKey,
    // A `type: 'swarm'` run is only created when the user explicitly asked for
    // a swarm, so the router must not downgrade it to one generalist agent.
    // Callers can still opt out with swarmConfig.forceSwarm = false.
    forceSwarm: true,
    enableVerification: true,
    parameters: {
      ...(parentParameters.thinkingEnabled !== undefined
        ? { thinkingEnabled: parentParameters.thinkingEnabled }
        : {}),
      ...(parentParameters.thinkingLevel !== undefined
        ? { thinkingLevel: parentParameters.thinkingLevel }
        : {}),
    },
    // User-facing Agent Swarm runs use OQR by default. An explicit
    // run.config.swarmConfig.executionMode = 'legacy' remains a fast rollback.
    executionMode: 'oqr',
    ...(run.config.swarmConfig || {}),
  });

  // A persisted run may predate role models, or a caller may send a partial
  // `swarmConfig`. The orchestrator reads `decomposeModel.provider` without a
  // guard, so normalise the roles here instead of crashing before the first
  // task: a missing role means "use the run's model", not "fail the run".
  cfg.decomposeModel = cfg.decomposeModel ?? { provider: providerId, model: modelId };
  cfg.synthesizeModel = cfg.synthesizeModel ?? { provider: providerId, model: modelId };
  // The contract's resource and delegation limits bound the orchestrator.
  const cfgResource = cfg as unknown as { maxConcurrency?: number; maxDepth?: number };
  cfgResource.maxConcurrency = Math.max(1, Math.min(cfgResource.maxConcurrency ?? executionContract.capabilities.maxParallelism, executionContract.capabilities.maxParallelism));
  cfgResource.maxDepth = Math.max(0, Math.min(cfgResource.maxDepth ?? executionContract.capabilities.maxChildDepth, executionContract.capabilities.maxChildDepth));
  // A swarm has no parent prompt to inherit from: every sub-agent prompt is
  // built here, so the run's personalization has to be handed to the
  // orchestrator explicitly or a swarm answer would ignore the user's traits.
  cfg.personalization = run.config.systemPrompt ?? null;
  // One design decision for the whole swarm. Every UI-producing sub-agent
  // receives the same constraints; non-design swarms resolve to nothing.
  const designResolution = resolveServerDesignContext(run.input.text, {
    ...validateDesignRunContext({
      settings: run.config.design,
      projectDesign: run.config.designProject ?? null,
      explicitIds: run.config.designExplicitIds,
      excludeIds: run.config.designExcludeIds,
    }),
    learnedOutcomes: getServerDesignOutcomeStore().summary(),
  });
  const designConstraints = designResolution.context.constraints;
  cfg.designContext = designResolution.context.block || null;
  cfg.design = designConstraints ? { constraints: designConstraints } : null;
  runManager.appendEvent(run.id, 'design_systems_selected', {
    runId: run.id,
    intent: designResolution.context.route.intent,
    selected: designResolution.context.selected,
    excluded: designResolution.context.route.excluded,
    reasonCodes: designResolution.context.route.selected.flatMap((entry) => entry.reasonCodes),
    tokenEstimate: designResolution.context.tokenEstimate,
    routeMs: 0,
    explanation: describeDesignSelection(designResolution.context),
    ...(designConstraints ? {
      palette: designConstraints.palette.slice(0, 6),
      constraintSummary: constraintSummary(designConstraints),
    } : {}),
  });
  // Every sub-agent gets one bounded projection of the parent Working Set, not
  // the parent transcript. The projection carries the objective, constraints,
  // shared decisions and the next action.
  const swarmScope = `swarm:${run.id}`;
  const swarmWorkingSet = workingSetForRun({
    objective: run.input.text,
    stage: 'plan',
    existing: await serverWorkingSets.load(swarmScope),
    workspaceRevision: swarmWorkspace.revision ?? 'absent',
  });
  const swarmCandidates = contextCandidatesForMode('swarm', { swarmObjective: run.input.text });
  const swarmContextAdvice = contextAdviceFromContract(executionContract.apni.contextAdvice);
  const contextCompileStartedAt = diagnostics.start();
  const adaptedSwarmCandidates = swarmContextAdvice
    ? applyContextAdaptation(swarmCandidates, swarmContextAdvice)
    : swarmCandidates;
  cfg.sharedContext = [
    projectChildContext(swarmWorkingSet, { maxTokens: 700 }).text,
    adaptedSwarmCandidates.map((candidate) => candidate.content ?? '').filter(Boolean).join('\n'),
    executionContract.apni.directive,
  ].filter(Boolean).join('\n');
  diagnostics.stop('contextCompilationMs', contextCompileStartedAt);
  await serverWorkingSets.save(swarmScope, swarmWorkingSet).catch(() => {});

  const resolvedProviderKeys: Partial<Record<import('../../types/models').ProviderId, string>> = {
    ...(cfg.providerKeys || {}),
    ...(apiKey ? { [providerId]: apiKey } : {}),
  };
  for (const roleProvider of [cfg.decomposeModel.provider, cfg.synthesizeModel.provider]) {
    if (!resolvedProviderKeys[roleProvider]) {
      const k = serverCredentials.resolveApiKey(roleProvider, run.userId, run.config.credentials);
      if (k && k.trim()) resolvedProviderKeys[roleProvider] = k.trim();
    }
  }
  cfg.providerKeys = resolvedProviderKeys;

  const memoryService = applyMemoryPolicy(serverMemoryService(run.userId), executionContract.memory);
  const memoryEnabled = resolveMemoryEnabled(run.config.memoryEnabled)
    && isServerMemoryLearningEnabled(run.userId)
    && effectiveProfile.memory.scope !== 'none'
    && executionContract.memory.recallAllowed;
  // Sub-agents read the same learned layers as chat: adopted lessons,
  // procedures and facts for this user's scope. Retrieval only — a swarm task
  // is not an experience boundary, so nothing is written from inside a node.
  const intelligenceScope = memoryTagFor(run.userId);
  const intelligenceOn = process.env.AP_INTELLIGENCE !== 'off' && memoryEnabled;
  const learnedMemory = intelligenceOn
    ? new MemoryRetriever(serverIntelligenceStore, intelligenceScope)
    : null;
  const swarmSettings = clampSettings({
    ...DEFAULT_INTELLIGENCE_SETTINGS,
    ...(run.config.intelligence ?? {}),
    learning: memoryEnabled,
  });
  const swarmRsi = intelligenceOn
    ? new RsiEngine(serverIntelligenceStore, intelligenceScope, {
      autonomyMode: swarmSettings.rsiAutonomyMode,
      reflector: createServerRsiReflector({
        userId: run.userId,
        resolveKey: () => (providerId === 'google' ? apiKey ?? null : null),
      }),
    })
    : null;
  const swarmCategory = categorizeGoal(run.input.text);
  const swarmPolicy = memoryEnabled && swarmRsi ? await swarmRsi.effectivePolicy().catch(() => null) : null;
  const appliedKnobs: HarnessKnob[] = [];
  let canaryKnob: HarnessKnob | null = null;
  let swarmHarness = swarmPolicy
    ? resolveHarness({
      ...swarmPolicy,
      patches: swarmPolicy.patches.filter(
        (patch) => !patch.categories?.length || patch.categories.includes(swarmCategory),
      ),
    })
    : null;
  if (swarmPolicy?.canary && swarmHarness && permissionsForMode(swarmSettings.rsiAutonomyMode).canStageCanary) {
    const targetCats = swarmPolicy.canary.categories ?? swarmPolicy.canary.patch.categories;
    const matchesCat = !targetCats?.length || targetCats.includes(swarmCategory);
    if (matchesCat && (Date.now() % 3 === 0)) {
      swarmHarness = applyPatchToOverrides(swarmHarness, swarmPolicy.canary.patch);
      canaryKnob = swarmPolicy.canary.patch.knob;
      appliedKnobs.push(canaryKnob);
    }
  }
  for (const patch of swarmPolicy?.patches ?? []) {
    if (!patch.categories?.length || patch.categories.includes(swarmCategory)) {
      if (!appliedKnobs.includes(patch.knob)) appliedKnobs.push(patch.knob);
    }
  }
  const swarmPolicyBlock = swarmHarness
    ? renderHarnessBlock(swarmHarness, { category: swarmCategory })
    : '';
  const swarmRecipe = intelligenceOn
    ? await activeSwarmRecipe(serverIntelligenceStore, intelligenceScope, swarmCategory).catch(() => ({ directive: '', applied: [], recipes: [] }))
    : { directive: '', applied: [], recipes: [] };
  if (swarmRecipe.applied.length > 0) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'running',
      message: 'swarm_recipe_artifacts',
      artifactRefs: swarmRecipe.applied,
    } as unknown as Record<string, unknown>);
  }
  const swarmGuidanceBlock = [swarmPolicyBlock, swarmRecipe.directive, executionContract.apni.directive].filter(Boolean).join('\n\n');
  // Guidance is control plane: it rides in shared task state, never mixed into
  // recalled memory where it would read as user history or a memory item.
  if (swarmGuidanceBlock.trim()) {
    cfg.sharedContext = [cfg.sharedContext, swarmGuidanceBlock].filter(Boolean).join('\n');
  }
  const swarmBudget = new SharedBudgetAccountant(executionContract.budget);
  const invokedSwarmTools: string[] = [];

  const diagCollector = getServerDiagnosticCollector();
  const diagTrace = createTraceContext({
    runId: run.id,
    conversationId: run.conversationId,
    userId: run.userId,
    source: 'server',
  });
  const diagTracer = createTracer(diagCollector, diagTrace, {
    component: 'swarm-executor',
    operation: 'swarm',
    executionRoute: 'server:swarm',
  });
  // The server runs the same orchestrator as the browser. Without this flag
  // sub-agents fall back to the `<<CALL_TOOL>>` text protocol even when their
  // model supports native tool calling, which is how a server swarm ended up
  // narrating tool calls instead of making them.
  const digest = buildConversationDigest(run.input.history ?? [], undefined, { taskText: run.input.text });
  const savedSwarmCheckpoint = durableStore.getSwarmCheckpoint(run.id, run.userId);
  // Available skills come from the same authoritative catalog as chat. The
  // orchestrator keeps available-but-unselected skills out of sub-agent prompts
  // and routes each node to its own subset.
  let swarmSkills: import('../../types/skills').Skill[] = [];
  try {
    swarmSkills = loadSkillLibrary({ userId: run.userId }).skills.map(toAppSkill);
  } catch {
    swarmSkills = [];
  }
  // Each child agent gets a temporary writable fork of the parent workspace.
  // Successful children merge back without overwriting parent edits; failed
  // or cancelled children discard their fork. Leftover forks are cleaned up
  // when the run ends.
  const agentForks = new Map<string, { workspaceId: string; conversationId: string }>();
  const workspacePort: SwarmWorkspacePort | undefined = sandboxEnabled && swarmWorkspace.workspaceId
    ? {
        conversationForAgent: async (agentId) => {
          const key = String(agentId);
          const existing = agentForks.get(key);
          if (existing) return existing.conversationId;
          const fork = await workspaceService.forkForAgent(run.userId, swarmWorkspace.workspaceId!, {
            runId: run.id,
            agentId: key,
            name: `Agent ${key.slice(0, 8)} fork`,
          });
          agentForks.set(key, { workspaceId: fork.record.workspaceId, conversationId: fork.conversationId });
          runManager.appendEvent(run.id, 'run_progress', {
            runId: run.id,
            status: 'workspace_fork',
            agentId: key,
            parentWorkspaceId: swarmWorkspace.workspaceId,
            workspaceId: fork.record.workspaceId,
            conversationId: fork.conversationId,
            temporary: true,
          } as unknown as Record<string, unknown>);
          return fork.conversationId;
        },
        finishAgent: async (agentId, outcome) => {
          const key = String(agentId);
          const entry = agentForks.get(key);
          if (!entry) return null;
          agentForks.delete(key);
          const merged = await workspaceService.mergeFork(run.userId, entry.workspaceId, {
            discard: !outcome.ok,
          });
          const conflicts = merged.conflicts.map((conflict) => conflict.path);
          runManager.appendEvent(run.id, 'run_progress', {
            runId: run.id,
            status: 'workspace_merge',
            agentId: key,
            parentWorkspaceId: swarmWorkspace.workspaceId,
            workspaceId: entry.workspaceId,
            ok: outcome.ok,
            applied: merged.applied.map((change) => change.path),
            conflicts,
            discarded: merged.discarded,
            forkDeleted: merged.forkDeleted,
          } as unknown as Record<string, unknown>);
          return {
            applied: merged.applied.map((change) => change.path),
            conflicts,
            discarded: merged.discarded,
          };
        },
        finishRun: async () => {
          for (const [key, entry] of [...agentForks.entries()]) {
            agentForks.delete(key);
            try {
              const result = await workspaceService.mergeFork(run.userId, entry.workspaceId, { discard: true });
              runManager.appendEvent(run.id, 'run_progress', {
                runId: run.id,
                status: 'workspace_merge',
                agentId: key,
                parentWorkspaceId: swarmWorkspace.workspaceId,
                workspaceId: entry.workspaceId,
                ok: false,
                discarded: result.discarded,
                forkDeleted: result.forkDeleted,
                reason: 'run ended before the child finished',
              } as unknown as Record<string, unknown>);
            } catch (error) {
              console.warn('[swarm] could not discard leftover workspace fork:', error instanceof Error ? error.message : String(error));
            }
          }
        },
      }
    : undefined;
  const orchestrator = new Orchestrator({
    availableSkills: swarmSkills,
    checkpointRunId: run.id,
    ...(savedSwarmCheckpoint ? { resume: savedSwarmCheckpoint } : {}),
    executionContext: {
      rootTask: run.input.text,
      ownerUserId: run.userId,
      isolationScope: run.userId,
      modelId: `${cfg.decomposeModel.provider}/${cfg.decomposeModel.model}->${cfg.synthesizeModel.provider}/${cfg.synthesizeModel.model}`,
      capabilities: cfg.capabilities ?? [],
      personalization: cfg.personalization ?? null,
    },
    onCheckpoint: async (_entry, snapshot) => {
      durableStore.putSwarmCheckpoint(snapshot);
      await durableStore.flush();
    },
    config: cfg,
    traceContext: diagTrace,
    diagnosticCollector: diagCollector,
    nativeRunner: true,
    ...(workspacePort ? { workspacePort } : {}),
    context: { digest },
    memoryProvider: async ({ instruction }) => {
      // Recall is an optimisation, never a prerequisite: an unavailable memory
      // service must not fail the whole swarm before its first task starts.
      const recallStartedAt = diagnostics.start();
      const recalled = memoryEnabled
        ? await memoryService.recall({
            text: instruction,
            mode: 'agent',
            sessionId: run.conversationId,
            budgetChars: executionContract.memoryBudgetChars ?? swarmMemoryBudgetBaseline,
            activation: {
              conversationId: run.conversationId,
              sessionId: run.conversationId,
              executionMode: 'swarm',
              objective: instruction,
            },
          }).catch(() => ({ block: '' })).finally(() => diagnostics.addSince('memoryRetrievalMs', recallStartedAt))
        : { block: '' };
      let learned = '';
      if (memoryEnabled && learnedMemory) {
        try {
          const recall = await learnedMemory.recall({
            goal: instruction,
            category: categorizeGoal(instruction),
            maxChars: 900,
          });
          learned = recall.block;
        } catch {
          learned = '';
        }
      }
      return [recalled.block, learned].filter(Boolean).join('\n\n');
    },
    // Sub-agent MCP access resolves only through the manager's approved
    // snapshot; credentials stay inside the manager and never enter a prompt.
    mcpCall: async (serverId, remoteToolName, args, signal) => {
      try {
        return await getMcpRuntime().manager.callApprovedTool(serverId, remoteToolName, args, signal);
      } catch (error) {
        return { ok: false, summary: `MCP tool failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
    toolDeps: {
      execute: async (call, conversationId) => {
        // The contract is the final authority for every sub-agent tool call.
        if (!executionContract.capabilities.tools.includes(call.toolName)) {
          return {
            toolCallId: call.id,
            output: `Tool "${call.toolName}" is not authorized by this run's execution contract.`,
            isError: true,
          };
        }
        invokedSwarmTools.push(call.toolName);
        const reservation = swarmBudget.reserve(0, 1, 0);
        if (reservation === null) {
          return {
            toolCallId: call.id,
            output: 'Shared swarm tool-call budget exhausted.',
            isError: true,
          };
        }
        try {
          // Sub-agents run with the parent account's authority: without the
          // userId, workspace and memory tools fall back to a default identity
          // and can no longer reach the workspace bound to this conversation.
          return await serverToolExecutor.executeTool(
            call,
            conversationId || run.conversationId,
            run.id,
            { webSearchEnabled, sandboxEnabled, memoryEnabled, provider: providerId, model: modelId, effectiveProfile, executionContract },
            sandboxEnabled,
            abortSignal,
            run.userId,
          );
        } finally {
          swarmBudget.consume(reservation.id, 0, 1, 0);
        }
      },
    },
  });

  let finalAnswerText = '';
  let lastCost: import('../../types/swarm/run').CostRollup | null = null;
  const taskText = run.input.text;

  const generator = orchestrator.run(taskText, abortSignal);

  try {
    for await (const event of generator) {
      if (abortSignal.aborted) break;

      try {
        switch (event.type) {
          case 'run_status':
            runManager.appendEvent(run.id, 'run_status', {
              runId: run.id,
              status: event.status,
              timestamp: Date.now(),
            });
            break;
          case 'planning_started':
            runManager.appendEvent(run.id, 'planning_started', {
              runId: run.id,
              timestamp: Date.now(),
            });
            break;
          case 'planning_progress':
            runManager.appendEvent(run.id, 'run_progress', {
              runId: run.id,
              status: 'planning',
              message: event.detail
                ? `${event.stage}: ${event.detail}`
                : event.stage,
              planningProgress: {
                stage: event.stage,
                timestamp: event.timestamp,
                elapsedMs: event.elapsedMs,
                detail: event.detail,
                taskId: event.taskId,
                agentId: event.agentId,
              },
            } as unknown as Record<string, unknown>);
            break;
          case 'graph_built':
            runManager.appendEvent(run.id, 'graph_updated', {
              runId: run.id,
              graph: event.graph,
            });
            break;
          case 'task_ready':
            runManager.appendEvent(run.id, 'task_ready', {
              runId: run.id,
              taskId: event.taskId,
              timestamp: Date.now(),
            });
            break;
          case 'agent_queued':
            runManager.appendEvent(run.id, 'agent_queued', {
              runId: run.id,
              taskId: event.taskId,
              title: event.title,
              ...(event.role ? { role: event.role } : {}),
              ...(event.displayName ? { displayName: event.displayName } : {}),
              ...(event.namingSource ? { namingSource: event.namingSource } : {}),
              reason: event.reason,
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_spawned':
            runManager.appendEvent(run.id, 'agent_spawned', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              ...(event.parentAgentId !== undefined ? { parentAgentId: event.parentAgentId } : {}),
              ...(event.parentTaskId !== undefined ? { parentTaskId: event.parentTaskId } : {}),
              name: event.name,
              ...(event.displayName ? { displayName: event.displayName } : {}),
              ...(event.namingSource ? { namingSource: event.namingSource } : {}),
              ...(event.namingOutcome ? { namingOutcome: event.namingOutcome } : {}),
              ...(event.proposedName !== undefined ? { proposedName: event.proposedName } : {}),
              ...(event.fallbackReason !== undefined ? { fallbackReason: event.fallbackReason } : {}),
              ...(event.identityAssignedAt !== undefined ? { identityAssignedAt: event.identityAssignedAt } : {}),
              ...(event.role ? { role: event.role } : {}),
              ...(event.taskTitle ? { taskTitle: event.taskTitle } : {}),
              taskDescription: event.taskDescription,
              attemptIndex: event.attemptIndex,
              depth: event.depth,
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'node_status':
            runManager.appendEvent(run.id, 'task_progress', {
              runId: run.id,
              taskId: event.taskId,
              status: event.status,
              result: event.result,
              ...(event.error !== undefined ? { error: event.error } : {}),
            });
            break;
          case 'task_started':
            runManager.appendEvent(run.id, 'task_started', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              attempt: event.attemptIndex,
              attemptIndex: event.attemptIndex,
              timestamp: Date.now(),
            });
            break;
          case 'task_retrying':
            runManager.appendEvent(run.id, 'task_retrying', {
              runId: run.id,
              taskId: event.taskId,
              attemptIndex: event.attemptIndex,
              error: event.error,
              timestamp: Date.now(),
            });
            break;
          case 'task_blocked':
            runManager.appendEvent(run.id, 'task_blocked', {
              runId: run.id,
              taskId: event.taskId,
              reason: event.reason,
              timestamp: Date.now(),
            });
            break;
          case 'task_failed':
            runManager.appendEvent(run.id, 'task_failed', {
              runId: run.id,
              taskId: event.taskId,
              error: event.error,
            });
            break;
          case 'agent_status':
            runManager.appendEvent(run.id, 'agent_status', {
              runId: run.id,
              agentId: event.agentId,
              ...(event.taskId ? { taskId: event.taskId } : {}),
              status: event.status,
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_activity':
            runManager.appendEvent(run.id, 'agent_activity', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              activity: event.activity,
              ...(event.stepId ? { stepId: event.stepId } : {}),
              ...(event.status ? { status: event.status } : {}),
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_reasoning':
            runManager.appendEvent(run.id, 'agent_reasoning', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              delta: event.delta,
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_waiting':
            runManager.appendEvent(run.id, 'agent_waiting', {
              runId: run.id,
              taskId: event.taskId,
              ...(event.agentId ? { agentId: event.agentId } : {}),
              reason: event.reason,
              ...(event.detail ? { detail: event.detail } : {}),
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_tool_start':
            runManager.appendEvent(run.id, 'agent_tool_start', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              callId: event.callId,
              toolName: event.toolName,
              ...(event.summary ? { summary: event.summary } : {}),
              ...(event.status ? { status: event.status } : {}),
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'agent_tool_result':
            runManager.appendEvent(run.id, 'agent_tool_result', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              callId: event.callId,
              toolName: event.toolName,
              ok: event.ok,
              ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              ...(event.summary ? { summary: event.summary } : {}),
              ...(event.error ? { error: event.error } : {}),
              ...(event.resultCount !== undefined ? { resultCount: event.resultCount } : {}),
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'delegation_requested':
            runManager.appendEvent(run.id, 'delegation_requested', {
              runId: run.id,
              parentTaskId: event.parentTaskId,
              instruction: event.instruction,
              timestamp: Date.now(),
            });
            break;
          case 'delegation_accepted':
            runManager.appendEvent(run.id, 'delegation_accepted', {
              runId: run.id,
              parentTaskId: event.parentTaskId,
              childTaskId: event.childTaskId,
              reason: event.reason,
              timestamp: Date.now(),
            });
            break;
          case 'delegation_rejected':
            runManager.appendEvent(run.id, 'delegation_rejected', {
              runId: run.id,
              parentTaskId: event.parentTaskId,
              reason: event.reason,
              timestamp: Date.now(),
            });
            break;
          case 'message':
            durableStore.putAgentMessage(event.message);
            runManager.appendEvent(run.id, 'agent_message', {
              runId: run.id,
              message: event.message,
            });
            break;
          case 'blackboard':
            durableStore.putBlackboardEntry(run.id, event.entry);
            runManager.appendEvent(run.id, 'blackboard_updated', {
              runId: run.id,
              entry: event.entry,
            });
            break;
          case 'artifact_created':
            runManager.appendEvent(run.id, 'artifact_created', {
              runId: run.id,
              artifact: event.artifact,
            });
            break;
          case 'artifact_validated':
            runManager.appendEvent(run.id, 'artifact_validated', {
              runId: run.id,
              artifactId: event.artifactId,
              validationState: event.validationState,
              timestamp: Date.now(),
            });
            break;
          case 'result_submitted':
            runManager.appendEvent(run.id, 'result_submitted', {
              runId: run.id,
              taskId: event.taskId,
              agentId: event.agentId,
              ...(event.artifactId ? { artifactId: event.artifactId } : {}),
              ...(event.summary ? { summary: event.summary } : {}),
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'result_aggregated':
            runManager.appendEvent(run.id, 'result_aggregated', {
              runId: run.id,
              ...(event.taskId ? { taskId: event.taskId } : {}),
              includedCount: event.includedCount,
              rejectedCount: event.rejectedCount,
              timestamp: event.timestamp ?? Date.now(),
            });
            break;
          case 'verification_started':
            runManager.appendEvent(run.id, 'verification_started', {
              runId: run.id,
              taskId: event.taskId,
              ...(event.candidateId ? { candidateId: event.candidateId } : {}),
            });
            break;
          case 'verification_completed':
            runManager.appendEvent(run.id, 'verification_completed', {
              runId: run.id,
              taskId: event.taskId,
              verdict: event.verdict,
            });
            break;
          case 'replan_started':
            runManager.appendEvent(run.id, 'replan_started', {
              runId: run.id,
              reason: event.reason,
            });
            break;
          case 'replan_completed':
            runManager.appendEvent(run.id, 'replan_completed', {
              runId: run.id,
              addedTasksCount: event.addedTasksCount,
            });
            break;
          case 'synthesis_started':
            runManager.appendEvent(run.id, 'synthesis_started', {
              runId: run.id,
              timestamp: Date.now(),
            });
            runManager.appendEvent(run.id, 'run_progress', {
              runId: run.id,
              status: 'synthesizing',
              message: 'Combining completed task results into the final answer.',
            });
            break;
          case 'synthesis_completed':
            runManager.appendEvent(run.id, 'synthesis_completed', {
              runId: run.id,
              timestamp: Date.now(),
            });
            runManager.appendEvent(run.id, 'run_progress', {
              runId: run.id,
              status: 'synthesized',
              message: 'Final answer assembled.',
            });
            break;
          case 'planning_decision':
            runManager.appendEvent(run.id, 'planning_decision', {
              runId: run.id,
              source: event.source,
              degraded: event.degraded,
              reason: event.reason,
              timestamp: Date.now(),
            });
            break;
          case 'finalization_status':
            runManager.appendEvent(run.id, 'finalization_status', {
              runId: run.id,
              finalization: event.finalization,
              timestamp: Date.now(),
            });
            break;
          case 'subtask_result':
            runManager.appendEvent(run.id, 'subtask_result', {
              runId: run.id,
              result: event.result,
              timestamp: Date.now(),
            });
            break;
          case 'swarm_diagnostics':
            runManager.appendEvent(run.id, 'swarm_diagnostics', {
              runId: run.id,
              diagnostics: event.diagnostics,
              timestamp: Date.now(),
            });
            break;
          case 'error': {
            const errMsg = typeof event.error === 'string'
              ? event.error
              : event.error && typeof event.error === 'object'
                ? (() => {
                    const e = event.error as { kind?: string; message?: string };
                    return e.message ? (e.kind ? `${e.kind}: ${e.message}` : e.message) : (e.kind || 'Swarm error');
                  })()
                : String(event.error);
            const isCaveat = errMsg.includes('unverified/incomplete item(s)');
            runManager.appendEvent(run.id, 'run_progress', {
              runId: run.id,
              status: isCaveat ? 'swarm_warning' : 'swarm_error',
              message: errMsg,
            });
            break;
          }
          case 'usage':
            lastCost = event.cost;
            runManager.appendEvent(run.id, 'usage', {
              runId: run.id,
              ...(event.agentId ? { agentId: event.agentId } : {}),
              ...(event.taskId ? { taskId: event.taskId } : {}),
              inputTokens: event.cost.tokenCounts.input,
              outputTokens: event.cost.tokenCounts.output,
              totalCost: event.cost.costEstimate.totalCost,
              cost: event.cost,
              timestamp: Date.now(),
            });
            break;
          case 'final':
            finalAnswerText = event.answer;
            lastCost = event.cost;
            runManager.appendEvent(run.id, 'text_delta', {
              runId: run.id,
              delta: event.answer,
              finalAnswer: true,
            });
            break;
          default:
            if (event.type.startsWith('oqr_')) {
              const label =
                event.type === 'oqr_oracles_compiled'
                  ? 'Requirements analyzed — mapping task structure…'
                  : event.type === 'oqr_exploration_started'
                    ? 'Exploring task structure…'
                    : event.type === 'oqr_exploration_completed'
                      ? 'Choosing execution strategy…'
                      : event.type === 'oqr_partition_decision'
                        ? 'Building specialist roster…'
                        : event.type === 'oqr_contract_created'
                          ? 'Defining shared handoff contracts…'
                          : null;
              if (label) {
                runManager.appendEvent(run.id, 'run_progress', {
                  runId: run.id,
                  status: 'oqr',
                  message: label,
                });
              }
            }
            break;
        }
      } catch (eventErr) {
        console.error('[SwarmExecutor] Error handling swarm event:', eventErr);
      }
    }
  } catch (loopErr) {
    if (!abortSignal.aborted) {
      console.error('[SwarmExecutor] Swarm execution error:', loopErr);
      throw loopErr;
    }
  } finally {
    await workspacePort?.finishRun?.(false).catch(() => undefined);
    await diagCollector.flush().catch(() => {});
  }

  const swarmRun = orchestrator.getRun();
  // One design outcome per swarm run: all UI files written by sub-agents are
  // merged by path and verified once, so every sub-agent's work counts without
  // inflating the sample count per node.
  if (designConstraints) {
    const artifacts = orchestrator.getDesignArtifacts();
    if (artifacts.length > 0) {
      try {
        const report = await verifyDesignArtifactsWithRender({ constraints: designConstraints, artifacts });
        const record = createDesignOutcomeRecord({
          constraints: designConstraints,
          intent: designResolution.context.route.intent,
          surface: designResolution.context.route.surface,
          report,
        });
        if (record) {
          getServerDesignOutcomeStore().append(record);
          runManager.appendEvent(run.id, 'design_systems_verified', {
            runId: run.id,
            verdict: report.verdict,
            findings: report.findings.length,
            summary: report.summary,
          });
        }
      } catch (error) {
        console.warn('[design-systems] could not verify or record swarm outcome', error);
      }
    }
  }
  // An abort used to throw away every completed node's work and answer
  // "(Swarm cancelled)". The results already produced are the useful part.
  const graph = typeof orchestrator.getGraph === 'function' ? orchestrator.getGraph() : null;
  const completedNodes = (graph?.getCompletedNodes?.() ?? [])
    .filter((node) => typeof node.result === 'string' && node.result.trim().length > 0);
  const partialAnswer = completedNodes
    .map((node) => `### ${node.title}\n\n${(node.result ?? '').trim()}`)
    .join('\n\n');
  const partialPrefix = swarmRun.status === 'aborted' || abortSignal.aborted
    ? '> ⚠️ The swarm stopped before its final synthesis. The results below are from tasks that had already completed.\n\n'
    : '';
  const resultAnswer = finalAnswerText || swarmRun.finalAnswer
    || (partialAnswer ? `${partialPrefix}${partialAnswer}` : '')
    || (swarmRun.status === 'aborted' || abortSignal.aborted
      ? '(Swarm cancelled before any task produced a result)'
      : '(Swarm completed with no final output)');

  // One experience per swarm run. Tool-level detail is not reconstructed here:
  // the orchestrator's per-node observations stay on the graph, and inventing
  // invocations would corrupt the very statistics RSI diagnoses.
  if (memoryEnabled && learnedMemory && isServerMemoryLearningEnabled(run.userId)) {
    try {
      const ledger = new ExperienceLedger(serverIntelligenceStore, intelligenceScope);
      const experience = buildExperience({
        scope: intelligenceScope,
        surface: 'server',
        goal: taskText,
        provider: providerId,
        model: run.config.modelId,
        startedAt: run.createdAt,
        finishedAt: Date.now(),
        outcome: swarmRun.status === 'done' ? 'completed' : 'failed',
        verificationPassed: swarmRun.status === 'done' ? null : false,
        iterations: 1,
        replans: 0,
        invocations: [],
        usage: {
          inputTokens: swarmRun.cost?.tokenCounts?.input ?? 0,
          outputTokens: swarmRun.cost?.tokenCounts?.output ?? 0,
          totalTokens: (swarmRun.cost?.tokenCounts?.input ?? 0) + (swarmRun.cost?.tokenCounts?.output ?? 0),
        },
        rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
        category: swarmCategory,
        policy: {
          version: swarmPolicy?.version ?? 'baseline',
          active: [...appliedKnobs],
          applied: [...appliedKnobs],
          canary: canaryKnob,
        },
      });
      await ledger.record(experience);
      await new LessonEngine(serverIntelligenceStore, intelligenceScope).extract([experience]);

      if (swarmRsi && !abortSignal.aborted) {
        const all = await ledger.list();
        if (swarmPolicy?.canary) {
          await swarmRsi.evaluateCanaries(all);
        }
        if (all.length >= 6 && all.length % 3 === 0) {
          await swarmRsi.run(all);
        }
      }
    } catch {
      // Learning is best-effort; the run result is already safe to return.
    }
  }
  // Reuse the client's placeholder node id so the persisted swarm answer and
  // the bubble the user is watching are one message, not two.
  const assistantMessageId =
    (run.input as { placeholderMessageId?: string })?.placeholderMessageId || uuidv7();
  const now = Date.now();

  const totalInputTokens = lastCost?.tokenCounts?.input ?? swarmRun.cost?.tokenCounts?.input ?? 0;
  const totalOutputTokens = lastCost?.tokenCounts?.output ?? swarmRun.cost?.tokenCounts?.output ?? 0;
  const totalCostValue = lastCost?.costEstimate?.totalCost ?? swarmRun.cost?.costEstimate?.totalCost ?? 0;

  const contentParts: ContentPart[] = [{ type: 'text', text: resultAnswer }];

  const finalNode: MessageNode = {
    id: assistantMessageId,
    conversationId: run.conversationId,
    parentId: run.input.parentId,
    branchId: assistantMessageId,
    childIds: [],
    activeChildIndex: 0,
    role: 'assistant',
    content: contentParts,
    model: run.config.modelId,
    provider: run.config.providerId || 'google',
    parameters: { ...DEFAULT_PARAMETERS, ...(run.config.parameters ?? {}) },
    tokenCounts: {
      input: totalInputTokens,
      output: totalOutputTokens,
      thinking: 0,
      cached: 0,
    },
    costEstimate: {
      inputCost: 0,
      outputCost: 0,
      thinkingCost: 0,
      cachedDiscount: 0,
      totalCost: totalCostValue,
    },
    timestamp: now,
    latency: Date.now() - now,
    status: swarmRun.status === 'failed' || (swarmRun.status === 'aborted' && !abortSignal.aborted)
      ? 'error'
      : swarmRun.status === 'aborted' || abortSignal.aborted
        ? 'cancelled'
        : 'complete',
    toolCalls: [],
    toolResults: [],
    thinkingContent: null,
    attachmentIds: [],
    webSearchResults: [],
    artifactRefs: [],
    comparisonId: null,
    summaryRefs: [],
    metadata: {
      pinned: false,
      bookmarked: false,
      swarmRunId: run.id,
      swarmFinalAnswer: true,
    },
    _clock: Date.now(),
    _deleted: false,
  };

  durableStore.putMessage(finalNode);

  // Update conversation tree leaf
  const conv = durableStore.getConversation(run.conversationId);
  if (conv) {
    conv.activeLeafId = assistantMessageId;
    conv.totalCost = (conv.totalCost || 0) + totalCostValue;
    conv.updatedAt = Date.now();
    durableStore.putConversation(conv);
  }

  if (totalInputTokens > 0 || totalOutputTokens > 0) {
    runManager.appendEvent(run.id, 'run_progress', {
      runId: run.id,
      status: 'p1_usage',
      requestId: `${run.id}:swarm`,
      modelKey: `${providerId}/${modelId}`,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      durationMs: Math.max(0, Date.now() - run.createdAt),
      retries: 0,
    } as unknown as Record<string, unknown>);
  }

  runManager.appendEvent(run.id, 'message_complete', {
    runId: run.id,
    message: finalNode,
  });

  // The state machine owns the lifecycle. An external abort is cancelled; a
  // self-abort (e.g. watchdog timeout) is recorded as failed with its reason.
  const selfAborted = swarmRun.status === 'aborted' && !abortSignal.aborted;
  const terminalStatus = swarmRun.status === 'failed' || selfAborted
    ? 'failed'
    : swarmRun.status === 'aborted'
      ? 'cancelled'
      : 'completed';
  const terminalError = terminalStatus === 'failed'
    ? (swarmRun.error && typeof swarmRun.error === 'object'
        ? (() => {
            const e = swarmRun.error as { kind?: string; message?: string };
            return e.message ? (e.kind ? `${e.kind}: ${e.message}` : e.message) : (e.kind || 'Swarm run failed');
          })()
        : selfAborted
          ? 'Swarm run stopped before finishing'
          : 'Swarm run failed')
    : undefined;
  const terminalErrorDetails = terminalStatus === 'failed'
    ? (() => {
        const raw = swarmRun.error as (SwarmError & { normalized?: import('../../diagnostics/types').NormalizedError }) | null | undefined;
        if (raw && typeof raw === 'object' && raw.normalized) return raw.normalized;
        return normalizeError(raw ?? terminalError ?? 'Swarm run failed', {
          component: 'swarm-executor',
          operation: 'swarm.run',
          stage: 'terminal',
          branch: 'runtime',
          details: { runId: run.id, selfAborted, status: swarmRun.status },
        });
      })()
    : undefined;
  if (terminalStatus === 'failed' && terminalErrorDetails) {
    runManager.appendEvent(run.id, 'run_failed', {
      runId: run.id,
      error: terminalError,
      errorDetails: terminalErrorDetails,
      finishedAt: (swarmRun.finishedAt ?? Date.now()),
    });
    diagTracer.record({
      level: 'error',
      category: terminalErrorDetails.category ?? 'runtime',
      event: 'swarm.run.failed',
      message: `Swarm run failed: ${terminalErrorDetails.message}`,
      operation: 'swarm.run',
      normalizedError: terminalErrorDetails,
      metadata: { runId: run.id, selfAborted, status: swarmRun.status },
    });
  }
  const terminalUpdate: Partial<DurableRun> = {
    ...(terminalError ? { error: terminalError } : {}),
    output: {
      text: resultAnswer,
      finalAnswer: resultAnswer,
      finalMessageId: assistantMessageId,
      ...(swarmRun.diagnostics ? { swarmDiagnostics: swarmRun.diagnostics } : {}),
      ...(swarmRun.finalization ? { finalization: swarmRun.finalization } : {}),
      ...(swarmRun.subtaskResults ? { subtaskResults: swarmRun.subtaskResults } : {}),
    },
    tokenUsage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      thinkingTokens: 0,
      cachedTokens: 0,
      totalTokens: totalInputTokens + totalOutputTokens,
    },
    cost: {
      inputCost: 0,
      outputCost: 0,
      thinkingCost: 0,
      cachedDiscount: 0,
      totalCost: totalCostValue,
    },
  };
  if (!runManager.transitionRun(run.id, terminalStatus, terminalUpdate)) {
    durableStore.updateRun(run.id, terminalUpdate);
  }
  // The checkpoint is retained on abort, failure, and partial completion so
  // a retry can resume accepted work. It clears only on a genuine finish.
  if (swarmRun.status === 'done' && !abortSignal.aborted) {
    durableStore.clearSwarmCheckpoint(run.id);
  }
  const swarmCompleted = terminalStatus === 'completed';
  for (const skillName of orchestrator.getUsedSkillNames()) {
    const used = swarmSkills.find((skill) => skill.name === skillName);
    recordSkillOutcome(swarmCompleted ? 'skill_completed' : 'skill_failed', {
      skillId: used?.id,
      packageId: used?.packageId,
      conversationId: run.conversationId,
      executionId: run.id,
    }, { mode: 'swarm', verified: false });
  }
  const outcomeReadyAt = Date.now();
  if (apniTurn.enabled && apniTurn.policyId !== null) {
    finishServerApniTurn({
      userId: run.userId,
      policyId: apniTurn.policyId,
      conversationId: run.conversationId,
      projectId: null,
      missionId: null,
      category: 'orchestrate',
      complexity: 'high',
      prompt: run.input.text,
      components: {
        modelId,
        providerId,
        profileId: effectiveProfile.profileId,
        skills: orchestrator.getUsedSkillNames(),
        tools: [
          ...(webSearchEnabled ? ['web_search'] : []),
          ...(sandboxEnabled ? ['code', 'files'] : []),
        ],
        strategy: 'swarm',
      },
      outcome: {
        completed: terminalStatus === 'completed',
        // The orchestrator's own completion is not independent verification.
        verified: false,
        verificationMethod: 'none',
        userCorrected: false,
        userAccepted: null,
        tokens: totalInputTokens + totalOutputTokens,
        latencyMs: Math.max(0, Date.now() - run.createdAt),
        costUsd: totalCostValue,
        lifecycle: terminalStatus === 'cancelled' ? 'aborted' : terminalStatus === 'failed' ? 'failed' : 'completed',
      },
      startedAt: run.createdAt,
      evidenceIds: [`run:${run.id}`],
      surfaceIdentity: 'swarm-executor',
      runId: run.id,
      logicalRunId: `swarm:${run.id}`,
      swarm: {
        specialists: new Set(completedNodes.map((node) => node.agentRole ?? node.assignedAgentId ?? node.id)).size,
        children: completedNodes.length,
        synthesisVerified: false,
        delegationPattern: 'orchestrator_workers',
        coordinationOverheadMs: Math.max(0, (Date.now() - run.createdAt) - completedNodes.reduce((total, node) => total + (node.startedAt !== null && node.finishedAt !== null ? Math.max(0, node.finishedAt - node.startedAt) : 0), 0)),
      },
      rlm: rlmReportFromUsage({
        usage: null,
        calls: [],
        advice: apniTurn.rlmRecommendation,
        contextSizeChars: 0,
        sourceCount: 0,
        independentRegions: 0,
        verified: false,
        completed: terminalStatus === 'completed',
        costUsd: totalCostValue,
        tokens: totalInputTokens + totalOutputTokens,
      }),
    });
    // Child outcomes never mark the parent task verified; each child is judged
    // on its own node verification state.
    const apniEngine = existingServerApniEngine(run.userId);
    const parentEpisode = apniEngine?.episodes(run.userId).find((episode) => episode.policyId === apniTurn.policyId) ?? null;
    if (apniEngine && parentEpisode) {
      for (const node of completedNodes) {
        if (!node.assignedAgentId) continue;
        // Every child executes inside an attenuated copy of the parent contract:
        // same or narrower tools, no memory widening, no delegation below it.
        try {
          attenuateContract(executionContract, {
            identity: {
              ...contractIdentity,
              runId: `${run.id}:${node.id}`,
              agentId: node.assignedAgentId,
            },
            mode: 'swarm',
            surface: 'swarm',
            target: 'server',
            memoryEnabled: isServerMemoryLearningEnabled(run.userId) && run.config.memoryEnabled !== false,
            memoryPolicySnapshot: run.config.memoryPolicySnapshot,
            memoryPreferences: run.config.memoryPreferences,
            offeredTools: effectiveSwarmCapabilities.map((name) => ({
              name,
              capability: toolCapabilityFor(name),
              requiresApproval: false,
            })),
            maxParallelism: 1,
            maxChildAgents: 0,
            maxChildDepth: 0,
          });
        } catch (error) {
          console.warn('[swarm] child contract attenuation rejected:', error instanceof Error ? error.message : String(error));
        }
        apniEngine.recordChildAgentOutcome({
          ownerId: run.userId,
          parentEpisodeId: parentEpisode.id,
          parentRunId: run.id,
          agentId: node.assignedAgentId,
          role: node.agentRole ?? 'worker',
          taskType: 'orchestrate',
          projectId: null,
          surface: 'swarm',
          modelId,
          tools: [],
          skills: node.suggestedSkillId ? [node.suggestedSkillId] : [],
          contextProjectionTokens: Math.ceil((node.instruction ?? '').length / 4),
          strategy: 'swarm_child',
          completed: node.status === 'succeeded' || node.status === 'done',
          independentlyVerified: node.verificationState === 'accepted',
          parentSynthesisVerified: false,
          costUsd: 0,
          latencyMs: node.startedAt !== null && node.finishedAt !== null ? Math.max(0, node.finishedAt - node.startedAt) : 0,
          handoffQuality: null,
          evidenceIds: [`run:${run.id}:node:${node.id}`],
          at: node.finishedAt ?? Date.now(),
        });
      }
    }
    const swarmCoordinationOverheadMs = Math.max(0, (Date.now() - run.createdAt) - completedNodes.reduce((total, node) => total + (node.startedAt !== null && node.finishedAt !== null ? Math.max(0, node.finishedAt - node.startedAt) : 0), 0));
    await finalizeContractEffectiveness({
      store: serverIntelligenceStore,
      scope: memoryTagFor(run.userId),
      contract: executionContract,
      surface: 'swarm',
      surfaceIdentity: 'swarm-executor',
      runId: run.id,
      logicalRunId: `swarm:${run.id}`,
      category: 'ops',
      outcome: abortSignal.aborted ? 'aborted' : terminalStatus === 'completed' ? 'completed' : terminalStatus === 'cancelled' ? 'aborted' : 'failed',
      verificationPassed: false,
      toolSequence: invokedSwarmTools,
      elapsedMs: Math.max(0, Date.now() - run.createdAt),
      tokens: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
      },
      costUsd: totalCostValue,
      delegationOverheadMs: swarmCoordinationOverheadMs,
      planSteps: apniTurn.planStrategy ? [`swarm-plan:${apniTurn.planStrategy}`] : [],
    });
    try {
      const learningDispatcher = new InMemoryLearningDispatcher();
      const learningEvent = createLearningEvent({
        runId: run.id,
        logicalRunId: run.id,
        executionMode: 'swarm',
        contractFingerprint: executionContract.fingerprint,
        outcome: terminalStatus === 'completed' ? 'success' : 'failure',
        eligibility: { ...executionContract.learning },
        evidenceRefs: [`run:${run.id}`],
      });
      void learningDispatcher.dispatch(learningEvent);
    } catch (error) {
      console.warn('[learning] dispatch failed; run remains complete', error);
    }
  }
  diagnostics.stop('outcomeFinalizationDelayMs', outcomeReadyAt);
  emitExecutionDiagnostics({
    toolsInvoked: invokedSwarmTools,
    tokens: totalInputTokens + totalOutputTokens,
  });
}
