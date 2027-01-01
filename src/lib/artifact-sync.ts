/**
 * Bridge between the artifact detector and the Canvas.
 *
 * Assistant text is scanned when a turn settles; detected artifacts are added
 * once per message (later revisions become versions, not duplicates), and a
 * previewable artifact opens the Canvas automatically. Nothing here is
 * synthesized — only fences that actually exist in the answer are surfaced.
 */

import { detectArtifacts } from '../engine/artifact-detector';
import { useAppStore } from '../store';
import type { ArtifactType } from '../types/artifacts';

const PREVIEWABLE: ReadonlySet<ArtifactType> = new Set<ArtifactType>([
  'html',
  'svg',
  'mermaid',
  'react',
  'image',
  'pdf',
]);

export function isPreviewableArtifact(type: ArtifactType): boolean {
  return PREVIEWABLE.has(type);
}

export interface SyncArtifactsParams {
  conversationId: string;
  messageNodeId: string;
  text: string;
}

/**
 * Idempotent: re-syncing the same finished message after a reconnect adds no
 * duplicates and opens no extra panels when nothing changed.
 */
export function syncArtifactsFromText({
  conversationId,
  messageNodeId,
  text,
}: SyncArtifactsParams): string[] {
  if (!text.trim()) return [];
  const detected = detectArtifacts(text);
  if (detected.length === 0) return [];

  const created: string[] = [];
  let shouldOpen = false;

  for (const artifact of detected) {
    const store = useAppStore.getState();
    let existingId: string | null = null;
    let unchanged = false;
    for (const candidate of store.artifacts.values()) {
      if (
        candidate.conversationId === conversationId &&
        candidate.messageNodeId === messageNodeId &&
        candidate.title === artifact.title &&
        candidate.type === artifact.type
      ) {
        existingId = candidate.id;
        unchanged =
          candidate.versions[candidate.versions.length - 1]?.content === artifact.content;
        break;
      }
    }
    // A file promoted from the sandbox was already registered with this exact
    // content. A run that echoes the file's code into its answer must not get a
    // second, text-sourced card for the same deliverable.
    if (!existingId) {
      const duplicate = [...store.artifacts.values()].some(
        (candidate) =>
          candidate.messageNodeId === messageNodeId &&
          candidate.source === 'sandbox' &&
          candidate.versions[candidate.versions.length - 1]?.content.trim() === artifact.content.trim(),
      );
      if (duplicate) continue;
    }

    if (existingId) {
      if (!unchanged) {
        store.updateArtifactContent(existingId, artifact.content, messageNodeId);
        if (isPreviewableArtifact(artifact.type)) shouldOpen = true;
      }
      continue;
    }

    const id = store.addArtifact({
      conversationId,
      messageNodeId,
      type: artifact.type,
      title: artifact.title,
      language: artifact.language,
      content: artifact.content,
    });
    created.push(id);
    if (isPreviewableArtifact(artifact.type)) shouldOpen = true;
  }

  if (shouldOpen) {
    useAppStore.getState().setCanvasOpen(true);
  }
  return created;
}
