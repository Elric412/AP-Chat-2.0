/**
 * Tool Executor
 *
 * Manages tool definitions and dispatch. Includes web search and the
 * sandbox execution layer (Python/JS runners + VFS access).
 */

import type { ToolCall, ToolResult, WebSearchResult } from '../types/messages';
import type { ToolDefinition } from '../types/tools';
import { apiClient } from '../lib/api-client';
import { isServerApiAvailable } from '../adapters/provider-fetch';
import { clip, dispatchSandboxTool, isSandboxTool } from '../sandbox/tools';
import { sandboxManager } from '../sandbox/manager';
import { promoteSandboxFiles } from '../sandbox/artifact-promotion';
import type { SandboxExecutionResult, SandboxLanguage } from '../sandbox/types';
import { routeExecution } from '../agent/topology/relay';
import type { ExecutionIntent } from '../agent/topology/types';
import { useAppStore } from '../store';
import { allToolDefinitions, getToolDefinition, getToolSpec, selectTools } from '../tools/registry';
import { filterToolsByProfile } from '../profiles/enforcement';
import { authorizeToolDispatch } from '../execution/tool-authority';
import type { ResolvedExecutionContract } from '../execution/contract';
import type { EffectiveProfile } from '../profiles/types';
import { executePluginTool, isPluginTool } from '../plugin/runtime';
import { executePluginControlTool } from '../plugin/tool';
import { normalizeAndValidateToolCall } from '../agent/validate';
import { recordToolReliability } from '../diagnostics/tool-reliability';
import { memoryServiceFor } from '../memory/palimpsest/browser-service';
import { executeMemoryServiceTool } from '../memory/tools-v2';
import { applyMemoryPolicy } from '../memory/memory-service';
import { readSpilledOutput } from '../tools/spill';
import { parseArchiveQueryArgs, restoreArchivedContext } from '../context/archive';
import { emitPluginLifecycleEvent } from '../plugin/runtime';
import { getStoredCustomSkills } from '../lib/custom-skills';
import type { CustomSkill, Skill } from '../types/skills';
import { BUILTIN_SKILLS } from '../constants/built-in-skills';
import { runtimeBuiltinPluginSkills } from '../builtins/catalog-bridge';
import { getBuiltinEnablementState } from '../lib/builtin-plugin-state';
import { pluginSkills } from '../plugin/runtime';
import { selectSkillResourcesForLoad } from './skill-composer';
import { sliceTextByLines } from '../builtins/resources';
import { recordResourceAccess, recordSkillLoaded, recordSkillOutcome } from '../builtins/telemetry';
import { parsePlanSteps, renderPlanUpdate } from '../types/plan';
import { enableMapSet } from 'immer';

// The zustand store holds Map/Set state and all store writes go through
// immer middleware. The browser entry (main.tsx) and the test setup enable
// the MapSet plugin; a headless/server import of this executor must do the
// same, or the first store write throws and the model gets no result at all.
enableMapSet();
import { guardPlan } from '../agent/task-control/plan-guard';

/** Add enabled plugin-owned skills to the browser runtime without touching standalone state. */
function withRuntimePluginSkills<T extends { id: string }>(base: T[]): Array<T | Skill> {
  const known = new Set(base.map((skill) => skill.id));
  const owned = [
    ...runtimeBuiltinPluginSkills(getBuiltinEnablementState()),
    ...pluginSkills(),
  ].filter((skill) => skill.enabled && !known.has(skill.id));
  return owned.length > 0 ? [...base, ...owned] : base;
}

function toRuntimeSkill(cs: CustomSkill): Skill {
  return {
    id: cs.id,
    name: cs.name,
    description: cs.description || '',
    instructions: cs.instructions,
    category: 'general',
    tags: ['custom'],
    icon: '📝',
    isBuiltin: false,
    enabled: cs.enabled,
    createdAt: cs.createdAt,
    updatedAt: cs.updatedAt,
    dir: cs.dir,
    files: cs.files,
    resources: cs.resources,
  };
}
import { executeShellStages, parseShellScript } from '../sandbox/shell-command';
import { spillToolOutput } from '../tools/spill';


/**
 * Tool definitions exposed to the LLM, resolved by the authoritative registry.
 * Sandbox tools are gated by the user's `sandboxEnabled` preference so the
 * prompt stays compact when the feature is off; search is offered only to
 * turns that asked for it.
 */
export function getToolDefinitions(
  options: {
    webSearchEnabled?: boolean;
    sandboxEnabled?: boolean;
    memoryEnabled?: boolean;
    agentMode?: boolean;
    pluginAuthoring?: boolean;
    effectiveProfile?: EffectiveProfile;
  } = {},
): ToolDefinition[] {
  // A caller that owns the run's grants (the browser agent loop) passes them
  // explicitly; otherwise fall back to the user's stored switch.
  let sandboxEnabled = options.sandboxEnabled;
  if (sandboxEnabled === undefined) {
    try {
      sandboxEnabled = useAppStore.getState().sandboxEnabled === true;
    } catch {
      sandboxEnabled = false;
    }
  }
  const defs = selectTools({
    // Browser-layer default preserved: the chat UI owns the search switch and
    // always passes it explicitly. Server runs use the stricter explicit-grant
    // rule in chat-executor.
    webSearchEnabled: options.webSearchEnabled !== false,
    sandboxEnabled,
    // Memory is local to this browser and scoped to the single user, so it is
    // on unless the caller turns it off; the server path opts in explicitly.
    memoryEnabled: options.memoryEnabled !== false && options.effectiveProfile?.memory.scope !== 'none',
    agentMode: options.agentMode === true,
    pluginAuthoring: options.pluginAuthoring === true,
  }).definitions;
  return filterToolsByProfile(options.effectiveProfile, defs);
}

export { getToolDefinition };

/**
 * Execute a tool call. Sandbox tools require a conversationId — pass it
 * from the streaming pipeline so each call lands in the correct session.
 */
export async function executeTool(
  ...args: Parameters<typeof executeToolInner>
): Promise<ToolResult> {
  const [toolCall, conversationId] = args;
  const startedAt = Date.now();
  void emitPluginLifecycleEvent('tool.invocation.requested', {
    conversationId: conversationId ?? null,
    toolCallId: toolCall.id,
    toolName: toolCall.toolName,
    source: 'browser',
  }).catch(() => undefined);
  try {
    const result = await executeToolInner(...args);
    void emitPluginLifecycleEvent('tool.execution.completed', {
      conversationId: conversationId ?? null,
      toolCallId: toolCall.id,
      toolName: toolCall.toolName,
      isError: result.isError,
      durationMs: Date.now() - startedAt,
      source: 'browser',
    }).catch(() => undefined);
    return result;
  } catch (error) {
    void emitPluginLifecycleEvent('tool.execution.completed', {
      conversationId: conversationId ?? null,
      toolCallId: toolCall.id,
      toolName: toolCall.toolName,
      isError: true,
      durationMs: Date.now() - startedAt,
      source: 'browser',
      failed: true,
    }).catch(() => undefined);
    throw error;
  }
}

async function executeToolInner(
  rawToolCall: ToolCall,
  conversationId?: string,
  messageNodeId?: string,
  signal?: AbortSignal,
  options?: {
    webSearchEnabled?: boolean;
    sandboxEnabled?: boolean;
    memoryEnabled?: boolean;
    agentMode?: boolean;
    provider?: string | null;
    model?: string | null;
    effectiveProfile?: EffectiveProfile;
    /** The active execution contract; the authoritative upper bound at dispatch. */
    executionContract?: ResolvedExecutionContract;
    /** The original user request; used by the shared search policy. */
    objective?: string;
  },
): Promise<ToolResult> {
  // Repair what the model actually emitted (aliases such as `cmd`, wrapped
  // arguments, stringified JSON, mis-cased names) before dispatch. The server
  // path already did this; the browser path used to run `run_shell` with an
  // empty command whenever the model used a different argument name.
  const normalized = normalizeAndValidateToolCall(
    {
      id: rawToolCall.id,
      toolName: rawToolCall.toolName,
      arguments: rawToolCall.arguments || {},
      rawArguments: rawToolCall.rawArguments,
      context: { provider: options?.provider ?? null, model: options?.model ?? null },
    },
    allToolDefinitions(),
  );
  recordToolReliability({
    stage: 'validation',
    status: normalized.ok ? (normalized.status === 'valid' ? 'valid' : 'repaired') : 'rejected',
    tool: normalized.canonicalCall.toolName || rawToolCall.toolName,
    provider: options?.provider ?? null,
    model: options?.model ?? null,
    surface: 'browser',
    rules: normalized.repairsApplied.map((rule) => rule.split(':')[0] ?? rule),
    categories: normalized.issues?.map((issue) => issue.category),
    refused: !normalized.ok,
  });
  if (!normalized.ok) {
    return {
      toolCallId: rawToolCall.id,
      output: `Tool call rejected (${normalized.errorCategory || 'validation'}): ${normalized.errors.join('; ')}\n\nExpected schema:\n${normalized.schemaHint}\n\nCorrect the arguments and call the tool again, or answer directly.`,
      isError: true,
    };
  }
  const toolCall: ToolCall = normalized.canonicalCall;
  const auth = authorizeToolDispatch({
    contract: options?.executionContract,
    profile: options?.effectiveProfile,
    toolName: toolCall.toolName,
    spec: getToolSpec(toolCall.toolName),
  });
  if (!auth.allowed) {
    return {
      toolCallId: toolCall.id,
      output: auth.reason,
      isError: true,
    };
  }

  // The plan is session state, not a side effect: it is stored here so the UI
  // and the model read the same object.
  if (toolCall.toolName === 'update_plan') {
    const parsed = parsePlanSteps(toolCall.arguments.steps, { singleActive: true });
    if (!parsed.ok) {
      return {
        toolCallId: toolCall.id,
        output: `Plan rejected: ${parsed.error}\n\nSend the complete plan again as {steps:[{id,title,status}]}.`,
        isError: true,
      };
    }
    // The parser repairs formatting; the compiler judges the graph. A cycle or
    // an unknown dependency is returned to the model as a rejection instead of
    // being stored as a plan the runtime cannot execute.
    const guarded = guardPlan(parsed.steps);
    if (!guarded.ok) {
      return {
        toolCallId: toolCall.id,
        output: `Plan rejected: ${guarded.error ?? 'The plan is not executable.'}\n\nSend the complete plan again as {steps:[{id,title,status,dependsOn}]}.`,
        isError: true,
      };
    }
    useAppStore.getState().setPlan(guarded.steps, conversationId ?? null);
    // A corrected plan is applied, not rejected: the model gets the plan it
    // just wrote, plus the note explaining the correction.
    return {
      toolCallId: toolCall.id,
      // The compiler warns when a task has no success criteria; that is the
      // normal model-authored case here, and repeating it once per task would
      // drown the correction the model actually needs to see.
      output: renderPlanUpdate(
        guarded.steps,
        [...parsed.notes, ...guarded.notes.filter((note) => !/has no success criteria/.test(note))],
      ),
      isError: false,
    };
  }

  // A tool contributed by an installed plugin. Its dispatch is governed by the
  // same registry entry, so the gates were already checked during selection.
  if (isPluginTool(toolCall.toolName)) {
    return executePluginTool(toolCall.toolName, toolCall, {
      signal,
      dispatch: (nested, nestedSignal) =>
        executeTool(nested, conversationId, messageNodeId, nestedSignal ?? signal, options),
    });
  }

  if (isSandboxTool(toolCall.toolName)) {
    if (options?.sandboxEnabled === false) {
      return { toolCallId: toolCall.id, output: 'Sandbox is off for this chat, so sandbox tools are disabled.', isError: true };
    }
    if (!conversationId) {
      return { toolCallId: toolCall.id, output: 'Sandbox tools require an active conversation.', isError: true };
    }
    // For run_code / run_shell / install_package, execute directly so we
    // can mirror the full execution result — plus live streaming chunks —
    // into the UI store + Canvas.
    if (toolCall.toolName === 'run_code' || toolCall.toolName === 'run_shell' || toolCall.toolName === 'install_package') {
      // A compound command is planned into simple commands before anything
      // starts: the sandbox runs one command and has no shell, so `a && b` used
      // to reach it as a single command whose second word was `&&`.
      if (toolCall.toolName === 'run_shell') {
        const plan = parseShellScript(String(toolCall.arguments.command ?? ''), { allowPipes: true });
        if (!plan.ok) {
          return { toolCallId: toolCall.id, output: plan.error, isError: true };
        }
        const firstStage = plan.stages[0]!;
        if (
          plan.stages.length > 1 ||
          firstStage.redirect ||
          firstStage.discardStdout ||
          firstStage.stderrRedirect ||
          firstStage.discardStderr
        ) {
          const sequence = await executeShellStages(plan.stages, {
            run: async (stage, stageStdin) => {
              // Every stage keeps the tier decision: one that needs a relay is
              // refused with the reason instead of run with other semantics.
              const routed = await routeExecution(
                { language: 'shell', command: stage, sessionId: conversationId },
                { signal },
              );
              if (!routed.local) {
                if (!('remote' in routed)) {
                  return { status: 'error', stdout: '', stderr: '', error: routed.refusal };
                }
                return {
                  status: routed.remote.status,
                  stdout: routed.remote.stdout,
                  stderr: routed.remote.stderr,
                  changedFiles: routed.remote.changedFiles,
                  ...(routed.remote.exitCode !== undefined ? { exitCode: routed.remote.exitCode } : {}),
                  ...(routed.remote.error ? { error: routed.remote.error } : {}),
                };
              }
              const result = await sandboxManager.runShell(conversationId, stage, undefined, stageStdin);
              return {
                status: result.status,
                stdout: result.stdout,
                stderr: result.stderr,
                changedFiles: result.changedFiles,
                ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
                ...(result.error ? { error: result.error } : {}),
              };
            },
            read: (path) => sandboxManager.readFile(conversationId, path),
            write: (path, content) => { sandboxManager.writeFile(conversationId, path, content); },
          });
          let promoted: string[] = [];
          if (sequence.changedFiles.length > 0) {
            promoted = promoteSandboxFiles(conversationId, messageNodeId ?? '', sequence.changedFiles);
          }
          if (promoted.length > 0) {
            void emitPluginLifecycleEvent('artifact.generated', {
              conversationId: conversationId ?? null,
              toolCallId: toolCall.id,
              paths: promoted,
              count: promoted.length,
            }).catch(() => undefined);
          }
          const stdoutText = await spillToolOutput(sequence.stdout, { conversationId });
          const stderrText = await spillToolOutput(sequence.stderr, { conversationId });
          return {
            toolCallId: toolCall.id,
            output: {
              status: sequence.status,
              exitCode: sequence.exitCode,
              stdout: stdoutText,
              stderr: stderrText,
              ...(sequence.stdout.length > 8000 ? { stdoutSpilled: true, stdoutChars: sequence.stdout.length } : {}),
              ...(sequence.stderr.length > 8000 ? { stderrSpilled: true, stderrChars: sequence.stderr.length } : {}),
              changedFiles: sequence.changedFiles,
              surfacedToUser: promoted.length > 0 ? sequence.changedFiles : [],
              steps: sequence.steps.map((step) => `${step.status}: ${step.command}`),
              ...(sequence.error ? { error: sequence.error } : {}),
            },
            isError: sequence.status !== 'success',
          };
        }
      }
      const { uuidv7 } = await import('../lib/uuid');
      const executionId = uuidv7();
      const language: SandboxLanguage =
        toolCall.toolName === 'run_code'
          ? (String(toolCall.arguments.language ?? 'python') as SandboxLanguage)
          : toolCall.toolName === 'run_shell' ? 'shell' : 'python';
      const displayCode = toolCall.toolName === 'run_code'
        ? String(toolCall.arguments.code ?? '')
        : toolCall.toolName === 'run_shell'
          ? `$ ${String(toolCall.arguments.command ?? '')}`
          : `# install ${Array.isArray(toolCall.arguments.packages) ? (toolCall.arguments.packages as unknown[]).join(' ') : String(toolCall.arguments.packages ?? '')}`;

      const store = useAppStore.getState();
      store.beginExecution({ executionId, sessionId: conversationId, language, code: displayCode });
      useAppStore.setState((s) => { s.canvasOpen = true; });

      const onStream = (chunk: { kind: string; text?: string; dataUrl?: string; data?: unknown }) => {
        useAppStore.getState().appendExecutionChunk(conversationId, executionId, chunk as never);
      };

      // A cancelled agent step must also stop the running sandbox worker.
      const onAbort = () => { try { sandboxManager.cancel(conversationId); } catch { /* noop */ } };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });

      // ── Tier routing ─────────────────────────────────────────
      // Python/JS with no network or native process stays in the local
      // WebAssembly/Worker sandbox. A request that needs sockets, POSIX or a
      // compiler goes to Tier 1; without a relay it is refused with the
      // reason instead of being run with different semantics.
      if (toolCall.toolName !== 'install_package') {
        const intent: ExecutionIntent = toolCall.toolName === 'run_code'
          ? {
            language: language as ExecutionIntent['language'],
            code: String(toolCall.arguments.code ?? ''),
            sessionId: conversationId,
          }
          : {
            language: 'shell',
            command: String(toolCall.arguments.command ?? ''),
            sessionId: conversationId,
          };
        const routed = await routeExecution(intent, { signal });
        if (!routed.local) {
          if (!('remote' in routed)) {
            useAppStore.getState().finalizeExecution({
              executionId, sessionId: conversationId, language, code: displayCode,
              startedAt: Date.now(), endedAt: Date.now(), durationMs: 0,
              status: 'error', outputs: [], stdout: '', stderr: '', changedFiles: [],
              error: routed.refusal,
            });
            return { toolCallId: toolCall.id, output: routed.refusal, isError: true };
          }
          const remote = routed.remote;
          // Mirror the relay workspace into this conversation's VFS so the
          // Canvas sees the same files a local run would have produced.
          const { importRemoteArtifacts } = await import('../sandbox/remote-artifacts');
          const mirrored = importRemoteArtifacts(conversationId, remote.files);
          const changedFiles = [...new Set([...remote.changedFiles, ...mirrored])];
          let promoted: string[] = [];
          if (changedFiles.length > 0) {
            promoted = promoteSandboxFiles(conversationId, messageNodeId ?? '', changedFiles);
          }
          if (promoted.length > 0) {
            void emitPluginLifecycleEvent('artifact.generated', {
              conversationId: conversationId ?? null,
              toolCallId: toolCall.id,
              paths: promoted,
              count: promoted.length,
            }).catch(() => undefined);
          }
          const endedAt = Date.now();
          const remoteResult: SandboxExecutionResult = {
            executionId, sessionId: conversationId, language, code: displayCode,
            startedAt: endedAt - remote.durationMs, endedAt, durationMs: remote.durationMs,
            status: remote.status, outputs: [], stdout: remote.stdout, stderr: remote.stderr,
            changedFiles, error: remote.error,
          };
          useAppStore.getState().finalizeExecution(remoteResult);
          signal?.removeEventListener('abort', onAbort);
          const remoteStdout = await spillToolOutput(remote.stdout, { conversationId });
          const remoteStderr = await spillToolOutput(remote.stderr, { conversationId });
          return {
            toolCallId: toolCall.id,
            output: {
              status: remote.status,
              durationMs: remote.durationMs,
              stdout: remoteStdout,
              stderr: remoteStderr,
              ...(remote.stdout.length > 8000 ? { stdoutSpilled: true, stdoutChars: remote.stdout.length } : {}),
              ...(remote.stderr.length > 8000 ? { stderrSpilled: true, stderrChars: remote.stderr.length } : {}),
              changedFiles,
              surfacedToUser: promoted.length > 0 ? changedFiles : [],
              richOutputs: [],
              tier: routed.plan.tier,
              exitCode: remote.exitCode,
              error: remote.error,
            },
            isError: remote.status !== 'success',
          };
        }
      }

      let result;
      if (toolCall.toolName === 'run_code') {
        const code = String(toolCall.arguments.code ?? '');
        const stdin = typeof toolCall.arguments.stdin === 'string' ? (toolCall.arguments.stdin as string) : undefined;
        const runLang = (String(toolCall.arguments.language ?? 'python') as SandboxLanguage);
        result = await sandboxManager.execute({ sessionId: conversationId, language: runLang, code, stdin }, onStream);
      } else if (toolCall.toolName === 'run_shell') {
        const command = String(toolCall.arguments.command ?? '');
        result = await sandboxManager.runShell(conversationId, command, onStream);
      } else {
        const raw = toolCall.arguments.packages;
        const packages = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
        result = await sandboxManager.installPackages(conversationId, packages, onStream);
      }
      signal?.removeEventListener('abort', onAbort);

      // Ensure the finalized result carries the same executionId we streamed against.
      const finalResult = { ...result, executionId };
      useAppStore.getState().finalizeExecution(finalResult);
      // Surface any files the model wrote into the Canvas as previewable /
      // downloadable artifacts, so the user sees the actual output instead of
      // a useless "/sandbox/...path" reference.
      let promoted: string[] = [];
      if (result.changedFiles.length > 0) {
        promoted = promoteSandboxFiles(conversationId, messageNodeId ?? '', result.changedFiles);
      }
      const stdoutText = await spillToolOutput(result.stdout, { conversationId });
      const stderrText = await spillToolOutput(result.stderr, { conversationId });
      return {
        toolCallId: toolCall.id,
        output: {
          status: result.status,
          durationMs: result.durationMs,
          exitCode: (result as { exitCode?: number }).exitCode,
          stdout: stdoutText,
          stderr: stderrText,
          ...(result.stdout.length > 8000 ? { stdoutSpilled: true, stdoutChars: result.stdout.length } : {}),
          ...(result.stderr.length > 8000 ? { stderrSpilled: true, stderrChars: result.stderr.length } : {}),
          changedFiles: result.changedFiles,
          // Tell the model these files are now visible to the user in the Canvas.
          surfacedToUser: promoted.length > 0 ? result.changedFiles : [],
          richOutputs: result.outputs
            .filter((o) => o.kind === 'image' || o.kind === 'table' || o.kind === 'html')
            .map((o) => ({ kind: o.kind })),
          error: result.error,
        },
        isError: result.status !== 'success',
      };
    }
    return dispatchSandboxTool(toolCall, conversationId, messageNodeId);
  }

  switch (toolCall.toolName) {
    case 'create_plugin':
    case 'manage_plugins':
      return executePluginControlTool(toolCall);

    case 'load_skill':
    case 'skill_load': {
      const query = String(toolCall.arguments.name || toolCall.arguments.id || '').trim().toLowerCase();
      const querySlug = query.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const storeSkills = useAppStore.getState().skills;
      const builtinById = new Map(BUILTIN_SKILLS.map((b) => [b.id, b]));
      const baseSkills = (storeSkills.length > 0 ? storeSkills : BUILTIN_SKILLS).map((s) => {
        const builtin = builtinById.get(s.id);
        return builtin
          ? { ...s, dir: s.dir ?? builtin.dir, files: s.files ?? builtin.files, resources: s.resources ?? builtin.resources }
          : s;
      });
      const customSkills = getStoredCustomSkills();
      const allSkills = withRuntimePluginSkills([
        ...baseSkills,
        ...customSkills.map(toRuntimeSkill),
      ]);

      const findMatchingSkill = <T extends Skill | ReturnType<typeof toRuntimeSkill>>(
        list: T[],
        rawQuery: string,
      ): T | undefined => {
        const q = rawQuery.trim().toLowerCase();
        if (!q) return undefined;
        const slug = q.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const exact = list.find((s) => {
          const idLower = s.id.toLowerCase();
          const nameLower = s.name.toLowerCase();
          const cleanName = s.name.replace(/\s+/g, '').toLowerCase();
          const dirSlug = s.dir?.split('/').pop()?.toLowerCase() ?? '';
          const owner = (s as { ownerPluginId?: string }).ownerPluginId?.toLowerCase();
          const nameSlug = nameLower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          return (
            idLower === q ||
            nameLower === q ||
            cleanName === q ||
            dirSlug === q ||
            (slug.length > 0 && idLower === `skill-${slug}`) ||
            Boolean(owner && nameSlug && (q === `${owner}:${nameSlug}` || q === `${owner}/${nameSlug}`)) ||
            Boolean(owner && dirSlug && (q === `${owner}:${dirSlug}` || q === `${owner}/${dirSlug}`))
          );
        });
        if (exact) return exact;
        return list.find((s) => {
          const idLower = s.id.toLowerCase();
          const nameLower = s.name.toLowerCase();
          return idLower.includes(q) || nameLower.includes(q);
        });
      };

      const matched = findMatchingSkill(allSkills, query);

      if (!matched || !matched.enabled) {
        return {
          toolCallId: toolCall.id,
          output: `Skill "${query}" not found or disabled. Available skills: ${allSkills.filter((s) => s.enabled).map((s) => `${s.name} (${s.id})`).join(', ')}`,
          isError: true,
        };
      }

      recordSkillLoaded(
        { skillId: matched.id, packageId: matched.packageId, conversationId, executionId: messageNodeId, toolCallId: toolCall.id },
        { source: 'browser-tool', detail: { files: matched.files?.length ?? 0 } },
      );
      const ownerPluginId = matched.ownerPluginId;
      const resourceSummary = matched.resourceSummary;
      const blocks = [`<skill name="${matched.name}" id="${matched.id}">`];
      if (ownerPluginId) {
        blocks.push(`<owner_plugin id="${ownerPluginId}" />`);
      }
      if (resourceSummary) {
        const parts = [
          `files=${resourceSummary.totalFiles}`,
          `executable=${resourceSummary.executableCount}`,
          `binary=${resourceSummary.binaryCount}`,
          ...(resourceSummary.blockedCount > 0 ? [`blocked=${resourceSummary.blockedCount}`] : []),
          ...(resourceSummary.runtimes.length > 0 ? [`runtimes=${resourceSummary.runtimes.join(',')}`] : []),
          ...(resourceSummary.manifestFiles.length > 0 ? [`manifests=${resourceSummary.manifestFiles.join(',')}`] : []),
        ];
        blocks.push(`<resource_summary>${parts.join(' ')}</resource_summary>`);
      }
      blocks.push(`<instructions>\n${matched.instructions}\n</instructions>`);
      if (matched.compatibilityWarnings && matched.compatibilityWarnings.length > 0) {
        blocks.push(
          `<compatibility>\nThe following limitations apply; instructions are preserved, but unsupported operations must be reported rather than simulated:\n${matched.compatibilityWarnings.map((warning) => `- ${warning}`).join('\n')}\n</compatibility>`,
        );
      }
      if (matched.dependencies && matched.dependencies.length > 0) {
        blocks.push(`<dependencies>\n${matched.dependencies.map((entry) => `- ${entry}`).join('\n')}\nAP-Chat never installs dependencies automatically. Report a missing dependency to the user instead of installing it silently.\n</dependencies>`);
      }
      if (matched.files && matched.files.length > 0) {
        blocks.push(
          `<files>\n${matched.files
            .map((f) => {
              const meta = [`${f.bytes} bytes`];
              if (f.kind && f.kind !== 'other') meta.push(f.kind);
              if (f.isExecutable) meta.push('executable');
              return `- ${f.path} (${meta.join(', ')})`;
            })
            .join('\n')}\n</files>`,
        );
      }
      if (matched.resources && matched.resources.length > 0) {
        const { include, omitted } = selectSkillResourcesForLoad(matched.resources, matched.instructions);
        for (const r of include) {
          blocks.push(`<resource path="${r.path}">\n${r.content}\n</resource>`);
        }
        if (omitted.length > 0) {
          blocks.push(
            `<resources_not_inlined>\n${omitted.map((r) => `- ${r.path} (${r.bytes} bytes)`).join('\n')}\nLoad these with read_skill_file only if the task needs them.\n</resources_not_inlined>`,
          );
        }
      }
      blocks.push('</skill>');

      return {
        toolCallId: toolCall.id,
        output: blocks.join('\n\n'),
        isError: false,
      };
    }
    case 'read_skill_file': {
      const skillRef = String(toolCall.arguments.skill || toolCall.arguments.name || '').trim().toLowerCase();
      const rawFilePath = String(toolCall.arguments.path || toolCall.arguments.file || '').trim();
      if (!skillRef || !rawFilePath) {
        return {
          toolCallId: toolCall.id,
          output: 'Error: read_skill_file requires "skill" and "path".',
          isError: true,
        };
      }

      const rawNormalized = rawFilePath.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
      if (rawFilePath.includes('\0') || rawNormalized.split('/').some((seg) => seg === '..')) {
        return {
          toolCallId: toolCall.id,
          output: `File path "${rawFilePath}" escapes the skill directory. Use a path inside the skill directory (for example "references/cheatsheet.md"), or continue without that file.`,
          isError: true,
        };
      }

      const storeSkills = useAppStore.getState().skills;
      const builtinById = new Map(BUILTIN_SKILLS.map((b) => [b.id, b]));
      const baseSkills = (storeSkills.length > 0 ? storeSkills : BUILTIN_SKILLS).map((s) => {
        const builtin = builtinById.get(s.id);
        return builtin
          ? { ...s, dir: s.dir ?? builtin.dir, files: s.files ?? builtin.files, resources: s.resources ?? builtin.resources }
          : s;
      });
      const customSkills = getStoredCustomSkills();
      const allSkills = withRuntimePluginSkills([...baseSkills, ...customSkills.map(toRuntimeSkill)]);
      const refSlug = skillRef.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const exactSkill = allSkills.find((s) => {
        const idLower = s.id.toLowerCase();
        const nameLower = s.name.toLowerCase();
        const cleanName = s.name.replace(/\s+/g, '').toLowerCase();
        const dirSlugMatch = s.dir?.split('/').pop()?.toLowerCase() ?? '';
        const owner = (s as { ownerPluginId?: string }).ownerPluginId?.toLowerCase();
        const nameSlug = nameLower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        return (
          idLower === skillRef ||
          nameLower === skillRef ||
          cleanName === skillRef ||
          dirSlugMatch === skillRef ||
          (refSlug.length > 0 && idLower === `skill-${refSlug}`) ||
          Boolean(owner && nameSlug && (skillRef === `${owner}:${nameSlug}` || skillRef === `${owner}/${nameSlug}`)) ||
          Boolean(owner && dirSlugMatch && (skillRef === `${owner}:${dirSlugMatch}` || skillRef === `${owner}/${dirSlugMatch}`))
        );
      });
      const matched = exactSkill ?? allSkills.find((s) => {
        const idLower = s.id.toLowerCase();
        const nameLower = s.name.toLowerCase();
        return idLower.includes(skillRef) || nameLower.includes(skillRef);
      });

      const dirSlug = matched?.dir?.split('/').pop()?.toLowerCase() ?? matched?.id.replace(/^skill-/, '').toLowerCase();
      const strippedPath =
        dirSlug && rawNormalized.toLowerCase().startsWith(`${dirSlug}/`)
          ? rawNormalized.slice(dirSlug.length + 1)
          : rawNormalized;

      const isPluginSharedRef = rawFilePath.toLowerCase().startsWith('plugin:');
      const startLine = typeof toolCall.arguments.startLine === 'number' && Number.isFinite(toolCall.arguments.startLine)
        ? Math.max(1, Math.trunc(toolCall.arguments.startLine))
        : undefined;
      const endLine = typeof toolCall.arguments.endLine === 'number' && Number.isFinite(toolCall.arguments.endLine)
        ? Math.max(1, Math.trunc(toolCall.arguments.endLine))
        : undefined;
      const maxBytes = typeof toolCall.arguments.maxBytes === 'number' && Number.isFinite(toolCall.arguments.maxBytes)
        ? Math.max(256, Math.trunc(toolCall.arguments.maxBytes))
        : undefined;
      const mode = toolCall.arguments.mode === 'full' || toolCall.arguments.mode === 'range' || toolCall.arguments.mode === 'preview' || toolCall.arguments.mode === 'metadata'
        ? toolCall.arguments.mode
        : undefined;

      // Support embedded companion file inspection (including line ranges & metadata)
      // locally before making a server request, so static hosts stay fully capable.
      const resMatch = !isPluginSharedRef
        ? matched?.resources?.find(
            (r) =>
              r.path === rawNormalized ||
              r.path === strippedPath ||
              r.path.endsWith(`/${strippedPath}`),
          )
        : undefined;
      const fileEntry = !isPluginSharedRef
        ? matched?.files?.find(
            (f) =>
              f.path === rawNormalized ||
              f.path === strippedPath ||
              f.path.endsWith(`/${strippedPath}`),
          )
        : undefined;

      if (mode === 'metadata' && fileEntry) {
        const metaLines = [
          `path: ${fileEntry.path}`,
          `bytes: ${fileEntry.bytes}`,
          `isText: ${fileEntry.isText}`,
          `kind: ${fileEntry.kind ?? 'other'}`,
          `executable: ${Boolean(fileEntry.isExecutable)}`,
          `embedded: ${Boolean(resMatch)}`,
        ];
        return {
          toolCallId: toolCall.id,
          output: `<skill_file skill="${matched?.name || skillRef}" path="${fileEntry.path}" mode="metadata">\n${metaLines.join('\n')}\n</skill_file>`,
          isError: false,
        };
      }

      if (resMatch) {
        const ownerPluginId = (matched as { ownerPluginId?: string } | undefined)?.ownerPluginId;
        recordResourceAccess(
          { skillId: matched?.id, packageId: matched?.packageId, pluginId: ownerPluginId, conversationId, executionId: messageNodeId, toolCallId: toolCall.id },
          { source: 'browser-cache', detail: { path: resMatch.path, bytes: resMatch.bytes } },
        );
        if (startLine !== undefined || endLine !== undefined || maxBytes !== undefined || mode === 'range' || mode === 'preview') {
          const sliced = sliceTextByLines(resMatch.content, {
            startLine,
            endLine,
            maxBytes: maxBytes ?? (mode === 'preview' ? 4096 : undefined),
          });
          const attrs = [
            `skill="${matched?.name || skillRef}"`,
            `path="${resMatch.path}"`,
            `lines="${sliced.startLine}-${sliced.endLine}/${sliced.totalLines}"`,
            ...(sliced.truncated ? ['truncated="true"'] : []),
          ].join(' ');
          return {
            toolCallId: toolCall.id,
            output: `<skill_file ${attrs}>\n${sliced.content}\n</skill_file>`,
            isError: false,
          };
        }
        return {
          toolCallId: toolCall.id,
          output: `<skill_file skill="${matched?.name || skillRef}" path="${resMatch.path}">\n${resMatch.content}\n</skill_file>`,
          isError: false,
        };
      }

      // Skip server lookup on static hosts where `/api/*` falls back to index.html.
      const serverAvailable = await isServerApiAvailable().catch(() => false);
      if (serverAvailable) {
        try {
          const queryParams = new URLSearchParams();
          queryParams.set('path', isPluginSharedRef ? rawFilePath : strippedPath);
          if (startLine !== undefined) queryParams.set('startLine', String(startLine));
          if (endLine !== undefined) queryParams.set('endLine', String(endLine));
          if (maxBytes !== undefined) queryParams.set('maxBytes', String(maxBytes));
          if (mode) queryParams.set('mode', mode);
          const res = await fetch(`/api/skills/${encodeURIComponent(matched?.id || skillRef)}/file?${queryParams.toString()}`, {
            headers: apiClient.getAuthHeaders(),
            ...(signal ? { signal } : {}),
          });
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (res.ok && contentType.includes('application/json')) {
            const data = await res.json();
            if (typeof data?.content === 'string') {
              const isAsset = Boolean(data.kind && ['asset', 'image', 'template'].includes(data.kind)) || data.inspectionKind === 'image-metadata';
              recordResourceAccess(
                {
                  skillId: matched?.id,
                  packageId: matched?.packageId,
                  pluginId: matched?.ownerPluginId ?? data.ownerPluginId,
                  conversationId,
                  executionId: messageNodeId,
                  toolCallId: toolCall.id,
                },
                {
                  source: 'server-on-demand',
                  isAsset,
                  detail: { path: data.path ?? strippedPath, bytes: data.bytes ?? data.content.length, mimeType: data.mimeType, inspectionKind: data.inspectionKind },
                },
              );
              const attrs = [
                `skill="${matched?.name || skillRef}"`,
                `path="${data.path ?? strippedPath}"`,
                ...(typeof data.mimeType === 'string' ? [`mime="${data.mimeType}"`] : []),
                ...(typeof data.inspectionKind === 'string' ? [`kind="${data.inspectionKind}"`] : []),
                ...(data.truncated ? ['truncated="true"'] : []),
              ].join(' ');
              return {
                toolCallId: toolCall.id,
                output: `<skill_file ${attrs}>\n${data.content}\n</skill_file>`,
                isError: false,
              };
            }
          }
        } catch {
          // ignore network error
        }
      }

      recordSkillOutcome('missing_capability', {
        skillId: matched?.id,
        packageId: matched?.packageId,
        conversationId,
        executionId: messageNodeId,
        toolCallId: toolCall.id,
      }, { resource: rawFilePath, reason: 'resource-not-found' });
      return {
        toolCallId: toolCall.id,
        output: `File "${rawFilePath}" not found in skill "${skillRef}". Check the skill manifest for its companion paths, or continue without that file.`,
        isError: true,
      };
    }
    case 'read_spill': {
      const result = await readSpilledOutput(toolCall.arguments);
      return { toolCallId: toolCall.id, output: result.output, isError: result.isError };
    }
    case 'read_archive': {
      if (!conversationId) {
        return { toolCallId: toolCall.id, output: 'Archived context requires an active conversation.', isError: true };
      }
      const query = parseArchiveQueryArgs(toolCall.arguments);
      if (!query) {
        return {
          toolCallId: toolCall.id,
          output: 'Provide at least one selector: id, toolCallId, messageId, path, artifactId, sourceRef or query.',
          isError: true,
        };
      }
      const result = await restoreArchivedContext(conversationId, query, { maxChars: query.maxChars });
      return {
        toolCallId: toolCall.id,
        output: result.text || 'No archived context matched those selectors. Check the archive id or query, or re-read the current file.',
        isError: false,
      };
    }
    case 'tool_search': {
      const query = String(toolCall.arguments.query ?? '').toLowerCase().trim();
      const requested = Number(toolCall.arguments.limit);
      const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.trunc(requested))) : 20;
      const scopedDefs = getToolDefinitions({
        webSearchEnabled: options?.webSearchEnabled,
        sandboxEnabled: options?.sandboxEnabled,
        memoryEnabled: options?.memoryEnabled,
        agentMode: options?.agentMode,
        effectiveProfile: options?.effectiveProfile,
      });
      const matches = scopedDefs
        .filter((d) => !query || d.name.toLowerCase().includes(query) || d.description.toLowerCase().includes(query))
        .slice(0, limit);
      const lines = matches.map((d) => `- ${d.name}: ${d.description.slice(0, 120)}`);
      return {
        toolCallId: toolCall.id,
        output: lines.length > 0 ? lines.join('\n') : 'No matching tools.',
        isError: false,
      };
    }
    case 'memory_search':
    case 'memory_write':
    case 'memory_manage': {
      if (
        options?.memoryEnabled === false
        || options?.effectiveProfile?.memory.scope === 'none'
        || options?.executionContract?.memory.memoryToolsAllowed === false
      ) {
        return {
          toolCallId: toolCall.id,
          output: 'Memory is disabled for the active run or profile.',
          isError: true,
        };
      }
      const memoryService = options?.executionContract
        ? applyMemoryPolicy(memoryServiceFor(), options.executionContract.memory)
        : memoryServiceFor();
      const result = await executeMemoryServiceTool(
        memoryService,
        toolCall.toolName,
        toolCall.arguments,
      );
      if (!result) {
        return { toolCallId: toolCall.id,           output: `Memory tool "${toolCall.toolName}" is not implemented. Use another memory action, or answer without it.`, isError: true };
      }
      return { toolCallId: toolCall.id, output: result.output, isError: result.isError };
    }

    case 'source_search':
    case 'source_read':
    case 'source_research': {
      // Same gate as web search: this reaches the network on the user's behalf.
      const webSearchAllowed = options?.webSearchEnabled ?? useAppStore.getState().webSearchEnabled;
      if (!webSearchAllowed) {
        return {
          toolCallId: toolCall.id,
          output: 'Web search is off for this chat, so multi-source research was not run. Answer from the sources you already have, or ask the user to enable web search.',
          isError: true,
        };
      }
      try {
        const [{ executeSourceTool }, { getWebEngine }] = await Promise.all([
          import('../sources/tools'),
          import('../web/engine'),
        ]);
        const outcome = await executeSourceTool(toolCall.toolName, toolCall.arguments ?? {}, {
          conversationId,
          ...(signal ? { signal } : {}),
          // Ordinary article URLs go through the existing extractor, provenance
          // registry and budget; platform URLs never reach this.
          readArticle: async (url, articleSignal) => {
            const opened = await getWebEngine(conversationId).open({ url }, articleSignal);
            if (!opened.ok) {
              const code = opened.error.code === 'not_found' ? 'not_found' as const : 'upstream_error' as const;
              return { ok: false, code, message: opened.error.message };
            }
            return {
              ok: true,
              url: opened.value.doc.finalUrl,
              title: opened.value.doc.title,
              text: opened.value.doc.markdown,
              ...(opened.value.doc.publishedAt ? { publishedAt: opened.value.doc.publishedAt } : {}),
            };
          },
        });
        // Source results are search-derived evidence: register their URLs so a
        // later web_open / article read of one is not refused by provenance.
        if (outcome.urls && outcome.urls.length > 0) {
          const web = getWebEngine(conversationId);
          for (const url of outcome.urls.slice(0, 60)) web.provenance.add(url, 'search');
        }
        return {
          toolCallId: toolCall.id,
          output: outcome.output,
          isError: outcome.isError,
        };
      } catch (error) {
        return {
          toolCallId: toolCall.id,
          output: `Multi-source research failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    }
    case 'web_search':
    case 'web_open':
    case 'web_find':
    case 'web_plan':
    case 'web_research':
    case 'research_inspect':
    case 'research_continue':
    case 'research_control': {
      // The model can hallucinate a tool block even when the tool wasn't
      // offered, so the gate is checked here too — not just in the catalog.
      const webSearchAllowed = options?.webSearchEnabled ?? useAppStore.getState().webSearchEnabled;
      if (!webSearchAllowed) {
        return {
          toolCallId: toolCall.id,
          output: 'Web search is off for this chat, so it was not run. Answer from what you already know, or ask the user to enable web search.',
          isError: true,
        };
      }
      try {
        const [{ executeWebTool }, { getDecryptedKey }] = await Promise.all([
          import('../web/tools'),
          import('../vault/vault-manager'),
        ]);
        const [tavilyKey, serperKey, braveKey, googleKey] = await Promise.all([
          getDecryptedKey('tavily').catch(() => null),
          getDecryptedKey('serper').catch(() => null),
          getDecryptedKey('brave').catch(() => null),
          getDecryptedKey('google').catch(() => null),
        ]);
        const credentials: Record<string, string> = {};
        if (tavilyKey) credentials.tavily = tavilyKey;
        if (serperKey) credentials.serper = serperKey;
        if (braveKey) credentials.brave = braveKey;
        if (googleKey) credentials.google = googleKey;

        const outcome = await executeWebTool(toolCall.toolName, toolCall.arguments, {
          conversationId,
          signal,
          ...(options?.objective ? { objective: options.objective } : {}),
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
        });
        return {
          toolCallId: toolCall.id,
          output: outcome.output,
          isError: outcome.isError,
          ...(outcome.searchResults ? { searchResults: outcome.searchResults } : {}),
          ...(outcome.research ? { research: outcome.research } : {}),
        };
      } catch (e) {
        return {
          toolCallId: toolCall.id,
          output: `Web tool failed: ${e instanceof Error ? e.message : String(e)}`,
          isError: true,
        };
      }
    }
    default: {
      // Registry/executor drift: the tool is offerable but has no handler. It
      // used to fail silently per call; log it once where it can be noticed.
      console.error(`[tool-executor] No handler for tool "${toolCall.toolName}" (registry/executor drift).`);
      return {
        toolCallId: toolCall.id,
        output: `Tool "${toolCall.toolName}" has no executor in this build. Do not retry it; use another tool or answer without it.`,
        isError: true,
      };
    }
  }
}

export function normalizeSearchResults(
  raw: Array<Record<string, unknown>>,
): WebSearchResult[] {
  return raw.map((item) => ({
    title: (item.title as string) ?? '',
    url: (item.url as string) ?? (item.uri as string) ?? '',
    snippet: (item.snippet as string) ?? (item.description as string) ?? '',
    source: (item.source as string) ?? (item.displayUrl as string) ?? '',
    fetchedAt: Date.now(),
    selectedPassages: item.passages as string[] | undefined,
  }));
}
