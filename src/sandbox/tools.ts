/**
 * LLM-Callable Sandbox Tools
 *
 * Dispatch for the sandbox toolset. The *definitions* live in the single
 * authoritative registry (`src/tools/registry.ts`) and are re-exported here so
 * every provider schema, prompt, and executor reads the same contract.
 *
 * File reads, writes and edits go through `src/tools/file-ops.ts` so this
 * surface and the server executor behave identically (same path rule, same
 * bounded read, same atomic edit semantics).
 */

import type { ToolCall, ToolResult } from '../types/messages';
import { sandboxManager } from './manager';
import { promoteSandboxFiles } from './artifact-promotion';
import { useAppStore } from '../store';
import type { SandboxFile } from './types';
import { createUnifiedDiff } from '../engine/unified-diff';
import { viewFileWindow } from '../tools/file-window';
import {
  applyFileEdits,
  binaryFileReason,
  byteLength,
  clipText,
  describeEdits,
  normalizeVirtualPath,
  parseEditList,
  readFilePayload,
  summarizeWrite,
} from '../tools/file-ops';
import type { SandboxExecutionResult, SandboxLanguage } from './types';
import { captureIntent, verifyIntent } from '../agent/intent-integrity';
import { applyEditHookProposals, harnessEvent, harnessHooks } from '../harness/wiring';
import { contentRevision } from '../tools/file-ops';
import { dedupKeyFor, getReadLedger, type ReadLedger } from '../tools/read-ledger';
import { recordToolReliability, toolReliabilityFlags } from '../diagnostics/tool-reliability';
import { pathSuggestionHint } from '../tools/path-suggest';
import { browserPatchStore } from '../harness/wiring';
import { exactEditOperation } from '../harness/patch-engine';

/**
 * Intent-to-execution check at the sandbox boundary.
 *
 * The canonical call was validated before dispatch; this compares the payload
 * the dispatcher actually built with it. A field the executor is allowed to
 * derive (a normalized path, a defaulted MIME type) must be declared; anything
 * else that changed is refused instead of executed.
 */
function intentMismatch(
  tool: string,
  canonical: Record<string, unknown>,
  payload: Record<string, unknown>,
  declaredTransformations: string[],
): string | null {
  const envelope = captureIntent(tool, canonical);
  const check = verifyIntent(envelope, { toolName: tool, arguments: payload }, { declaredTransformations });
  if (check.ok) return null;
  const mode = toolReliabilityFlags().integrity;
  recordToolReliability({ stage: 'integrity', status: 'mismatch', tool, surface: 'browser', refused: mode === 'enforce' });
  // `observe` measures the drift without changing behaviour; `off` is the kill switch.
  return mode === 'enforce' ? (check.message ?? 'intent_execution_mismatch') : null;
}

function ledger(): ReadLedger {
  return getReadLedger();
}

export {
  SANDBOX_TOOL_NAMES,
  SANDBOX_TOOL_DEFINITIONS,
  type SandboxToolName,
  isSandboxToolName as isSandboxTool,
} from '../tools/registry';

/**
 * Why a path cannot be read, naming the boundary that was actually hit.
 *
 * `readFile` returns null both for "this chat has no sandbox session yet" and
 * for "that path does not exist", so the old error said "File not found" for a
 * filesystem that had simply never been created — and for the user's real
 * project files, which the sandbox never contains. The model then retried the
 * same read. Name the real boundary and list what does exist, so one retry can
 * recover instead of repeating the failure.
 */
function unreadablePath(conversationId: string, path: string): string {
  if (!sandboxManager.getSession(conversationId)) {
    return `No sandbox session exists in this chat yet, so "${path}" cannot be read. The sandbox filesystem starts empty and does not contain the user's project files: create the file with write_file (or run_code) first, then read it.`;
  }
  const files = sandboxManager.listFiles(conversationId).map((file) => file.path);
  const existing = files.length > 0 ? files.slice(0, 25).join(', ') : '(none) — the sandbox filesystem is empty';
  const hint = pathSuggestionHint(path, files);
  return `"${path}" is not in this chat's sandbox filesystem.${hint} Existing files: ${existing}. Use list_files for the full list, or write_file to create it.`;
}

function fileByPath(conversationId: string, path: string): SandboxFile | undefined {
  return sandboxManager.listFiles(conversationId).find((file) => file.path === path);
}

/** Promote the written file to the Canvas so the user sees the actual output. */
function surfaceFile(conversationId: string, messageNodeId: string | undefined, path: string): boolean {
  const promoted = promoteSandboxFiles(conversationId, messageNodeId ?? '', [path]);
  if (promoted.length > 0) {
    useAppStore.setState((s) => { s.canvasOpen = true; });
    return true;
  }
  return false;
}

/**
 * Dispatch a sandbox tool call. `conversationId` is required because
 * each conversation maps 1:1 to a sandbox session.
 */
export async function dispatchSandboxTool(
  call: ToolCall,
  conversationId: string,
  messageNodeId?: string,
): Promise<ToolResult> {
  const started = Date.now();
  const result = await dispatchSandboxToolInner(call, conversationId, messageNodeId);
  recordToolReliability({
    stage: 'execution',
    status: result.isError ? 'failed' : 'succeeded',
    tool: call.toolName,
    surface: 'browser',
    durationMs: Date.now() - started,
    bytes: typeof result.output === 'string' ? result.output.length : undefined,
  });
  return result;
}

async function dispatchSandboxToolInner(
  call: ToolCall,
  conversationId: string,
  messageNodeId?: string,
): Promise<ToolResult> {
  try {
    switch (call.toolName) {
      case 'run_code': {
        const language = String(call.arguments.language ?? 'python') as SandboxLanguage;
        const code = String(call.arguments.code ?? '');
        const stdin = typeof call.arguments.stdin === 'string' ? (call.arguments.stdin as string) : undefined;
        const mismatch = intentMismatch('run_code', call.arguments, { language, code, stdin }, ['stdin']);
        if (mismatch) return { toolCallId: call.id, output: { error: mismatch }, isError: true };
        const result: SandboxExecutionResult = await sandboxManager.execute({
          sessionId: conversationId,
          language,
          code,
          stdin,
        });
        return {
          toolCallId: call.id,
          output: summarizeExecution(result),
          isError: result.status !== 'success',
        };
      }
      case 'run_shell': {
        const command = String(call.arguments.command ?? '');
        const mismatch = intentMismatch('run_shell', call.arguments, { command }, []);
        if (mismatch) return { toolCallId: call.id, output: { error: mismatch }, isError: true };
        const result = await sandboxManager.runShell(conversationId, command);
        return { toolCallId: call.id, output: summarizeExecution(result), isError: result.status !== 'success' };
      }
      case 'install_package': {
        const raw = call.arguments.packages;
        const packages = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
        const result = await sandboxManager.installPackages(conversationId, packages);
        return { toolCallId: call.id, output: summarizeExecution(result), isError: result.status !== 'success' };
      }
      case 'view_file': {
        const pathCheck = normalizeVirtualPath(call.arguments.path);
        if (!pathCheck.ok) {
          return { toolCallId: call.id, output: { error: pathCheck.error }, isError: true };
        }
        const text = sandboxManager.readFile(conversationId, pathCheck.path);
        if (text === null) {
          return { toolCallId: call.id, output: { error: unreadablePath(conversationId, pathCheck.path) }, isError: true };
        }
        const binary = binaryFileReason(text);
        if (binary) {
          return {
            toolCallId: call.id,
            output: { error: `"${pathCheck.path}" is not a text file (${binary}). Inspect it with run_code instead.` },
            isError: true,
          };
        }
        const view = viewFileWindow(text, pathCheck.path, call.arguments.offset, call.arguments.limit);
        if (!view.isError) {
          const totalLines = text.length === 0 ? 0 : text.split('\n').length;
          const header = /lines (\d+)-(\d+) of (\d+)/.exec(view.output);
          const startLine = header ? Number(header[1]) : 1;
          const endLine = header ? Number(header[2]) : totalLines;
          const clipped = /line truncated at/.test(view.output);
          ledger().record(conversationId, {
            path: pathCheck.path,
            revision: contentRevision(text),
            startLine,
            endLine,
            totalLines,
            bytes: byteLength(text),
            lineTruncated: clipped,
            complete: !clipped && startLine === 1 && endLine >= totalLines,
            mode: 'numbered',
            callId: call.id,
            at: Date.now(),
          });
        }
        return { toolCallId: call.id, output: view.output, isError: view.isError };
      }
      case 'read_file': {
        const pathCheck = normalizeVirtualPath(call.arguments.path);
        if (!pathCheck.ok) {
          return { toolCallId: call.id, output: { error: pathCheck.error }, isError: true };
        }
        const text = sandboxManager.readFile(conversationId, pathCheck.path);
        if (text === null) {
          return { toolCallId: call.id, output: { error: unreadablePath(conversationId, pathCheck.path) }, isError: true };
        }
        const read = readFilePayload(text, pathCheck.path, call.arguments.offset, call.arguments.limit);
        if (!read.ok) {
          return { toolCallId: call.id, output: { error: read.error }, isError: true };
        }
        const payload = read.payload;
        ledger().record(conversationId, {
          path: payload.path,
          revision: payload.revision ?? contentRevision(text),
          startLine: payload.startLine,
          endLine: payload.endLine,
          totalLines: payload.totalLines,
          bytes: payload.bytes,
          lineTruncated: payload.lineTruncated === true,
          complete: !payload.truncated,
          mode: 'exact',
          callId: call.id,
          at: Date.now(),
        });
        // A repeated identical window may answer with a pointer only while the
        // first answer is still in the transcript. The second repeat returns
        // the content again, so a retry can never be trapped on a stub.
        const key = dedupKeyFor({
          conversationId,
          path: payload.path,
          revision: payload.revision ?? '',
          startLine: payload.startLine,
          endLine: payload.endLine,
          mode: 'exact',
        });
        if (toolReliabilityFlags().dedup && ledger().claimDedup(key)) {
          recordToolReliability({ stage: 'read', status: 'deduplicated', tool: 'read_file', surface: 'browser', bytes: payload.content.length });
          return {
            toolCallId: call.id,
            output: {
              path: payload.path,
              revision: payload.revision,
              deduplicated: true,
              message: `Identical to the ${payload.path} read just above (revision ${payload.revision}). Use that content; read again if it is no longer visible.`,
            },
            isError: false,
          };
        }
        return { toolCallId: call.id, output: { ...payload }, isError: false };
      }
      case 'write_file': {
        const pathCheck = normalizeVirtualPath(call.arguments.path);
        if (!pathCheck.ok) {
          return { toolCallId: call.id, output: { error: pathCheck.error }, isError: true };
        }
        const path = pathCheck.path;
        const content = String(call.arguments.content ?? '');
        const mismatch = intentMismatch('write_file', call.arguments, {
          path,
          content,
          mimeType: call.arguments.mimeType,
          overwrite: call.arguments.overwrite,
          expected_revision: call.arguments.expected_revision,
        }, ['path', 'mimetype', 'overwrite', 'expected_revision']);
        if (mismatch) return { toolCallId: call.id, output: { error: mismatch }, isError: true };
        // A rewrite must not relabel a markdown/JSON/image file text/plain: keep
        // the stored MIME type unless the call explicitly changes it.
        const existingFile = fileByPath(conversationId, path);
        const mimeType = typeof call.arguments.mimeType === 'string'
          ? (call.arguments.mimeType as string)
          : existingFile?.mimeType ?? 'text/plain';
        // Read the previous bytes BEFORE writing so the diff describes the
        // real change. A missing file is an addition, not an empty diff.
        const previous = sandboxManager.readFile(conversationId, path);
        const summary = summarizeWrite(previous, content);
        if (summary.unchanged) {
          // Re-writing identical content is a no-op, not a new artifact
          // version. Saying so stops the model retrying it as if it failed.
          return {
            toolCallId: call.id,
            output: {
              path,
              bytes: summary.bytes,
              lines: summary.totalLines,
              revision: contentRevision(content),
              unchanged: true,
              message: `${path} already has exactly this content; nothing was written.`,
            },
            isError: false,
          };
        }
        const ledgerMode = toolReliabilityFlags().readLedger;
        const decision = ledgerMode === 'off' ? { ok: true as const } : ledger().checkMutation({
          conversationId,
          path,
          currentRevision: previous === null ? '' : contentRevision(previous),
          fileExists: previous !== null,
          existingIsEmpty: previous === null || previous.length === 0,
          mode: 'write',
          expectedRevision: call.arguments.expected_revision,
          overwrite: call.arguments.overwrite,
        });
        if (!decision.ok && ledgerMode === 'enforce') {
          recordToolReliability({ stage: 'execution', status: 'rejected', tool: 'write_file', surface: 'browser', refused: true, categories: [decision.code] });
          return { toolCallId: call.id, output: { error: decision.message, code: decision.code }, isError: true };
        }
        const f = sandboxManager.writeFile(conversationId, path, content, mimeType);
        // The model authored every byte it just wrote, so it has observed the
        // whole new revision: a later full rewrite needs no extra read. An edit
        // does not give that guarantee, so it only invalidates.
        ledger().record(conversationId, {
          path,
          revision: contentRevision(content),
          startLine: content.length === 0 ? 0 : 1,
          endLine: summary.totalLines,
          totalLines: summary.totalLines,
          bytes: summary.bytes,
          lineTruncated: false,
          complete: true,
          mode: 'exact',
          callId: call.id,
          at: Date.now(),
        });
        const diff = createUnifiedDiff(path, previous ?? '', content);
        const surfaced = surfaceFile(conversationId, messageNodeId, f.path);
        return {
          toolCallId: call.id,
          output: {
            path: f.path,
            bytes: f.bytes,
            lines: summary.totalLines,
            revision: contentRevision(content),
            created: summary.created,
            updated: !summary.created,
            deltaBytes: summary.deltaBytes,
            deltaLines: summary.deltaLines,
            changedFiles: [f.path],
            surfacedToUser: surfaced,
            ...(diff
              ? {
                  diff: diff.unified,
                  additions: diff.additions,
                  deletions: diff.deletions,
                  diffTruncated: diff.truncated,
                }
              : {}),
          },
          isError: false,
        };
      }
      case 'edit_file': {
        const pathCheck = normalizeVirtualPath(call.arguments.path);
        if (!pathCheck.ok) {
          return { toolCallId: call.id, output: { error: pathCheck.error }, isError: true };
        }
        const path = pathCheck.path;
        const edits = parseEditList(
          Array.isArray(call.arguments.edits)
            ? call.arguments.edits
            : [{ target: call.arguments.target, replacement: call.arguments.replacement }],
        );
        if (!edits.ok) {
          return { toolCallId: call.id, output: { error: `Edit rejected for ${path}: ${edits.error}` }, isError: true };
        }
        const existing = sandboxManager.readFile(conversationId, path);
        if (existing === null) {
          return { toolCallId: call.id, output: { error: unreadablePath(conversationId, path) }, isError: true };
        }
        // Compare the form the model actually sent: a single edit keeps its
        // top-level target/replacement, a batch keeps its edits array. Moving
        // one into the other is the executor's conversion, not the model's.
        const editPayload = Array.isArray(call.arguments.edits)
          ? { path, edits: call.arguments.edits, expected_revision: call.arguments.expected_revision }
          : { path, target: call.arguments.target, replacement: call.arguments.replacement, expected_revision: call.arguments.expected_revision };
        const mismatch = intentMismatch('edit_file', call.arguments, editPayload, ['path', 'expected_revision']);
        if (mismatch) return { toolCallId: call.id, output: { error: mismatch }, isError: true };
        const ledgerMode = toolReliabilityFlags().readLedger;
        const decision = ledgerMode === 'off' ? { ok: true as const } : ledger().checkMutation({
          conversationId,
          path,
          currentRevision: contentRevision(existing),
          fileExists: true,
          existingIsEmpty: existing.length === 0,
          mode: 'edit',
          expectedRevision: call.arguments.expected_revision,
        });
        if (!decision.ok && ledgerMode === 'enforce') {
          recordToolReliability({ stage: 'execution', status: 'rejected', tool: 'edit_file', surface: 'browser', refused: true, categories: [decision.code] });
          return { toolCallId: call.id, output: { error: decision.message, code: decision.code }, isError: true };
        }
        const hookOutcome = await harnessHooks().dispatch(harnessEvent('file.before_change', conversationId, conversationId, conversationId, { path }));
        if (hookOutcome.decision === 'deny') {
          return { toolCallId: call.id, output: { error: hookOutcome.failures[0]?.message ?? 'Change vetoed by a lifecycle hook.' }, isError: true };
        }
        const proposal = applyEditHookProposals({ path, edits: edits.edits, outcome: hookOutcome, parseEdits: (raw) => parseEditList(raw) });
        if (proposal.refused.length > 0) {
          return { toolCallId: call.id, output: { error: `Hook proposal refused: ${proposal.refused.join('; ')}` }, isError: true };
        }
        const engine = browserPatchStore(sandboxManager)(conversationId);
        let nextContent: string;
        try {
          const changeSet = engine.stage([
            exactEditOperation('edit', proposal.path, proposal.edits, typeof call.arguments.expected_revision === 'string' ? call.arguments.expected_revision : undefined),
          ]);
          engine.apply(changeSet);
          nextContent = sandboxManager.readFile(conversationId, path) ?? existing;
        } catch (err) {
          return { toolCallId: call.id, output: { error: `Edit rejected for ${path}:\n${err instanceof Error ? err.message : String(err)}` }, isError: true };
        }
        // Preserve the file's existing MIME type: an edit used to relabel every
        // file text/plain, which broke previews for markdown, JSON and images.
        const mimeType = fileByPath(conversationId, path)?.mimeType ?? 'text/plain';
        const f = sandboxManager.writeFile(conversationId, path, nextContent, mimeType);
        ledger().invalidate(conversationId, path);
        const diff = createUnifiedDiff(path, existing, nextContent);
        const surfaced = surfaceFile(conversationId, messageNodeId, f.path);
        return {
          toolCallId: call.id,
          output: {
            path: f.path,
            bytes: f.bytes,
            lines: nextContent.length === 0 ? 0 : nextContent.split('\n').length,
            revision: contentRevision(nextContent),
            changedFiles: [f.path],
            surfacedToUser: surfaced,
            message: `Edited ${path} with ${edits.edits.length} edits; ${path} now has ${byteLength(nextContent)} bytes.`,
            edits: edits.edits.map((edit) => ({ target: edit.target, replacement: edit.replacement })),
            ...(diff
              ? {
                  diff: diff.unified,
                  additions: diff.additions,
                  deletions: diff.deletions,
                  diffTruncated: diff.truncated,
                }
              : {}),
          },
          isError: false,
        };
      }
      case 'list_files': {
        const files = sandboxManager.listFiles(conversationId)
          .map((f) => ({ path: f.path, bytes: f.bytes, mimeType: f.mimeType, updatedAt: f.updatedAt }))
          .sort((a, b) => a.path.localeCompare(b.path));
        // An empty list is ambiguous: "nothing written yet" and "no sandbox
        // session" look identical, and only one of them is recoverable by
        // writing a file. Say which one this is.
        const note = sandboxManager.getSession(conversationId)
          ? undefined
          : 'No sandbox session exists in this chat yet, so the filesystem is empty. Create a file with write_file or run_code to start one.';
        return {
          toolCallId: call.id,
          output: note ? { files, count: files.length, note } : { files, count: files.length },
          isError: false,
        };
      }
      case 'reset_sandbox': {
        sandboxManager.reset(conversationId);
        return { toolCallId: call.id, output: { ok: true }, isError: false };
      }
      default:
        return { toolCallId: call.id, output: `Unknown sandbox tool: ${call.toolName}`, isError: true };
    }
  } catch (err) {
    return {
      toolCallId: call.id,
      output: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

/**
 * Compact, model-friendly summary of an execution.
 *
 * Every truncation is marked and counted. The previous version silently sliced
 * stdout at 4,000 characters on the browser execution path, so a model could
 * believe it had seen the end of a failing test log.
 */
export function summarizeExecution(r: SandboxExecutionResult, limit = 4000): Record<string, unknown> {
  const stdout = clipText(r.stdout, limit);
  const stderr = clipText(r.stderr, limit);
  const rich = r.outputs
    .filter((o) => o.kind === 'image' || o.kind === 'table' || o.kind === 'html')
    .map((o) => ({ kind: o.kind, ...(o.kind === 'table' ? { rows: Array.isArray(o.data) ? o.data.length : 0 } : {}) }));
  return {
    status: r.status,
    durationMs: r.durationMs,
    stdout: stdout.text,
    stderr: stderr.text,
    ...(stdout.truncated ? { stdoutTruncated: true, stdoutBytes: byteLength(r.stdout) } : {}),
    ...(stderr.truncated ? { stderrTruncated: true, stderrBytes: byteLength(r.stderr) } : {}),
    richOutputs: rich,
    changedFiles: r.changedFiles,
    error: r.error,
  };
}

/** Re-exported so the browser executor's imports stay on one module. */
export const clip = clipText;
