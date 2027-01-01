import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import { browserIntelligence, LOCAL_IDENTITY } from '../../intelligence-os/browser';
import { scanFiles } from '../../intelligence-os/scan';
import { detectEnvironmentChanges, type EnvironmentChangeSet } from '../../intelligence-os/environment';
import { capabilitySpec, type CapabilityArtifact, type CapabilityInventory, type CapabilityNeed } from '../../intelligence-os/capability';
import type { TaskFeatures } from '../../intelligence-os/cognition';
import type { MissionOverview, OsOverview } from '../../intelligence-os/orchestrator';
import type {
  BudgetLimits,
  CapabilityRecord,
  CapabilityState,
  CausalHypothesis,
  CognitivePlan,
  EffectKind,
  EnvironmentGraph,
  Episode,
  EvidenceRecord,
  Experiment,
  Mission,
  MissionDraft,
  MissionRunLink,
  MissionStatus,
  Objective,
  OsEvent,
  Procedure,
  RollbackPolicy,
  StewardConfig,
  StewardFinding,
} from '../../intelligence-os/types';
import { apiClient } from '../../lib/api-client';
import { allToolDefinitions } from '../../tools/registry';
import { usePluginRuntime } from '../../hooks/use-plugins';
import { useCustomSkills } from '../../lib/custom-skills';
import { useAppStore } from '../../store';
import type { SemanticTone } from './types';

export type RuntimeTarget = 'local' | 'server';

export interface WorkspaceNotice {
  readonly id: number;
  readonly text: string;
  readonly tone: SemanticTone;
}

export interface ServerMetrics {
  readonly missions: number;
  readonly experiments: number;
  readonly evaluating: number;
  readonly deployed: number;
}

export interface ServerOverviewResponse {
  readonly tenantId: string;
  readonly missions: readonly Mission[];
  readonly environments: readonly EnvironmentGraph[];
  readonly stewards: readonly StewardConfig[];
  readonly capabilities: readonly CapabilityRecord[];
  readonly sandbox: { readonly isolated: boolean; readonly detail: string };
  readonly execution: { readonly ready: boolean };
}

export interface ServerMissionDetail {
  readonly overview: MissionOverview | null;
  readonly runs: readonly MissionRunLink[];
  readonly budget: MissionOverview['budget'];
}

export interface AttentionItem {
  readonly id: string;
  readonly kind: 'reconciliation' | 'approval' | 'blocked' | 'failed' | 'finding' | 'experiment';
  readonly severity: 'critical' | 'high' | 'warning';
  readonly title: string;
  readonly detail: string;
  readonly missionId?: string;
  readonly targetTab: 'missions' | 'environment' | 'evolution';
  readonly approvalKey?: string;
}

interface ServerErrorPayload {
  readonly error?: { readonly message?: string; readonly code?: string };
}

async function fetchServerJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      ...apiClient.getAuthHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await response.json().catch(() => null)) as (T & ServerErrorPayload) | null;
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Server responded ${response.status}`);
  }
  return body as T;
}

let cachedBuiltinToolNames: readonly string[] | null = null;

function getBuiltinToolNames(): readonly string[] {
  if (cachedBuiltinToolNames === null) {
    cachedBuiltinToolNames = allToolDefinitions().map((def) => def.name);
  }
  return cachedBuiltinToolNames;
}

export function useIntelligenceWorkspace() {
  const bundle = useMemo(() => {
    try {
      return browserIntelligence();
    } catch (caught) {
      return caught instanceof Error ? caught : new Error('Browser storage unavailable');
    }
  }, []);

  const [revision, bump] = useReducer((n: number) => n + 1, 0);
  const [runtimeTarget, setRuntimeTarget] = useState<RuntimeTarget>('local');
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
  const [busy, setBusy] = useState(false);

  const [serverOverview, setServerOverview] = useState<ServerOverviewResponse | null>(null);
  const [serverMetrics, setServerMetrics] = useState<ServerMetrics | null>(null);
  const [serverDetail, setServerDetail] = useState<ServerMissionDetail | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [lastEnvChanges, setLastEnvChanges] = useState<EnvironmentChangeSet | null>(null);
  const [compiledPlans, setCompiledPlans] = useState<Readonly<Record<string, { readonly plan: CognitivePlan; readonly reservationId: string | null }>>>({});

  const storeSkills = useAppStore((s) => s.skills);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const pluginRuntime = usePluginRuntime();
  const { skills: customSkills } = useCustomSkills();

  const notify = useCallback((text: string, tone: SemanticTone = 'brand') => {
    setNotice({ id: Date.now(), text, tone });
  }, []);

  const dismissNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const refreshServer = useCallback(async (missionIdToLoad?: string | null) => {
    setBusy(true);
    try {
      const [ov, met] = await Promise.all([
        fetchServerJson<ServerOverviewResponse>('/api/intelligence-os/overview'),
        fetchServerJson<{ metrics: ServerMetrics }>('/api/intelligence-os/metrics').catch(() => null),
      ]);
      setServerOverview(ov);
      setServerMetrics(met?.metrics ?? null);
      setServerError(null);
      const targetId = missionIdToLoad ?? ov.missions[0]?.id ?? null;
      if (targetId && ov.missions.some((m) => m.id === targetId)) {
        const detail = await fetchServerJson<ServerMissionDetail>(
          `/api/intelligence-os/missions/${encodeURIComponent(targetId)}`,
        ).catch(() => null);
        setServerDetail(detail);
      } else {
        setServerDetail(null);
      }
    } catch (caught) {
      setServerError(caught instanceof Error ? caught.message : 'Server API unavailable');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (runtimeTarget === 'server') {
      void refreshServer(selectedMissionId);
    }
  }, [runtimeTarget, selectedMissionId, refreshServer]);

  const localSnapshot = useMemo(() => {
    void revision;
    if (bundle instanceof Error) return null;
    const { os, store } = bundle;
    return {
      overview: os.overview(LOCAL_IDENTITY.tenantId),
      episodes: store.list('episodes') as readonly Episode[],
      causalHypotheses: os.memory.causalFindings() as readonly CausalHypothesis[],
    };
  }, [bundle, revision]);

  const hostInventory: CapabilityInventory = useMemo(() => {
    const tools = getBuiltinToolNames();
    const activePlugins = pluginRuntime.plugins.filter((entry) => entry.active);
    const pluginTools = activePlugins.flatMap((entry) =>
      entry.manifest.contributions.tools.map((tool) => tool.name),
    );
    const enabledSkills = storeSkills.filter((skill) => skill.enabled).map((skill) => skill.name);
    const customNames = (customSkills ?? []).map((skill) => skill.name);
    const envs = localSnapshot?.overview.environments ?? [];
    let latestEnv: EnvironmentGraph | null = null;
    for (const env of envs) {
      if (env.projectId !== 'local-project') continue;
      if (!latestEnv || env.createdAt > latestEnv.createdAt) latestEnv = env;
    }
    const projectSymbols =
      latestEnv?.nodes
        .filter((node) => node.kind === 'symbol' || node.kind === 'module')
        .map((node) => node.key)
        .slice(0, 80) ?? [];

    return {
      tools: Array.from(new Set([...tools, ...pluginTools])),
      apxCapabilities: activePlugins.map((entry) => entry.manifest.name),
      skills: Array.from(new Set([...enabledSkills, ...customNames])),
      mcpIntegrations: [],
      projectSymbols,
    };
  }, [customSkills, localSnapshot, pluginRuntime.plugins, storeSkills]);

  const activeMissions: readonly Mission[] = useMemo(
    () => (runtimeTarget === 'server' ? (serverOverview?.missions ?? []) : (localSnapshot?.overview.missions ?? [])),
    [runtimeTarget, serverOverview?.missions, localSnapshot],
  );
  const activeEnvironments: readonly EnvironmentGraph[] = useMemo(
    () => (runtimeTarget === 'server' ? (serverOverview?.environments ?? []) : (localSnapshot?.overview.environments ?? [])),
    [runtimeTarget, serverOverview?.environments, localSnapshot],
  );
  const activeStewards: readonly StewardConfig[] = useMemo(
    () => (runtimeTarget === 'server' ? (serverOverview?.stewards ?? []) : (localSnapshot?.overview.stewards ?? [])),
    [runtimeTarget, serverOverview?.stewards, localSnapshot],
  );
  const activeCapabilities: readonly CapabilityRecord[] = useMemo(
    () => (runtimeTarget === 'server' ? (serverOverview?.capabilities ?? []) : (localSnapshot?.overview.capabilities ?? [])),
    [runtimeTarget, serverOverview?.capabilities, localSnapshot],
  );
  const activeFindings: readonly StewardFinding[] = useMemo(
    () => (runtimeTarget === 'server' ? [] : (localSnapshot?.overview.findings ?? [])),
    [runtimeTarget, localSnapshot],
  );
  const activeProcedures: readonly Procedure[] = useMemo(
    () => (runtimeTarget === 'server' ? [] : (localSnapshot?.overview.procedures ?? [])),
    [runtimeTarget, localSnapshot],
  );
  const activeExperiments: readonly Experiment[] = useMemo(
    () => (runtimeTarget === 'server' ? [] : (localSnapshot?.overview.experiments ?? [])),
    [runtimeTarget, localSnapshot],
  );
  const activeEvents: readonly OsEvent[] = useMemo(
    () => (runtimeTarget === 'server' ? [] : (localSnapshot?.overview.events ?? [])),
    [runtimeTarget, localSnapshot],
  );
  const episodes: readonly Episode[] = localSnapshot?.episodes ?? [];
  const causalHypotheses: readonly CausalHypothesis[] = localSnapshot?.causalHypotheses ?? [];

  const selectedMission = useMemo(
    () => activeMissions.find((m) => m.id === selectedMissionId) ?? activeMissions[0] ?? null,
    [activeMissions, selectedMissionId],
  );

  const selectedMissionDetail: MissionOverview | null = useMemo(() => {
    void revision;
    if (!selectedMission || bundle instanceof Error) return null;
    if (runtimeTarget === 'server') {
      return serverDetail?.overview?.mission.id === selectedMission.id ? serverDetail.overview : null;
    }
    return bundle.os.missionOverview(selectedMission.id, LOCAL_IDENTITY.tenantId);
  }, [bundle, revision, runtimeTarget, selectedMission, serverDetail]);

  const selectedMissionRuns: readonly MissionRunLink[] = useMemo(() => {
    void revision;
    if (!selectedMission || bundle instanceof Error) return [];
    if (runtimeTarget === 'server') {
      return serverDetail?.overview?.mission.id === selectedMission.id ? serverDetail.runs : [];
    }
    return bundle.os.missions.listRuns(selectedMission.id);
  }, [bundle, revision, runtimeTarget, selectedMission, serverDetail]);

  const selectedMissionEvidence: readonly EvidenceRecord[] = useMemo(() => {
    void revision;
    if (selectedMissionDetail?.evidence) return selectedMissionDetail.evidence;
    if (selectedMission && runtimeTarget === 'local' && !(bundle instanceof Error)) {
      return bundle.os.evidence.forMission(selectedMission.id);
    }
    return [];
  }, [bundle, revision, runtimeTarget, selectedMission, selectedMissionDetail]);

  const attentionQueue: readonly AttentionItem[] = useMemo(() => {
    const items: AttentionItem[] = [];
    for (const mission of activeMissions) {
      if (mission.status === 'requires_reconciliation') {
        items.push({
          id: `recon:${mission.id}`,
          kind: 'reconciliation',
          severity: 'critical',
          title: `${mission.title} has an unconfirmed run`,
          detail: 'A task ended unexpectedly. Confirm what finished before starting new steps.',
          missionId: mission.id,
          targetTab: 'missions',
        });
      }
      if (mission.pendingApprovals.length > 0 || mission.status === 'awaiting_approval') {
        items.push({
          id: `app:${mission.id}`,
          kind: 'approval',
          severity: 'high',
          title: `${mission.title} needs your approval`,
          detail:
            mission.pendingApprovals.join(', ') ||
            'Waiting for your review before work can begin.',
          missionId: mission.id,
          targetTab: 'missions',
          approvalKey: mission.pendingApprovals[0],
        });
      }
      if (mission.status === 'blocked' || mission.status === 'failed') {
        items.push({
          id: `blk:${mission.id}`,
          kind: mission.status === 'failed' ? 'failed' : 'blocked',
          severity: 'high',
          title: `${mission.title} is ${mission.status}`,
          detail: `${mission.objectives.filter((o) => o.state === 'failed' || o.state === 'blocked').length} step(s) paused or failed.`,
          missionId: mission.id,
          targetTab: 'missions',
        });
      }
    }
    for (const finding of activeFindings) {
      if (finding.status === 'open' && (finding.severity === 'critical' || finding.severity === 'high')) {
        items.push({
          id: `fnd:${finding.id}`,
          kind: 'finding',
          severity: finding.severity,
          title: finding.summary,
          detail: finding.detail,
          missionId: finding.missionId ?? undefined,
          targetTab: 'environment',
        });
      }
    }
    for (const exp of activeExperiments) {
      if (exp.state === 'awaiting_approval') {
        items.push({
          id: `exp:${exp.hypothesis.id}`,
          kind: 'experiment',
          severity: 'warning',
          title: `Improvement "${exp.hypothesis.title}" ready to review`,
          detail: 'Passed safety checks and is waiting for your approval to enable.',
          targetTab: 'evolution',
        });
      }
    }
    const rank = { critical: 0, high: 1, warning: 2 } as const;
    return items.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }, [activeExperiments, activeFindings, activeMissions]);

  const tokenUtilization = useMemo(() => {
    void revision;
    let consumed = 0;
    let limit = 0;
    if (runtimeTarget === 'local' && !(bundle instanceof Error)) {
      for (const m of activeMissions) {
        const snap =
          selectedMissionDetail?.mission.id === m.id && selectedMissionDetail.budget
            ? selectedMissionDetail.budget
            : bundle.store.get('allocations', m.id);
        const root = snap?.scopes.find((s) => s.parentId === null);
        if (root) {
          consumed += root.consumed.tokens;
          limit += root.limit.tokens;
        } else {
          limit += m.outcome.limits.tokens;
        }
      }
    } else if (serverDetail?.budget) {
      const root = serverDetail.budget.scopes.find((s) => s.parentId === null);
      if (root) {
        consumed = root.consumed.tokens;
        limit = root.limit.tokens;
      }
    }
    return { consumed, limit };
  }, [activeMissions, bundle, revision, runtimeTarget, selectedMissionDetail, serverDetail]);

  if (bundle instanceof Error) {
    return {
      unavailableError: bundle.message,
      runtimeTarget,
      setRuntimeTarget,
      notice,
      dismissNotice,
    } as const;
  }

  const { os } = bundle;

  const createMission = async (draft: MissionDraft): Promise<Mission | null> => {
    if (runtimeTarget === 'server') {
      setBusy(true);
      try {
        const res = await fetchServerJson<{ mission: Mission }>('/api/intelligence-os/missions', {
          method: 'POST',
          body: JSON.stringify(draft),
        });
        setSelectedMissionId(res.mission.id);
        notify(`Created server mission "${res.mission.title}"`, 'success');
        await refreshServer(res.mission.id);
        return res.mission;
      } catch (caught) {
        notify(
          `Could not create server mission — ${caught instanceof Error ? caught.message : 'unknown error'}`,
          'error',
        );
        return null;
      } finally {
        setBusy(false);
      }
    }
    const result = os.createMission(draft, LOCAL_IDENTITY);
    if (!result.ok) {
      notify(`Could not create mission — ${result.detail}`, 'error');
      return null;
    }
    setSelectedMissionId(result.value.id);
    notify(`Created "${result.value.title}" (${result.value.status.replace(/_/g, ' ')})`, 'success');
    bump();
    return result.value;
  };

  const approveMission = (missionId: string, approvalKey: string): void => {
    if (runtimeTarget === 'server') {
      notify('Mission approval is currently handled in Browser (Local) mode.', 'warning');
      return;
    }
    const res = os.missions.approve(missionId, LOCAL_IDENTITY.tenantId, approvalKey);
    if (!res.ok) {
      notify(`Approval blocked — ${res.detail}`, 'error');
      return;
    }
    notify(`Approved — mission is now ${res.value.status.replace(/_/g, ' ')}`, 'success');
    bump();
  };

  const setMissionStatus = (missionId: string, to: MissionStatus, reason: string): void => {
    if (runtimeTarget === 'server') {
      notify('Pause, resume, and cancel controls run in Browser (Local) mode.', 'warning');
      return;
    }
    const res = os.missions.setStatus(missionId, LOCAL_IDENTITY.tenantId, to, reason);
    if (!res.ok) {
      notify(`Could not update status — ${res.detail}`, 'error');
      return;
    }
    notify(`Mission is now ${res.value.status.replace(/_/g, ' ')}`, 'brand');
    bump();
  };

  const replanMission = (missionId: string, objectives: readonly Objective[], reason: string): boolean => {
    if (runtimeTarget === 'server') {
      notify('Interactive plan editing is available in Browser (Local) mode.', 'warning');
      return false;
    }
    const res = os.missions.replan(missionId, LOCAL_IDENTITY.tenantId, objectives, reason);
    if (!res.ok) {
      notify(`Could not update plan — ${res.detail}`, 'error');
      return false;
    }
    notify(`Updated to Plan v${res.value.planVersion} (${res.value.objectives.length} steps)`, 'success');
    bump();
    return true;
  };

  const compileObjectivePlan = (
    mission: Mission,
    objectiveId: string,
    projectId = activeEnvironments[0]?.projectId ?? 'local-project',
  ): CognitivePlan | null => {
    if (runtimeTarget === 'server') {
      notify('Strategy planning and budget reservations run in Browser (Local) mode.', 'warning');
      return null;
    }
    const env = os.environments.latest(projectId, LOCAL_IDENTITY.tenantId);
    const alloc = os.allocation(mission.id);
    const root = alloc?.scopes.find((s) => s.parentId === null);
    const consumedTokens = root?.consumed.tokens ?? 0;
    const limitTokens = root?.limit.tokens ?? 1;
    const dependencies = mission.objectives.reduce((sum, item) => sum + item.dependsOn.length, 0);
    const features: TaskFeatures = {
      objectiveCount: mission.objectives.length,
      unknownCount: mission.outcome.constraints.length,
      risk: Math.min(1, mission.outcome.risks.length / 4 + (mission.outcome.authorization.maxEffect === 'non_idempotent_write' ? 0.45 : 0.2)),
      reversibility: mission.outcome.authorization.maxEffect === 'read_only' ? 0.95 : 0.5,
      dependencyDensity: mission.objectives.length === 0 ? 0 : dependencies / Math.max(1, mission.objectives.length * 3),
      evidenceCoverage: mission.evidenceIds.length > 0 ? 1 : 0.3,
      capabilityCoverage: hostInventory.tools.length > 0 ? 0.8 : 0.2,
      novelty: mission.planVersion > 1 ? 0.4 : 0.6,
      competingStrategies: 0,
      verificationDemand: mission.outcome.verification.minimumEvidence === 'human' ? 1 : mission.outcome.verification.minimumEvidence === 'independent' ? 0.8 : 0.65,
      budgetPressure: limitTokens <= 0 ? 0 : consumedTokens / limitTokens,
      requiresApproval: mission.pendingApprovals.length > 0,
      isReadOnly: mission.outcome.authorization.maxEffect === 'read_only',
    };
    const result = os.planObjective({
      missionId: mission.id,
      tenantId: LOCAL_IDENTITY.tenantId,
      objectiveId,
      projectId,
      environmentRevision: env?.revision ?? 'unscanned',
      inventory: hostInventory,
      features,
    });
    if (!result.plan) {
      notify(`Could not build plan — ${result.detail}`, 'error');
      return null;
    }
    setCompiledPlans((prev) => ({
      ...prev,
      [objectiveId]: { plan: result.plan!, reservationId: result.reservationId },
    }));
    notify(
      `Picked "${result.plan.topology.replace(/_/g, ' ')}" strategy${result.reservationId ? ' and reserved budget' : ' (no budget reserved)'}`,
      result.reservationId ? 'success' : 'warning',
    );
    bump();
    return result.plan;
  };

  const dispatchServerObjective = async (
    missionId: string,
    objectiveId: string,
    deliverables?: Array<{ path: string; content: string; criterion?: string }>,
  ): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await fetchServerJson<{ mission: Mission; runId: string }>(
        `/api/intelligence-os/missions/${encodeURIComponent(missionId)}/objectives/${encodeURIComponent(objectiveId)}/dispatch`,
        {
          method: 'POST',
          body: JSON.stringify({ deliverables }),
        },
      );
      notify(`Started run ${res.runId}`, 'success');
      await refreshServer(missionId);
      return true;
    } catch (caught) {
      notify(
        `Could not start run — ${caught instanceof Error ? caught.message : 'unknown error'}`,
        'error',
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const reconcileServer = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await fetchServerJson<{ reconciled: Array<{ missionId: string }> }>(
        '/api/intelligence-os/reconcile',
        { method: 'POST', body: '{}' },
      );
      notify(`Checked ${res.reconciled.length} mission run(s)`, 'brand');
      await refreshServer(selectedMissionId);
    } catch (caught) {
      notify(
        `Checkup failed — ${caught instanceof Error ? caught.message : 'unknown error'}`,
        'error',
      );
    } finally {
      setBusy(false);
    }
  };

  const scanEnvironmentFiles = async (projectId: string, fileList: FileList | null): Promise<void> => {
    if (!fileList || fileList.length === 0) {
      notify('Choose at least one file to scan.', 'warning');
      return;
    }
    const files = await Promise.all(
      Array.from(fileList).map(async (file) => ({
        path: file.webkitRelativePath || file.name,
        content: await file.text(),
        mtimeMs: file.lastModified,
      })),
    );
    const cleanProject = projectId.trim() || 'local-project';
    const revisionId = `rev-${Date.now().toString(36)}`;
    const previous = os.environments.latest(cleanProject, LOCAL_IDENTITY.tenantId);
    const graph = os.observeEnvironment(
      scanFiles(cleanProject, LOCAL_IDENTITY.tenantId, revisionId, files, Date.now()),
    );
    const diff = previous ? detectEnvironmentChanges(previous.files, graph.files) : null;
    setLastEnvChanges(diff);
    notify(
      `Scanned ${graph.files.length} file(s), ${graph.nodes.length} items, ${graph.edges.length} connections` +
        (diff && diff.metadataTrap.length > 0 ? ` (${diff.metadataTrap.length} subtle edit caught)` : ''),
      'success',
    );
    bump();
  };

  const createSteward = (projectId: string): void => {
    const clean = projectId.trim() || 'local-project';
    os.stewards.create({
      projectId: clean,
      ownerId: LOCAL_IDENTITY.ownerId,
      tenantId: LOCAL_IDENTITY.tenantId,
      responsibilities: [
        'architecture_health',
        'regression_awareness',
        'dependency_health',
        'project_readiness',
      ],
      triggers: ['repository_change', 'build_result'],
      allowedCapabilities: ['propose_mission'],
      alertPolicy: { minimumSeverity: 'warning', cooldownMs: 3_600_000, maxPerHour: 6 },
    });
    notify(`Created read-only watcher for ${clean}`, 'success');
    bump();
  };

  const runStewardCheck = (config: StewardConfig): void => {
    const graphs = activeEnvironments
      .filter((g) => g.projectId === config.projectId)
      .sort((a, b) => b.createdAt - a.createdAt);
    const graph = graphs[0] ?? null;
    const previous = graphs[1] ?? null;
    const changes = graph && previous ? detectEnvironmentChanges(previous.files, graph.files) : null;
    const at = Date.now();
    const outcome = os.handleStewardEvent(
      config.id,
      {
        id: `evt_${at}`,
        stewardId: config.id,
        type: 'repository_change',
        at,
        revision: graph?.revision ?? null,
        paths: changes?.modified ?? [],
        failures: [],
        dependencyUpdates: [],
      },
      {
        graph,
        previous,
        changedPaths: [...(changes?.modified ?? []), ...(changes?.added ?? [])],
        failures: [],
        dependencyUpdates: [],
        boundaries: [],
        documentationPaths: [],
        readinessChecks: graph
          ? [
              {
                name: 'workspace freshness',
                passed: graph.nodes.every((n) => n.provenance.sourceRevision === graph.revision),
                detail: 'every scanned item matches the latest snapshot',
              },
            ]
          : [{ name: 'workspace snapshot', passed: false, detail: 'no workspace scan recorded yet' }],
        now: at,
      },
    );
    if (outcome.refusal) {
      notify(`Check skipped — ${outcome.refusal}`, 'error');
    } else {
      notify(
        `${outcome.findings.length} issue(s) found, ${outcome.suppressed} duplicate(s) skipped${outcome.mission ? ` · suggested mission "${outcome.mission.title}"` : ''}`,
        outcome.findings.length > 0 ? 'warning' : 'success',
      );
    }
    bump();
  };

  const toggleSteward = (config: StewardConfig): void => {
    os.stewards.setEnabled(config.id, !config.enabled);
    notify(`${config.projectId} watcher ${config.enabled ? 'paused' : 'enabled'}`, 'brand');
    bump();
  };

  const assessGap = (need: CapabilityNeed) => os.assessCapability(need, hostInventory);

  const proposeCapability = (input: {
    readonly name: string;
    readonly purpose: string;
    readonly effect: EffectKind;
    readonly inputs: readonly string[];
    readonly outputs: readonly string[];
    readonly gapReason: string;
  }): CapabilityRecord | null => {
    const id = `cap_${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || Date.now().toString(36)}`;
    const spec = capabilitySpec(
      {
        name: input.name.trim(),
        purpose: input.purpose.trim(),
        inputs: input.inputs,
        outputs: input.outputs,
        allowedResources: ['workspace'],
        permissions: ['read'],
        effect: input.effect,
        dependencies: [],
        timeoutMs: 10_000,
        tests: [
          { name: 'smoke_case', input: { sample: true }, expected: 'succeeds', heldOut: false },
          { name: 'held_out_case', input: { edge: true }, expected: 'succeeds', heldOut: true },
        ],
        discoveredFrom: 'operator_forge',
        gap: input.gapReason,
        origin: 'generated',
        limits: { tokens: 20_000, tool_calls: 10 },
      },
      id,
    );
    const record = os.proposeCapability(spec, selectedMission?.id ?? null, LOCAL_IDENTITY.tenantId);
    notify(`Proposed tool "${record.spec.name}"`, 'success');
    bump();
    return record;
  };

  const transitionCapability = (id: string, to: CapabilityState, detail: string): void => {
    const res = os.capabilities.transition(id, to, detail);
    if (!res.ok) {
      notify(`Step blocked — ${res.detail}`, 'error');
      return;
    }
    notify(`${res.value.spec.name} moved to ${res.value.state.replace(/_/g, ' ')}`, 'brand');
    bump();
  };

  const validateCapabilityLocally = async (record: CapabilityRecord, artifact: CapabilityArtifact): Promise<void> => {
    const res = await os.validateCapability(record.spec.id, artifact, {
      maxEffect: record.spec.effect,
      permissions: record.spec.permissions,
    });
    if (!res.ok) {
      notify(`Safety check blocked — ${res.detail}`, 'warning');
      bump();
      return;
    }
    notify(`${res.value.spec.name} passed safety checks`, 'success');
    bump();
  };

  const validateCapabilityOnServer = async (capabilityId: string, artifact: CapabilityArtifact): Promise<void> => {
    setBusy(true);
    try {
      const res = await fetchServerJson<{ capability: CapabilityRecord }>(
        `/api/intelligence-os/capabilities/${encodeURIComponent(capabilityId)}/validate`,
        { method: 'POST', body: JSON.stringify({ artifact }) },
      );
      notify(`${res.capability.spec.name} passed server checks`, 'success');
      await refreshServer(selectedMissionId);
    } catch (caught) {
      notify(
        `Server safety check blocked — ${caught instanceof Error ? caught.message : 'unknown error'}`,
        'warning',
      );
    } finally {
      setBusy(false);
    }
  };

  const deployExperiment = async (experimentId: string, scope?: string): Promise<void> => {
    if (runtimeTarget !== 'server') {
      notify('Enabling improvements requires Server Runner mode.', 'warning');
      return;
    }
    setBusy(true);
    try {
      await fetchServerJson(`/api/intelligence-os/experiments/${encodeURIComponent(experimentId)}/deploy`, {
        method: 'POST',
        body: JSON.stringify({ scope }),
      });
      notify(`Enabled improvement ${experimentId}`, 'success');
      await refreshServer(selectedMissionId);
    } catch (caught) {
      notify(`Could not enable — ${caught instanceof Error ? caught.message : 'unknown error'}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const rollbackExperiment = async (experimentId: string, reason: string): Promise<void> => {
    if (runtimeTarget !== 'server') {
      notify('Rolling back improvements requires Server Runner mode.', 'warning');
      return;
    }
    setBusy(true);
    try {
      await fetchServerJson(`/api/intelligence-os/experiments/${encodeURIComponent(experimentId)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      notify(`Rolled back improvement ${experimentId}`, 'brand');
      await refreshServer(selectedMissionId);
    } catch (caught) {
      notify(`Rollback failed — ${caught instanceof Error ? caught.message : 'unknown error'}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const autoRollbackExperiment = async (experimentId: string, policy: RollbackPolicy): Promise<void> => {
    if (runtimeTarget !== 'server') {
      notify('Auto-rollback checks require Server Runner mode.', 'warning');
      return;
    }
    setBusy(true);
    try {
      await fetchServerJson(`/api/intelligence-os/experiments/${encodeURIComponent(experimentId)}/auto-rollback`, {
        method: 'POST',
        body: JSON.stringify({ policy }),
      });
      notify(`Checked auto-rollback rules for ${experimentId}`, 'warning');
      await refreshServer(selectedMissionId);
    } catch (caught) {
      notify(`Auto-rollback check failed — ${caught instanceof Error ? caught.message : 'unknown error'}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const budgetAllocationFor = (missionId: string): MissionOverview['budget'] => {
    if (runtimeTarget === 'server') {
      return serverDetail?.overview?.mission.id === missionId ? serverDetail.budget : null;
    }
    return os.allocation(missionId);
  };

  return {
    unavailableError: null,
    os,
    runtimeTarget,
    setRuntimeTarget,
    busy,
    notice,
    notify,
    dismissNotice,
    serverOverview,
    serverMetrics,
    serverError,
    refreshServer,
    hostInventory,
    memoryEnabled,
    missions: activeMissions,
    environments: activeEnvironments,
    stewards: activeStewards,
    findings: activeFindings,
    capabilities: activeCapabilities,
    procedures: activeProcedures,
    experiments: activeExperiments,
    events: activeEvents,
    episodes,
    causalHypotheses,
    selectedMission,
    selectedMissionId: selectedMission?.id ?? null,
    setSelectedMissionId,
    selectedMissionDetail,
    selectedMissionRuns,
    selectedMissionEvidence,
    attentionQueue,
    tokenUtilization,
    budgetAllocationFor,
    lastEnvChanges,
    compiledPlans,
    createMission,
    approveMission,
    setMissionStatus,
    replanMission,
    compileObjectivePlan,
    dispatchServerObjective,
    reconcileServer,
    scanEnvironmentFiles,
    createSteward,
    runStewardCheck,
    toggleSteward,
    assessGap,
    proposeCapability,
    transitionCapability,
    validateCapabilityLocally,
    validateCapabilityOnServer,
    deployExperiment,
    rollbackExperiment,
    autoRollbackExperiment,
    limitsOfFallback: (_m: Mission): BudgetLimits => os.allocation(_m.id)?.scopes[0]?.limit ?? _m.outcome.limits,
  } as const;
}

export type IntelligenceWorkspaceState = Extract<
  ReturnType<typeof useIntelligenceWorkspace>,
  { unavailableError: null }
>;
