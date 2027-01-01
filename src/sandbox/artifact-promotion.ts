/**
 * Sandbox → Artifact promotion
 *
 * The point of the sandbox is to let the model *build* something the user can
 * see. When an execution writes files to the VFS, the files the user asked for
 * become artifacts (previewable, copyable, downloadable) and the scaffolding
 * does not.
 *
 * What counts as a deliverable is decided by `isDeliverableFile` — one rule
 * shared with the server and the cards — so a temp file, a log, a lockfile or a
 * dependency never turns into a card.
 */

import type { ArtifactType } from '../types/artifacts';
import { sandboxManager } from './manager';
import {
  classifyArtifactFile,
  rankDeliverable,
  selectDeliverables,
} from '../lib/artifact-file';
import { attachArtifactRefs, registerArtifact } from '../lib/artifact-delivery';

/** Kept for callers that only need to know whether a path is viewable. */
export function classifySandboxFile(path: string): { type: ArtifactType; language?: string } | null {
  const info = classifyArtifactFile(path);
  return info ? { type: info.type, language: info.language } : null;
}

/**
 * Promote the deliverables among `changedFiles` into the artifact store, attach
 * them to the assistant message, and return their artifact ids.
 *
 * The highest-ranked file (an `index.html` entry point, else the top of the
 * ranking) is activated so previewing it is one click.
 */
export function promoteSandboxFiles(
  conversationId: string,
  messageNodeId: string,
  changedFiles: string[],
): string[] {
  if (!changedFiles || changedFiles.length === 0) return [];

  const deliverables = selectDeliverables(changedFiles);
  if (deliverables.length === 0) return [];

  const primary = deliverables.reduce(
    (best, path) => (rankDeliverable(path) > rankDeliverable(best) ? path : best),
    deliverables[0]!,
  );
  const ids: string[] = [];

  for (const path of deliverables) {
    const info = classifyArtifactFile(path);
    if (!info) continue;

    const content = info.binary
      ? sandboxManager.readFileBase64(conversationId, path)
      : sandboxManager.readFile(conversationId, path);
    // Unreadable means unwritten: never advertise a file that is not there.
    if (content === null || content === undefined || content.length === 0) continue;

    const id = registerArtifact({
      conversationId,
      messageNodeId,
      path,
      content,
      type: info.type,
      language: info.language,
      mimeType: info.mimeType,
      encoding: info.binary ? 'base64' : 'utf8',
      activate: path === primary,
    });
    if (id) ids.push(id);
  }

  attachArtifactRefs(messageNodeId, ids);
  return ids;
}
