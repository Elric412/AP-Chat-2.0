/**
 * Artifact delivery
 *
 * The single funnel between an execution event and the card the user sees.
 *
 * Registration, reference attachment, ref resolution and download all live
 * here so the streaming pipeline, the sandbox promotion path and the message UI
 * cannot disagree about which file a card refers to. Nothing here invents a
 * file: an artifact only exists if a path and its content arrived from a real
 * write or from the durable store.
 */

import { useAppStore } from '../store';
import { putMessage } from '../db/messages-repo';
import type { Artifact, ArtifactType } from '../types/artifacts';
import {
  MIME_BY_EXT,
  artifactByteLength,
  artifactDataUrl,
  base64ToBytes,
  classifyArtifactFile,
  extensionOf,
  fileNameOf,
  normalizeArtifactPath,
} from './artifact-file';

export interface ArtifactRegistration {
  conversationId: string;
  messageNodeId: string;
  path: string;
  content: string;
  type?: ArtifactType;
  language?: string;
  mimeType?: string;
  size?: number;
  encoding?: 'utf8' | 'base64';
  externalId?: string;
  activate?: boolean;
}

/**
 * Register a produced file and return its local artifact id. Repeated
 * registrations of the same path update one artifact instead of stacking cards.
 */
export function registerArtifact(input: ArtifactRegistration): string | null {
  const path = normalizeArtifactPath(input.path);
  if (!path || input.content == null) return null;
  const classified = classifyArtifactFile(path);
  const type = input.type ?? classified?.type ?? 'code';
  const encoding = input.encoding ?? (classified?.binary ? 'base64' : 'utf8');
  const mimeType = input.mimeType ?? classified?.mimeType ?? MIME_BY_EXT[extensionOf(path)] ?? 'text/plain';
  const size = input.size ?? artifactByteLength(input.content, encoding);

  return useAppStore.getState().upsertSandboxArtifact({
    conversationId: input.conversationId,
    messageNodeId: input.messageNodeId,
    path,
    content: input.content,
    type,
    language: input.language ?? classified?.language,
    fileName: fileNameOf(path),
    mimeType,
    size,
    encoding,
    externalId: input.externalId,
    activate: input.activate,
  });
}

/**
 * Attach artifacts to the assistant message that produced them. Idempotent:
 * a replayed event, a reconnect or a re-render adds nothing twice.
 */
export function attachArtifactRefs(messageNodeId: string, ids: Array<string | null | undefined>): void {
  if (!messageNodeId) return;
  const refs = ids.filter((id): id is string => Boolean(id));
  if (refs.length === 0) return;

  let changed = false;
  useAppStore.setState((state) => {
    const node = state.messageMap.get(messageNodeId);
    if (!node) return;
    if (!node.artifactRefs) node.artifactRefs = [];
    for (const id of refs) {
      if (!node.artifactRefs.includes(id)) {
        node.artifactRefs.push(id);
        changed = true;
      }
    }
    if (changed) node._clock += 1;
  });

  if (changed) {
    const node = useAppStore.getState().messageMap.get(messageNodeId);
    if (node) void putMessage(node);
  }
}

export function resolveArtifactRef(ref: string): Artifact | null {
  return useAppStore.getState().resolveArtifactRef(ref);
}

/**
 * Message refs → artifacts, in registration order, without duplicates.
 * `source` lets a component resolve against the map it already subscribed to,
 * so a repaint depends on that map rather than on an implicit store read.
 */
export function resolveArtifactRefs(
  refs: readonly string[] | undefined,
  source?: ReadonlyMap<string, Artifact>,
): Artifact[] {
  if (!refs || refs.length === 0) return [];
  const lookup = (ref: string): Artifact | null => {
    if (!source) return resolveArtifactRef(ref);
    const direct = source.get(ref);
    if (direct) return direct;
    for (const candidate of source.values()) {
      if (candidate.externalId === ref) return candidate;
    }
    return null;
  };
  const seen = new Set<string>();
  const out: Artifact[] = [];
  for (const ref of refs) {
    const artifact = lookup(ref);
    if (!artifact || seen.has(artifact.id)) continue;
    seen.add(artifact.id);
    out.push(artifact);
  }
  return out;
}

/** Refs the client has no record of — e.g. a message reloaded on a new device. */
export function unresolvedArtifactRefs(refs: readonly string[] | undefined): string[] {
  if (!refs || refs.length === 0) return [];
  return refs.filter((ref) => !resolveArtifactRef(ref));
}

/**
 * Fetch artifacts this client is missing from the durable store and register
 * them locally. A failure is not fatal: the card reports itself unavailable
 * rather than linking nowhere.
 */
export async function hydrateArtifactRefs(refs: readonly string[]): Promise<number> {
  const missing = unresolvedArtifactRefs(refs);
  if (missing.length === 0) return 0;
  const { apiClient } = await import('./api-client');
  let loaded = 0;
  for (const ref of missing) {
    try {
      const record = await apiClient.getArtifact(ref);
      if (!record || !record.content || !record.title) continue;
      const id = registerArtifact({
        conversationId: record.conversationId ?? '',
        messageNodeId: record.messageNodeId ?? '',
        path: record.path ?? record.title,
        content: record.content,
        type: record.type as ArtifactType | undefined,
        language: record.language,
        mimeType: record.mimeType,
        size: record.size,
        encoding: record.encoding === 'base64' ? 'base64' : 'utf8',
        externalId: ref,
      });
      if (id) loaded++;
    } catch {
      // Offline or the record is gone; the delivery UI says so plainly.
    }
  }
  return loaded;
}

/**
 * The final message replaces the streaming placeholder. Server refs and the
 * refs already attached locally describe the same files; keep both, mapped to
 * local ids, and never duplicate.
 */
export function mergeCompletedArtifactRefs(
  existing: readonly string[] = [],
  incoming: readonly string[] = [],
): string[] {
  const merged: string[] = [];
  const add = (ref: string) => {
    if (!ref) return;
    const id = resolveArtifactRef(ref)?.id ?? ref;
    if (!merged.includes(id)) merged.push(id);
  };
  for (const ref of existing) add(ref);
  for (const ref of incoming) add(ref);
  return merged;
}

/**
 * Files written before a run failed are real, but the task that produced them
 * did not finish. The card says so instead of implying success.
 */
export function markArtifactsIncomplete(messageNodeId: string): void {
  useAppStore.getState().markArtifactsIncomplete(messageNodeId);
}

/** The assistant message whose card should show this artifact, if any. */
export function artifactOwnerMessageIds(conversationId: string): string[] {
  const ids = new Set<string>();
  for (const artifact of useAppStore.getState().artifacts.values()) {
    if (artifact.conversationId === conversationId) ids.add(artifact.messageNodeId);
  }
  return [...ids];
}

export function artifactDisplayName(artifact: Artifact): string {
  return artifact.fileName || fileNameOf(artifact.sandboxPath || artifact.title);
}

export function artifactFormatLabel(artifact: Artifact): string {
  const ext = extensionOf(artifact.fileName || artifact.sandboxPath || artifact.title);
  if (ext) return ext.toUpperCase();
  const labels: Record<string, string> = {
    code: 'Code', markdown: 'Markdown', html: 'HTML', svg: 'SVG',
    table: 'Table', mermaid: 'Diagram', latex: 'LaTeX', react: 'React',
    image: 'Image', pdf: 'PDF', archive: 'Archive',
  };
  return labels[artifact.type] ?? 'File';
}

export function artifactContent(artifact: Artifact): string | null {
  return artifact.versions[artifact.activeVersionIndex]?.content ?? null;
}

/** A file needs an extension; a fenced block's title often has none. */
function extensionForArtifact(artifact: Artifact): string {
  if (artifact.type === 'html') return 'html';
  if (artifact.type === 'svg') return 'svg';
  if (artifact.type === 'markdown') return 'md';
  if (artifact.type === 'table') return 'csv';
  if (artifact.type === 'mermaid') return 'mmd';
  if (artifact.type === 'latex') return 'tex';
  if (artifact.type === 'react') return 'tsx';
  if (artifact.type === 'pdf') return 'pdf';
  const byLanguage: Record<string, string> = {
    python: 'py', typescript: 'ts', javascript: 'js', json: 'json', css: 'css',
    bash: 'sh', sql: 'sql', yaml: 'yaml', xml: 'xml',
  };
  return byLanguage[artifact.language ?? ''] ?? 'txt';
}

/** `data:` URL for an image artifact, or null when there is nothing to show. */
export function artifactImageUrl(artifact: Artifact): string | null {
  if (artifact.type !== 'image' && artifact.type !== 'svg') return null;
  const content = artifactContent(artifact);
  if (content == null) return null;
  if (artifact.type === 'svg') {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`;
  }
  return artifactDataUrl(content, artifact.mimeType || 'image/png');
}

/**
 * Save the artifact exactly as produced: the original filename, the right
 * MIME, and the decoded bytes (binaries are stored base64).
 */
export function downloadArtifact(artifact: Artifact): boolean {
  const content = artifactContent(artifact);
  if (content == null) return false;
  if (typeof document === 'undefined') return false;

  const baseName = artifactDisplayName(artifact);
  const name = extensionOf(baseName) ? baseName : `${baseName}.${extensionForArtifact(artifact)}`;
  const mime = artifact.mimeType || MIME_BY_EXT[extensionOf(name)] || 'text/plain';
  const bytes = artifact.encoding === 'base64'
    ? base64ToBytes(content)
    : new TextEncoder().encode(content);
  // `bytes` is a fresh view over a plain ArrayBuffer; TS widens Uint8Array to
  // ArrayBufferLike, which BlobPart rejects.
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
