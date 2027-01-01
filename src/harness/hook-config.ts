import { z } from 'zod';
import type { HookDefinition, HookEngine, HookEventName } from './hooks';

const HOOK_EVENT_TUPLE = [
  'session.start',
  'session.resume',
  'session.end',
  'user.prompt.submit',
  'agent.before_start',
  'agent.after_settle',
  'model.before_request',
  'model.after_response',
  'model.request_failed',
  'tool.before_execute',
  'tool.after_execute',
  'tool.execution_failed',
  'tool.execution_cancelled',
  'capability.before_invoke',
  'capability.after_invoke',
  'file.before_read',
  'file.after_read',
  'file.before_change',
  'file.after_change',
  'workspace.revision_changed',
  'workspace.instruction_changed',
  'context.before_compact',
  'context.after_compact',
  'context.before_rehydrate',
  'context.after_rehydrate',
  'process.started',
  'process.output',
  'process.exited',
  'job.before_resume',
  'job.after_resume',
  'subagent.before_spawn',
  'subagent.after_spawn',
  'subagent.before_settle',
  'subagent.after_settle',
  'process.starting',
  'process.failure',
  'mcp.before_connect',
  'mcp.connected',
  'mcp.disconnected',
  'mcp.capabilities_changed',
  'mcp.before_tool',
  'mcp.after_tool',
  'mcp.tool_failed',
  'mcp.auth_changed',
  'agent.progress',
  'subagent.started',
  'subagent.completed',
  'subagent.failed',
  'subagent.cancelled',
  'subagent.progress',
  'task.created',
  'task.state_changed',
  'task.completed',
  'handoff.to_parent',
] as const;
const hookEventSchema = z.enum(HOOK_EVENT_TUPLE);

export type HookConfigScope = 'user' | 'project' | 'local' | 'org';

const hookConfigSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(['user', 'project', 'local', 'org']),
  hooks: z.array(z.object({
    id: z.string().min(1).max(80),
    version: z.string().min(1).max(40),
    events: z.array(hookEventSchema).min(1),
    trust: z.enum(['core', 'trusted_apx', 'external_command', 'model_advisory']),
    priority: z.number().int().min(-100).max(100).default(0),
    timeoutMs: z.number().int().min(1).max(60_000).default(5_000),
    failurePolicy: z.enum(['fail_open', 'fail_closed']),
    once: z.boolean().optional(),
    enabled: z.boolean().default(true),
    matcher: z.object({
      toolName: z.string().max(200).optional(),
      toolPattern: z.string().max(200).optional(),
      mcpServerId: z.string().max(200).optional(),
      agentRole: z.string().max(200).optional(),
      pathContains: z.string().max(200).optional(),
      pathPattern: z.string().max(200).optional(),
    }).optional(),
    handlerKind: z.enum(['internal', 'http', 'command', 'mcp']),
    handlerConfig: z.object({
      url: z.string().min(1).optional(),
      command: z.string().min(1).optional(),
      args: z.string().optional(),
      serverId: z.string().min(1).optional(),
      tool: z.string().min(1).optional(),
    }).passthrough().optional(),
  }).passthrough()).max(200),
}).passthrough();

export type HookConfigDocument = z.infer<typeof hookConfigSchema>;
export type HookConfigInput = z.input<typeof hookConfigSchema>;

export function parseHookConfig(raw: HookConfigInput): HookConfigDocument {
  const parsed = hookConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid hook configuration: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`);
  return parsed.data;
}

const SCOPE_RANK = { org: 0, user: 1, project: 2, local: 3 } as const satisfies Record<HookConfigScope, number>;

export function mergeHookConfigs(documents: readonly HookConfigDocument[]): HookConfigDocument {
  const sorted = [...documents].sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
  const byId = new Map<string, HookConfigDocument['hooks'][number]>();
  const scopeOrder: HookConfigScope[] = [];
  for (const doc of sorted) {
    scopeOrder.push(doc.scope);
    for (const hook of doc.hooks) byId.set(hook.id, hook);
  }
  const scope = sorted[sorted.length - 1]?.scope ?? 'user';
  void scopeOrder;
  return { schemaVersion: 1, scope, hooks: [...byId.values()] };
}

export interface HookRegistrationResult {
  registered: string[];
  rejected: Array<{ id: string; reason: string }>;
}

const TRUSTED_FOR_COMMAND = new Set(['core', 'external_command']);

export function registerHookConfigs(
  engine: HookEngine,
  documents: readonly HookConfigDocument[],
  factories: {
    internal: (id: string) => HookDefinition['handler'];
    http: (url: string) => HookDefinition['handler'];
    command: (command: string, args: string[]) => HookDefinition['handler'];
    mcp: (serverId: string, tool: string) => HookDefinition['handler'];
  },
  opts: { workspaceTrusted: boolean },
): HookRegistrationResult {
  const merged = mergeHookConfigs(documents);
  const registered: string[] = [];
  const rejected: Array<{ id: string; reason: string }> = [];
  for (const hook of merged.hooks) {
    if (hook.enabled === false) { rejected.push({ id: hook.id, reason: 'disabled' }); continue; }
    try {
      let handler: HookDefinition['handler'];
      if (hook.handlerKind === 'internal') {
        handler = factories.internal(hook.id);
      } else if (hook.handlerKind === 'http') {
        const url = hook.handlerConfig?.url;
        if (!url) { rejected.push({ id: hook.id, reason: 'http hook needs a url' }); continue; }
        handler = factories.http(url);
      } else if (hook.handlerKind === 'command') {
        if (!opts.workspaceTrusted || !TRUSTED_FOR_COMMAND.has(hook.trust)) { rejected.push({ id: hook.id, reason: 'command hooks need a trusted workspace and a trusted author' }); continue; }
        const command = hook.handlerConfig?.command;
        if (!command) { rejected.push({ id: hook.id, reason: 'command hook needs a command' }); continue; }
        const argsRaw = hook.handlerConfig?.args ?? '';
        const args = argsRaw ? argsRaw.split('\n').filter(Boolean) : [];
        handler = factories.command(command, args);
      } else {
        const serverId = hook.handlerConfig?.serverId;
        const tool = hook.handlerConfig?.tool;
        if (!serverId || !tool) { rejected.push({ id: hook.id, reason: 'mcp hook needs serverId and tool' }); continue; }
        handler = factories.mcp(serverId, tool);
      }
      engine.register({
        id: hook.id,
        version: hook.version,
        events: hook.events satisfies readonly HookEventName[],
        trust: hook.trust,
        priority: hook.priority,
        timeoutMs: hook.timeoutMs,
        failurePolicy: hook.failurePolicy,
        once: hook.once,
        enabled: hook.enabled,
        matcher: hook.matcher,
        source: hook.handlerKind === 'command' ? 'command' : hook.handlerKind,
        handler,
      });
      registered.push(hook.id);
    } catch (error) {
      rejected.push({ id: hook.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { registered, rejected };
}

const STORAGE_PREFIX = 'apchat.hooks.';

export function loadHookConfigs(storage: Pick<Storage, 'getItem'>, scopes: readonly HookConfigScope[]): HookConfigDocument[] {
  const docs: HookConfigDocument[] = [];
  for (const scope of scopes) {
    const raw = storage.getItem(`${STORAGE_PREFIX}${scope}`);
    if (!raw) continue;
    try { docs.push(parseHookConfig(JSON.parse(raw))); } catch { /* broken config is skipped, never executed */ }
  }
  return docs;
}

export function saveHookConfig(storage: Pick<Storage, 'setItem'>, doc: HookConfigInput): void {
  storage.setItem(`${STORAGE_PREFIX}${doc.scope}`, JSON.stringify(parseHookConfig(doc)));
}
