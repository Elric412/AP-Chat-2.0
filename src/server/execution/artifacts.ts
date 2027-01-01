/**
 * Run artifacts
 *
 * A run's deliverables are registered from the files it actually produced,
 * not from what the model remembered to say. Any tool that reports
 * `changedFiles` goes through here, so a website built with `write_file` and one
 * built by a shell command end up in the same place — and binary outputs are
 * stored base64 instead of being mangled by a UTF-8 read.
 *
 * Only deliverables are registered: `selectDeliverables` drops logs, caches,
 * lockfiles, dependency trees and temporary files.
 */

import { durableStore } from '../storage/durable-store';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import { classifyArtifactFile, selectDeliverables } from '../../lib/artifact-file';
import { uuidv7 } from '../../lib/uuid';
import type { DurableArtifact } from '../types';

export interface ProducedFilesInput {
  runId: string;
  conversationId: string;
  messageNodeId?: string;
  paths: string[];
}

/**
 * Register the deliverables among `paths` as durable artifacts. Re-writing a
 * file replaces its content and bumps its version instead of creating a second
 * artifact with the same name.
 */
export function registerProducedFiles({
  runId,
  conversationId,
  messageNodeId,
  paths,
}: ProducedFilesInput): DurableArtifact[] {
  const deliverables = selectDeliverables(paths ?? []);
  if (deliverables.length === 0) return [];

  const existing = durableStore.listArtifacts(undefined, conversationId);
  const produced: DurableArtifact[] = [];

  for (const relPath of deliverables) {
    const info = classifyArtifactFile(relPath);
    if (!info) continue;

    const content = info.binary
      ? serverSandbox.readFileBase64(conversationId, relPath)
      : serverSandbox.readFile(conversationId, relPath);
    if (content === null || content === undefined) continue;

    const previous = existing.find((artifact) => (artifact.path ?? artifact.title) === relPath);
    // The same bytes are already registered under this path: nothing changed,
    // and re-publishing would duplicate the card's version history.
    if (previous && previous.content === content) {
      produced.push(previous);
      continue;
    }

    const artifact: DurableArtifact = {
      id: previous?.id ?? uuidv7(),
      runId,
      conversationId,
      ...(messageNodeId ? { messageNodeId } : {}),
      type: info.type,
      title: relPath,
      path: relPath,
      content,
      language: info.language,
      mimeType: info.mimeType,
      size: serverSandbox.fileSize(conversationId, relPath) ?? undefined,
      encoding: info.binary ? 'base64' : 'utf8',
      version: (previous?.version ?? 0) + 1,
      createdAt: Date.now(),
    };
    durableStore.putArtifact(artifact);
    produced.push(artifact);
  }

  return produced;
}
