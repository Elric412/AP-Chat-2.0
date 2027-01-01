import path from 'node:path';
import type { ToolCall, ToolResult } from '../../types/messages';
import type { ToolDefinition } from '../../types/tools';
import { serverSandbox } from '../sandbox/server-sandbox-manager';
import { normalizeAndValidateToolCall, clampToolOutput } from '../../agent/validate';
import { isSandboxTool } from '../../sandbox/tools';
import { getToolSpec, selectTools } from '../../tools/registry';
import { filterToolsByProfile } from '../../profiles/enforcement';
import { authorizeToolDispatch } from '../../execution/tool-authority';
import type { ResolvedExecutionContract } from '../../execution/contract';
import { applyMemoryPolicy } from '../../memory/memory-service';
import { isMemoryLearningEnabled } from '../../memory/capability';
import type { EffectiveProfile } from '../../profiles/types';
import {
  resolveSkillScript,
  loadSkillLibrary,
  getSkillFileContent,
  readSkillResourceRich,
  selectSkillResourcesForLoad,
  type GetSkillFileOptions,
  type SkillLibrary,
} from '../skills/loader';
import { runSkillScriptInWorkspace } from '../skills/script-runtime';
import { durableStore } from '../storage/durable-store';
import { memoryTagFor } from '../../memory/engine';
import { serverMemoryService } from '../../memory/palimpsest/server-service';
import { executeMemoryServiceTool, isMemoryServiceTool } from '../../memory/tools-v2';
import { readSpilledOutput, spillToolOutput, SPILL_THRESHOLD_CHARS } from '../../tools/spill';
import { parseArchiveQueryArgs, restoreArchivedContext } from '../../context/archive';
import { emitPluginLifecycleEvent } from '../../plugin/runtime';
import { viewFileWindow } from '../../tools/file-window';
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
} from '../../tools/file-ops';
import { createUnifiedDiff } from '../../engine/unified-diff';
import { validateRecipe, type RecipeStep, type ToolRecipe } from '../../agent/toolsmith';
import { parsePlanSteps, renderPlanUpdate } from '../../types/plan';
import { guardPlan } from '../../agent/task-control/plan-guard';
import { executeShellStages, parseShellScript } from '../../sandbox/shell-command';
import { isLongRunningShellCommand, normalizeShellTimeout, shellTasksFor } from '../shell/server-shell-tasks';
import { recordToolReliability, toolReliabilityFlags } from '../../diagnostics/tool-reliability';
import { pathSuggestionHint } from '../../tools/path-suggest';
import { contentRevision } from '../../tools/file-ops';
import { ReadLedger } from '../../tools/read-ledger';
import { captureIntent, verifyIntent } from '../../agent/intent-integrity';
import { exactEditOperation } from '../../harness/patch-engine';
import { applyEditHookProposals, harnessEvent, harnessHooks, serverPatchStore } from '../../harness/wiring';
import { applyHookProposals } from '../../harness/hooks';
import { ProcessSupervisor } from '../../harness/process-supervisor';
import { workspaceService } from '../workspace/workspace-service';
import { executeInstallPackage, executeResetWorkspace, executeWorkspaceTool } from '../workspace/agent-tools';
import { resolveExecutionDataDir } from '../storage/paths';
import {
  executeSearchTraceInspect,
  executeWorkspaceCodeNavigation,
  executeWorkspaceGrep,
  executeWorkspaceSearch,
} from '../../search/tool-service';
import { capabilityFabricService } from '../capability-fabric/service';
import { getLspManager } from '../lsp/runtime';
import { createLspNavigationBridge } from '../project-brain/lsp-bridge';

/** Read observations for server-owned conversations. */
export const serverReadLedger = new ReadLedger();
import { uuidv7 } from '../../lib/uuid';
import { serverRecipeStore } from '../agent/recipe-store';
import { subscribeResearchEvents, type LiveResearchEvent } from '../../research/event-bus';
import {
  recordResourceAccess,
  recordScriptExecution,
  recordSkillLoaded,
} from '../../builtins/telemetry';


export interface ServerSkillRuntimeDeps {
  loadLibrary: () => SkillLibrary;
  resolveScript: (skillRef: string, scriptPath: string) => ReturnType<typeof resolveSkillScript>;
  readSkillFile: (skillRef: string, filePath: string, options?: GetSkillFileOptions) => ReturnType<typeof getSkillFileContent>;
  readSkillFileRich?: (skillRef: string, filePath: string, options?: GetSkillFileOptions) => ReturnType<typeof readSkillResourceRich>;
}

export class ServerToolExecutor {
  private readonly skillRuntime: ServerSkillRuntimeDeps;

  private readonly customSkillRuntime: Partial<ServerSkillRuntimeDeps>;

  constructor(skillRuntime: Partial<ServerSkillRuntimeDeps> = {}) {
    this.customSkillRuntime = skillRuntime;
    this.skillRuntime = {
      loadLibrary: skillRuntime.loadLibrary ?? (() => loadSkillLibrary()),
      resolveScript: skillRuntime.resolveScript ?? resolveSkillScript,
      readSkillFile: skillRuntime.readSkillFile ?? getSkillFileContent,
      readSkillFileRich: skillRuntime.readSkillFileRich ?? (skillRuntime.readSkillFile ? undefined : readSkillResourceRich),
    };
  }

  /** Apply the execution tenant's built-in package overlay for default runtime calls. */
  private skillRuntimeFor(userId?: string): ServerSkillRuntimeDeps {
    if (!userId || this.customSkillRuntime.loadLibrary) return this.skillRuntime;
    const library = () => loadSkillLibrary({ userId });
    return {
      loadLibrary: library,
      resolveScript: (skillRef, scriptPath) => resolveSkillScript(skillRef, scriptPath, { library: library(), userId }),
      readSkillFile: (skillRef, filePath, options) => getSkillFileContent(skillRef, filePath, { ...options, library: library(), userId }),
      readSkillFileRich: this.customSkillRuntime.readSkillFile
        ? undefined
        : (skillRef, filePath, options) => readSkillResourceRich(skillRef, filePath, { ...options, library: library(), userId }),
    };
  }

  /**
   * The tools a run is allowed to call. Search is offered only when the run
   * asked for it — otherwise the model would ground answers the user switched
   * off — while sandbox tools keep their own switch.
   */
  public getDefinitions(
    sandboxEnabled = false,
    webSearchEnabled = false,
    surface: 'browser' | 'server' = 'browser',
    memoryEnabled = true,
    agentMode = false,
    effectiveProfile?: EffectiveProfile,
  ): ToolDefinition[] {
    const effectiveMemory = memoryEnabled && effectiveProfile?.memory.scope !== 'none';
    const defs = selectTools({ sandboxEnabled, webSearchEnabled, surface, memoryEnabled: effectiveMemory, agentMode }).definitions;
    return filterToolsByProfile(effectiveProfile, defs);
  }

  public async executeTool(
    toolCall: ToolCall,
    conversationId: string,
    runId?: string,
    gatesOrWebSearchEnabled: boolean | {
      webSearchEnabled?: boolean;
      sandboxEnabled?: boolean;
      memoryEnabled?: boolean;
      agentMode?: boolean;
      credentials?: Record<string, string>;
      onResearchEvent?: (event: LiveResearchEvent) => void;
      objective?: string;
      provider?: string | null;
      model?: string | null;
      effectiveProfile?: EffectiveProfile;
      executionContract?: ResolvedExecutionContract;
    } = true,
    sandboxEnabledArg = true,
    signal?: AbortSignal,
    userId?: string,
  ): Promise<ToolResult> {
    const startedAt = Date.now();
    void emitPluginLifecycleEvent('tool.invocation.requested', {
      conversationId: conversationId || null,
      runId: runId ?? null,
      toolCallId: toolCall.id,
      toolName: toolCall.toolName,
      source: 'server',
    }).catch(() => undefined);
    try {
      const result = await this.executeToolInner(
        toolCall,
        conversationId,
        runId,
        gatesOrWebSearchEnabled,
        sandboxEnabledArg,
        signal,
        userId,
      );
      void emitPluginLifecycleEvent('tool.execution.completed', {
        conversationId: conversationId || null,
        runId: runId ?? null,
        toolCallId: toolCall.id,
        toolName: toolCall.toolName,
        isError: result.isError,
        durationMs: Date.now() - startedAt,
        source: 'server',
      }).catch(() => undefined);
      return result;
    } catch (error) {
      void emitPluginLifecycleEvent('tool.execution.completed', {
        conversationId: conversationId || null,
        runId: runId ?? null,
        toolCallId: toolCall.id,
        toolName: toolCall.toolName,
        isError: true,
        durationMs: Date.now() - startedAt,
        source: 'server',
        failed: true,
      }).catch(() => undefined);
      throw error;
    }
  }

  private async executeToolInner(
    toolCall: ToolCall,
    conversationId: string,
    runId?: string,
    gatesOrWebSearchEnabled: boolean | {
      webSearchEnabled?: boolean;
      sandboxEnabled?: boolean;
      memoryEnabled?: boolean;
      agentMode?: boolean;
      credentials?: Record<string, string>;
      onResearchEvent?: (event: LiveResearchEvent) => void;
      /** The original user request; used by the shared search policy. */
      objective?: string;
      provider?: string | null;
      model?: string | null;
      effectiveProfile?: EffectiveProfile;
      executionContract?: ResolvedExecutionContract;
    } = true,
    sandboxEnabledArg = true,
    signal?: AbortSignal,
    userId?: string,
  ): Promise<ToolResult> {
    const webSearchEnabled =
      typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null
        ? gatesOrWebSearchEnabled.webSearchEnabled !== false
        : gatesOrWebSearchEnabled !== false;

    const sandboxEnabled =
      typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null
        ? gatesOrWebSearchEnabled.sandboxEnabled !== false
        : sandboxEnabledArg !== false;
    const memoryEnabled =
      typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null
        ? gatesOrWebSearchEnabled.memoryEnabled !== false
        : true;
    const rawName = toolCall.toolName;
    const skillRuntime = this.skillRuntimeFor(userId);

    // Resolution always sees the full catalog: a tool the model wasn't offered
    // must still resolve to its own name (and its own error) if it calls it.
    // Agent-gated tools (multi-source research, plan, memory management) must
    // resolve here even though this catalog is not what the model was offered.
    const defs = this.getDefinitions(true, true, 'server', true, true);
    const callOptions = typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null ? gatesOrWebSearchEnabled : null;
    const normalized = normalizeAndValidateToolCall(
      {
        id: toolCall.id,
        toolName: rawName,
        arguments: toolCall.arguments || {},
        rawArguments: toolCall.rawArguments,
        context: { provider: callOptions?.provider ?? null, model: callOptions?.model ?? null },
      },
      defs,
    );
    recordToolReliability({
      stage: 'validation',
      status: normalized.ok ? (normalized.status === 'valid' ? 'valid' : 'repaired') : 'rejected',
      tool: normalized.canonicalCall.toolName || rawName,
      provider: callOptions?.provider ?? null,
      model: callOptions?.model ?? null,
      surface: 'server',
      rules: normalized.repairsApplied.map((rule) => rule.split(':')[0] ?? rule),
      categories: normalized.issues?.map((issue) => issue.category),
      refused: !normalized.ok,
    });

    if (!normalized.ok) {
      return {
        toolCallId: toolCall.id,
        output: `Tool call rejected (${normalized.errorCategory || 'validation'}): ${normalized.errors.join('; ')}\n\nExpected schema:\n${normalized.schemaHint}`,
        isError: true,
      };
    }

    const toolName = normalized.canonicalCall.toolName;
    const args = normalized.canonicalCall.arguments;
    // Final dispatch authorization against the execution contract and profile.
    const auth = authorizeToolDispatch({
      contract: callOptions?.executionContract,
      profile: callOptions?.effectiveProfile,
      toolName,
      spec: getToolSpec(toolName),
    });
    if (!auth.allowed) {
      return {
        toolCallId: toolCall.id,
        output: auth.reason,
        isError: true,
      };
    }

    // Lifecycle gate: one dispatch per server tool invocation. Deny (and
    // request_approval without an approver path here) blocks before the tool
    // body runs; there is no second dispatch for this invocation.
    try {
      const gateOutcome = await harnessHooks().dispatch(
        harnessEvent('tool.before_execute', conversationId, userId ?? conversationId, conversationId, { tool: toolName, ...(typeof (args as { path?: unknown }).path === 'string' ? { path: String((args as { path?: unknown }).path) } : {}) }, runId, { toolName }),
        signal,
      );
      if (gateOutcome.decision === 'deny' || gateOutcome.decision === 'request_approval') {
        return { toolCallId: toolCall.id, output: { error: gateOutcome.failures[0]?.message ?? 'Tool execution blocked by a lifecycle hook.' }, isError: true };
      }
      if (gateOutcome.proposals.length > 0) {
        const applied = applyHookProposals({
          toolName,
          toolInput: (args as unknown as Record<string, string>),
          outcome: gateOutcome,
          gate: {
            validateToolInput: (_t, input) => {
              const merged = { ...(args as object), ...input };
              const recheck = normalizeAndValidateToolCall({ id: toolCall.id, toolName, arguments: merged }, defs);
              return recheck.ok ? { ok: true } : { ok: false, message: recheck.errors.join('; ') };
            },
            authorize: (_t, input) => {
              const nextPath = String(input.path ?? (args as { path?: unknown }).path ?? '');
              const currentPath = String((args as { path?: unknown }).path ?? '');
              if (nextPath && currentPath && nextPath !== currentPath) return { decision: 'deny' as const, reason: 'hook proposal may not redirect a tool to another path' };
              return { decision: 'allow' as const };
            },
          },
        });
        const accepted = applied.applied.length > 0;
        if (accepted) {
          for (const [k, v] of Object.entries(applied.toolInput)) {
            if (typeof v === 'string' && typeof (args as Record<string, unknown>)[k] === 'string') {
              (args as Record<string, unknown>)[k] = v;
            }
          }
        } else if (gateOutcome.proposals.length > 0) {
          return { toolCallId: toolCall.id, output: { error: `Hook proposal refused: ${applied.refused.join('; ')}` }, isError: true };
        }
      }
    } catch {
      // Gate dispatch failure on a gate event fails closed at the engine; here
      // a throw means the hook layer itself is broken, so refuse the call.
      return { toolCallId: toolCall.id, output: { error: 'Tool execution blocked: lifecycle hook layer unavailable.' }, isError: true };
    }

    try {
      if (toolName === 'capability_plan') {
        const task = String(args.task ?? '').trim();
        if (!task) {
          return { toolCallId: toolCall.id, output: 'capability_plan requires a non-empty task.', isError: true };
        }
        const output = await capabilityFabricService.planForTool({
          task,
          ...(typeof args.skill === 'string' && args.skill.trim() ? { skill: args.skill.trim() } : {}),
          ...(typeof args.workflow === 'string' && args.workflow.trim() ? { workflow: args.workflow.trim() } : {}),
          userId: userId ?? 'anonymous',
        });
        return { toolCallId: toolCall.id, output, isError: false };
      }

      // The plan is session state the UI mirrors. The browser path writes the
      // store directly; a server-owned run has no store, so it validates and
      // reports the plan here and the client projects it from the tool-call
      // event. This runs after name normalization so `create_plan` and other
      // aliases reach the same handler.
      if (toolName === 'update_plan') {
        const parsed = parsePlanSteps(args.steps, { singleActive: true });
        if (!parsed.ok) {
          return {
            toolCallId: toolCall.id,
            output: `Plan rejected: ${parsed.error}\n\nSend the complete plan again as {steps:[{id,title,status}]}.`,
            isError: true,
          };
        }
        // The parser repairs formatting; the compiler judges the graph. A
        // cycle or unknown dependency is returned to the model rather than
        // becoming a plan the durable task cannot execute.
        const guarded = guardPlan(parsed.steps);
        if (!guarded.ok) {
          return {
            toolCallId: toolCall.id,
            output: `Plan rejected: ${guarded.error ?? 'The plan is not executable.'}\n\nSend the complete plan again as {steps:[{id,title,status,dependsOn}]}.`,
            isError: true,
          };
        }
        // A corrected plan is applied, not rejected: the model receives the plan
        // it wrote plus the note explaining every correction.
        return {
          toolCallId: toolCall.id,
          output: renderPlanUpdate(
            guarded.steps,
            [...parsed.notes, ...guarded.notes.filter((note) => !/has no success criteria/.test(note))],
          ),
          isError: false,
        };
      }

      if (toolName === 'create_tool') {
        const scope = userId ? memoryTagFor(userId) : 'global';
        const name = String(args.name ?? '');
        const replace = args.replace === true;
        const existing = (await serverRecipeStore.list(scope)).find((item) => item.name === name) ?? null;
        const now = Date.now();
        const recipe: ToolRecipe = {
          // A replacement keeps the id and creation time so the tool's history
          // stays one record; only the version moves forward.
          id: existing && replace ? existing.id : uuidv7(),
          scope,
          name,
          description: String(args.description ?? ''),
          inputSchema: (args.inputSchema ?? {}) as Record<string, unknown>,
          steps: (Array.isArray(args.steps) ? args.steps : []) as RecipeStep[],
          output: String(args.output ?? ''),
          createdAt: existing && replace ? existing.createdAt : now,
          updatedAt: now,
          version: existing && replace ? (existing.version ?? 1) + 1 : 1,
        };
        const validation = validateRecipe(recipe, defs);
        if (!validation.ok) {
          return {
            toolCallId: toolCall.id,
            output: `Tool recipe rejected:\n- ${validation.errors.join('\n- ')}`,
            isError: true,
          };
        }
        if (existing && !replace) {
          const stored = validateRecipe(existing, defs);
          return {
            toolCallId: toolCall.id,
            output: [
              `Tool recipe "${recipe.name}" already exists (version ${existing.version ?? 1}).`,
              ...(stored.ok
                ? []
                : ['Its stored definition no longer validates against the current tools:', ...stored.errors.map((error) => `- ${error}`)]),
              `Call create_tool again with the same name, the corrected definition and replace: true to publish version ${(existing.version ?? 1) + 1}.`,
            ].join('\n'),
            isError: true,
          };
        }
        await serverRecipeStore.put(recipe);
        return {
          toolCallId: toolCall.id,
          output: existing
            ? `Updated reusable tool "${recipe.name}" to version ${recipe.version}. It will be offered in the next run for this user.`
            : `Created reusable tool "${recipe.name}" (version ${recipe.version}). It will be offered in the next run for this user.`,
          isError: false,
        };
      }

      if (isMemoryServiceTool(toolName)) {
        // The user's memory switch is authoritative: a disabled setting must
        // not be bypassed by a direct tool call.
        if (
          !memoryEnabled
          || !isMemoryLearningEnabled(userId)
          || callOptions?.executionContract?.memory.memoryToolsAllowed === false
        ) {
          return {
            toolCallId: toolCall.id,
            output: 'Memory is off for this run.',
            isError: true,
          };
        }
        // Memory is per user on a shared server. Without an identity there is
        // no correct scope, so the call is refused instead of written globally.
        if (!userId) {
          return {
            toolCallId: toolCall.id,
            output: 'Memory is unavailable: this run has no authenticated user.',
            isError: true,
          };
        }
        const scopedMemoryService = callOptions?.executionContract
          ? applyMemoryPolicy(serverMemoryService(userId), callOptions.executionContract.memory)
          : serverMemoryService(userId);
        const memoryResult = await executeMemoryServiceTool(
          scopedMemoryService,
          toolName,
          args as Record<string, unknown>,
        );
        if (memoryResult) {
          return { toolCallId: toolCall.id, output: memoryResult.output, isError: memoryResult.isError };
        }
      }

      if (toolName.startsWith('source_')) {
        if (!webSearchEnabled) {
          return {
            toolCallId: toolCall.id,
            output: 'Web search is off (disabled) for this run.',
            isError: true,
          };
        }
        const { executeSourceTool } = await import('../../sources/tools');
        const outcome = await executeSourceTool(toolName, args, {
          conversationId,
          ...(signal ? { signal } : {}),
          // The server has no run-scoped provenance registry for an arbitrary
          // URL, so ordinary articles stay on the web tools, which own that
          // policy. Platform reads do not need it: they are keyed by post id.
          readArticle: async () => ({
            ok: false,
            code: 'config' as const,
            message: 'Article URLs are read with web_open on the server; source_read handles X, Reddit, Hacker News and App Store.',
          }),
        });
        // Source results are search-derived evidence: register their URLs so a
        // later web_open of one is not refused by provenance.
        if (conversationId && outcome.urls && outcome.urls.length > 0) {
          const { getWebEngine } = await import('../../web/engine');
          const web = getWebEngine(conversationId);
          for (const url of outcome.urls.slice(0, 60)) web.provenance.add(url, 'search');
        }
        return { toolCallId: toolCall.id, output: outcome.output, isError: outcome.isError };
      }

      if (
        toolName.startsWith('web_') ||
        toolName.startsWith('research_')
      ) {
        // A model can emit a search call it was never offered; the gate holds.
        if (!webSearchEnabled) {
          return {
            toolCallId: toolCall.id,
            output: 'Web search is off (disabled) for this run.',
            isError: true,
          };
        }
        const { executeWebTool } = await import('../../web/tools');
        const onResearchEvent =
          typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null
            ? gatesOrWebSearchEnabled.onResearchEvent
            : undefined;
        const unsubscribe = onResearchEvent
          ? subscribeResearchEvents((event) => {
              if (event.conversationId && event.conversationId !== conversationId) return;
              onResearchEvent(event);
            })
          : undefined;
        const credentials =
          typeof gatesOrWebSearchEnabled === 'object' && gatesOrWebSearchEnabled !== null
            ? gatesOrWebSearchEnabled.credentials
            : undefined;
        let outcome: Awaited<ReturnType<typeof executeWebTool>>;
        try {
          outcome = await executeWebTool(toolName, args, {
            conversationId,
            signal,
            userId,
            credentials,
            ...(callOptions?.objective ? { objective: callOptions.objective } : {}),
          });
        } finally {
          unsubscribe?.();
        }
        return {
          toolCallId: toolCall.id,
          output: outcome.output,
          isError: outcome.isError,
          ...(outcome.searchResults ? { searchResults: outcome.searchResults } : {}),
          ...(outcome.research ? { research: outcome.research } : {}),
        };
      }

      if (toolName === 'read_spill') {
        const result = await readSpilledOutput(args);
        return { toolCallId: toolCall.id, output: result.output, isError: result.isError };
      }

      if (toolName === 'read_archive') {
        if (!conversationId) {
          return { toolCallId: toolCall.id, output: 'Archived context requires an active conversation.', isError: true };
        }
        const query = parseArchiveQueryArgs(args);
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

      if (toolName === 'load_skill' || toolName === 'skill_load') {
        const query = String(args.name || args.id || '').trim().toLowerCase();
        // Check custom skills in durableStore
        const customSkills = durableStore.listCustomSkills(userId);
        const querySlug = query.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const customExact = customSkills.find((cs) => {
          const idLower = cs.id.toLowerCase();
          const nameLower = cs.name.toLowerCase();
          const cleanName = cs.name.replace(/\s+/g, '').toLowerCase();
          return (
            idLower === query ||
            nameLower === query ||
            cleanName === query ||
            (querySlug.length > 0 && idLower === `skill-${querySlug}`)
          );
        });
        const customMatch = customExact ?? customSkills.find((cs) => {
          const idLower = cs.id.toLowerCase();
          const nameLower = cs.name.toLowerCase();
          return query.length > 0 && (idLower.includes(query) || nameLower.includes(query));
        });

        const formatSkillBlock = (skill: {
          name: string;
          id: string;
          instructions: string;
          packageId?: string;
          ownerPluginId?: string;
          ownerPluginFolderName?: string;
          files?: Array<{ path: string; bytes: number; isExecutable?: boolean; kind?: string }>;
          resources?: Array<{ path: string; bytes: number; content: string }>;
          resourceSummary?: {
            totalFiles: number;
            executableCount: number;
            binaryCount: number;
            blockedCount: number;
            runtimes: string[];
            manifestFiles: string[];
          };
          compatibilityWarnings?: string[];
          dependencies?: string[];
          declaredTools?: string[];
        }) => {
          const blocks = [`<skill name="${skill.name}" id="${skill.id}">`];
          if (skill.ownerPluginId) {
            blocks.push(
              `<owner_plugin id="${skill.ownerPluginId}"${skill.ownerPluginFolderName ? ` name="${skill.ownerPluginFolderName}"` : ''} />`,
            );
          }
          if (skill.resourceSummary) {
            const s = skill.resourceSummary;
            const parts = [
              `files=${s.totalFiles}`,
              `executable=${s.executableCount}`,
              `binary=${s.binaryCount}`,
              ...(s.blockedCount > 0 ? [`blocked=${s.blockedCount}`] : []),
              ...(s.runtimes.length > 0 ? [`runtimes=${s.runtimes.join(',')}`] : []),
              ...(s.manifestFiles.length > 0 ? [`manifests=${s.manifestFiles.join(',')}`] : []),
            ];
            blocks.push(`<resource_summary>${parts.join(' ')}</resource_summary>`);
          }
          blocks.push(`<instructions>\n${skill.instructions}\n</instructions>`);
          if (skill.compatibilityWarnings && skill.compatibilityWarnings.length > 0) {
            blocks.push(
              `<compatibility>\nThe following limitations apply; instructions are preserved, but unsupported operations must be reported rather than simulated:\n${skill.compatibilityWarnings.map((warning) => `- ${warning}`).join('\n')}\n</compatibility>`,
            );
          }
          if (skill.dependencies && skill.dependencies.length > 0) {
            blocks.push(`<dependencies>\n${skill.dependencies.map((entry) => `- ${entry}`).join('\n')}\nAP-Chat never installs dependencies automatically. Report a missing dependency to the user instead of installing it silently.\n</dependencies>`);
          }
          if (skill.files && skill.files.length > 0) {
            blocks.push(
              `<files>\n${skill.files
                .map((f) => {
                  const meta = [`${f.bytes} bytes`];
                  if (f.kind && f.kind !== 'other') meta.push(f.kind);
                  if (f.isExecutable) meta.push('executable');
                  return `- ${f.path} (${meta.join(', ')})`;
                })
                .join('\n')}\n</files>`,
            );
          }
          if (skill.resources && skill.resources.length > 0) {
            // Instructions and the file manifest always arrive; companions are
            // budgeted so one load cannot swallow the context window.
            const { include, omitted } = selectSkillResourcesForLoad(skill.resources, skill.instructions ?? '');
            for (const r of include) {
              blocks.push(`<resource path="${r.path}">\n${r.content}\n</resource>`);
            }
            if (omitted.length > 0) {
              blocks.push(
                `<resources_not_inlined>\n${omitted
                  .map((r) => `- ${r.path} (${r.bytes} bytes)`)
                  .join('\n')}\nLoad these with read_skill_file only if the task needs them.\n</resources_not_inlined>`,
              );
            }
          }
          blocks.push('</skill>');
          return blocks.join('\n\n');
        };

        if (customMatch && customMatch.enabled) {
          recordSkillLoaded({ skillId: customMatch.id, conversationId, executionId: runId, toolCallId: toolCall.id }, { source: 'server-tool' });
          return {
            toolCallId: toolCall.id,
            output: formatSkillBlock(customMatch),
            isError: false,
          };
        }

        // Check file-based skill library
        const lib = skillRuntime.loadLibrary();
        const exactMatch = lib.skills.find((s) => {
          const idLower = s.id.toLowerCase();
          const nameLower = s.name.toLowerCase();
          const cleanName = s.name.replace(/\s+/g, '').toLowerCase();
          const owner = s.ownerPluginId?.toLowerCase();
          const slug = nameLower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          return (
            idLower === query ||
            nameLower === query ||
            cleanName === query ||
            (querySlug.length > 0 && idLower === `skill-${querySlug}`) ||
            (owner && slug && (query === `${owner}:${slug}` || query === `${owner}/${slug}`))
          );
        });
        const diskMatch = exactMatch ?? lib.skills.find((s) => {
          const idLower = s.id.toLowerCase();
          const nameLower = s.name.toLowerCase();
          return query.length > 0 && (idLower.includes(query) || nameLower.includes(query));
        });

        if (diskMatch) {
          recordSkillLoaded(
            { skillId: diskMatch.id, packageId: diskMatch.packageId, conversationId, executionId: runId, toolCallId: toolCall.id },
            { source: 'server-tool', detail: { resources: diskMatch.files.length } },
          );
          return {
            toolCallId: toolCall.id,
            output: formatSkillBlock(diskMatch),
            isError: false,
          };
        }

        const available = [
          ...customSkills.filter((s) => s.enabled).map((s) => `${s.name} (${s.id})`),
          ...lib.skills.map((s) => `${s.name} (${s.id})`),
        ].join(', ');

        return {
          toolCallId: toolCall.id,
          output: `Skill "${query}" not found or disabled. Available skills: ${available || 'none'}`,
          isError: true,
        };
      }

      if (toolName === 'read_skill_file') {
        const skillRef = String(args.skill || args.skillId || args.name || '').trim();
        const filePath = String(args.path || args.file || '').trim();
        if (!skillRef || !filePath) {
          return {
            toolCallId: toolCall.id,
            output: 'Error: read_skill_file requires "skill" and "path" parameters.',
            isError: true,
          };
        }
        const readOptions: GetSkillFileOptions = {};
        if (typeof args.startLine === 'number' && Number.isFinite(args.startLine)) {
          readOptions.startLine = Math.max(1, Math.trunc(args.startLine));
        }
        if (typeof args.endLine === 'number' && Number.isFinite(args.endLine)) {
          readOptions.endLine = Math.max(1, Math.trunc(args.endLine));
        }
        if (typeof args.maxBytes === 'number' && Number.isFinite(args.maxBytes)) {
          readOptions.maxBytes = Math.max(256, Math.trunc(args.maxBytes));
        }
        if (args.mode === 'full' || args.mode === 'range' || args.mode === 'preview' || args.mode === 'metadata') {
          readOptions.mode = args.mode;
        }
        const result = skillRuntime.readSkillFileRich
          ? await skillRuntime.readSkillFileRich(skillRef, filePath, readOptions)
          : skillRuntime.readSkillFile(skillRef, filePath, readOptions);
        if (!result.ok) {
          return {
            toolCallId: toolCall.id,
            output: `Error: ${result.error}`,
            isError: true,
          };
        }
        const isAsset = Boolean(result.kind && ['asset', 'image', 'template'].includes(result.kind)) || result.inspectionKind === 'image-metadata';
        recordResourceAccess(
          {
            skillId: result.skillId,
            pluginId: result.ownerPluginId,
            conversationId,
            executionId: runId,
            toolCallId: toolCall.id,
          },
          {
            source: 'server-tool',
            isAsset,
            detail: { path: result.path, bytes: result.bytes, isText: result.isText, mimeType: result.mimeType, inspectionKind: result.inspectionKind },
          },
        );
        const attrs = [
          `skill="${result.skillName}"`,
          `path="${result.path}"`,
          `bytes="${result.bytes}"`,
          ...(result.mimeType ? [`mime="${result.mimeType}"`] : []),
          ...(result.inspectionKind ? [`kind="${result.inspectionKind}"`] : []),
          ...(result.startLine !== undefined && result.endLine !== undefined
            ? [`lines="${result.startLine}-${result.endLine}${result.totalLines !== undefined ? `/${result.totalLines}` : ''}"`]
            : []),
          ...(result.truncated ? ['truncated="true"'] : []),
        ].join(' ');
        return {
          toolCallId: toolCall.id,
          output: `<skill_file ${attrs}>\n${result.content}\n</skill_file>`,
          isError: false,
        };
      }


      if (toolName === 'run_skill_script') {
        // A model can emit a sandbox call it was never offered; the switch holds.
        if (!sandboxEnabled) {
          return {
            toolCallId: toolCall.id,
            output: 'Sandbox execution is disabled for this run (sandbox is off).',
            isError: true,
          };
        }
        if (!conversationId) {
          return {
            toolCallId: toolCall.id,
            output: 'Sandbox tools require an active conversation.',
            isError: true,
          };
        }
        const skillRef = String(args.skill || '').trim();
        const scriptPath = String(args.script || '').trim();
        if (!skillRef || !scriptPath) {
          return {
            toolCallId: toolCall.id,
            output: 'Error: run_skill_script requires "skill" and "script".',
            isError: true,
          };
        }
        const argv = Array.isArray(args.args) ? args.args.map(String) : [];

        // Keep explicit test/DI seam when caller supplied a custom resolveScript mock.
        if (this.customSkillRuntime.resolveScript) {
          const resolved = skillRuntime.resolveScript(skillRef, scriptPath);
          if (!resolved.ok) {
            return { toolCallId: toolCall.id, output: `Error: ${resolved.error}`, isError: true };
          }
          const argvList = [resolved.path, ...argv];
          const argvLiteral = argvList.map((value) => JSON.stringify(value)).join(', ');
          const code = resolved.language === 'python'
            ? `import sys\nsys.argv = [${argvLiteral}]\n${resolved.content}`
            : resolved.content;
          const result = await serverSandbox.execute(
            {
              sessionId: conversationId,
              language: resolved.language,
              code,
              ...(resolved.language !== 'python' ? { argv: argvList } : {}),
            },
            runId,
            signal,
          );
          const success = result.status === 'success';
          recordScriptExecution(
            {
              skillId: resolved.skillId,
              packageId: resolved.packageId,
              pluginId: resolved.ownerPluginId,
              conversationId,
              executionId: result.executionId || runId,
              toolCallId: toolCall.id,
            },
            success,
            {
              script: resolved.path,
              status: result.status,
              exitCode: result.exitCode ?? null,
              durationMs: result.durationMs,
              changedFiles: result.changedFiles?.length ?? 0,
            },
          );
          const missingDependency = !success && /(?:ModuleNotFoundError|No module named|ImportError)/i.test(`${result.stderr} ${result.error ?? ''}`);
          const sections = [`${resolved.skillName}/${resolved.path}:`];
          if (success) {
            sections.push(result.stdout || '(script produced no stdout)');
          } else {
            sections.push(`Error (${result.status}${result.exitCode !== undefined && result.exitCode !== null ? `, exit ${result.exitCode}` : ''}): ${result.stderr || result.error || 'script failed'}`);
            if (result.stdout) sections.push(`stdout:\n${result.stdout}`);
            if (missingDependency) {
              sections.push(
                `Missing dependency detected. AP-Chat does not install dependencies automatically. Required by this skill: ${(resolved.dependencies ?? []).join('; ') || 'see skill compatibility field'}. Install it in the authorized runtime or continue without the script.`,
              );
            }
          }
          if (result.changedFiles && result.changedFiles.length > 0) {
            sections.push(`Produced/updated files: ${result.changedFiles.slice(0, 12).join(', ')}`);
          }
          if (success && result.stderr) sections.push(`stderr:\n${result.stderr}`);
          return { toolCallId: toolCall.id, output: clampToolOutput(sections.join('\n')), isError: !success };
        }

        // Default production path: staged execution-scoped skill workspace.
        const inputs = Array.isArray(args.inputs) ? args.inputs.map(String) : undefined;
        const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
          ? Math.max(1_000, Math.min(300_000, Math.trunc(args.timeoutMs)))
          : undefined;
        const lib = skillRuntime.loadLibrary();
        const pluginState = durableStore.getBuiltinPluginState(userId ?? 'default-user');
        const execResult = await runSkillScriptInWorkspace({
          skillRef,
          scriptPath,
          args: argv,
          ...(inputs ? { inputs } : {}),
          conversationId,
          executionId: runId ?? uuidv7(),
          toolCallId: toolCall.id,
          runId,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
          library: lib,
          pluginState,
        });
        const label = `${execResult.skillName || skillRef}/${execResult.scriptPath}`;
        const sections = [`${label}:`];
        if (execResult.ok) {
          sections.push(execResult.stdout || '(script produced no stdout)');
        } else {
          sections.push(
            `Error (${execResult.status}${execResult.exitCode !== null ? `, exit ${execResult.exitCode}` : ''}): ${execResult.stderr || execResult.error || 'script failed'}`,
          );
          if (execResult.stdout) sections.push(`stdout:\n${execResult.stdout}`);
          if (execResult.missingDependency) {
            sections.push(
              `Missing dependency detected ("${execResult.missingDependency}"). AP-Chat does not install dependencies automatically. Install it in the authorized runtime or continue without the script.`,
            );
          }
        }
        sections.push(
          `Isolation: ${execResult.isolation}${execResult.sandboxEnforced ? ' (OS sandbox enforced)' : ' (OS sandbox not enforced)'}${execResult.degradedReason ? ` — ${execResult.degradedReason}` : ''}.`,
        );
        if (execResult.outputs.length > 0) {
          sections.push(
            `Produced/updated files: ${execResult.outputs.slice(0, 12).map((o) => o.sandboxPath ?? o.path).join(', ')}`,
          );
        }
        if (execResult.ok && execResult.stderr) sections.push(`stderr:\n${execResult.stderr}`);
        return { toolCallId: toolCall.id, output: clampToolOutput(sections.join('\n')), isError: !execResult.ok };
      }

      if (toolName === 'workspace_grep' || toolName === 'workspace_search' || toolName === 'workspace_code_navigation' || toolName === 'search_trace_inspect') {
        if (!sandboxEnabled) {
          return { toolCallId: toolCall.id, output: 'Workspace search is disabled for this run (sandbox is off).', isError: true };
        }
        if (!conversationId) {
          return { toolCallId: toolCall.id, output: 'Workspace search requires an active conversation.', isError: true };
        }
        try {
          const owner = userId || 'default-user';
          const record = workspaceService.ensureWorkspaceForConversation(owner, conversationId);
          const root = workspaceService.workspaceRoot(record.workspaceId);
          const lsp = createLspNavigationBridge(getLspManager(), (workspaceId) => workspaceId === record.workspaceId
            ? { projectId: record.workspaceId, ownerId: owner, workspaceRoot: root, allowedRoots: [root], sourceKind: 'server' as const }
            : null);
          const searchContext = {
            workspaceId: record.workspaceId,
            root,
            allowedRoots: [root],
            storeDir: path.join(resolveExecutionDataDir(), 'search-index'),
            lsp,
            ...(signal ? { signal } : {}),
          };
          const output = toolName === 'workspace_grep'
            ? await executeWorkspaceGrep(searchContext, args)
            : toolName === 'workspace_search'
              ? await executeWorkspaceSearch(searchContext, args)
              : toolName === 'workspace_code_navigation'
                ? await executeWorkspaceCodeNavigation(searchContext, args)
                : await executeSearchTraceInspect(searchContext, args);
          return { toolCallId: toolCall.id, output: clampToolOutput(JSON.stringify(output)), isError: false };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { toolCallId: toolCall.id, output: { error: message }, isError: true };
        }
      }

      if (toolName === 'workspace_info' || toolName === 'workspace_prepare' || toolName === 'workspace_dev' || toolName === 'workspace_tool') {
        if (!sandboxEnabled) {
          return { toolCallId: toolCall.id, output: 'Sandbox execution is disabled for this run (sandbox is off).', isError: true };
        }
        if (!conversationId) {
          return { toolCallId: toolCall.id, output: 'Workspace tools require an active conversation.', isError: true };
        }
        const outcome = await executeWorkspaceTool(toolName, args, {
          userId: userId || 'default-user',
          conversationId,
          ...(runId ? { runId } : {}),
          toolCallId: toolCall.id,
          ...(signal ? { signal } : {}),
        });
        return { toolCallId: toolCall.id, output: clampToolOutput(typeof outcome.output === 'string' ? outcome.output : JSON.stringify(outcome.output)), isError: outcome.isError };
      }

      if (isSandboxTool(toolName)) {
        // A model can emit a sandbox call it was never offered; the switch holds.
        if (!sandboxEnabled) {
          return {
            toolCallId: toolCall.id,
            output: 'Sandbox execution is disabled for this run (sandbox is off).',
            isError: true,
          };
        }

        if (!conversationId) {
          return {
            toolCallId: toolCall.id,
            output: 'Sandbox tools require an active conversation.',
            isError: true,
          };
        }

        const workspaceCtx = {
          userId: userId || 'default-user',
          conversationId,
          ...(runId ? { runId } : {}),
          toolCallId: toolCall.id,
          ...(signal ? { signal } : {}),
        };
        // Every existing sandbox tool now operates in the same persistent
        // workspace root the workspace tools and UI use.
        try {
          workspaceService.ensureWorkspaceForConversation(workspaceCtx.userId, conversationId);
        } catch (err) {
          return { toolCallId: toolCall.id, output: { error: err instanceof Error ? err.message : 'Workspace is unavailable.' }, isError: true };
        }

        // Background shells and terminals started by the legacy shell tools run
        // in the workspace's own process registry, so the workspace process
        // list, log stream and preview detection see every process regardless
        // of which tool surface started it. Remote runtimes keep their own store.
        const shellTarget = (): { store: ReturnType<typeof shellTasksFor>; scopeId: string; rootDir: string; maxProcesses: number | null } => {
          const shared = workspaceService.processBackendForConversation(workspaceCtx.userId, conversationId);
          if (shared) return shared;
          return {
            store: shellTasksFor(serverSandbox),
            scopeId: conversationId,
            rootDir: serverSandbox.getOrCreateSession(conversationId).sandboxDir,
            maxProcesses: null,
          };
        };
        const shellCapacityError = (target: { store: ReturnType<typeof shellTasksFor>; scopeId: string; maxProcesses: number | null }): string | null => {
          if (target.maxProcesses === null) return null;
          const running = target.store.list(target.scopeId).filter((record) => record.status === 'running').length;
          return running >= target.maxProcesses
            ? `Workspace process limit reached (${target.maxProcesses}). Stop a process before starting another.`
            : null;
        };

        if (toolName === 'install_package') {
          const outcome = await executeInstallPackage(args, workspaceCtx);
          return { toolCallId: toolCall.id, output: clampToolOutput(typeof outcome.output === 'string' ? outcome.output : JSON.stringify(outcome.output)), isError: outcome.isError };
        }

        if (toolName === 'reset_sandbox') {
          const outcome = await executeResetWorkspace(workspaceCtx);
          return { toolCallId: toolCall.id, output: clampToolOutput(JSON.stringify(outcome.output)), isError: outcome.isError };
        }

        if (toolName === 'run_code') {
          const code = String(args.code || '');
          const lang = String(args.language || 'python') as 'python' | 'javascript' | 'typescript';
          const result = await serverSandbox.execute(
            { sessionId: conversationId, language: lang, code },
            runId,
            signal,
          );
          const stdout = clipText(result.stdout, 4000);
          const stderr = clipText(result.stderr, 4000);
          return {
            toolCallId: toolCall.id,
            // Structured, like the browser path: the status, both streams and
            // any truncation are visible instead of a single flattened string.
            output: {
              status: result.status,
              durationMs: result.durationMs,
              stdout: stdout.text || (result.status === 'success' ? '(no stdout)' : ''),
              stderr: stderr.text,
              ...(stdout.truncated ? { stdoutTruncated: true, stdoutBytes: byteLength(result.stdout) } : {}),
              ...(stderr.truncated ? { stderrTruncated: true, stderrBytes: byteLength(result.stderr) } : {}),
              changedFiles: result.changedFiles,
              ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
              ...(result.isolation ? { isolation: result.isolation } : {}),
              ...(result.sandboxAdapter ? { sandboxAdapter: result.sandboxAdapter } : {}),
              ...(result.sandboxEnforced !== undefined ? { sandboxEnforced: result.sandboxEnforced } : {}),
              ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
              ...(result.errorKind ? { errorKind: result.errorKind } : {}),
              ...(result.error ? { error: result.error } : {}),
            },
            isError: result.status !== 'success',
          };
        }

        if (toolName === 'run_shell_background') {
          const command = String(args.command || '');
          const target = shellTarget();
          const { store, scopeId, rootDir } = target;
          try {
            const capacity = shellCapacityError(target);
            if (capacity) return { toolCallId: toolCall.id, output: { error: capacity }, isError: true };
            const timeout = normalizeShellTimeout(args.timeout_ms, 120_000);
            if (!timeout.ok) return { toolCallId: toolCall.id, output: `Error: ${timeout.error}`, isError: true };
            const supervisor = new ProcessSupervisor(store);
            const handle = supervisor.start({ conversationId: scopeId, command, timeoutMs: timeout.ms, cwd: rootDir, workspaceRoot: rootDir, executionEnvironment: workspaceService.executionEnvironmentForConversation(conversationId) });
            const rec = store.get(handle.processId, scopeId);
            return { toolCallId: toolCall.id, output: { taskId: rec.taskId, pid: rec.pid, status: rec.status, cwd: rec.cwd, startedAt: rec.startedAt, timeoutMs: rec.timeoutMs, command: rec.command, note: 'Do not poll. Use shell_status {action:"wait_output", task_id, since_seq:0} to suspend until new output arrives, or action "wait_exit" to suspend until it ends.' }, isError: false };
          } catch (err) {
            return { toolCallId: toolCall.id, output: { error: err instanceof Error ? err.message : 'Could not start background shell.' }, isError: true };
          }
        }
        if (toolName === 'shell_status') {
          const taskId = String(args.task_id ?? args.taskId ?? '');
          const action = String(args.action || 'status');
          const { store, scopeId } = shellTarget();
          try {
            if (action === 'cancel') return { toolCallId: toolCall.id, output: { ...store.cancel(taskId, scopeId) }, isError: false };
            if (action === 'wait_exit' || action === 'wait_output') {
              const timeout = normalizeShellTimeout(args.timeout_ms, 30_000);
              if (!timeout.ok) return { toolCallId: toolCall.id, output: `Error: ${timeout.error}`, isError: true };
              const record = action === 'wait_exit'
                ? await store.waitForExit(taskId, scopeId, timeout.ms)
                : await store.waitForOutput(taskId, scopeId, timeout.ms, { afterSeq: typeof args.since_seq === 'number' ? args.since_seq : undefined });
              // A wait returns the record, not the log: the model fetches only
              // the bytes it needs, so a wake-up never floods the transcript.
              return {
                toolCallId: toolCall.id,
                output: {
                  ...record,
                  logHint: record.status === 'running'
                    ? `outputSeq=${record.outputSeq}. New output is available or the wait timed out. Read it with shell_status {action:"output", task_id:"${taskId}", offset:0, limit:4000} and then wait again from that nextOffset.`
                    : `Process ended (${record.status}${record.exitCode !== null ? `, exit ${record.exitCode}` : ''}). Read the log once with action "output" and offset 0.`,
                },
                isError: false,
              };
            }
            if (action === 'output') {
              const stream = args.stream === 'stderr' || args.stream === 'combined' ? args.stream : 'stdout';
              return { toolCallId: toolCall.id, output: store.readOutput(taskId, scopeId, Number(args.offset) || 0, Number(args.limit) || 8000, stream), isError: false };
            }
            return { toolCallId: toolCall.id, output: { ...store.get(taskId, scopeId) }, isError: false };
          } catch (err) {
            return { toolCallId: toolCall.id, output: { error: err instanceof Error ? err.message : 'Shell task unavailable.' }, isError: true };
          }
        }

        if (toolName === 'pty_session') {
          const action = String(args.action || '');
          const target = shellTarget();
          const { store, scopeId, rootDir } = target;
          const supervisor = new ProcessSupervisor(store);
          try {
            if (action === 'start') {
              const command = String(args.command || '');
              if (!command.trim()) return { toolCallId: toolCall.id, output: { error: 'pty_session start needs a command.' }, isError: true };
              const capacity = shellCapacityError(target);
              if (capacity) return { toolCallId: toolCall.id, output: { error: capacity }, isError: true };
              const timeout = normalizeShellTimeout(args.timeout_ms, 120_000);
              if (!timeout.ok) return { toolCallId: toolCall.id, output: { error: timeout.error }, isError: true };
              const handle = supervisor.startPty({ conversationId: scopeId, command, timeoutMs: timeout.ms, cwd: rootDir, workspaceRoot: rootDir, executionEnvironment: workspaceService.executionEnvironmentForConversation(conversationId), cols: Number(args.cols) || undefined, rows: Number(args.rows) || undefined });
              const rec = store.get(handle.processId, scopeId);
              return { toolCallId: toolCall.id, output: { taskId: rec.taskId, pid: rec.pid, status: rec.status, command: rec.command, note: 'Interactive terminal started. Send input with action "write", read with action "read", and wait with action "wait_output" or "wait_exit". Do not poll.' }, isError: false };
            }
            const taskId = String(args.task_id ?? args.taskId ?? '');
            if (!taskId) return { toolCallId: toolCall.id, output: { error: 'pty_session needs task_id for this action.' }, isError: true };
            if (action === 'write') {
              const handle = supervisor.writeInput(taskId, scopeId, String(args.data ?? ''));
              return { toolCallId: toolCall.id, output: { taskId, state: handle.state }, isError: false };
            }
            if (action === 'resize') {
              const handle = supervisor.resize(taskId, scopeId, Number(args.cols) || 120, Number(args.rows) || 32);
              return { toolCallId: toolCall.id, output: { taskId, state: handle.state }, isError: false };
            }
            if (action === 'cancel') {
              const handle = supervisor.cancel(taskId, scopeId);
              return { toolCallId: toolCall.id, output: { taskId, state: handle.state, exitCode: handle.exitCode }, isError: false };
            }
            if (action === 'read') {
              const win = supervisor.readOutput(taskId, scopeId, Number(args.offset) || 0, Number(args.limit) || 8000, 'combined');
              return { toolCallId: toolCall.id, output: { text: win.text, nextOffset: win.nextOffset, omittedTailBytes: win.omittedTailBytes, state: win.state, outputSeq: win.outputSeq }, isError: false };
            }
            if (action === 'wait_output') {
              const timeout = normalizeShellTimeout(args.timeout_ms, 30_000);
              if (!timeout.ok) return { toolCallId: toolCall.id, output: { error: timeout.error }, isError: true };
              const win = await supervisor.waitForOutput(taskId, scopeId, Number(args.offset) || 0, timeout.ms);
              return { toolCallId: toolCall.id, output: { text: win.text, nextOffset: win.nextOffset, omittedTailBytes: win.omittedTailBytes, state: win.state, outputSeq: win.outputSeq }, isError: false };
            }
            if (action === 'wait_exit') {
              const timeout = normalizeShellTimeout(args.timeout_ms, 30_000);
              if (!timeout.ok) return { toolCallId: toolCall.id, output: { error: timeout.error }, isError: true };
              const handle = await supervisor.waitForExit(taskId, scopeId, timeout.ms);
              return { toolCallId: toolCall.id, output: { taskId, state: handle.state, exitCode: handle.exitCode, signal: handle.signal }, isError: false };
            }
            if (action === 'status') {
              const handle = supervisor.status(taskId, scopeId);
              return { toolCallId: toolCall.id, output: { taskId, state: handle.state, pid: handle.pid, exitCode: handle.exitCode, signal: handle.signal }, isError: false };
            }
            return { toolCallId: toolCall.id, output: { error: `Unknown pty_session action "${action}".` }, isError: true };
          } catch (err) {
            return { toolCallId: toolCall.id, output: { error: err instanceof Error ? err.message : 'Terminal session unavailable.' }, isError: true };
          }
        }

        if (toolName === 'run_shell') {
          const command = String(args.command || '');
          // Background-first for commands a named rule knows will not return.
          // `background:false` is the explicit escape hatch to block anyway.
          const autoBackground = args.background !== false && isLongRunningShellCommand(command);
          if (args.background === true || autoBackground) {
            const target = shellTarget();
            const { store, scopeId, rootDir } = target;
            try {
              const capacity = shellCapacityError(target);
              if (capacity) return { toolCallId: toolCall.id, output: { error: capacity }, isError: true };
              const timeout = normalizeShellTimeout(args.timeout_ms, 120_000);
              if (!timeout.ok) return { toolCallId: toolCall.id, output: `Error: ${timeout.error}`, isError: true };
              const supervisor = new ProcessSupervisor(store);
              const handle = supervisor.start({ conversationId: scopeId, command, timeoutMs: timeout.ms, cwd: rootDir, workspaceRoot: rootDir, executionEnvironment: workspaceService.executionEnvironmentForConversation(conversationId) });
              const rec = store.get(handle.processId, scopeId);
              return {
                toolCallId: toolCall.id,
                output: {
                  taskId: rec.taskId, pid: rec.pid, status: rec.status, cwd: rec.cwd,
                  startedAt: rec.startedAt, timeoutMs: rec.timeoutMs, command: rec.command,
                  backgrounded: true,
                  note: autoBackground
                    ? 'Started in the background: this command is a known long-running form (server, watcher, dev loop, sleep or tail -f). Do not poll. Use shell_status {action:"wait_output", task_id, since_seq:0} to suspend until new output arrives, or "wait_exit" to suspend until it ends. Pass background:false on run_shell to force a blocking run.'
                    : 'Started in the background as requested. Use shell_status {action:"wait_output", task_id, since_seq:0} to suspend until new output arrives, or "wait_exit" to suspend until it ends.',
                },
                isError: false,
              };
            } catch (err) {
              return { toolCallId: toolCall.id, output: { error: err instanceof Error ? err.message : 'Could not start background shell.' }, isError: true };
            }
          }
          const plan = parseShellScript(command, { allowPipes: true });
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
                const result = await serverSandbox.runShell(conversationId, stage, runId, signal, stageStdin);
                return {
                  status: result.status,
                  stdout: result.stdout,
                  stderr: result.stderr,
                  changedFiles: result.changedFiles,
                  ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
                  ...(result.error ? { error: result.error } : {}),
                };
              },
              read: (path) => serverSandbox.readFile(conversationId, path),
              write: (path, content) => { serverSandbox.writeFile(conversationId, path, content, runId); },
            });
            const rendered = [
              ...sequence.steps.map((step) =>
                `${step.status === 'success' ? 'ok' : step.status === 'skipped' ? 'skipped' : 'failed'}: ${step.command}`),
              ...(sequence.stdout ? [sequence.stdout] : []),
              ...(sequence.stderr ? [sequence.stderr] : []),
              ...(sequence.changedFiles.length > 0 ? [`Changed files: ${sequence.changedFiles.join(', ')}`] : []),
              ...(sequence.error ? [`Error: ${sequence.error}`] : []),
              `Exit code: ${sequence.exitCode ?? (sequence.status === 'success' ? 0 : 'unknown')}`,
            ].join('\n');
            return {
              toolCallId: toolCall.id,
              output: await spillToolOutput(rendered, { conversationId }),
              isError: sequence.status === 'error',
            };
          }
          const result = await serverSandbox.runShell(conversationId, command, runId, signal);
          const rawStdout = result.stdout || (result.status === 'success' ? '(no output)' : '');
          const rawStderr = result.stderr;
          const stdoutText = await spillToolOutput(rawStdout, { conversationId });
          const stderrText = await spillToolOutput(rawStderr, { conversationId });
          return {
            toolCallId: toolCall.id,
            output: {
              command,
              status: result.status,
              durationMs: result.durationMs,
              stdout: stdoutText,
              stderr: stderrText,
              ...(rawStdout.length > SPILL_THRESHOLD_CHARS ? { stdoutSpilled: true, stdoutChars: rawStdout.length } : {}),
              ...(rawStderr.length > SPILL_THRESHOLD_CHARS ? { stderrSpilled: true, stderrChars: rawStderr.length } : {}),
              changedFiles: result.changedFiles,
              ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
              ...(result.isolation ? { isolation: result.isolation } : {}),
              ...(result.sandboxAdapter ? { sandboxAdapter: result.sandboxAdapter } : {}),
              ...(result.sandboxEnforced !== undefined ? { sandboxEnforced: result.sandboxEnforced } : {}),
              ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
              ...(result.errorKind ? { errorKind: result.errorKind } : {}),
              ...(result.error ? { error: result.error } : {}),
            },
            isError: result.status !== 'success',
          };
        }

        if (toolName === 'edit_file') {
          const pathCheck = normalizeVirtualPath(args.path ?? args.filename ?? args.file);
          if (!pathCheck.ok) {
            return { toolCallId: toolCall.id, output: { error: pathCheck.error }, isError: true };
          }
          const relPath = pathCheck.path;
          const edits = parseEditList(
            Array.isArray(args.edits)
              ? args.edits
              : [{
                  target: args.target ?? args.targetContent ?? args.old_string,
                  replacement: args.replacement ?? args.replacementContent ?? args.new_string,
                }],
          );
          if (!edits.ok) {
            return { toolCallId: toolCall.id, output: { error: `Edit rejected for ${relPath}: ${edits.error}` }, isError: true };
          }
          const before = serverSandbox.readFile(conversationId, relPath);
          if (before === null) {
            return { toolCallId: toolCall.id, output: { error: `File "${relPath}" does not exist in the sandbox. Use write_file to create it.` }, isError: true };
          }
          const editPayload = Array.isArray(args.edits)
            ? { path: relPath, edits: args.edits, expected_revision: args.expected_revision }
            : { path: relPath, target: args.target, replacement: args.replacement, expected_revision: args.expected_revision };
          const intent = verifyIntent(
            captureIntent('edit_file', args),
            { toolName: 'edit_file', arguments: editPayload },
            { declaredTransformations: ['path', 'expected_revision'] },
          );
          if (!intent.ok) {
            const enforce = toolReliabilityFlags().integrity === 'enforce';
            recordToolReliability({ stage: 'integrity', status: 'mismatch', tool: 'edit_file', surface: 'server', refused: enforce });
            if (enforce) return { toolCallId: toolCall.id, output: { error: intent.message, code: 'intent_execution_mismatch' }, isError: true };
          }
          const ledgerMode = toolReliabilityFlags().readLedger;
          const editDecision = ledgerMode === 'off' ? { ok: true as const } : serverReadLedger.checkMutation({
            conversationId,
            path: relPath,
            currentRevision: contentRevision(before),
            fileExists: true,
            existingIsEmpty: before.length === 0,
            mode: 'edit',
            expectedRevision: args.expected_revision,
          });
          if (!editDecision.ok && ledgerMode === 'enforce') {
            recordToolReliability({ stage: 'execution', status: 'rejected', tool: 'edit_file', surface: 'server', refused: true, categories: [editDecision.code] });
            return { toolCallId: toolCall.id, output: { error: editDecision.message, code: editDecision.code }, isError: true };
          }
          const hookOutcome = await harnessHooks().dispatch(harnessEvent('file.before_change', conversationId, conversationId, conversationId, { path: relPath }));
          if (hookOutcome.decision === 'deny') {
            return { toolCallId: toolCall.id, output: { error: hookOutcome.failures[0]?.message ?? 'Change vetoed by a lifecycle hook.' }, isError: true };
          }
          const proposal = applyEditHookProposals({ path: relPath, edits: edits.edits, outcome: hookOutcome, parseEdits: (raw) => parseEditList(raw) });
          if (proposal.refused.length > 0) {
            return { toolCallId: toolCall.id, output: { error: `Hook proposal refused: ${proposal.refused.join('; ')}` }, isError: true };
          }
          const engine = serverPatchStore(serverSandbox)(conversationId);
          let editedContent: string;
          try {
            const changeSet = engine.stage([
              exactEditOperation('edit', proposal.path, proposal.edits, typeof args.expected_revision === 'string' ? args.expected_revision : undefined),
            ]);
            engine.apply(changeSet);
            editedContent = serverSandbox.readFile(conversationId, relPath) ?? before;
          } catch (err) {
            return { toolCallId: toolCall.id, output: { error: `Edit rejected for ${relPath}:\n${err instanceof Error ? err.message : String(err)}` }, isError: true };
          }
          const edited = { ok: true as const, content: editedContent, applied: [] as { edit: number; line: number; removedLines: number; addedLines: number; preview: string }[], notes: [] as string[] };
          const file = serverSandbox.writeFile(conversationId, proposal.path, edited.content, runId);
          serverReadLedger.invalidate(conversationId, relPath);
          const change = createUnifiedDiff(relPath, before, edited.content);
          return {
            toolCallId: toolCall.id,
            output: {
              message: `Edited ${relPath} with ${edits.edits.length} edits; ${relPath} now has ${byteLength(edited.content)} bytes.`,
              path: file.path,
              bytes: file.size,
              revision: contentRevision(edited.content),
              edits: edited.applied,
              ...(edited.notes.length > 0 ? { notes: edited.notes } : {}),
              changedFiles: [file.path],
              ...(change
                ? {
                    diff: change.unified,
                    additions: change.additions,
                    deletions: change.deletions,
                  }
                : {}),
            },
            isError: false,
            artifact: file.artifact as unknown as Record<string, unknown> | undefined,
          };
        }

        if (toolName === 'write_file') {
          const pathCheck = normalizeVirtualPath(args.path ?? args.filename);
          if (!pathCheck.ok) {
            return { toolCallId: toolCall.id, output: { error: pathCheck.error }, isError: true };
          }
          const relPath = pathCheck.path;
          const content = String(args.content ?? '');
          const intent = verifyIntent(
            captureIntent('write_file', args),
            { toolName: 'write_file', arguments: { path: relPath, content, mimeType: args.mimeType, overwrite: args.overwrite, expected_revision: args.expected_revision } },
            { declaredTransformations: ['path', 'mimetype', 'overwrite', 'expected_revision'] },
          );
          if (!intent.ok) {
            const enforce = toolReliabilityFlags().integrity === 'enforce';
            recordToolReliability({ stage: 'integrity', status: 'mismatch', tool: 'write_file', surface: 'server', refused: enforce });
            if (enforce) return { toolCallId: toolCall.id, output: { error: intent.message, code: 'intent_execution_mismatch' }, isError: true };
          }
          const before = serverSandbox.readFile(conversationId, relPath);
          const summary = summarizeWrite(before, content);
          if (summary.unchanged) {
            return {
              toolCallId: toolCall.id,
              output: {
                path: relPath,
                bytes: summary.bytes,
                lines: summary.totalLines,
                revision: contentRevision(content),
                unchanged: true,
                message: `${relPath} already has exactly this content; nothing was written.`,
              },
              isError: false,
            };
          }
          const writeLedgerMode = toolReliabilityFlags().readLedger;
          const writeDecision = writeLedgerMode === 'off' ? { ok: true as const } : serverReadLedger.checkMutation({
            conversationId,
            path: relPath,
            currentRevision: before === null ? '' : contentRevision(before),
            fileExists: before !== null,
            existingIsEmpty: before === null || before.length === 0,
            mode: 'write',
            expectedRevision: args.expected_revision,
            overwrite: args.overwrite,
          });
          if (!writeDecision.ok && writeLedgerMode === 'enforce') {
            recordToolReliability({ stage: 'execution', status: 'rejected', tool: 'write_file', surface: 'server', refused: true, categories: [writeDecision.code] });
            return { toolCallId: toolCall.id, output: { error: writeDecision.message, code: writeDecision.code }, isError: true };
          }
          const file = serverSandbox.writeFile(conversationId, relPath, content, runId);
          // The model authored this revision, so it counts as fully observed.
          serverReadLedger.record(conversationId, {
            path: relPath,
            revision: contentRevision(content),
            startLine: content.length === 0 ? 0 : 1,
            endLine: summary.totalLines,
            totalLines: summary.totalLines,
            bytes: summary.bytes,
            lineTruncated: false,
            complete: true,
            mode: 'exact',
            callId: toolCall.id,
            at: Date.now(),
          });
          const change = createUnifiedDiff(relPath, before ?? '', content);
          return {
            toolCallId: toolCall.id,
            output: {
              path: file.path,
              bytes: file.size,
              lines: summary.totalLines,
              revision: contentRevision(content),
              created: summary.created,
              updated: !summary.created,
              deltaBytes: summary.deltaBytes,
              deltaLines: summary.deltaLines,
              changedFiles: [file.path],
              ...(change
                ? {
                    diff: change.unified,
                    additions: change.additions,
                    deletions: change.deletions,
                  }
                : {}),
            },
            isError: false,
            artifact: file.artifact as unknown as Record<string, unknown>,
          };
        }

        if (toolName === 'view_file') {
          const pathCheck = normalizeVirtualPath(args.path ?? args.filename);
          if (!pathCheck.ok) {
            return { toolCallId: toolCall.id, output: { error: pathCheck.error }, isError: true };
          }
          const content = serverSandbox.readFile(conversationId, pathCheck.path);
          if (content === null) {
            const hint = pathSuggestionHint(pathCheck.path, serverSandbox.listFiles(conversationId).map((file) => file.path));
            return {
              toolCallId: toolCall.id,
              output: { error: `File "${pathCheck.path}" not found in sandbox.${hint} Use list_files to see what exists.` },
              isError: true,
            };
          }
          const binary = binaryFileReason(content);
          if (binary) {
            return { toolCallId: toolCall.id, output: { error: `"${pathCheck.path}" is not a text file (${binary}). Inspect it with run_code instead.` }, isError: true };
          }
          const view = viewFileWindow(content, pathCheck.path, args.offset, args.limit);
          if (!view.isError) {
            const totalLines = content.length === 0 ? 0 : content.split('\n').length;
            const header = /lines (\d+)-(\d+) of (\d+)/.exec(view.output);
            const startLine = header ? Number(header[1]) : 1;
            const endLine = header ? Number(header[2]) : totalLines;
            const clipped = /line truncated at/.test(view.output);
            serverReadLedger.record(conversationId, {
              path: pathCheck.path,
              revision: contentRevision(content),
              startLine,
              endLine,
              totalLines,
              bytes: byteLength(content),
              lineTruncated: clipped,
              complete: !clipped && startLine === 1 && endLine >= totalLines,
              mode: 'numbered',
              callId: toolCall.id,
              at: Date.now(),
            });
          }
          return { toolCallId: toolCall.id, output: view.output, isError: view.isError };
        }

        if (toolName === 'read_file') {
          const pathCheck = normalizeVirtualPath(args.path ?? args.filename);
          if (!pathCheck.ok) {
            return { toolCallId: toolCall.id, output: { error: pathCheck.error }, isError: true };
          }
          const content = serverSandbox.readFile(conversationId, pathCheck.path);
          if (content === null) {
            const hint = pathSuggestionHint(pathCheck.path, serverSandbox.listFiles(conversationId).map((file) => file.path));
            return {
              toolCallId: toolCall.id,
              output: { error: `File "${pathCheck.path}" not found in sandbox.${hint} Use list_files to see what exists.` },
              isError: true,
            };
          }
          const read = readFilePayload(content, pathCheck.path, args.offset, args.limit);
          if (!read.ok) {
            return { toolCallId: toolCall.id, output: { error: read.error }, isError: true };
          }
          serverReadLedger.record(conversationId, {
            path: read.payload.path,
            revision: read.payload.revision ?? contentRevision(content),
            startLine: read.payload.startLine,
            endLine: read.payload.endLine,
            totalLines: read.payload.totalLines,
            bytes: read.payload.bytes,
            lineTruncated: read.payload.lineTruncated === true,
            complete: !read.payload.truncated,
            mode: 'exact',
            callId: toolCall.id,
            at: Date.now(),
          });
          return { toolCallId: toolCall.id, output: { ...read.payload }, isError: false };
        }

        if (toolName === 'list_files') {
          const files = serverSandbox.listFiles(conversationId)
            .map((file) => ({ path: file.path, bytes: file.size, updatedAt: file.updatedAt }))
            .sort((a, b) => a.path.localeCompare(b.path));
          return {
            toolCallId: toolCall.id,
            output: {
              files,
              count: files.length,
              ...(files.length === 0 ? { note: 'The sandbox filesystem is currently empty.' } : {}),
            },
            isError: false,
          };
        }
      }

      if (toolName === 'tool_search') {
        const query = String(args.query ?? '').toLowerCase().trim();
        const requested = Number(args.limit);
        const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, Math.trunc(requested))) : 20;
        const defs = this.getDefinitions(
          sandboxEnabled,
          webSearchEnabled,
          'server',
          memoryEnabled,
          callOptions?.agentMode ?? false,
          callOptions?.effectiveProfile,
        );
        const matches = defs
          .filter((d) => !query || d.name.toLowerCase().includes(query) || d.description.toLowerCase().includes(query))
          .slice(0, limit);
        const lines = matches.map((d) => `- ${d.name}: ${d.description.slice(0, 120)}`);
        return {
          toolCallId: toolCall.id,
          output: lines.length > 0 ? lines.join('\n') : 'No matching tools.',
          isError: false,
        };
      }

      return {
        toolCallId: toolCall.id,
        output: `Unknown tool "${toolName}".`,
        isError: true,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        toolCallId: toolCall.id,
        output: `Tool execution failed: ${msg}`,
        isError: true,
      };
    }
  }
}

export const serverToolExecutor = new ServerToolExecutor();
