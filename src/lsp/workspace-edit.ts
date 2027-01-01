import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { fromFileUri, isPathInside, relativePosix } from './paths';
import { contentHash } from './document-store';
import type { WireValue } from './wire';

export const TextEditSchema = z.object({
  range: z.object({
    start: z.object({ line: z.number().int().min(0), character: z.number().int().min(0) }),
    end: z.object({ line: z.number().int().min(0), character: z.number().int().min(0) }),
  }),
  newText: z.string(),
});
export type TextEditValue = z.infer<typeof TextEditSchema>;

export const WorkspaceEditSchema = z.object({
  changes: z.record(z.string(), z.array(TextEditSchema)).optional(),
  documentChanges: z
    .array(
      z.union([
        z.object({
          textDocument: z.object({ uri: z.string(), version: z.number().nullable().optional() }),
          edits: z.array(TextEditSchema),
        }),
        z.object({ kind: z.literal('create'), uri: z.string(), options: z.unknown().optional() }),
        z.object({ kind: z.literal('rename'), oldUri: z.string(), newUri: z.string(), options: z.unknown().optional() }),
        z.object({ kind: z.literal('delete'), uri: z.string(), options: z.unknown().optional() }),
      ]),
    )
    .optional(),
});
export type WorkspaceEditValue = z.infer<typeof WorkspaceEditSchema>;

export interface StagedFileEdit {
  path: string;
  uri: string;
  expectedHash: string | null;
  edits: TextEditValue[];
}

export type StagedOperation =
  | { kind: 'edit'; edit: StagedFileEdit }
  | { kind: 'create'; path: string; uri: string }
  | { kind: 'rename'; path: string; newPath: string; oldUri: string; newUri: string }
  | { kind: 'delete'; path: string; uri: string };

export interface WorkspaceEditValidation {
  ok: boolean;
  operations: StagedOperation[];
  errors: string[];
}

export function validateWorkspaceEdit(raw: WireValue, root: string): WorkspaceEditValidation {
  const parsed = WorkspaceEditSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, operations: [], errors: ['edit is not a valid workspace edit'] };
  const errors: string[] = [];
  const operations: StagedOperation[] = [];
  const rootResolved = path.resolve(root);

  const checkUri = (uri: string): { absolute: string; rel: string } | null => {
    const absolute = fromFileUri(uri);
    if (!absolute) {
      errors.push(`edit target is not a file uri: ${uri.slice(0, 120)}`);
      return null;
    }
    if (!isPathInside(absolute, rootResolved)) {
      errors.push(`edit target escapes the workspace: ${uri.slice(0, 120)}`);
      return null;
    }
    const rel = relativePosix(rootResolved, absolute);
    if (!rel) {
      errors.push(`edit target escapes the workspace: ${uri.slice(0, 120)}`);
      return null;
    }
    return { absolute, rel };
  };

  const expectedHash = (absolute: string): string | null => {
    try {
      return contentHash(fs.readFileSync(absolute, 'utf8'));
    } catch {
      return null;
    }
  };

  if (parsed.data.changes) {
    for (const [uri, edits] of Object.entries(parsed.data.changes)) {
      const checked = checkUri(uri);
      if (!checked) continue;
      operations.push({ kind: 'edit', edit: { path: checked.rel, uri, expectedHash: expectedHash(checked.absolute), edits } });
    }
  }
  if (parsed.data.documentChanges) {
    for (const change of parsed.data.documentChanges) {
      if ('kind' in change && change.kind === 'create') {
        const checked = checkUri(change.uri);
        if (checked) operations.push({ kind: 'create', path: checked.rel, uri: change.uri });
      } else if ('kind' in change && change.kind === 'rename') {
        const from = checkUri(change.oldUri);
        const to = checkUri(change.newUri);
        if (from && to) operations.push({ kind: 'rename', path: from.rel, newPath: to.rel, oldUri: change.oldUri, newUri: change.newUri });
      } else if ('kind' in change && change.kind === 'delete') {
        const checked = checkUri(change.uri);
        if (checked) operations.push({ kind: 'delete', path: checked.rel, uri: change.uri });
      } else if ('textDocument' in change) {
        const checked = checkUri(change.textDocument.uri);
        if (checked) {
          operations.push({ kind: 'edit', edit: { path: checked.rel, uri: change.textDocument.uri, expectedHash: expectedHash(checked.absolute), edits: change.edits } });
        }
      }
    }
  }
  return { ok: errors.length === 0, operations, errors };
}

export function applyTextEditsToText(text: string, edits: TextEditValue[]): string {
  const lines = text.split('\n');
  const offsetOf = (pos: { line: number; character: number }): number => {
    let offset = 0;
    for (let i = 0; i < pos.line && i < lines.length; i += 1) offset += (lines[i]?.length ?? 0) + 1;
    const lineText = lines[pos.line] ?? '';
    return offset + Math.min(pos.character, lineText.length);
  };
  const sorted = [...edits].sort((a, b) => offsetOf(b.range.start) - offsetOf(a.range.start));
  let result = text;
  for (const edit of sorted) {
    const start = offsetOf(edit.range.start);
    const end = offsetOf(edit.range.end);
    result = result.slice(0, start) + edit.newText + result.slice(end);
  }
  return result;
}

// The wire boundary: validates a JSON value already decoded from the
// transport. Callers holding wire data must go through this entry point;
// validateWorkspaceEdit stays the internal, schema-parsing implementation.
export function validateWorkspaceEditJson(value: WireValue, root: string): WorkspaceEditValidation {
  return validateWorkspaceEdit(value, root);
}
