import { Router, type Request, type Response } from 'express';
import { buildEvidenceBundle, investigateIncident } from '../../diagnostics/assist';
import type { CollectorEvent, DiagnosticCollector } from '../../diagnostics/collector';
import { buildRunSummaries, clampLimit } from '../../diagnostics/query';
import { clampString, redactExportBundle, redactText } from '../../diagnostics/redact';
import { getServerDiagnosticCollector, getServerDiagnosticStore } from '../../diagnostics/server-runtime';
import { summarizeIntelligenceState } from '../../intelligence/state';
import { ContinualHarness } from '../../intelligence/harness/registry';
import type { HarnessEntry } from '../../intelligence/harness/types';
import { buildDiagnosticDigest, diagnose } from '../../intelligence/rsi/analyzer';
import { RsiEngine } from '../../intelligence/rsi/engine';
import { splitValidation } from '../../intelligence/rsi/evaluator';
import type { RsiReflector } from '../../intelligence/rsi/reflector';
import { ArtifactRegistry } from '../../intelligence/rsi/artifacts';
import { ImprovementEffectLedger } from '../../intelligence/rsi/ledger';
import { analyzeWeaknesses, planImprovements } from '../../intelligence/rsi/diagnosis';
import { computeRsiSelfMetrics, activeMetaPolicy, describeMetaPolicy } from '../../intelligence/rsi/meta';
import { permissionsForMode, ExperimentQueue, TriggerController, runRsiMaintenance } from '../../intelligence/rsi/triggers';
import { supportedTargets, unsupportedTargets } from '../../intelligence/rsi/targets';
import type { RsiAutonomyMode } from '../../intelligence/settings';
import type {
  ExperimentRecord,
  HarnessPolicy,
  ImprovementCandidate,
  IntelligenceMeta,
  IntelligenceStore,
  Lesson,
  PolicyVersionRecord,
  Procedure,
  RunExperience,
  SemanticFact,
} from '../../intelligence/types';
import { serverIntelligenceStore } from '../agent/intelligence-store';
import { createServerRsiReflector } from '../agent/rsi-reflector';
import type {
  DiagnosticLevel,
  DiagnosticQuery,
  DiagnosticRecord,
  DiagnosticStore,
  ErrorCategory,
  IncidentStatus,
  SpanRecord,
} from '../../diagnostics/types';
import { resolveResumeCursor } from './sse-resume';

export interface DiagnosticsRouterDeps {
  store?: () => DiagnosticStore;
  collector?: () => DiagnosticCollector;
  resolveActor?: (req: Request) => string;
  assistRunner?: (prompt: string) => Promise<string>;
  intelligenceStore?: () => IntelligenceStore;
  rsiReflector?: (actor: string) => RsiReflector | null;
}

const MAX_ACTIVE_DIAGNOSTIC_STREAMS = 100;

function parseAutonomyMode(raw: unknown, fallback: RsiAutonomyMode): RsiAutonomyMode {
  switch (raw) {
    case 'observe':
    case 'suggest':
    case 'controlled_adaptive':
    case 'research':
      return raw;
    default:
      return fallback;
  }
}

function requestedAutonomyMode(req: Request, fallback: RsiAutonomyMode = 'controlled_adaptive'): RsiAutonomyMode {
  const body = req.body && typeof req.body === 'object' ? (req.body as { autonomyMode?: unknown }) : {};
  return parseAutonomyMode(body.autonomyMode ?? req.query.autonomyMode, fallback);
}

function splitCsv<T extends string>(raw: unknown): T[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return items.length > 0 ? items : undefined;
}

function parseOptionalInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

export function createDiagnosticsRouter(deps: DiagnosticsRouterDeps = {}): Router {
  const router = Router();
  const getStore = deps.store ?? getServerDiagnosticStore;
  const getCollector = deps.collector ?? getServerDiagnosticCollector;
  const resolveActor = deps.resolveActor ?? ((req: Request) => req.user?.id ?? 'unauthenticated');
  const getIntelligenceStore = deps.intelligenceStore ?? (() => serverIntelligenceStore);

  const createServerRsi = (actor: string, autonomyMode: RsiAutonomyMode = 'controlled_adaptive') => {
    const scope = `user:${actor}`;
    const iStore = getIntelligenceStore();
    const reflector = deps.rsiReflector
      ? deps.rsiReflector(actor)
      : createServerRsiReflector({ userId: actor });
    return {
      scope,
      store: iStore,
      rsi: new RsiEngine(iStore, scope, { reflector, autonomyMode }),
      harness: new ContinualHarness(iStore, scope),
      registry: new ArtifactRegistry(iStore, scope),
      ledger: new ImprovementEffectLedger(iStore, scope),
    };
  };

  let activeStreams = 0;
  // Monotonic stream sequence registry keyed by record ID for reliable Last-Event-ID resume.
  let streamSeqCounter = 0;
  const recordStreamSeq = new Map<string, number>();

  const assignStreamSeq = (recordId: string): number => {
    const existing = recordStreamSeq.get(recordId);
    if (existing !== undefined) return existing;
    streamSeqCounter += 1;
    recordStreamSeq.set(recordId, streamSeqCounter);
    if (recordStreamSeq.size > 10_000) {
      const oldest = recordStreamSeq.keys().next().value;
      if (oldest !== undefined) recordStreamSeq.delete(oldest);
    }
    return streamSeqCounter;
  };

  const flushSafe = async (): Promise<void> => {
    try {
      await getCollector().flush();
    } catch {
      // Query proceeds with persisted data if flush hits an error.
    }
  };

  router.get('/diagnostics/overview', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const from = parseOptionalInt(req.query.from);
      const to = parseOptionalInt(req.query.to);
      const metrics = await getStore().getMetrics({ userId, from, to });
      res.json({ metrics });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/records', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const query: DiagnosticQuery = {
        userId,
        level: splitCsv<DiagnosticLevel>(req.query.level),
        minLevel: typeof req.query.minLevel === 'string' ? (req.query.minLevel as DiagnosticLevel) : undefined,
        category: splitCsv<ErrorCategory>(req.query.category),
        component: typeof req.query.component === 'string' ? req.query.component : undefined,
        provider: typeof req.query.provider === 'string' ? req.query.provider : undefined,
        model: typeof req.query.model === 'string' ? req.query.model : undefined,
        runId: typeof req.query.runId === 'string' ? req.query.runId : undefined,
        traceId: typeof req.query.traceId === 'string' ? req.query.traceId : undefined,
        taskId: typeof req.query.taskId === 'string' ? req.query.taskId : undefined,
        conversationId: typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined,
        toolName: typeof req.query.toolName === 'string' ? req.query.toolName : undefined,
        fingerprint: typeof req.query.fingerprint === 'string' ? req.query.fingerprint : undefined,
        from: parseOptionalInt(req.query.from),
        to: parseOptionalInt(req.query.to),
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        unresolvedOnly: req.query.unresolvedOnly === 'true' || req.query.unresolvedOnly === '1',
        order: req.query.order === 'asc' ? 'asc' : 'desc',
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
        limit: clampLimit(parseOptionalInt(req.query.limit)),
      };
      const page = await getStore().queryRecords(query);
      res.json(page);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/runs', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const limit = clampLimit(parseOptionalInt(req.query.limit));
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const page = await getStore().listRuns({ userId, limit, cursor });
      res.json(page);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/runs/:runId', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const runId = String(req.params.runId);
      const store = getStore();
      const [recordsPage, spansPage] = await Promise.all([
        store.queryRecords({ userId, runId, order: 'asc', limit: 500 }),
        store.querySpans({ userId, runId, order: 'asc', limit: 500 }),
      ]);
      const summary = buildRunSummaries(recordsPage.items)[0] ?? null;
      if (!summary && recordsPage.items.length === 0 && spansPage.items.length === 0) {
        res.status(404).json({ error: 'Diagnostic run not found' });
        return;
      }
      res.json({
        runId,
        summary,
        records: recordsPage.items,
        spans: spansPage.items,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete('/diagnostics', async (req: Request, res: Response) => {
    try {
      const userId = resolveActor(req);
      await getCollector().clearPending(userId);
      await getStore().clear(userId);
      res.json({ cleared: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * The server-side intelligence state, scoped to the caller.
   *
   * Settings used to read only the browser store, so a run served by the server
   * looked like it never learned anything: no lessons, no RSI candidates, no
   * recovery evidence. This returns what the server runtime actually holds for
   * this user. A store that cannot be read is reported as unavailable rather
   * than as empty, because those two states mean very different things.
   */
  router.get('/intelligence/state', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const scope = `user:${actor}`;
    const iStore = getIntelligenceStore();
    try {
      const [experiences, lessons, procedures, facts, candidates, versions, harness, metaRows] =
        await Promise.all([
          iStore.list<RunExperience>('experiences'),
          iStore.list<Lesson>('lessons'),
          iStore.list<Procedure>('procedures'),
          iStore.list<SemanticFact>('facts'),
          iStore.list<ImprovementCandidate>('candidates'),
          iStore.list<PolicyVersionRecord>('versions'),
          iStore.list<HarnessEntry>('harness'),
          iStore.list<IntelligenceMeta>('meta'),
        ]);
      await flushSafe();
      const incidentPage = await getStore().queryIncidents({ userId: actor, limit: 20 });
      const state = summarizeIntelligenceState({
        scope,
        experiences,
        lessons,
        procedures,
        facts,
        candidates,
        versions,
        harness,
        meta: metaRows.find((row) => row.scope === scope) ?? null,
        incidents: incidentPage.items.map((incident) => ({
          fingerprint: incident.fingerprint,
          title: incident.title,
          level: incident.level,
          status: incident.status,
          component: incident.component,
          operation: incident.operation,
          occurrenceCount: incident.occurrenceCount,
          lastSeenAt: incident.lastSeenAt,
        })),
      });
      res.json({ available: true, state });
    } catch (err) {
      res.json({
        available: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/intelligence/rsi/details', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const autonomyMode = requestedAutonomyMode(req);
    const { scope, store: iStore, rsi, harness, registry, ledger } = createServerRsi(actor, autonomyMode);
    try {
      const [allExperiences, allLessons, allProcedures, allFacts, candidates, versions, harnessEntries, experiments, effectivePolicy, artifacts, activations, activeArtifacts, ledgerRecords, queueItems, triggerStates] =
        await Promise.all([
          iStore.list<RunExperience>('experiences'),
          iStore.list<Lesson>('lessons'),
          iStore.list<Procedure>('procedures'),
          iStore.list<SemanticFact>('facts'),
          rsi.candidates(),
          rsi.versions(),
          harness.list(),
          rsi.experiments(),
          rsi.effectivePolicy(),
          registry.list(),
          registry.activations(),
          registry.activeAll(),
          ledger.list(),
          new ExperimentQueue(iStore, scope).list(),
          new TriggerController(iStore, scope).states(),
        ]);
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const lessons = allLessons.filter((row) => (row.scope ?? 'local') === scope);
      const procedures = allProcedures.filter((row) => (row.scope ?? 'local') === scope);
      const facts = allFacts.filter((row) => (row.scope ?? 'local') === scope);
      const weaknesses = diagnose(experiences, { minOccurrences: 2 });
      const digest = buildDiagnosticDigest({
        experiences,
        weaknesses,
        policy: effectivePolicy,
        candidates,
        experiments,
      });
      const diagnoses = analyzeWeaknesses(weaknesses, experiences);
      const plan = planImprovements(weaknesses, experiences, { activeTargets: activeArtifacts.map((artifact) => artifact.targetId) });
      const selfMetrics = computeRsiSelfMetrics({
        candidates,
        experiments,
        artifacts,
        ledger: ledgerRecords,
        weaknessesDetected: weaknesses.length,
        diagnosesCreated: diagnoses.length,
        hypothesesGenerated: plan.hypotheses.length,
      });
      const metaPolicy = await activeMetaPolicy(artifacts);
      res.json({
        scope,
        experiences,
        lessons,
        procedures,
        facts,
        candidates,
        versions,
        harnessEntries,
        experiments,
        weaknesses,
        effectivePolicy: effectivePolicy as HarnessPolicy,
        digest,
        autonomyMode,
        permissions: permissionsForMode(autonomyMode),
        targets: { supported: supportedTargets(), unsupported: unsupportedTargets() },
        artifacts,
        activations,
        activeArtifacts,
        ledger: ledgerRecords,
        ledgerSummary: await ledger.summary(),
        diagnoses,
        backlog: plan.backlog,
        hypotheses: plan.hypotheses,
        selfMetrics,
        metaPolicy: { policy: metaPolicy, description: describeMetaPolicy(metaPolicy) },
        queue: queueItems,
        triggers: triggerStates,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/diagnose', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const { scope, store: iStore, rsi } = createServerRsi(actor);
    try {
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const weaknesses = await rsi.diagnose(experiences);
      res.json({ weaknesses });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/run', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const { scope, store: iStore, rsi } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const report = await rsi.run(experiences);
      res.json({
        report,
        candidates: await rsi.candidates(),
        effectivePolicy: await rsi.effectivePolicy(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/candidates/:id/evaluate', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const candidateId = String(req.params.id);
    const { scope, store: iStore, rsi } = createServerRsi(actor);
    try {
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const existing = (await rsi.candidates()).find((item) => item.id === candidateId);
      if (!existing) {
        res.status(404).json({ error: 'Improvement candidate not found' });
        return;
      }
      if (existing.status === 'canary') {
        await rsi.evaluateCanaries(experiences);
        const updated = (await rsi.candidates()).find((item) => item.id === candidateId) ?? existing;
        res.json({ candidate: updated, effectivePolicy: await rsi.effectivePolicy() });
        return;
      }
      const { validation } = splitValidation(experiences);
      const candidate = await rsi.evaluate(candidateId, validation);
      res.json({ candidate, effectivePolicy: await rsi.effectivePolicy() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/candidates/:id/approve', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const candidateId = String(req.params.id);
    const { rsi } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      await rsi.approve(candidateId, actor);
      const candidate = await rsi.startCanary(candidateId);
      res.json({ candidate, effectivePolicy: await rsi.effectivePolicy() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/candidates/:id/promote', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const candidateId = String(req.params.id);
    const { rsi } = createServerRsi(actor);
    try {
      const candidate = await rsi.promote(candidateId, actor);
      res.json({ candidate, effectivePolicy: await rsi.effectivePolicy() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/candidates/:id/reject', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const candidateId = String(req.params.id);
    const { rsi } = createServerRsi(actor);
    try {
      const candidate = await rsi.reject(candidateId);
      res.json({ candidate, effectivePolicy: await rsi.effectivePolicy() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/candidates/:id/rollback', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const candidateId = String(req.params.id);
    const { rsi } = createServerRsi(actor);
    try {
      const candidate = await rsi.rollback(candidateId, 'Rolled back from Settings');
      res.json({ candidate, effectivePolicy: await rsi.effectivePolicy() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/intelligence/rsi/x/targets', (_req: Request, res: Response) => {
    res.json({ supported: supportedTargets(), unsupported: unsupportedTargets() });
  });

  router.get('/intelligence/rsi/x/artifacts', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const { registry, ledger } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      const [artifacts, activations, active] = await Promise.all([
        registry.list(),
        registry.activations(),
        registry.activeAll(),
      ]);
      res.json({ artifacts, activations, active, ledger: await ledger.list(), summary: await ledger.summary() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/intelligence/rsi/x/ledger', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const { ledger } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      res.json({ records: await ledger.list(), summary: await ledger.summary() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/x/cycle', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const autonomyMode = requestedAutonomyMode(req);
    const { scope, store: iStore, rsi, registry, ledger } = createServerRsi(actor, autonomyMode);
    try {
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const report = await rsi.runFullCycle(experiences);
      res.json({
        report,
        autonomyMode,
        permissions: permissionsForMode(autonomyMode),
        candidates: await rsi.candidates(),
        effectivePolicy: await rsi.effectivePolicy(),
        artifacts: await registry.list(),
        ledger: await ledger.list(),
        ledgerSummary: await ledger.summary(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/x/maintenance', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const autonomyMode = requestedAutonomyMode(req, 'suggest');
    const { scope, store: iStore, rsi, ledger } = createServerRsi(actor, autonomyMode);
    try {
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      const maintenance = await runRsiMaintenance({
        store: iStore,
        scope,
        experiences,
        ledger: await ledger.list(),
        mode: autonomyMode,
      });
      const queued = await rsi.runQueuedExperiment(`route:${actor}`, experiences);
      res.json({ maintenance, queued, autonomyMode });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/artifacts/:id/activate', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const artifactId = String(req.params.id);
    const { scope, store: iStore, registry, ledger } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      const artifact = await registry.get(artifactId);
      if (!artifact) {
        res.status(404).json({ error: 'Improvement artifact not found' });
        return;
      }
      const outcome = await registry.activate(artifactId, {
        approvedBy: actor,
        reason: 'Approved in Settings',
      });
      const record = await ledger.recordArtifactActivated(outcome.artifact, outcome.activation);
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      await ledger.observe(experiences).catch(() => []);
      res.json({
        artifact: outcome.artifact,
        previous: outcome.previous,
        activation: outcome.activation,
        idempotent: outcome.idempotent,
        ledger: record,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/rsi/artifacts/:id/rollback', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const artifactId = String(req.params.id);
    const { scope, store: iStore, registry, ledger } = createServerRsi(actor, requestedAutonomyMode(req));
    try {
      const artifact = await registry.get(artifactId);
      if (!artifact) {
        res.status(404).json({ error: 'Improvement artifact not found' });
        return;
      }
      const reason = typeof (req.body as { reason?: unknown } | undefined)?.reason === 'string'
        ? String((req.body as { reason: string }).reason)
        : 'Rolled back in Settings';
      const outcome = await registry.rollback(artifact.targetId, reason, actor);
      const record = await ledger.recordArtifactRolledBack(outcome.rolledBack, outcome.activation, outcome.restored);
      const allExperiences = await iStore.list<RunExperience>('experiences');
      const experiences = allExperiences.filter((row) => (row.scope ?? 'local') === scope);
      await ledger.observe(experiences).catch(() => []);
      res.json({
        artifact: outcome.rolledBack,
        restored: outcome.restored,
        activation: outcome.activation,
        ledger: record,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/harness/:id/activate', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const entryId = String(req.params.id);
    const { harness } = createServerRsi(actor);
    try {
      const entry = await harness.update(entryId, { status: 'active' }, [], 'Activated in Settings');
      res.json({ entry });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/harness/:id/retire', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const entryId = String(req.params.id);
    const { harness } = createServerRsi(actor);
    try {
      const entry = await harness.retire(entryId, 'Retired in Settings');
      res.json({ entry });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/harness/:id/rollback', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const entryId = String(req.params.id);
    const { harness } = createServerRsi(actor);
    try {
      const current = (await harness.list()).find((item) => item.id === entryId);
      if (!current) {
        res.status(404).json({ error: 'Harness entry not found' });
        return;
      }
      const history = await harness.history(entryId);
      const previous = [...history]
        .reverse()
        .find((record) => record.version < current.version && record.after);
      if (!previous) {
        res.status(400).json({ error: 'This entry has no earlier version to restore' });
        return;
      }
      const entry = await harness.rollback(entryId, previous.version);
      res.json({ entry });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete('/intelligence/items/:collection/:id', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const collection = String(req.params.collection);
    const id = String(req.params.id);
    if (collection !== 'lessons' && collection !== 'procedures' && collection !== 'facts') {
      res.status(400).json({ error: 'Unsupported collection' });
      return;
    }
    const { scope, store: iStore } = createServerRsi(actor);
    try {
      const rows = await iStore.list<{ id: string; scope?: string }>(collection);
      const target = rows.find((row) => row.id === id && (row.scope ?? 'local') === scope);
      if (!target) {
        res.status(404).json({ error: 'Item not found in your scope' });
        return;
      }
      await iStore.remove(collection, id);
      res.json({ deleted: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/intelligence/experiences/clear', async (req: Request, res: Response) => {
    const actor = resolveActor(req);
    const { scope, store: iStore } = createServerRsi(actor);
    try {
      const rows = await iStore.list<RunExperience>('experiences');
      const owned = rows.filter((row) => (row.scope ?? 'local') === scope);
      for (const row of owned) {
        await iStore.remove('experiences', row.id);
      }
      res.json({ cleared: owned.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/incidents', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const page = await getStore().queryIncidents({
        userId,
        status: splitCsv<IncidentStatus>(req.query.status),
        category: splitCsv<ErrorCategory>(req.query.category),
        component: typeof req.query.component === 'string' ? req.query.component : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        minOccurrences: parseOptionalInt(req.query.minOccurrences),
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
        limit: clampLimit(parseOptionalInt(req.query.limit)),
      });
      res.json(page);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/incidents/:fingerprint', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const fingerprint = String(req.params.fingerprint);
      const store = getStore();
      const incident = await store.getIncident(fingerprint, userId);
      if (!incident) {
        res.status(404).json({ error: 'Incident not found' });
        return;
      }
      const recordsPage = await store.queryRecords({ userId, fingerprint, order: 'desc', limit: 50 });
      const traceId = incident.affectedTraces[incident.affectedTraces.length - 1];
      const spansPage = traceId
        ? await store.querySpans({ userId, traceId, order: 'asc', limit: 200 })
        : { items: [], nextCursor: null };
      res.json({
        incident,
        records: recordsPage.items,
        spans: spansPage.items,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.patch('/diagnostics/incidents/:fingerprint', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const fingerprint = String(req.params.fingerprint);
      const body = (req.body ?? {}) as {
        status?: unknown;
        developerNotes?: unknown;
        verifiedRecovery?: unknown;
      };

      const patch: Parameters<DiagnosticStore['updateIncident']>[1] = {};
      if (body.status !== undefined) {
        if (body.status !== 'open' && body.status !== 'acknowledged' && body.status !== 'resolved') {
          res.status(400).json({ error: 'Invalid status (expected open, acknowledged, or resolved)' });
          return;
        }
        patch.status = body.status;
        patch.resolvedAt = body.status === 'resolved' ? Date.now() : null;
      }
      if (body.developerNotes !== undefined) {
        if (typeof body.developerNotes !== 'string') {
          res.status(400).json({ error: 'developerNotes must be a string' });
          return;
        }
        patch.developerNotes = clampString(redactText(body.developerNotes), 2_000);
      }
      if (body.verifiedRecovery !== undefined) {
        if (typeof body.verifiedRecovery !== 'boolean') {
          res.status(400).json({ error: 'verifiedRecovery must be a boolean' });
          return;
        }
        patch.verifiedRecovery = body.verifiedRecovery;
      }

      const updated = await getStore().updateIncident(fingerprint, patch, userId);
      if (!updated) {
        res.status(404).json({ error: 'Incident not found' });
        return;
      }
      res.json({ incident: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/traces/:traceId', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const traceId = String(req.params.traceId);
      const store = getStore();
      const [spansPage, recordsPage] = await Promise.all([
        store.querySpans({ userId, traceId, order: 'asc', limit: 500 }),
        store.queryRecords({ userId, traceId, order: 'asc', limit: 500 }),
      ]);
      if (spansPage.items.length === 0 && recordsPage.items.length === 0) {
        res.status(404).json({ error: 'Trace not found' });
        return;
      }
      res.json({
        traceId,
        spans: spansPage.items,
        records: recordsPage.items,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/export', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const store = getStore();
      const runId = typeof req.query.runId === 'string' ? req.query.runId : undefined;
      const traceId = typeof req.query.traceId === 'string' ? req.query.traceId : undefined;
      const fingerprint = typeof req.query.fingerprint === 'string' ? req.query.fingerprint : undefined;
      const from = parseOptionalInt(req.query.from);
      const to = parseOptionalInt(req.query.to);
      const limit = clampLimit(parseOptionalInt(req.query.limit) ?? 500);

      const [recordsPage, incidentsPage] = await Promise.all([
        store.queryRecords({ userId, runId, traceId, fingerprint, from, to, order: 'asc', limit }),
        store.queryIncidents({ userId, limit: 200 }),
      ]);

      const matchedIncidents = fingerprint
        ? incidentsPage.items.filter((i) => i.fingerprint === fingerprint)
        : incidentsPage.items;

      let spans: SpanRecord[];
      if (fingerprint) {
        const allowedTraceIds = new Set<string>();
        const allowedRunIds = new Set<string>();
        for (const r of recordsPage.items) {
          if (r.traceId) allowedTraceIds.add(r.traceId);
          if (r.runId) allowedRunIds.add(r.runId);
        }
        if (!runId && !traceId) {
          for (const inc of matchedIncidents) {
            for (const t of inc.affectedTraces) allowedTraceIds.add(t);
            for (const r of inc.affectedRuns) allowedRunIds.add(r);
          }
        }
        const matchesScope = (s: { traceId?: string | null; runId?: string | null }) =>
          s.traceId ? allowedTraceIds.has(s.traceId) : Boolean(s.runId && allowedRunIds.has(s.runId));

        if (runId || traceId) {
          const spansPage = await store.querySpans({ userId, runId, traceId, from, to, order: 'asc', limit });
          spans = spansPage.items.filter(matchesScope);
        } else if (allowedTraceIds.size > 0 || allowedRunIds.size > 0) {
          const pages = await Promise.all([
            ...[...allowedTraceIds].map((t) => store.querySpans({ userId, traceId: t, from, to, order: 'asc', limit })),
            ...[...allowedRunIds].map((r) => store.querySpans({ userId, runId: r, from, to, order: 'asc', limit })),
          ]);
          const byId = new Map<string, (typeof pages)[number]['items'][number]>();
          for (const page of pages) {
            for (const s of page.items) {
              if (matchesScope(s)) byId.set(s.spanId, s);
            }
          }
          spans = [...byId.values()].sort((a, b) => a.startTime - b.startTime).slice(0, limit);
        } else {
          spans = [];
        }
      } else {
        const spansPage = await store.querySpans({ userId, runId, traceId, from, to, order: 'asc', limit });
        spans = spansPage.items;
      }

      const payload = redactExportBundle({
        exportedAt: new Date().toISOString(),
        schemaVersion: 1,
        filters: { runId, traceId, fingerprint, from, to },
        records: recordsPage.items,
        spans,
        incidents: matchedIncidents,
      });

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="diagnostics-export.json"');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/diagnostics/assist', async (req: Request, res: Response) => {
    try {
      await flushSafe();
      const userId = resolveActor(req);
      const body = (req.body ?? {}) as { fingerprint?: unknown; useModel?: unknown };
      const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim() : '';
      if (!fingerprint) {
        res.status(400).json({ error: 'fingerprint is required' });
        return;
      }

      const store = getStore();
      const incident = await store.getIncident(fingerprint, userId);
      if (!incident) {
        res.status(404).json({ error: 'Incident not found' });
        return;
      }

      const recordsPage = await store.queryRecords({ userId, fingerprint, order: 'desc', limit: 30 });
      const latestTraceId = incident.affectedTraces[incident.affectedTraces.length - 1];
      const spansPage = latestTraceId
        ? await store.querySpans({ userId, traceId: latestTraceId, order: 'asc', limit: 50 })
        : { items: [], nextCursor: null };
      const relatedRuns = buildRunSummaries(recordsPage.items);

      const bundle = buildEvidenceBundle({
        incident,
        records: recordsPage.items,
        spans: spansPage.items,
        relatedRuns,
      });
      const result = await investigateIncident(bundle, {
        ...(body.useModel === true && deps.assistRunner ? { runner: deps.assistRunner } : {}),
      });
      res.json({ assist: result, bundle });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/stream', async (req: Request, res: Response) => {
    const cursor = resolveResumeCursor(req.query.since, req.get('last-event-id'));
    if (cursor.invalidQuery) {
      res.status(400).json({
        error: {
          code: 'INVALID_SSE_CURSOR',
          message: '`since` must be a non-negative integer sequence.',
        },
      });
      return;
    }

    if (activeStreams >= MAX_ACTIVE_DIAGNOSTIC_STREAMS) {
      res.status(503).json({ error: 'Too many active diagnostic streams.' });
      return;
    }

    const userId = resolveActor(req);
    const runIdFilter = typeof req.query.runId === 'string' && req.query.runId ? req.query.runId : undefined;
    const traceIdFilter = typeof req.query.traceId === 'string' && req.query.traceId ? req.query.traceId : undefined;
    const since = cursor.since;

    const matchesFilter = (record: DiagnosticRecord): boolean => {
      if ((record.userId ?? 'unauthenticated') !== userId && record.userId !== userId) {
        return false;
      }
      if (runIdFilter && record.runId !== runIdFilter) return false;
      if (traceIdFilter && record.traceId !== traceIdFilter) return false;
      return true;
    };

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write('retry: 5000\n\n');

    activeStreams += 1;
    let closed = false;
    let keepAlive: NodeJS.Timeout | null = null;
    let unsubscribe: (() => void) | null = null;
    const emittedRecordIds = new Set<string>();
    let lastSentSeq = since;

    const sendRecord = (record: DiagnosticRecord) => {
      if (closed || res.writableEnded) return;
      if (emittedRecordIds.has(record.id)) return;
      const sseSeq = assignStreamSeq(record.id);
      if (sseSeq <= since || sseSeq <= lastSentSeq) return;
      emittedRecordIds.add(record.id);
      lastSentSeq = sseSeq;
      res.write(`id: ${sseSeq}\ndata: ${JSON.stringify({ type: 'record', seq: sseSeq, record })}\n\n`);
    };

    const closeStream = () => {
      if (closed) return;
      closed = true;
      activeStreams = Math.max(0, activeStreams - 1);
      if (keepAlive) {
        clearInterval(keepAlive);
        keepAlive = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (!res.writableEnded) {
        res.end();
      }
    };

    res.on('close', closeStream);

    // Subscribe before flushing & querying so records arriving during replay are never lost.
    const collector = getCollector();
    unsubscribe = collector.subscribe((event: CollectorEvent) => {
      if (event.type !== 'record') return;
      if (!matchesFilter(event.record)) return;
      sendRecord(event.record);
    });

    try {
      await flushSafe();
      const history = await getStore().queryRecords({
        userId,
        runId: runIdFilter,
        traceId: traceIdFilter,
        order: 'asc',
        limit: 200,
      });
      for (const rec of history.items) {
        if (closed) break;
        if (matchesFilter(rec)) sendRecord(rec);
      }
    } catch {
      // Keep live stream open even if historical query failed.
    }

    if (closed) return;

    keepAlive = setInterval(() => {
      if (closed || res.writableEnded) {
        closeStream();
        return;
      }
      res.write(': keep-alive\n\n');
    }, 15_000);
    if (typeof keepAlive === 'object' && 'unref' in keepAlive && typeof keepAlive.unref === 'function') {
      keepAlive.unref();
    }
  });

  return router;
}

export const diagnosticsRouter = createDiagnosticsRouter();
