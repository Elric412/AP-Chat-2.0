/**
 * ArtifactDelivery
 *
 * The result of a task, presented as what it is: finished files the user can
 * preview or download. Rendered at the end of an assistant reply, outside the
 * execution timeline — the timeline explains how the work happened, this shows
 * what it produced.
 *
 * A card's actions always act on a registered artifact with real content. A ref
 * this client cannot resolve is fetched once from the durable store; if that
 * fails the row says the file is unavailable instead of offering a dead link.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Download, Eye, FileArchive, FileCode2, FileImage,
  FileSpreadsheet, FileText, Loader2,
} from 'lucide-react';
import type { MessageNode } from '../../types/messages';
import type { Artifact, ArtifactType } from '../../types/artifacts';
import { useAppStore } from '../../store';
import {
  artifactDisplayName,
  artifactFormatLabel,
  artifactImageUrl,
  downloadArtifact,
  hydrateArtifactRefs,
  resolveArtifactRefs,
  unresolvedArtifactRefs,
} from '../../lib/artifact-delivery';
import { formatFileSize } from '../../lib/artifact-file';
import { soundManager } from '../../lib/sound';
import styles from './ArtifactDelivery.module.css';

/** Long results stay scannable: the rest is one click away, not a wall. */
const MAX_VISIBLE = 5;

const TYPE_ICONS: Record<ArtifactType, typeof FileText> = {
  code: FileCode2,
  markdown: FileText,
  svg: FileImage,
  html: FileCode2,
  table: FileSpreadsheet,
  mermaid: FileText,
  latex: FileText,
  react: FileCode2,
  image: FileImage,
  pdf: FileText,
  archive: FileArchive,
};

function openPreview(artifact: Artifact): void {
  const store = useAppStore.getState();
  store.setActiveArtifact(artifact.id);
  store.setCanvasOpen(true);
  soundManager.play('ui.select');
}

function saveArtifact(artifact: Artifact): void {
  if (downloadArtifact(artifact)) {
    soundManager.play('action.success');
    return;
  }
  useAppStore.getState().addToast({
    type: 'warning',
    title: 'That file is no longer available to download',
    dismissible: true,
    duration: 4000,
  });
}

function ArtifactCard({ artifact }: { artifact: Artifact }): JSX.Element {
  const name = artifactDisplayName(artifact);
  const format = artifactFormatLabel(artifact);
  const size = formatFileSize(artifact.size);
  const thumbnail = artifactImageUrl(artifact);
  const Icon = TYPE_ICONS[artifact.type] ?? FileText;
  const canPreview = artifact.type !== 'archive' && artifactContentExists(artifact);

  return (
    <li className={styles.card} data-incomplete={artifact.incomplete ? 'true' : undefined}>
      <span className={styles.tile} data-type={artifact.type} aria-hidden="true">
        {thumbnail
          ? <img className={styles.thumb} src={thumbnail} alt="" loading="lazy" decoding="async" />
          : <Icon size={16} />}
      </span>

      <span className={styles.info}>
        <span className={styles.name} title={name}>{name}</span>
        <span className={styles.meta}>
          <span className={styles.format}>{format}</span>
          {size && (
            <>
              <span className={styles.sep} aria-hidden="true">·</span>
              <span className={styles.size}>{size}</span>
            </>
          )}
          {artifact.incomplete && (
            <span className={styles.incomplete} title="Saved before the task stopped">
              Incomplete
            </span>
          )}
        </span>
      </span>

      <span className={styles.actions}>
        {canPreview && (
          <button
            type="button"
            className={styles.previewBtn}
            onClick={() => openPreview(artifact)}
            aria-label={`Preview ${name}`}
          >
            <Eye size={13} aria-hidden="true" />
            <span className={styles.previewLabel}>Preview</span>
          </button>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          onClick={() => saveArtifact(artifact)}
          aria-label={`Download ${name}`}
          title={`Download ${name}`}
        >
          <Download size={14} aria-hidden="true" />
        </button>
      </span>
    </li>
  );
}

function artifactContentExists(artifact: Artifact): boolean {
  return artifact.versions[artifact.activeVersionIndex]?.content != null;
}

function PendingCard({ label }: { label: string }): JSX.Element {
  return (
    <li className={styles.card} data-state="pending" aria-hidden="true">
      <span className={styles.tile} data-type="code">
        <Loader2 size={15} className={styles.spinner} />
      </span>
      <span className={styles.info}>
        <span className={styles.name}>{label}</span>
        <span className={styles.meta}>Loading file…</span>
      </span>
    </li>
  );
}

function UnavailableCard(): JSX.Element {
  return (
    <li className={styles.card} data-state="unavailable">
      <span className={styles.tile} data-type="unavailable">
        <AlertCircle size={15} />
      </span>
      <span className={styles.info}>
        <span className={styles.name}>File unavailable</span>
        <span className={styles.meta}>The stored file could not be loaded. Ask the assistant to recreate it.</span>
      </span>
    </li>
  );
}

export function ArtifactDelivery({ message }: { message: MessageNode }): JSX.Element | null {
  const refs = message.artifactRefs;
  const artifacts = useAppStore((s) => s.artifacts);
  const refsKey = (refs ?? []).join('|');

  const resolved = useMemo(
    () => resolveArtifactRefs(refs, artifacts),
    [refs, artifacts],
  );

  const [hydrating, setHydrating] = useState(false);
  const [unavailableCount, setUnavailableCount] = useState(0);
  const attempted = useRef<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!refsKey) return;
    const pending = unresolvedArtifactRefs(refsKey.split('|')).filter(
      (ref) => ref && !attempted.current.has(ref),
    );
    if (pending.length === 0) return;
    for (const ref of pending) attempted.current.add(ref);

    let cancelled = false;
    setHydrating(true);
    void hydrateArtifactRefs(pending)
      .catch(() => 0)
      .then(() => {
        if (cancelled) return;
        setHydrating(false);
        const stillMissing = pending.filter(
          (ref) => !useAppStore.getState().resolveArtifactRef(ref),
        ).length;
        setUnavailableCount(stillMissing);
      });
    return () => { cancelled = true; };
  }, [refsKey]);

  if (!refsKey) return null;

  const visible = expanded ? resolved : resolved.slice(0, MAX_VISIBLE);
  const hiddenCount = resolved.length - visible.length;
  const pendingCount = hydrating ? Math.max(0, unresolvedArtifactRefs(refs).length) : 0;
  const unavailable = hydrating ? 0 : Math.max(unavailableCount, unresolvedArtifactRefs(refs).length);

  if (resolved.length === 0 && pendingCount === 0 && unavailable === 0) return null;

  return (
    <div className={styles.delivery} data-streaming={message.status === 'streaming' ? 'true' : undefined}>
      <span className={styles.srOnly}>Delivered files</span>
      <ul className={styles.list} role="list">
        {visible.map((artifact) => (
          <ArtifactCard key={artifact.id} artifact={artifact} />
        ))}
        {Array.from({ length: Math.min(pendingCount, 2) }).map((_, index) => (
          <PendingCard key={`pending-${index}`} label="Preparing file" />
        ))}
        {Array.from({ length: Math.min(unavailable, 3) }).map((_, index) => (
          <UnavailableCard key={`missing-${index}`} />
        ))}
      </ul>

      {hiddenCount > 0 && (
        <button
          type="button"
          className={styles.moreBtn}
          onClick={() => setExpanded(true)}
          aria-expanded={false}
        >
          Show {hiddenCount} more {hiddenCount === 1 ? 'file' : 'files'}
        </button>
      )}
      {expanded && resolved.length > MAX_VISIBLE && (
        <button
          type="button"
          className={styles.moreBtn}
          onClick={() => setExpanded(false)}
          aria-expanded
        >
          Show fewer
        </button>
      )}
    </div>
  );
}
