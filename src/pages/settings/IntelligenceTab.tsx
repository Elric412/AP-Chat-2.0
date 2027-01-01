import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  GitBranch,
  Layers,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_INTELLIGENCE_SETTINGS,
  getIntelligenceSettings,
  saveIntelligenceSettings,
  type IntelligenceSettings,
} from '../../intelligence/settings';
import { LocalStorageIntelligenceStore } from '../../intelligence/store-browser';
import { RsiEngine } from '../../intelligence/rsi/engine';
import { ContinualHarness } from '../../intelligence/harness/registry';
import type { HarnessEntry } from '../../intelligence/harness/types';
import { KNOB_SPECS } from '../../intelligence/rsi/catalog';
import { splitValidation } from '../../intelligence/rsi/evaluator';
import type {
  HarnessPolicy,
  ImprovementCandidate,
  Lesson,
  Procedure,
  RunExperience,
  SemanticFact,
  Weakness,
} from '../../intelligence/types';
import type { IntelligenceStateSummary } from '../../intelligence/state';
import { AUTONOMY_PERMISSIONS } from '../../intelligence/rsi/triggers';
import type { ImprovementArtifact } from '../../intelligence/rsi/artifacts';
import type { ImprovementEffectRecord } from '../../intelligence/rsi/ledger';
import { apiClient } from '../../lib/api-client';
import { useAppStore } from '../../store';
import { getWorkspaceMotion } from '../../lib/motion';
import { ModelPassportPanel } from '../../components/models/ModelPassportPanel';
import { Toggle, OptionRow, SliderOption } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

const RLM_MODES: Array<{ id: IntelligenceSettings['rlm']; label: string }> = [
  { id: 'auto', label: 'Automatic' },
  { id: 'off', label: 'Off' },
  { id: 'always', label: 'Always' },
];

const RSI_MODES: Array<{ id: IntelligenceSettings['rsiAutonomyMode']; label: string }> = [
  { id: 'observe', label: AUTONOMY_PERMISSIONS.observe.label },
  { id: 'suggest', label: AUTONOMY_PERMISSIONS.suggest.label },
  { id: 'controlled_adaptive', label: AUTONOMY_PERMISSIONS.controlled_adaptive.label },
  { id: 'research', label: AUTONOMY_PERMISSIONS.research.label },
];

type RuntimeTarget = 'server' | 'local';

function fmtDate(at: number): string {
  try {
    return new Date(at).toLocaleDateString();
  } catch {
    return '';
  }
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatAutonomyRollout(
  perms: (typeof AUTONOMY_PERMISSIONS)[IntelligenceSettings['rsiAutonomyMode']],
): string {
  if (perms.canAutoActivateLowRisk) return 'Canary + auto-activate class A';
  if (perms.canStageCanary) return 'Canary staging';
  if (perms.canGenerateReviewPatches) return 'Reviewable patches only';
  return 'Signals & diagnosis only';
}

export function IntelligenceTab() {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();
  const motionPresets = useMemo(
    () => getWorkspaceMotion(reduced ? 'instant' : animSpeed),
    [animSpeed, reduced],
  );
  const store = useMemo(() => new LocalStorageIntelligenceStore(), []);
  const rsi = useMemo(() => new RsiEngine(store, 'local', {}), [store]);
  const harness = useMemo(() => new ContinualHarness(store, 'local'), [store]);
  const [settings, setSettings] = useState<IntelligenceSettings>(() => getIntelligenceSettings());
  const [target, setTarget] = useState<RuntimeTarget>('local');
  const [targetSelectedManually, setTargetSelectedManually] = useState(false);

  const [experiences, setExperiences] = useState<RunExperience[]>([]);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [procedures, setProcedures] = useState<Procedure[]>([]);
  const [facts, setFacts] = useState<SemanticFact[]>([]);
  const [candidates, setCandidates] = useState<ImprovementCandidate[]>([]);
  const [weaknesses, setWeaknesses] = useState<Weakness[]>([]);
  const [harnessEntries, setHarnessEntries] = useState<HarnessEntry[]>([]);
  const [artifacts, setArtifacts] = useState<ImprovementArtifact[]>([]);
  const [ledgerSummary, setLedgerSummary] = useState<{
    total: number;
    activatedNotProven: number;
    proven: number;
    regressed: number;
    rolledBack: number;
  } | null>(null);
  const [effectivePolicy, setEffectivePolicy] = useState<HarnessPolicy>({
    version: 'baseline',
    patches: [],
    updatedAt: 0,
    canary: null,
  });

  const [serverState, setServerState] = useState<{
    available: boolean;
    reason?: string;
    state?: IntelligenceStateSummary;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const notify = (title: string, type: 'success' | 'info' | 'error' = 'success') => {
    useAppStore.getState().addToast({ type, title, duration: 2400, dismissible: true });
  };

  const loadLocal = useCallback(async () => {
    const [experienceRows, lessonRows, procedureRows, factRows, candidateRows, harnessRows, policy, artifactRows, ledgerRows] = await Promise.all([
      store.list<RunExperience>('experiences'),
      store.list<Lesson>('lessons'),
      store.list<Procedure>('procedures'),
      store.list<SemanticFact>('facts'),
      store.list<ImprovementCandidate>('candidates'),
      harness.list(),
      rsi.effectivePolicy(),
      store.list<ImprovementArtifact>('artifacts'),
      store.list<ImprovementEffectRecord>('improvements'),
    ]);
    const scopedArtifacts = artifactRows.filter((row) => row.scope === 'local');
    const scopedLedger = ledgerRows.filter((row) => row.scope === 'local');
    setExperiences(experienceRows.filter((row) => row.scope === 'local'));
    setLessons(lessonRows.filter((row) => row.scope === 'local'));
    setProcedures(procedureRows.filter((row) => row.scope === 'local'));
    setFacts(factRows.filter((row) => row.scope === 'local'));
    setCandidates(candidateRows.filter((row) => row.scope === 'local'));
    setHarnessEntries(harnessRows);
    setEffectivePolicy(policy);
    setArtifacts(scopedArtifacts);
    setLedgerSummary({
      total: scopedLedger.length,
      activatedNotProven: scopedLedger.filter((row) =>
        row.activationTimestamp !== null && row.effectState !== 'proven' && row.effectState !== 'rolled_back' && row.effectState !== 'rejected',
      ).length,
      proven: scopedLedger.filter((row) => row.effectState === 'proven').length,
      regressed: scopedLedger.filter((row) => row.proofStatus === 'regressed').length,
      rolledBack: scopedLedger.filter((row) => row.effectState === 'rolled_back').length,
    });
  }, [store, harness, rsi]);

  const load = useCallback(async (preferredTarget?: RuntimeTarget) => {
    setLoading(true);
    try {
      const server = await apiClient.getIntelligenceState();
      setServerState(server);

      const resolvedTarget: RuntimeTarget = preferredTarget
        ?? (targetSelectedManually
          ? (server.available ? target : 'local')
          : (server.available ? 'server' : 'local'));

      if (!targetSelectedManually && server.available && target !== 'server') {
        setTarget('server');
      }

      if (resolvedTarget === 'server' && server.available) {
        const details = await apiClient.getServerIntelligenceDetails();
        setExperiences(details.experiences);
        setLessons(details.lessons);
        setProcedures(details.procedures);
        setFacts(details.facts);
        setCandidates(details.candidates);
        setHarnessEntries(details.harnessEntries);
        setWeaknesses(details.weaknesses);
        setEffectivePolicy(details.effectivePolicy);
        setArtifacts(details.artifacts ?? []);
        setLedgerSummary(details.ledgerSummary ?? null);
      } else {
        await loadLocal();
      }
    } catch (error) {
      await loadLocal().catch(() => {});
      notify(error instanceof Error ? error.message : 'Could not load intelligence state', 'error');
    } finally {
      setLoading(false);
    }
  }, [loadLocal, target, targetSelectedManually]);

  useEffect(() => {
    void load();
  }, [load]);

  const switchTarget = (next: RuntimeTarget) => {
    setTargetSelectedManually(true);
    setTarget(next);
    void load(next);
  };

  const update = (patch: Partial<IntelligenceSettings>) => {
    setSettings(saveIntelligenceSettings(patch));
  };

  const runAction = async (key: string, action: () => Promise<unknown>, message: string) => {
    setBusy(key);
    try {
      await action();
      await load(target);
      notify(message);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Action failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const restoreHarness = async (entry: HarnessEntry) => {
    if (target === 'server' && serverState?.available) {
      await apiClient.actOnServerHarness(entry.id, 'rollback');
      return;
    }
    const history = await harness.history(entry.id);
    const previous = history
      .toReversed()
      .find((record) => record.version < entry.version && record.after);
    if (!previous) throw new Error('This entry has no earlier version to restore');
    await harness.rollback(entry.id, previous.version);
  };

  const adoptedLessons = lessons.filter((lesson) => lesson.status === 'adopted');
  const adoptedProcedures = procedures.filter((procedure) => procedure.status === 'adopted');
  const openCandidates = candidates.filter((candidate) =>
    ['proposed', 'testing', 'passed', 'approved', 'canary', 'inconclusive', 'promoted'].includes(candidate.status));
  const cleanCount = experiences.filter((experience) => experience.outcome !== 'failed' && experience.failures === 0).length;
  const cleanRate = experiences.length > 0 ? cleanCount / experiences.length : 0;
  const rlmRuns = experiences.filter((experience) => experience.rlm.used);
  const activeHarnessCount = harnessEntries.filter((entry) => entry.status === 'active').length;
  const activeFactsCount = facts.filter((fact) => fact.status === 'active').length;
  const liveCanaryCandidate = effectivePolicy.canary
    ? candidates.find((c) => c.id === effectivePolicy.canary?.candidateId) ?? null
    : null;

  const diagnoseNow = async () => {
    setBusy('diagnose');
    try {
      const found = target === 'server' && serverState?.available
        ? (await apiClient.diagnoseServerRsi()).weaknesses
        : await rsi.diagnose(experiences);
      setWeaknesses(found);
      if (found.length === 0) notify('No recurring weakness found in the recorded runs', 'info');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Diagnosis failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const improveNow = async () => {
    setBusy('improve');
    try {
      const report = target === 'server' && serverState?.available
        ? (await apiClient.runServerRsiCycle()).report
        : await rsi.run(experiences);
      setWeaknesses(report.weaknesses);
      await load(target);
      notify(
        report.promoted.length > 0
          ? `Promoted ${report.promoted.length} verified improvement${report.promoted.length === 1 ? '' : 's'}`
          : report.canariesStarted.length > 0
            ? `Started canary experiment for ${report.canariesStarted.length} proposal${report.canariesStarted.length === 1 ? '' : 's'}`
            : report.awaitingApproval.length > 0
              ? `${report.awaitingApproval.length} change(s) await your approval`
              : 'Improvement cycle updated',
        report.promoted.length > 0 || report.canariesStarted.length > 0 ? 'success' : 'info',
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Improvement cycle failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const runFullCycleNow = async () => {
    setBusy('full-cycle');
    try {
      const authority = settings.rsiAutonomyMode;
      const report = target === 'server' && serverState?.available
        ? (await apiClient.runServerRsiFullCycle(authority)).report
        : await new RsiEngine(store, 'local', {
          autonomyMode: authority,
          autoPromoteLowRisk: settings.rsiAutoPromoteLowRisk,
          autoPromoteMediumRisk: settings.rsiAutoPromoteMediumRisk,
        }).runFullCycle(experiences);
      setWeaknesses(report.weaknesses);
      await load(target);
      const activated = report.artifactsActivated?.length ?? 0;
      const staged = report.artifactsStaged?.length ?? 0;
      notify(
        activated > 0
          ? `Activated ${activated} validated artifact${activated === 1 ? '' : 's'}; effect measurement is pending`
          : staged > 0
            ? `Staged ${staged} validated artifact${staged === 1 ? '' : 's'} for review`
            : `RSI-X cycle completed in ${AUTONOMY_PERMISSIONS[authority].label} mode`,
        activated > 0 || staged > 0 ? 'success' : 'info',
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : 'RSI-X cycle failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  const evaluateCandidateAction = async (candidate: ImprovementCandidate) => {
    await runAction(
      `evaluate:${candidate.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerCandidate(candidate.id, 'evaluate');
          return;
        }
        if (candidate.status === 'canary') {
          await rsi.evaluateCanaries(experiences);
          return;
        }
        const { validation } = splitValidation(experiences);
        await rsi.evaluate(candidate.id, validation);
      },
      candidate.status === 'canary' ? 'Canary arms re-evaluated' : 'Candidate evaluated on held-out runs',
    );
  };

  const approveAndCanary = async (candidate: ImprovementCandidate) => {
    await runAction(
      `approve:${candidate.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerCandidate(candidate.id, 'approve');
          return;
        }
        await rsi.approve(candidate.id, 'settings');
        await rsi.startCanary(candidate.id);
      },
      'Approved and started bounded canary experiment',
    );
  };

  const promoteCandidateAction = async (candidate: ImprovementCandidate) => {
    await runAction(
      `promote:${candidate.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerCandidate(candidate.id, 'promote');
          return;
        }
        await rsi.promote(candidate.id, 'settings');
      },
      'Promoted; policy version updated',
    );
  };

  const rejectCandidateAction = async (candidate: ImprovementCandidate) => {
    await runAction(
      `reject:${candidate.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerCandidate(candidate.id, 'reject');
          return;
        }
        await rsi.reject(candidate.id);
      },
      'Candidate rejected',
    );
  };

  const rollbackCandidateAction = async (candidate: ImprovementCandidate) => {
    await runAction(
      `rollback:${candidate.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerCandidate(candidate.id, 'rollback');
          return;
        }
        await rsi.rollback(candidate.id, 'Rolled back from Settings');
      },
      'Change rolled back',
    );
  };

  const activateHarnessEntry = async (entry: HarnessEntry) => {
    await runAction(
      `harness-activate:${entry.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerHarness(entry.id, 'activate');
          return;
        }
        await harness.update(entry.id, { status: 'active' }, [], 'Activated in Settings');
      },
      'Harness entry activated',
    );
  };

  const retireHarnessEntry = async (entry: HarnessEntry) => {
    await runAction(
      `harness-retire:${entry.id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.actOnServerHarness(entry.id, 'retire');
          return;
        }
        await harness.retire(entry.id, 'Retired in Settings');
      },
      'Harness entry retired',
    );
  };

  const removeItem = async (collection: 'lessons' | 'procedures' | 'facts', id: string, message: string) => {
    await runAction(
      `${collection}:${id}`,
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.removeServerIntelligenceItem(collection, id);
          return;
        }
        await store.remove(collection, id);
      },
      message,
    );
  };

  const clearExperiences = async () => {
    await runAction(
      'clear-experiences',
      async () => {
        if (target === 'server' && serverState?.available) {
          await apiClient.clearServerExperiences();
          return;
        }
        await store.clear('experiences');
      },
      'Experience history cleared',
    );
  };

  const activeAutonomy =
    AUTONOMY_PERMISSIONS[settings.rsiAutonomyMode] ?? AUTONOMY_PERMISSIONS.observe;

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Server runtime</span>
        {serverState === null ? (
          <p className={cc.mutedText}>Checking the server runtime…</p>
        ) : !serverState.available || !serverState.state ? (
          <p className={cc.mutedText}>
            {serverState.reason ?? 'No server runtime reported its intelligence state.'} Everything shown below is this browser&apos;s own record.
          </p>
        ) : (
          <div className={cc.panel}>
            <div className={cc.pipelineRow}>
              <div className={cc.pipelineStage} data-enabled={serverState.state.learning.experiences > 0}>
                <span className={cc.pipelineStepLabel}>Learned</span>
                <span className={cc.pipelineValue}>{serverState.state.learning.experiences}</span>
                <span className={cc.pipelineCaption}>
                  {pct(serverState.state.learning.cleanRate)} clean · {serverState.state.learning.adoptedLessons} lessons ·{' '}
                  {serverState.state.learning.activeFacts} facts
                </span>
              </div>
              <div className={cc.pipelineStage} data-enabled={serverState.state.rsi.open > 0}>
                <span className={cc.pipelineStepLabel}>RSI</span>
                <span className={cc.pipelineValue}>{serverState.state.rsi.open}</span>
                <span className={cc.pipelineCaption}>
                  {serverState.state.rsi.promoted} promoted ·{' '}
                  {serverState.state.rsi.latestVersion
                    ? `${serverState.state.rsi.latestVersion.version} (${serverState.state.rsi.latestVersion.action})`
                    : 'baseline'}
                </span>
              </div>
              <div className={cc.pipelineStage} data-enabled={serverState.state.harness.active.length > 0}>
                <span className={cc.pipelineStepLabel}>Harness</span>
                <span className={cc.pipelineValue}>{serverState.state.harness.active.length}</span>
                <span className={cc.pipelineCaption}>
                  {serverState.state.harness.entries} entries · {serverState.state.learning.adoptedProcedures} procedures
                </span>
              </div>
              <div className={cc.pipelineStage} data-enabled={serverState.state.recovery.open === 0}>
                <span className={cc.pipelineStepLabel}>Recovery</span>
                <span className={cc.pipelineValue}>{serverState.state.recovery.open}</span>
                <span className={cc.pipelineCaption}>
                  {serverState.state.recovery.incidents.length} recent · {serverState.state.recovery.errors} at error level
                </span>
              </div>
            </div>

            {serverState.state.learning.topLessons.length > 0 && (
              <div>
                <div className={cc.sectionHeadingRow}>
                  <span className={cc.panelSub}>Lessons the server applies</span>
                </div>
                {serverState.state.learning.topLessons.map((lesson) => (
                  <div key={lesson.rule} className={cc.sectionHeadingRow}>
                    <span className={cc.mutedText}>{lesson.rule}</span>
                    <span className={cc.monoMetric}>×{lesson.occurrences}</span>
                  </div>
                ))}
              </div>
            )}

            {serverState.state.recovery.incidents.length > 0 && (
              <div>
                <div className={cc.sectionHeadingRow}>
                  <span className={cc.panelSub}>Recent incidents on the server</span>
                </div>
                {serverState.state.recovery.incidents.map((incident) => (
                  <div key={incident.fingerprint} className={cc.sectionHeadingRow}>
                    <span className={cc.mutedText}>{incident.title}</span>
                    <span className={cc.monoMetric}>×{incident.occurrenceCount} · {fmtDate(incident.lastSeenAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={styles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={styles.sectionLabel}>Self-improvement pipeline</span>
          {serverState?.available && (
            <div className={styles.pillGroup} role="group" aria-label="Inspection scope">
              <button
                type="button"
                className={styles.pill}
                data-active={target === 'server'}
                aria-pressed={target === 'server'}
                onClick={() => switchTarget('server')}
              >
                Server
              </button>
              <button
                type="button"
                className={styles.pill}
                data-active={target === 'local'}
                aria-pressed={target === 'local'}
                onClick={() => switchTarget('local')}
              >
                Browser
              </button>
            </div>
          )}
        </div>
        <div className={cc.panel}>
          <div className={cc.pipelineRow}>
            <div className={cc.pipelineStage} data-enabled={settings.learning}>
              <span className={cc.pipelineStepLabel}>1 · Experiences</span>
              <span className={cc.pipelineValue}>{experiences.length}</span>
              <span className={cc.pipelineCaption}>
                {experiences.length > 0 ? `${pct(cleanRate)} clean runs` : 'No recorded runs'}
              </span>
            </div>
            <div className={cc.pipelineStage} data-enabled={settings.rlm !== 'off'}>
              <span className={cc.pipelineStepLabel}>2 · Exploration</span>
              <span className={cc.pipelineValue}>{rlmRuns.length}</span>
              <span className={cc.pipelineCaption}>
                RLM {settings.rlm} · depth {settings.rlmMaxDepth}
              </span>
            </div>
            <div className={cc.pipelineStage} data-enabled={settings.rsi}>
              <span className={cc.pipelineStepLabel}>3 · RSI tuning</span>
              <span className={cc.pipelineValue}>{openCandidates.length}</span>
              <span className={cc.pipelineCaption}>
                {weaknesses.length} diagnosed · {effectivePolicy.version}
              </span>
            </div>
            <div className={cc.pipelineStage} data-enabled={settings.continual}>
              <span className={cc.pipelineStepLabel}>4 · Harness</span>
              <span className={cc.pipelineValue}>{activeHarnessCount}</span>
              <span className={cc.pipelineCaption}>
                {adoptedLessons.length} lessons · {adoptedProcedures.length} procs · {activeFactsCount} facts
              </span>
            </div>
          </div>

          <div className={cc.intelDetailBox}>
            <div className={cc.sectionHeadingRow}>
              <span className={cc.panelSub}>Active harness policy ({effectivePolicy.version})</span>
              <span className={cc.monoMetric}>{effectivePolicy.patches.length} promoted patch{effectivePolicy.patches.length === 1 ? '' : 'es'}</span>
            </div>
            {effectivePolicy.patches.length === 0 ? (
              <div className={cc.mutedText}>Baseline behavior; no promoted policy overrides yet.</div>
            ) : (
              effectivePolicy.patches.map((patch, index) => (
                <div key={`${patch.knob}-${index}`} className={cc.mutedText}>
                  <code>{patch.knob}</code> = <code>{JSON.stringify(patch.value)}</code>
                  {patch.categories?.length ? ` (${patch.categories.join(', ')})` : ''}
                </div>
              ))
            )}
            {effectivePolicy.canary && (
              <div className={cc.warningText}>
                Live canary ({Math.round(effectivePolicy.canary.share * 100)}%): <code>{effectivePolicy.canary.patch.knob}</code>
                {effectivePolicy.canary.categories?.length ? ` [${effectivePolicy.canary.categories.join(', ')}]` : ''}
                {liveCanaryCandidate?.result?.arms
                  ? ` · ${liveCanaryCandidate.result.arms.treated} treated vs ${liveCanaryCandidate.result.arms.control} control`
                  : ''}
              </div>
            )}
          </div>

          {experiences.length > 0 && (
            <div>
              <div className={cc.sectionHeadingRow}>
                <span className={cc.panelSub}>Run clean completion ratio</span>
                <span className={cc.monoMetric}>{cleanCount}/{experiences.length} ({pct(cleanRate)})</span>
              </div>
              <div className={cc.stackTrack}>
                <div className={cc.stackSegment} data-tone="success" style={{ width: `${Math.round(cleanRate * 100)}%` }} />
                <div className={cc.stackSegment} data-tone="warning" style={{ width: `${100 - Math.round(cleanRate * 100)}%` }} />
              </div>
            </div>
          )}

          <div className={cc.intelActionBar}>
            <button
              type="button"
              className={cc.btnInline}
              onClick={() => void diagnoseNow()}
              disabled={busy !== null || experiences.length === 0}
            >
              <FlaskConical size={12} aria-hidden="true" /> Diagnose weaknesses
            </button>
            <button
              type="button"
              className={cc.btnInline}
              onClick={() => void improveNow()}
              disabled={busy !== null || experiences.length < 4}
            >
              <RefreshCw size={12} aria-hidden="true" /> Run improvement cycle
            </button>
            <button
              type="button"
              className={`${cc.btnInline} ${cc.btnInlinePrimary}`}
              onClick={() => void runFullCycleNow()}
              disabled={busy !== null || experiences.length < 4}
            >
              <Sparkles size={12} aria-hidden="true" /> Run RSI-X cycle
            </button>
          </div>
          {experiences.length < 4 && (
            <p className={cc.mutedText}>
              An improvement cycle needs at least 4 recorded runs to diagnose recurring patterns and start a bounded canary.
            </p>
          )}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Adaptive intelligence</span>
        <OptionRow
          icon={Layers}
          label="Continual learning"
          badge="On device"
          description="Record outcome structure from each run, extract lessons and procedures, and recall only what is relevant. Raw conversations are not used as learning input."
        >
          <Toggle on={settings.learning} onToggle={() => update({ learning: !settings.learning })} />
        </OptionRow>
        <OptionRow
          icon={BrainCircuit}
          label="Recursive context exploration"
          description="For material larger than the window, inspect and delegate over it instead of truncating. Simple requests never activate it."
        >
          <div className={styles.pillGroup} role="group" aria-label="Recursive exploration mode">
            {RLM_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                className={styles.pill}
                data-active={settings.rlm === mode.id}
                aria-pressed={settings.rlm === mode.id}
                onClick={() => update({ rlm: mode.id })}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </OptionRow>
        <OptionRow
          icon={ShieldCheck}
          label="Self-improvement (RSI)"
          description="Diagnose recurring weaknesses, generate harness changes, test them on newer runs, and promote only verified improvements. Every change is versioned and reversible."
        >
          <Toggle on={settings.rsi} onToggle={() => update({ rsi: !settings.rsi })} />
        </OptionRow>
        <OptionRow
          icon={Sparkles}
          label="Continual harness"
          description="Persist learned prompt notes, memories, procedures and delegation roles across conversations. Entries are only injected after repeated evidence, and every change is versioned and reversible."
        >
          <Toggle on={settings.continual} onToggle={() => update({ continual: !settings.continual })} />
        </OptionRow>
        <OptionRow
          icon={GitBranch}
          label="Programmatic tool calling"
          description="Let the model write one sandboxed program that calls the tools of the run, so bulk results are filtered in code instead of filling the context."
        >
          <Toggle on={settings.ptc} onToggle={() => update({ ptc: !settings.ptc })} />
        </OptionRow>
        <OptionRow
          icon={Layers}
          label="Agent communication"
          description="Expose the agent roster and direct messaging to a run's parent, siblings and children. Reach is limited to that family."
        >
          <Toggle on={settings.orchestration} onToggle={() => update({ orchestration: !settings.orchestration })} />
        </OptionRow>
        <OptionRow
          icon={BrainCircuit}
          label="Long-running tasks"
          description="Persist a thread goal, surface self-scheduled heartbeat checks and report context pressure, so work can continue across turns instead of restarting."
        >
          <Toggle on={settings.longRun} onToggle={() => update({ longRun: !settings.longRun })} />
        </OptionRow>
        <OptionRow
          icon={Sparkles}
          label="Auto-promote low-risk guidance"
          description="Prompt-level operating guidance promotes itself after passing the held-out check. Threshold changes still need your approval."
          disabled={!settings.rsi}
        >
          <Toggle
            on={settings.rsiAutoPromoteLowRisk}
            onToggle={() => update({ rsiAutoPromoteLowRisk: !settings.rsiAutoPromoteLowRisk })}
            disabled={!settings.rsi}
          />
        </OptionRow>
        <OptionRow
          icon={ShieldCheck}
          label="RSI autonomy mode"
          description={activeAutonomy.description}
          stacked
          disabled={!settings.rsi}
          footer={
            !settings.rsi ? (
              <span>Turn on Self-improvement (RSI) above to choose an autonomy mode.</span>
            ) : (
              <>
                <span>
                  {activeAutonomy.maxConcurrentExperiments === 0
                    ? 'No background experiments'
                    : `Up to ${activeAutonomy.maxConcurrentExperiments} concurrent · ${activeAutonomy.maxEvaluationsPerCycle} evals/cycle`}
                </span>
                <span>{formatAutonomyRollout(activeAutonomy)}</span>
              </>
            )
          }
        >
          <div className={styles.pillGroup} data-layout="grid" role="group" aria-label="RSI autonomy mode">
            {RSI_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                className={styles.pill}
                data-active={settings.rsiAutonomyMode === mode.id}
                aria-pressed={settings.rsiAutonomyMode === mode.id}
                onClick={() => update({ rsiAutonomyMode: mode.id })}
                disabled={!settings.rsi}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </OptionRow>
        <SliderOption
          icon={GitBranch}
          label="Recursive model calls per run"
          description="Total extra model calls a single run may spend on recursive analysis."
          value={settings.rlmMaxModelCalls}
          displayValue={String(settings.rlmMaxModelCalls)}
          min={1}
          max={12}
          step={1}
          onChange={(value) => update({ rlmMaxModelCalls: value })}
          disabled={settings.rlm === 'off'}
        />
        <SliderOption
          icon={GitBranch}
          label="Recursion depth"
          description="How many levels of delegation are allowed."
          value={settings.rlmMaxDepth}
          displayValue={String(settings.rlmMaxDepth)}
          min={1}
          max={3}
          step={1}
          onChange={(value) => update({ rlmMaxDepth: value })}
          disabled={settings.rlm === 'off'}
        />
      </div>

      {weaknesses.length > 0 && (
        <div className={styles.sectionBlock}>
          <span className={styles.sectionLabel}>Diagnosis</span>
          <div className={cc.panel}>
            {weaknesses.map((weakness) => (
              <div key={weakness.id} className={cc.intelRow}>
                <div className={cc.sectionHeadingRow}>
                  <strong>{weakness.kind.replace(/_/g, ' ')} · {weakness.severity}</strong>
                  <span className={cc.monoMetric}>
                    {weakness.occurrences}/{weakness.opportunities} ({pct(weakness.rate)})
                  </span>
                </div>
                <div className={cc.meterTrack}>
                  <div className={cc.meterFill} data-tone="warning" style={{ width: `${Math.round(weakness.rate * 100)}%` }} />
                </div>
                <div className={cc.mutedText}>{weakness.description}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {(artifacts.length > 0 || ledgerSummary) && (
        <div className={styles.sectionBlock}>
          <span className={styles.sectionLabel}>Improvement artifacts &amp; effect ledger</span>
          <div className={cc.panel}>
            {ledgerSummary && (
              <div className={cc.mutedText}>
                {ledgerSummary.total} tracked improvement(s) · {ledgerSummary.activatedNotProven} activated but not yet proven · {ledgerSummary.proven} proven · {ledgerSummary.regressed} regressed · {ledgerSummary.rolledBack} rolled back
              </div>
            )}
            {artifacts.length === 0 && <p className={cc.mutedText}>No improvement artifact has been staged yet.</p>}
            {artifacts.toReversed().map((artifact) => (
              <div key={artifact.id} className={cc.intelRow}>
                <div className={cc.sectionHeadingRow}>
                  <strong>{artifact.targetId} · v{artifact.version}</strong>
                  <span className={cc.monoMetric}>
                    class {artifact.riskClass} · {artifact.status.replace(/_/g, ' ')}
                  </span>
                </div>
                <div className={cc.mutedText}>
                  {artifact.type.replace(/_/g, ' ')} · checksum {artifact.checksum}
                  {artifact.validation ? ` · ${artifact.validation.passed ? 'validated' : 'validation failed'}` : ' · not validated'}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Improvements ({openCandidates.length})</span>
        <div className={cc.panel}>
          {candidates.length === 0 && <p className={cc.mutedText}>No candidate has been generated yet.</p>}
          {candidates.toReversed().map((candidate) => {
            const isOpen = expanded === candidate.id;
            const targetCats = candidate.categories ?? candidate.patch.categories;
            const canCanary =
              candidate.status === 'proposed'
              || candidate.status === 'inconclusive'
              || (candidate.status === 'approved' && !candidate.result?.passed);
            const canPromote = Boolean(candidate.result?.passed) && candidate.status !== 'promoted';
            return (
              <div key={candidate.id} className={cc.intelRow}>
                <button
                  type="button"
                  className={cc.intelExpandBtn}
                  onClick={() => setExpanded(isOpen ? null : candidate.id)}
                  aria-expanded={isOpen}
                >
                  {isOpen ? <ChevronDown size={12} className="inline mr-1" /> : <ChevronRight size={12} className="inline mr-1" />}
                  <strong>{KNOB_SPECS[candidate.knob]?.label ?? candidate.knob}</strong>
                  {' · '}{candidate.risk} risk · {candidate.status.replace(/_/g, ' ')}
                  {candidate.origin && ` · ${candidate.origin}`}
                  {targetCats?.length ? ` · ${targetCats.join(', ')}` : ''}
                  {candidate.result && (
                    <span className={cc.monoMetric}>
                      {' · '}{pct(candidate.result.baseline)} → {pct(candidate.result.candidate)}
                      {' '}({candidate.result.lift >= 0 ? '+' : ''}{(candidate.result.lift * 100).toFixed(1)} pts, n={candidate.result.samples})
                    </span>
                  )}
                </button>
                <AnimatePresence initial={false}>
                  {isOpen && (
                    <motion.div
                      key="candidate-detail"
                      className={cc.intelDetailBox}
                      style={{ overflow: 'hidden' }}
                      initial={motionPresets.disclosure.initial}
                      animate={motionPresets.disclosure.animate}
                      exit={motionPresets.disclosure.exit}
                    >
                    <div><span className={cc.mutedText}>Problem:</span> {candidate.problem}</div>
                    <div><span className={cc.mutedText}>Hypothesis:</span> {candidate.hypothesis}</div>
                    <div><span className={cc.mutedText}>Patch:</span> <code>{candidate.knob} = {JSON.stringify(candidate.patch.value)}</code></div>
                    <div><span className={cc.mutedText}>Rollback:</span> {candidate.rollback ? JSON.stringify(candidate.rollback) : 'remove patch'}</div>
                    {candidate.result && (
                      <>
                        <div className={cc.liftCompare}>
                          <span>Baseline</span>
                          <div className={cc.meterTrack}>
                            <div className={cc.meterFill} style={{ width: `${Math.round(candidate.result.baseline * 100)}%` }} />
                          </div>
                          <span>{pct(candidate.result.baseline)}</span>
                        </div>
                        <div className={cc.liftCompare}>
                          <span>Candidate</span>
                          <div className={cc.meterTrack}>
                            <div
                              className={cc.meterFill}
                              data-tone={candidate.result.lift >= 0 ? 'success' : 'error'}
                              style={{ width: `${Math.round(candidate.result.candidate * 100)}%` }}
                            />
                          </div>
                          <span>{pct(candidate.result.candidate)}</span>
                        </div>
                        {candidate.result.arms && (
                          <div className={cc.mutedText}>
                            Arms: {candidate.result.arms.treated} treated vs {candidate.result.arms.control} control
                            {candidate.result.interval
                              ? ` · 95% CI ${(candidate.result.interval[0] * 100).toFixed(1)} to ${(candidate.result.interval[1] * 100).toFixed(1)} pts`
                              : ''}
                            {typeof candidate.result.tokenRatio === 'number'
                              ? ` · token ratio ${candidate.result.tokenRatio.toFixed(2)}×`
                              : ''}
                          </div>
                        )}
                        <div className={cc.mutedText}>
                          {candidate.result.metric} — {candidate.result.detail}
                        </div>
                      </>
                    )}
                    {candidate.risks.length > 0 && (
                      <div className={cc.warningText}>Risks: {candidate.risks.join('; ')}</div>
                    )}
                    <div className={cc.filterRow}>
                      <button
                        type="button"
                        className={cc.btnInline}
                        disabled={busy !== null}
                        onClick={() => void evaluateCandidateAction(candidate)}
                      >
                        <FlaskConical size={11} /> Evaluate
                      </button>
                      {canCanary && (
                        <button
                          type="button"
                          className={cc.btnInline}
                          disabled={busy !== null}
                          onClick={() => void approveAndCanary(candidate)}
                        >
                          <Play size={11} /> {candidate.risk === 'low' ? 'Start canary' : 'Approve & start canary'}
                        </button>
                      )}
                      {canPromote && (
                        <button
                          type="button"
                          className={cc.btnInline}
                          disabled={busy !== null}
                          onClick={() => void promoteCandidateAction(candidate)}
                        >
                          <Check size={11} /> {candidate.risk === 'low' ? 'Promote' : 'Approve & promote'}
                        </button>
                      )}
                      {candidate.status !== 'promoted' && candidate.status !== 'rolled_back' && candidate.status !== 'rejected' && (
                        <button
                          type="button"
                          className={cc.btnInline}
                          disabled={busy !== null}
                          onClick={() => void rejectCandidateAction(candidate)}
                        >
                          <X size={11} /> Reject
                        </button>
                      )}
                      {(candidate.status === 'promoted' || candidate.status === 'canary') && (
                        <button
                          type="button"
                          className={cc.btnInline}
                          disabled={busy !== null}
                          onClick={() => void rollbackCandidateAction(candidate)}
                        >
                          <RefreshCw size={11} /> Roll back
                        </button>
                      )}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
              </div>
            );
          })}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Continual harness ({harnessEntries.length})</span>
        <div className={cc.panel}>
          {harnessEntries.length === 0 && (
            <p className={cc.mutedText}>
              Nothing learned yet. After repeated failures, corrections or verified tool sequences, entries appear
              here as candidates and are only injected once two runs support them.
            </p>
          )}
          {harnessEntries.toReversed().slice(0, 12).map((entry) => (
            <div key={entry.id} className={cc.intelRow}>
              <div className={cc.sectionHeadingRow}>
                <span><strong>{entry.kind}</strong> · {entry.name} · {entry.status}</span>
                <span className={cc.monoMetric}>
                  {pct(entry.confidence)} · {entry.evidence.length} ev
                  {entry.successCount + entry.failureCount > 0 && ` · +${entry.successCount}/-${entry.failureCount}`}
                </span>
              </div>
              <div className={cc.mutedText}>{entry.body}</div>
              <div className={cc.filterRow}>
                {entry.status === 'candidate' && (
                  <button
                    type="button"
                    className={cc.btnInline}
                    disabled={busy !== null}
                    onClick={() => void activateHarnessEntry(entry)}
                  >
                    <Check size={11} /> Activate
                  </button>
                )}
                {entry.status === 'active' && (
                  <button
                    type="button"
                    className={cc.btnInline}
                    disabled={busy !== null}
                    onClick={() => void retireHarnessEntry(entry)}
                  >
                    <X size={11} /> Retire
                  </button>
                )}
                {entry.version > 1 && (
                  <button
                    type="button"
                    className={cc.btnInline}
                    disabled={busy !== null}
                    onClick={() => void runAction(
                      `harness-restore:${entry.id}`,
                      () => restoreHarness(entry),
                      'Previous harness version restored',
                    )}
                  >
                    <RefreshCw size={11} /> Restore previous
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Lessons ({lessons.length})</span>
        <div className={cc.panel}>
          {lessons.length === 0 && <p className={cc.mutedText}>No lesson has been extracted yet.</p>}
          {lessons.toReversed().slice(0, 12).map((lesson) => (
            <div key={lesson.id} className={cc.intelRow}>
              <div className={cc.sectionHeadingRow}>
                <span>
                  <strong>{lesson.status}</strong> · {lesson.mechanism.replace(/_/g, ' ')} · seen {lesson.occurrences}×
                  {lesson.appliedCount > 0 && ` · applied ${lesson.appliedCount}× (helped ${lesson.helpedCount}, hurt ${lesson.hurtCount})`}
                </span>
                <button
                  type="button"
                  aria-label="Forget this lesson"
                  className={styles.memoryDeleteBtn}
                  onClick={() => void removeItem('lessons', lesson.id, 'Lesson forgotten')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className={cc.mutedText}>{lesson.rule}</div>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Procedures ({procedures.length})</span>
        <div className={cc.panel}>
          {procedures.length === 0 && <p className={cc.mutedText}>No reusable procedure has been learned yet.</p>}
          {procedures.toReversed().slice(0, 8).map((procedure) => (
            <div key={procedure.id} className={cc.intelRow}>
              <div className={cc.sectionHeadingRow}>
                <span>
                  <strong>{procedure.status}</strong> · {procedure.successCount} successful / {procedure.failureCount} failed
                </span>
                <button
                  type="button"
                  aria-label="Forget this procedure"
                  className={styles.memoryDeleteBtn}
                  onClick={() => void removeItem('procedures', procedure.id, 'Procedure forgotten')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className={cc.mutedText}>{procedure.steps.join(' → ')}</div>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Facts about this workspace ({facts.length})</span>
        <div className={cc.panel}>
          {facts.length === 0 && <p className={cc.mutedText}>No fact has been stored yet.</p>}
          {facts.toReversed().slice(0, 12).map((fact) => (
            <div key={fact.id} className={cc.intelRow}>
              <div className={cc.sectionHeadingRow}>
                <span>
                  <strong>{fact.status}</strong> · {fact.source} · confidence {pct(fact.confidence)} · updated {fmtDate(fact.updatedAt)}
                </span>
                <button
                  type="button"
                  aria-label="Delete this fact"
                  className={styles.memoryDeleteBtn}
                  onClick={() => void removeItem('facts', fact.id, 'Fact deleted')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className={cc.mutedText}>{fact.value}</div>
            </div>
          ))}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Forgetting</span>
        <button
          type="button"
          className={styles.dangerBtn}
          disabled={busy !== null || experiences.length === 0}
          onClick={() => void clearExperiences()}
        >
          <Trash2 size={12} /> Clear recorded experience
        </button>
        <p className={cc.mutedText}>
          Clearing experience stops future diagnosis from using past runs. Lessons, facts and promoted policies stay until you delete them individually.
        </p>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Model evidence</span>
        <ModelPassportPanel />
      </div>

      {loading && <p className={cc.mutedText}>Loading intelligence state…</p>}
      {settings.learning === false && settings.rlm === 'off' && settings.rsi === false && (
        <p className={cc.mutedText}>
          All three capabilities are off. Defaults: {String(DEFAULT_INTELLIGENCE_SETTINGS.learning)} / {DEFAULT_INTELLIGENCE_SETTINGS.rlm} / {String(DEFAULT_INTELLIGENCE_SETTINGS.rsi)}.
        </p>
      )}
    </div>
  );
}
