/**
 * Operational Intelligence UI: diagnosis, per-request context manifests and
 * reversible workspace changes rendered from persisted state. No value here is
 * synthesized: missing telemetry shows as an explicit empty state.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiClient } from '../../lib/api-client';
import { createUnifiedDiff } from '../../engine/unified-diff';
import { sandboxManager } from '../../sandbox/manager';
import { listBrowserContextRequests } from '../../context-intelligence/browser-observatory';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import type {
  ChangeSetView,
  ContextRequestManifestView,
  DiagnosticConfidence,
  ManifestCandidateView,
  ManifestDifferenceView,
  OperationalDiagnosis,
  OperationalHypothesis,
  OperationalRemediation,
  StoredContextRequestView,
  StoredOperationalDiagnosis,
  WorkspaceChangeSetView,
} from '../../types/operational-intelligence';
import styles from './OperationalSections.module.css';

export type OperationalTab = 'overview' | 'context' | 'changes' | 'evidence';

const TABS: readonly { readonly id: OperationalTab; readonly label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'context', label: 'Context' },
  { id: 'changes', label: 'Changes' },
  { id: 'evidence', label: 'Evidence' },
];

const CONFIDENCE_LABEL: Record<DiagnosticConfidence, string> = {
  confirmed: 'Confirmed',
  strongly_supported: 'Strongly supported',
  likely: 'Likely',
  hypothesis: 'Hypothesis',
  unknown: 'Unknown',
};

const REMEDIATION_CLASS_LABEL: Record<OperationalRemediation['class'], string> = {
  safe_diagnostic: 'Safe diagnostic',
  existing_recovery: 'Existing recovery',
  requires_approval: 'Requires approval',
  manual: 'Manual',
};

const STATE_TONE: Record<string, string> = {
  PROMOTED: 'ok',
  APPLIED: 'ok',
  READY_TO_PROMOTE: 'ok',
  ROLLED_BACK: 'ok',
  CONFLICTED: 'bad',
  NEEDS_RECONCILIATION: 'warn',
  FAILED: 'bad',
  PREPARED: 'warn',
  APPLYING: 'warn',
  VERIFYING: 'warn',
  ROLLBACK_REQUESTED: 'warn',
  ROLLING_BACK: 'warn',
};

function confidenceTone(confidence: DiagnosticConfidence | string): string | undefined {
  if (confidence === 'confirmed' || confidence === 'strongly_supported') return 'ok';
  if (confidence === 'likely') return 'warn';
  if (confidence === 'hypothesis' || confidence === 'unknown') return 'bad';
  return undefined;
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

interface RequestRow {
  readonly requestId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly snapshotId: string;
  readonly status: string;
  readonly createdAt: number;
  readonly conversationId?: string | null;
  readonly manifest: ContextRequestManifestView;
}

function requestRowFromStored(request: StoredContextRequestView): RequestRow {
  return {
    requestId: request.requestId,
    providerId: request.providerId,
    modelId: request.modelId,
    snapshotId: request.snapshotId,
    status: request.status,
    createdAt: request.createdAt,
    conversationId: request.conversationId,
    manifest: request.manifest,
  };
}

function diffRequests(previous: ContextRequestManifestView, current: ContextRequestManifestView): ManifestDifferenceView {
  const prevMap = new Map(previous.included.map((entry) => [entry.id, entry]));
  const currMap = new Map(current.included.map((entry) => [entry.id, entry]));
  const addedSources: string[] = [];
  const removedSources: string[] = [];
  const changedSources: string[] = [];
  for (const [id, curr] of currMap) {
    const prev = prevMap.get(id);
    if (!prev) addedSources.push(id);
    else if (prev.contentHash !== curr.contentHash || prev.revision !== curr.revision || prev.tokens !== curr.tokens) changedSources.push(id);
  }
  for (const id of prevMap.keys()) {
    if (!currMap.has(id)) removedSources.push(id);
  }
  const prevOmitted = new Set(previous.omitted.map((entry) => entry.id));
  const currOmitted = new Set(current.omitted.map((entry) => entry.id));
  return {
    requestId: current.identity.requestId,
    previousRequestId: previous.identity.requestId,
    addedSources,
    removedSources,
    changedSources,
    addedOmitted: [...currOmitted].filter((id) => !prevOmitted.has(id)),
    removedOmitted: [...prevOmitted].filter((id) => !currOmitted.has(id)),
    tokenDelta: current.measurement.estimatedInputTokens - previous.measurement.estimatedInputTokens,
    compressionChanged: JSON.stringify(previous.transformations.compression) !== JSON.stringify(current.transformations.compression),
    toolSchemaChanged: previous.compiled.toolSchemaFingerprint !== current.compiled.toolSchemaFingerprint,
    measurementLabelChanged: previous.measurement.label !== current.measurement.label
      ? { from: previous.measurement.label, to: current.measurement.label }
      : null,
  };
}

function CandidateRow({ candidate, omitted }: { candidate: ManifestCandidateView; omitted?: boolean }): JSX.Element {
  return (
    <li className={styles.listItem}>
      <div className={styles.itemTop}>
        <span className={styles.itemTitle}>{candidate.id}</span>
        <span className={styles.badgeRow}>
          <span className={styles.badge}>{candidate.sourceType}</span>
          <span className={styles.badge}>trust: {candidate.trust}</span>
          <span className={styles.badge}>fresh: {candidate.freshness}</span>
          {candidate.mandatory && <span className={styles.badge} data-tone="warn">mandatory</span>}
          {omitted && candidate.omissionReason && (
            <span className={styles.badge} data-tone="warn">{candidate.omissionReason}</span>
          )}
          <span className={styles.badge}>{candidate.tokens} tok</span>
        </span>
      </div>
      <p className={styles.itemCopy}>
        {omitted
          ? `Omitted: ${candidate.omissionDetail ?? candidate.omissionReason ?? 'reason not recorded'}`
          : candidate.selectionReason ?? 'included by the context allocator'}
        {candidate.reference ? ` · ref ${candidate.reference}` : ''}
      </p>
    </li>
  );
}

export function ContextRequestsPanel({ requests }: { requests: readonly RequestRow[] }): JSX.Element {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);

  useEffect(() => {
    if (requests.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !requests.some((request) => request.requestId === selectedId)) {
      setSelectedId(requests[requests.length - 1]!.requestId);
    }
  }, [requests, selectedId]);

  const selectedIndex = requests.findIndex((request) => request.requestId === selectedId);
  const selected = selectedIndex >= 0 ? requests[selectedIndex]! : null;
  const previous = selectedIndex > 0 ? requests[selectedIndex - 1]! : null;
  const difference = useMemo(
    () => (compare && selected && previous ? diffRequests(previous.manifest, selected.manifest) : null),
    [compare, selected, previous],
  );

  if (!selected) {
    return (
      <div className={styles.section}>
        <p className={styles.muted}>
          No context manifests are recorded for this conversation yet. Older runs or non-instrumented surfaces
          keep only aggregate telemetry and show reduced observability here instead of invented detail.
        </p>
      </div>
    );
  }

  const manifest = selected.manifest;
  const sourceSummary = Object.entries(manifest.composition.countsBySource)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  return (
    <div className={styles.root}>
      <div className={styles.badgeRow} role="listbox" aria-label="Provider requests">
        {requests.map((request, index) => (
          <button
            key={request.requestId}
            type="button"
            role="option"
            aria-selected={request.requestId === selected.requestId}
            className={styles.tabBtn}
            data-active={request.requestId === selected.requestId || undefined}
            onClick={() => {
              setSelectedId(request.requestId);
              setCompare(false);
            }}
          >
            #{index + 1} · {request.providerId}/{request.modelId} · {request.status}
          </button>
        ))}
      </div>

      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <h3 className={styles.sectionTitle}>
            Request #{selectedIndex + 1}
          </h3>
          <span className={styles.meta}>
            snapshot {selected.snapshotId.slice(0, 24)} · {formatTime(selected.createdAt)}
          </span>
        </div>
        <dl className={styles.facts}>
          <div className={styles.fact}><dt>Provider / Model</dt><dd>{selected.providerId} / {selected.modelId}</dd></div>
          <div className={styles.fact}><dt>Surface / Mode</dt><dd>{manifest.identity.executionSurface} / {manifest.identity.executionMode}</dd></div>
          <div className={styles.fact}><dt>Request status</dt><dd>{manifest.status}</dd></div>
          <div className={styles.fact}>
            <dt>Input tokens ({manifest.measurement.label})</dt>
            <dd>
              {manifest.measurement.providerInputTokens !== null
                ? `${manifest.measurement.providerInputTokens.toLocaleString('en-US')} provider-reported`
                : `${manifest.measurement.estimatedInputTokens.toLocaleString('en-US')} ${manifest.measurement.label}`}
            </dd>
          </div>
          <div className={styles.fact}>
            <dt>Context budget</dt>
            <dd>
              {manifest.budget.allocatedTokens.toLocaleString('en-US')} / {manifest.budget.usableInputTokens.toLocaleString('en-US')} tok ({percent(manifest.budget.pressure)})
            </dd>
          </div>
          <div className={styles.fact}>
            <dt>Cache</dt>
            <dd>
              {manifest.measurement.cacheReadTokens !== null
                ? `${manifest.measurement.cacheReadTokens.toLocaleString('en-US')} read${manifest.measurement.cacheWriteTokens !== null ? ` · ${manifest.measurement.cacheWriteTokens.toLocaleString('en-US')} write` : ''}`
                : `${manifest.cache.mode} (${manifest.cache.provider})`}
            </dd>
          </div>
          <div className={styles.fact}>
            <dt>Tool schema fingerprint</dt>
            <dd>{manifest.compiled.toolSchemaFingerprint.slice(0, 24) || '—'}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Provider boundary</dt>
            <dd>
              {manifest.boundary
                ? `${manifest.boundary.providerBoundHash.slice(0, 26)} · ${manifest.boundary.serializedMessageCount ?? '—'} msg · ${manifest.boundary.serializedBytes ?? '—'} B${manifest.boundary.differsFromCompiled === true ? ' · differs from compiled' : ''}`
                : 'not dispatched / not recorded'}
            </dd>
          </div>
        </dl>
        {manifest.failure && (
          <p className={styles.alert} role="alert">
            {manifest.failure.phase} failure{manifest.failure.kind ? ` (${manifest.failure.kind})` : ''}: {manifest.failure.message ?? 'no message recorded'}
            {manifest.failure.uncertain ? ' · delivery is uncertain; do not retry blindly.' : ''}
          </p>
        )}
        {previous && (
          <div className={styles.buttonRow}>
            <button type="button" className={styles.btn} onClick={() => setCompare((value) => !value)}>
              {compare ? 'Hide comparison' : `Compare with request #${selectedIndex}`}
            </button>
          </div>
        )}
        {difference && (
          <p className={styles.note}>
            Compared with request #{selectedIndex}: {difference.addedSources.length} added, {difference.removedSources.length} removed,
            {' '}{difference.changedSources.length} changed source(s); token delta {difference.tokenDelta >= 0 ? '+' : ''}{difference.tokenDelta};
            {' '}tool schema {difference.toolSchemaChanged ? 'changed' : 'unchanged'}
            {difference.measurementLabelChanged ? `; measurement label ${difference.measurementLabelChanged.from} → ${difference.measurementLabelChanged.to}` : ''}.
            {difference.addedOmitted.length + difference.removedOmitted.length > 0
              ? ` Omitted set changed by ${difference.addedOmitted.length + difference.removedOmitted.length} candidate(s).`
              : ''}
          </p>
        )}
      </div>

      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <h3 className={styles.sectionTitle}>Included</h3>
          <span className={styles.meta}>{manifest.composition.includedCount} source(s)</span>
        </div>
        <div className={styles.badgeRow}>
          {sourceSummary.map(([source, count]) => (
            <span key={source} className={styles.badge}>{source}: {count}</span>
          ))}
        </div>
        <ul className={styles.list}>
          {manifest.included.slice(0, 30).map((candidate) => (
            <CandidateRow key={candidate.id} candidate={candidate} />
          ))}
        </ul>
        {manifest.included.length > 30 && (
          <p className={styles.muted}>Showing the first 30 of {manifest.included.length} included candidates.</p>
        )}
      </div>

      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <h3 className={styles.sectionTitle}>Omitted</h3>
          <span className={styles.meta}>{manifest.composition.omittedCount} candidate(s)</span>
        </div>
        {manifest.omitted.length === 0 ? (
          <p className={styles.muted}>No candidate was recorded as omitted; only candidates that entered the allocator are listed.</p>
        ) : (
          <ul className={styles.list}>
            {manifest.omitted.slice(0, 30).map((candidate) => (
              <CandidateRow key={candidate.id} candidate={candidate} omitted />
            ))}
          </ul>
        )}
      </div>

      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <h3 className={styles.sectionTitle}>Transformations</h3>
          <span className={styles.meta}>
            {manifest.transformations.retrieval.length} retrieval · {manifest.transformations.compression.length} compression
          </span>
        </div>
        <div className={styles.transformationList}>
          {manifest.transformations.retrieval.length > 0 && (
            <span>
              Retrieval: {[...new Set(manifest.transformations.retrieval.map((entry) => entry.strategy))].join(', ')}
            </span>
          )}
          {manifest.transformations.compression.map((record) => (
            <span key={`${record.candidateId}:${record.strategy}`}>
              Compression {record.strategy} on {record.candidateId}: {record.originalTokens} → {record.compressedTokens} tok ·
              {' '}integrity {record.integrityOk ? 'ok' : `failed (${record.failureClass ?? 'unknown'})`}
              {record.preserved.length > 0 ? ` · preserved: ${record.preserved.slice(0, 4).join(', ')}` : ''}
            </span>
          ))}
          {manifest.transformations.notes.map((note) => (
            <span key={note}>{note}</span>
          ))}
          {manifest.transformations.retrieval.length === 0
            && manifest.transformations.compression.length === 0
            && manifest.transformations.notes.length === 0 && (
            <span className={styles.muted}>No retrieval, compression or adapter transformation was recorded for this request.</span>
          )}
        </div>
        {manifest.diagnostics.length > 0 && (
          <ul className={styles.list}>
            {manifest.diagnostics.map((line) => (
              <li key={line} className={styles.itemCopy}>{line}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

interface ChangeSetCardProps {
  readonly view: ChangeSetView;
  readonly busy?: boolean;
  readonly origin?: 'browser' | 'server';
  readonly onPromote?: () => void;
  readonly onRollback?: () => void;
  readonly onVerifyPassed?: () => void;
  readonly onVerifyFailed?: () => void;
}

function summaryCounts(view: ChangeSetView): { modified: number; created: number; deleted: number; moved: number; binary: number } {
  let modified = 0;
  let created = 0;
  let deleted = 0;
  let moved = 0;
  let binary = 0;
  for (const entry of view.entries) {
    if (entry.operation === 'create') created += 1;
    else if (entry.operation === 'delete') deleted += 1;
    else if (entry.operation === 'rename' || entry.operation === 'move') moved += 1;
    else modified += 1;
    if (entry.binary) binary += 1;
  }
  return { modified, created, deleted, moved, binary };
}

export function ChangeSetCard({
  view,
  busy = false,
  origin = 'server',
  onPromote,
  onRollback,
  onVerifyPassed,
  onVerifyFailed,
}: ChangeSetCardProps): JSX.Element {
  const { changeSet, entries, diff, readiness } = view;
  const counts = summaryCounts(view);
  const stateLabel = changeSet.state.replace(/_/g, ' ');
  const verification = changeSet.verification;
  const verificationLabel =
    verification.build === 'not_run' && verification.tests === 'not_run'
      ? 'Not verified'
      : `Build ${verification.build.replace('_', ' ')} · Tests ${verification.tests.replace('_', ' ')}${verification.mandatoryPassed ? ' · mandatory passed' : ''}`;
  const canRollback = changeSet.state !== 'ROLLED_BACK' && Boolean(onRollback);
  const canPromote = Boolean(onPromote) && changeSet.state !== 'PROMOTED' && changeSet.state !== 'ROLLED_BACK';
  const viewerStatus = changeSet.state === 'CONFLICTED' || changeSet.state === 'FAILED' ? 'proposed' : 'applied';

  return (
    <div className={styles.section}>
      <div className={styles.sectionHead}>
        <h3 className={styles.sectionTitle}>{changeSet.objective}</h3>
        <span className={styles.badgeRow}>
          <span className={styles.badge} data-tone={STATE_TONE[changeSet.state]}>{stateLabel}</span>
          <span className={styles.badge}>{readiness.label}</span>
        </span>
      </div>
      <dl className={styles.facts}>
        <div className={styles.fact}><dt>Change set</dt><dd>{changeSet.id}</dd></div>
        <div className={styles.fact}><dt>Workspace</dt><dd>{changeSet.workspaceId}</dd></div>
        <div className={styles.fact}><dt>State</dt><dd>{stateLabel}</dd></div>
        <div className={styles.fact}><dt>Verification</dt><dd>{verificationLabel}</dd></div>
        <div className={styles.fact}><dt>Revision</dt><dd>{changeSet.resultRevisionId ?? changeSet.baseRevisionId ?? '—'}</dd></div>
        <div className={styles.fact}><dt>Created</dt><dd>{formatTime(changeSet.createdAt)}</dd></div>
        <div className={styles.fact}><dt>Files</dt><dd>{entries.length} affected</dd></div>
        <div className={styles.fact}>
          <dt>Breakdown</dt>
          <dd>
            {counts.modified} modified · {counts.created} created · {counts.deleted} deleted
            {counts.moved > 0 ? ` · ${counts.moved} moved/renamed` : ''}
            {counts.binary > 0 ? ` · ${counts.binary} binary` : ''}
          </dd>
        </div>
      </dl>
      {changeSet.conflictDetail && (
        <p className={styles.alert} role="alert">{changeSet.conflictDetail}</p>
      )}
      {changeSet.rollbackOfChangeSetId && (
        <p className={styles.note}>Compensating rollback of change set {changeSet.rollbackOfChangeSetId}.</p>
      )}
      <div className={styles.buttonRow}>
        {onVerifyPassed && (
          <button type="button" className={styles.btn} disabled={busy} onClick={onVerifyPassed}>
            Record verification passed
          </button>
        )}
        {onVerifyFailed && (
          <button type="button" className={styles.btn} disabled={busy} onClick={onVerifyFailed}>
            Record verification failed
          </button>
        )}
        {canPromote && (
          <button type="button" className={styles.btn} disabled={busy} onClick={onPromote}>
            Keep changes
          </button>
        )}
        {canRollback && (
          <button type="button" className={styles.btn} disabled={busy} onClick={onRollback}>
            Revert
          </button>
        )}
        {origin === 'browser' && (
          <span className={styles.meta}>Browser sandbox changes stay staged to this conversation.</span>
        )}
      </div>
      {diff.length > 0 ? (
        <div className={styles.diffList}>
          {diff.map((entry) => {
            if (entry.binary) {
              return (
                <p key={`${entry.path}:binary`} className={styles.note}>
                  Binary change: {entry.previousPath ? `${entry.previousPath} → ` : ''}{entry.path} ({entry.operation})
                </p>
              );
            }
            const unified = createUnifiedDiff(entry.path, entry.beforeText ?? '', entry.afterText ?? '');
            if (!unified) {
              return (
                <p key={entry.path} className={styles.note}>
                  {entry.operation}: {entry.path} (no textual diff)
                </p>
              );
            }
            return (
              <UnifiedDiffViewer
                key={`${entry.path}:${entry.afterHash ?? entry.beforeHash ?? entry.operation}`}
                path={entry.path}
                diff={unified.unified}
                additions={unified.additions}
                deletions={unified.deletions}
                status={viewerStatus}
                defaultExpanded={false}
              />
            );
          })}
        </div>
      ) : (
        <p className={styles.muted}>No file diffs are available for this change set.</p>
      )}
    </div>
  );
}

function DiagnosisHypothesisCard({ hypothesis, primary }: { hypothesis: OperationalHypothesis; primary?: boolean }): JSX.Element {
  return (
    <li className={styles.listItem}>
      <div className={styles.itemTop}>
        <span className={styles.itemTitle}>
          {primary ? 'Primary cause: ' : ''}{hypothesis.label}
        </span>
        <span className={styles.badgeRow}>
          <span className={styles.badge} data-tone={confidenceTone(hypothesis.confidence)}>
            {CONFIDENCE_LABEL[hypothesis.confidence]}
          </span>
          <span className={styles.badge}>{hypothesis.categoryId}</span>
        </span>
      </div>
      <p className={styles.itemCopy}>{hypothesis.statement}</p>
      <p className={styles.itemCopy}>Affected: {hypothesis.affectedComponent} · Impact: {hypothesis.impact}</p>
      {hypothesis.evidence.length > 0 && (
        <ul className={styles.list}>
          {hypothesis.evidence.slice(0, 6).map((item, index) => (
            <li key={`${item.ref.kind}:${item.ref.id}:${index}`} className={styles.itemCopy}>
              <span className={styles.badge}>{item.ref.kind}</span> {item.observation}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function TaxonomySelect({
  value,
  onChange,
  categories,
}: {
  value: string;
  onChange: (value: string) => void;
  categories: readonly { readonly id: string; readonly label: string }[];
}): JSX.Element {
  return (
    <select className={styles.select} value={value} onChange={(event) => onChange(event.target.value)} aria-label="Correct diagnosis category">
      <option value="">No category correction</option>
      {categories.map((category) => (
        <option key={category.id} value={category.id}>{category.label}</option>
      ))}
    </select>
  );
}

export function OperationalRunPanel({ runId, refreshKey = 0 }: { runId: string; refreshKey?: number }): JSX.Element {
  const [tab, setTab] = useState<OperationalTab>('overview');
  const [diagnosis, setDiagnosis] = useState<StoredOperationalDiagnosis | null>(null);
  const [requests, setRequests] = useState<StoredContextRequestView[]>([]);
  const [changeSets, setChangeSets] = useState<ChangeSetView[]>([]);
  const [categories, setCategories] = useState<readonly { readonly id: string; readonly label: string }[]>([]);
  const [correction, setCorrection] = useState('');
  const [recordExperience, setRecordExperience] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [diag, context, changes] = await Promise.all([
        apiClient.getRunDiagnosis(runId).catch(() => null),
        apiClient.getRunContextRequests(runId).catch(() => null),
        apiClient.getRunChangeSets(runId).catch(() => null),
      ]);
      setDiagnosis(diag?.latest ?? null);
      setRequests(context?.requests ?? []);
      setChangeSets(changes?.changeSets ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    let cancelled = false;
    void apiClient.getDiagnosisTaxonomy()
      .then((taxonomy) => {
        if (!cancelled) setCategories(taxonomy.categories.map((category) => ({ id: category.id, label: category.label })));
      })
      .catch(() => {
        if (!cancelled) setCategories([]);
      });
    return () => { cancelled = true; };
  }, []);

  const requestRows = useMemo(() => requests.map(requestRowFromStored), [requests]);

  const confirm = async (confirmed: boolean): Promise<void> => {
    if (!diagnosis) return;
    setBusy('confirm');
    setError(null);
    try {
      const result = await apiClient.confirmRunDiagnosis(runId, diagnosis.id, {
        confirmed,
        correctedPrimaryCategory: correction || null,
        recordExperience,
      });
      setDiagnosis(result.diagnosis);
      const learning = result.learning as { promoted?: boolean; reason?: string; detail?: string };
      setMessage(
        confirmed
          ? learning.promoted
            ? 'Diagnosis confirmed and promoted as a qualified learning record.'
            : `Diagnosis confirmed. Learning not promoted: ${learning.detail ?? learning.reason ?? 'not eligible'}.`
          : 'Diagnosis rejected; it will not be promoted to learning.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const actOnChangeSet = async (
    id: string,
    action: 'promote' | 'rollback' | 'verifyPassed' | 'verifyFailed',
  ): Promise<void> => {
    setBusy(id);
    setError(null);
    setMessage(null);
    try {
      if (action === 'promote') {
        const result = await apiClient.promoteChangeSet(id);
        setMessage(result.ok ? 'Changes promoted to the workspace.' : `Promotion refused (${result.code}): ${result.reason}`);
      } else if (action === 'rollback') {
        const result = await apiClient.rollbackChangeSet(id, true);
        setMessage(
          result.ok
            ? `Rollback complete${(result.mergedPaths ?? result.merged ?? []) && (result.mergedPaths ?? result.merged ?? []).length > 0 ? `; merged ${(result.mergedPaths ?? result.merged ?? []).length} newer text edit(s)` : ''}.`
            : `Rollback refused (${result.code}): ${result.reason}`,
        );
      } else {
        const passed = action === 'verifyPassed';
        await apiClient.verifyChangeSet(id, {
          build: passed ? 'passed' : 'failed',
          tests: passed ? 'passed' : 'failed',
          mandatoryPassed: passed,
        });
        setMessage(passed ? 'Verification recorded as passed.' : 'Verification recorded as failed.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const payload = diagnosis?.payload ?? null;

  return (
    <section className={styles.section} aria-label="Operational intelligence">
      <div className={styles.sectionHead}>
        <h3 className={styles.sectionTitle}>Diagnosis, context & changes</h3>
        <span className={styles.meta}>{loaded ? 'persisted records' : 'loading…'}</span>
      </div>
      <div className={styles.tabRow} role="tablist" aria-label="Operational views">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={styles.tabBtn}
            data-active={tab === item.id || undefined}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {error && <p className={styles.alert} role="alert">{error}</p>}
      {message && <p className={styles.note} role="status">{message}</p>}

      {tab === 'overview' && (
        <div className={styles.root}>
          {!payload ? (
            <p className={styles.muted}>
              No diagnosis has been persisted for this run yet. Terminal runs are diagnosed when they finalize;
              in-progress runs have no failure diagnosis.
            </p>
          ) : (
            <>
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>Execution diagnosis</h3>
                  <span className={styles.badgeRow}>
                    <span className={styles.badge} data-tone={payload.outcome.status === 'SUCCEEDED' && payload.outcome.verdict === 'VERIFIED' ? 'ok' : 'warn'}>
                      {payload.outcome.status.replace(/_/g, ' ')}
                    </span>
                    <span className={styles.badge}>{payload.outcome.verdict ?? 'no verdict'}</span>
                    <span className={styles.badge} data-tone={confidenceTone(payload.confidence)}>
                      {CONFIDENCE_LABEL[payload.confidence]}
                    </span>
                  </span>
                </div>
                <p className={styles.itemCopy}>{payload.observedFailure}</p>
                {payload.primaryCause ? (
                  <ul className={styles.list}>
                    <DiagnosisHypothesisCard hypothesis={payload.primaryCause} primary />
                  </ul>
                ) : (
                  <p className={styles.muted}>No primary cause was attributed from the recorded evidence.</p>
                )}
                {payload.contributingFactors.length > 0 && (
                  <>
                    <p className={styles.meta}>Contributing findings</p>
                    <ul className={styles.list}>
                      {payload.contributingFactors.map((hypothesis) => (
                        <DiagnosisHypothesisCard key={hypothesis.id} hypothesis={hypothesis} />
                      ))}
                    </ul>
                  </>
                )}
                {payload.insufficientEvidence && (
                  <p className={styles.alert}>
                    Evidence is insufficient for a confident attribution. Missing telemetry:
                    {' '}{payload.missingTelemetry.length > 0 ? payload.missingTelemetry.join(', ') : 'not specified'}.
                  </p>
                )}
                <p className={styles.meta}>
                  Impact: {payload.impact} · Coverage: {payload.evidenceCoverage.level}
                </p>
              </div>

              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>Suggested actions</h3>
                  <span className={styles.meta}>advisory only — a diagnosis is not authorization</span>
                </div>
                <ul className={styles.list}>
                  {payload.recommendedActions.map((action) => (
                    <li key={action.id} className={styles.listItem}>
                      <div className={styles.itemTop}>
                        <span className={styles.itemTitle}>{action.action}</span>
                        <span className={styles.badge}>{REMEDIATION_CLASS_LABEL[action.class]}</span>
                      </div>
                      <p className={styles.itemCopy}>{action.rationale}{action.target ? ` · target ${action.target}` : ''}</p>
                    </li>
                  ))}
                </ul>
              </div>

              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>Confirm or correct</h3>
                  <span className={styles.meta}>
                    {diagnosis?.confirmation ? `${diagnosis.confirmation.confirmed ? 'Confirmed' : 'Rejected'} by ${diagnosis.confirmation.confirmedBy ?? 'user'}` : 'unconfirmed'}
                  </span>
                </div>
                <div className={styles.buttonRow}>
                  <TaxonomySelect value={correction} onChange={setCorrection} categories={categories} />
                  <label className={styles.meta}>
                    <input
                      type="checkbox"
                      checked={recordExperience}
                      onChange={(event) => setRecordExperience(event.target.checked)}
                    />{' '}
                    Eligible for experience recording
                  </label>
                </div>
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={busy !== null || diagnosis?.confirmation?.confirmed === true}
                    onClick={() => void confirm(true)}
                  >
                    Confirm diagnosis
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={busy !== null}
                    onClick={() => void confirm(false)}
                  >
                    Reject diagnosis
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {tab === 'context' && (
        <div className={styles.root}>
          {requestRows.length === 0 && loaded ? (
            <p className={styles.muted}>
              No provider-request context manifests are persisted for this run. Older runs or non-instrumented
              surfaces show reduced observability rather than fabricated detail.
            </p>
          ) : (
            <ContextRequestsPanel requests={requestRows} />
          )}
        </div>
      )}

      {tab === 'changes' && (
        <div className={styles.root}>
          {changeSets.length === 0 ? (
            <p className={styles.muted}>
              No workspace change set is associated with this run. Changes made through the execution kernel or
              server sandbox appear here as soon as a mutation is captured.
            </p>
          ) : (
            changeSets.map((view) => (
              <ChangeSetCard
                key={view.changeSet.id}
                view={view}
                busy={busy === view.changeSet.id}
                origin="server"
                onVerifyPassed={() => void actOnChangeSet(view.changeSet.id, 'verifyPassed')}
                onVerifyFailed={() => void actOnChangeSet(view.changeSet.id, 'verifyFailed')}
                onPromote={() => void actOnChangeSet(view.changeSet.id, 'promote')}
                onRollback={() => void actOnChangeSet(view.changeSet.id, 'rollback')}
              />
            ))
          )}
        </div>
      )}

      {tab === 'evidence' && (
        <div className={styles.root}>
          {!payload ? (
            <p className={styles.muted}>No evidence graph is available because no diagnosis exists for this run.</p>
          ) : (
            <>
              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>Reconstructed trajectory</h3>
                  <span className={styles.meta}>
                    {payload.trajectory.coverage.level} coverage · generated {formatTime(payload.generatedAt)}
                  </span>
                </div>
                {payload.trajectory.likelyFailureBoundary && (
                  <p className={styles.note}>Likely failure boundary: {payload.trajectory.likelyFailureBoundary}</p>
                )}
                {payload.trajectory.steps.length === 0 ? (
                  <p className={styles.muted}>No execution events were recorded; the trajectory is empty rather than invented.</p>
                ) : (
                  <ol className={styles.stepList}>
                    {payload.trajectory.steps.map((step) => (
                      <li key={step.index} className={styles.stepItem}>
                        <span className={styles.stepIndex}>{step.index}.</span>
                        <span>
                          {step.summary}
                          {step.expected && step.observed && step.expected !== step.observed && (
                            <span className={styles.stepGap}> — expected: {step.expected}; observed: {step.observed}</span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
                {payload.missingTelemetry.length > 0 && (
                  <p className={styles.alert}>Missing telemetry: {payload.missingTelemetry.join(', ')}.</p>
                )}
              </div>

              <div className={styles.section}>
                <div className={styles.sectionHead}>
                  <h3 className={styles.sectionTitle}>Causal references</h3>
                  <span className={styles.meta}>{payload.hypotheses.length} finding(s)</span>
                </div>
                <ul className={styles.list}>
                  {payload.hypotheses.flatMap((hypothesis) => hypothesis.evidence.map((item, index) => (
                    <li key={`${hypothesis.id}:${item.ref.kind}:${item.ref.id}:${index}`} className={styles.itemCopy}>
                      <span className={styles.badge}>{item.ref.kind}</span> {item.observation}
                      <span className={styles.meta}> · {item.ref.id}</span>
                    </li>
                  )))}
                </ul>
                <dl className={styles.facts}>
                  <div className={styles.fact}><dt>Provider requests</dt><dd>{payload.boundaryLinks.providerRequestIds.length}</dd></div>
                  <div className={styles.fact}><dt>Context snapshots</dt><dd>{payload.boundaryLinks.contextSnapshotIds.join(', ') || 'none'}</dd></div>
                  <div className={styles.fact}><dt>Change sets</dt><dd>{payload.boundaryLinks.changeSetIds.join(', ') || 'none'}</dd></div>
                  <div className={styles.fact}><dt>Taxonomy</dt><dd>{payload.taxonomyVersion}</dd></div>
                </dl>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** Browser conversation view: context manifests and browser VFS changes. */
export function OperationalInspectorSections({
  conversationId,
  tab,
  timeline,
}: {
  conversationId: string;
  tab: OperationalTab;
  timeline: readonly { readonly id: string; readonly kind: string; readonly summary: string; readonly at?: number }[];
}): JSX.Element {
  const [browserManifests, setBrowserManifests] = useState<RequestRow[]>([]);
  const [serverRequests, setServerRequests] = useState<RequestRow[]>([]);
  const [browserChanges, setBrowserChanges] = useState<ChangeSetView[]>([]);
  const [serverChanges, setServerChanges] = useState<ChangeSetView[]>([]);
  const [revisions, setRevisions] = useState<{ readonly id: string; readonly parentRevisionId: string | null; readonly createdAt: number; readonly fileCount: number }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const rows: RequestRow[] = listBrowserContextRequests(conversationId).map((manifest) => ({
      requestId: manifest.identity.requestId,
      providerId: manifest.identity.providerId,
      modelId: manifest.identity.modelId,
      snapshotId: manifest.identity.snapshotId,
      status: manifest.status,
      createdAt: manifest.identity.createdAt,
      conversationId: manifest.identity.conversationId,
      manifest: manifest as unknown as ContextRequestManifestView,
    }));
    setBrowserManifests(rows);
    const localChanges = sandboxManager.listChangeSets(conversationId) as unknown as ChangeSetView[];
    setBrowserChanges(localChanges);
    setRevisions(
      sandboxManager.listRevisions(conversationId).map((revision) => ({
        id: revision.id,
        parentRevisionId: revision.parentRevisionId,
        createdAt: revision.createdAt,
        fileCount: Object.keys(revision.manifest.files).length,
      })),
    );
    // Server-persisted chat records may also exist for this conversation.
    const [contextResult, changeResult] = await Promise.all([
      apiClient.getConversationContextRequests(conversationId).catch(() => null),
      apiClient.getConversationChangeSets(conversationId).catch(() => null),
    ]);
    setServerRequests((contextResult?.requests ?? []).map(requestRowFromStored));
    setServerChanges(changeResult?.changeSets ?? []);
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load, tab]);

  useEffect(() => {
    return sandboxManager.subscribe((sessionId) => {
      if (sessionId === conversationId) void load();
    });
  }, [conversationId, load]);

  const mergedRequests = useMemo(() => {
    const byId = new Map<string, RequestRow>();
    for (const request of [...serverRequests, ...browserManifests]) byId.set(request.requestId, request);
    return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  }, [serverRequests, browserManifests]);

  const mergedChanges = useMemo(() => {
    const seen = new Set<string>();
    const out: { view: ChangeSetView; origin: 'browser' | 'server' }[] = [];
    for (const view of serverChanges) {
      if (seen.has(view.changeSet.id)) continue;
      seen.add(view.changeSet.id);
      out.push({ view, origin: 'server' });
    }
    for (const view of browserChanges) {
      if (seen.has(view.changeSet.id)) continue;
      seen.add(view.changeSet.id);
      out.push({ view, origin: 'browser' });
    }
    return out.sort((a, b) => b.view.changeSet.createdAt - a.view.changeSet.createdAt);
  }, [serverChanges, browserChanges]);

  const rollback = async (id: string, origin: 'browser' | 'server'): Promise<void> => {
    setBusy(id);
    setError(null);
    setMessage(null);
    try {
      if (origin === 'browser') {
        const result = sandboxManager.rollbackChangeSet(conversationId, id, { allowThreeWayMerge: true });
        setMessage(
          result.ok
            ? `Rollback complete${(result.mergedPaths ?? result.merged ?? []).length > 0 ? `; merged ${(result.mergedPaths ?? result.merged ?? []).length} newer text edit(s)` : ''}.`
            : `Rollback blocked (${result.code}): ${result.reason}${result.conflicts.length > 0 ? ` — ${result.conflicts.map((conflict) => `${conflict.path}: ${conflict.reason}`).join('; ')}` : ''}`,
        );
      } else {
        const result = await apiClient.rollbackChangeSet(id, true);
        setMessage(
          result.ok
            ? `Rollback complete${(result.mergedPaths ?? result.merged ?? []) && (result.mergedPaths ?? result.merged ?? []).length > 0 ? `; merged ${(result.mergedPaths ?? result.merged ?? []).length} newer text edit(s)` : ''}.`
            : `Rollback blocked (${result.code}): ${result.reason}`,
        );
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const serverAction = async (id: string, action: 'promote' | 'verifyPassed' | 'verifyFailed'): Promise<void> => {
    setBusy(id);
    setError(null);
    setMessage(null);
    try {
      if (action === 'promote') {
        const result = await apiClient.promoteChangeSet(id);
        setMessage(result.ok ? 'Changes promoted to the workspace.' : `Promotion refused (${result.code}): ${result.reason}`);
      } else {
        const passed = action === 'verifyPassed';
        await apiClient.verifyChangeSet(id, {
          build: passed ? 'passed' : 'failed',
          tests: passed ? 'passed' : 'failed',
          mandatoryPassed: passed,
        });
        setMessage(passed ? 'Verification recorded as passed.' : 'Verification recorded as failed.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.root}>
      {error && <p className={styles.alert} role="alert">{error}</p>}
      {message && <p className={styles.note} role="status">{message}</p>}

      {tab === 'context' && <ContextRequestsPanel requests={mergedRequests} />}

      {tab === 'changes' && (
        <>
          <div className={styles.section}>
            <div className={styles.sectionHead}>
              <h3 className={styles.sectionTitle}>Workspace revisions</h3>
              <span className={styles.meta}>{revisions.length} browser revision(s)</span>
            </div>
            {revisions.length === 0 ? (
              <p className={styles.muted}>No browser VFS revision has been captured yet for this conversation.</p>
            ) : (
              <ul className={styles.list}>
                {revisions.toReversed().slice(0, 8).map((revision) => (
                  <li key={revision.id} className={styles.itemCopy}>
                    <span className={styles.badge}>{revision.id}</span> {revision.fileCount} file(s)
                    {revision.parentRevisionId ? ` · parent ${revision.parentRevisionId}` : ' · baseline'} · {formatTime(revision.createdAt)}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {mergedChanges.length === 0 ? (
            <div className={styles.section}>
              <p className={styles.muted}>
                No workspace change set has been recorded for this conversation. Browser sandbox writes, shell commands,
                JavaScript and Python executions are captured as reversible change sets once they mutate files.
              </p>
            </div>
          ) : (
            mergedChanges.map(({ view, origin }) => (
              <ChangeSetCard
                key={view.changeSet.id}
                view={view}
                busy={busy === view.changeSet.id}
                origin={origin}
                onRollback={() => void rollback(view.changeSet.id, origin)}
                {...(origin === 'server'
                  ? {
                      onPromote: () => void serverAction(view.changeSet.id, 'promote'),
                      onVerifyPassed: () => void serverAction(view.changeSet.id, 'verifyPassed'),
                      onVerifyFailed: () => void serverAction(view.changeSet.id, 'verifyFailed'),
                    }
                  : {})}
              />
            ))
          )}
        </>
      )}

      {tab === 'evidence' && (
        <>
          <div className={styles.section}>
            <div className={styles.sectionHead}>
              <h3 className={styles.sectionTitle}>Recorded evidence</h3>
              <span className={styles.meta}>{timeline.length} event(s)</span>
            </div>
            {timeline.length === 0 ? (
              <p className={styles.muted}>No session evidence events are recorded yet.</p>
            ) : (
              <ol className={styles.stepList}>
                {[...timeline].slice(-60).map((event) => (
                  <li key={event.id} className={styles.stepItem}>
                    <span className={styles.stepIndex}>{event.kind}</span>
                    <span>{event.summary}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className={styles.section}>
            <p className={styles.muted}>
              Causal failure diagnosis is produced by Failure Intelligence for execution-kernel runs in Studio → Runs,
              using the journal, provider classifications, context manifests and change sets together. Browser-local
              runs show their context manifests and reversible changes here.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
