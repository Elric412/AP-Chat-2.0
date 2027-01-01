/**
 * Host capability compatibility layer.
 *
 * Upstream skill collections are written for different agent harnesses. A
 * skill's frontmatter may declare tools such as `Read`, `Bash`, `Python`,
 * `WebSearch` or `Task`. Those declarations describe intent — they never grant
 * permission. This module maps them onto AP-Chat's stable host actions and
 * capability names so the catalog can report compatibility honestly and the
 * composer can show a warning instead of pretending the skill is fully
 * operational.
 */

export interface HostActionMapping {
  /** Stable AP-Chat host action identifier. */
  action: string;
  /** Capability name used by the existing composer/sandbox gates. */
  capability: string | null;
  supported: boolean;
  note?: string;
}

interface ToolMapping {
  action: string;
  capability: string | null;
  supported?: boolean;
  note?: string;
}

const TOOL_ALIASES: Readonly<Record<string, ToolMapping>> = {
  read: { action: 'filesystem.read', capability: 'sandbox', note: 'read_file' },
  read_file: { action: 'filesystem.read', capability: 'sandbox', note: 'read_file' },
  fileread: { action: 'filesystem.read', capability: 'sandbox', note: 'read_file' },
  write: { action: 'filesystem.write', capability: 'sandbox', note: 'write_file' },
  write_file: { action: 'filesystem.write', capability: 'sandbox', note: 'write_file' },
  edit: { action: 'filesystem.edit', capability: 'sandbox', note: 'edit_file' },
  edit_file: { action: 'filesystem.edit', capability: 'sandbox', note: 'edit_file' },
  multiedit: { action: 'filesystem.edit', capability: 'sandbox', note: 'edit_file' },
  notebookedit: { action: 'filesystem.edit', capability: 'sandbox', note: 'edit_file' },
  glob: { action: 'filesystem.search', capability: 'sandbox', note: 'list_files' },
  grep: { action: 'filesystem.search', capability: 'sandbox', note: 'search_files' },
  ls: { action: 'filesystem.list', capability: 'sandbox', note: 'list_files' },
  bash: { action: 'process.execute', capability: 'sandbox', note: 'run_shell / run_skill_script' },
  shell: { action: 'process.execute', capability: 'sandbox', note: 'run_shell / run_skill_script' },
  shell_command: { action: 'process.execute', capability: 'sandbox', note: 'run_shell / run_skill_script' },
  python: { action: 'process.execute', capability: 'sandbox', note: 'run_code / run_skill_script' },
  run_code: { action: 'process.execute', capability: 'sandbox', note: 'run_code' },
  run_shell: { action: 'process.execute', capability: 'sandbox', note: 'run_shell' },
  websearch: { action: 'web.search', capability: 'web_search', note: 'web_search' },
  web_search: { action: 'web.search', capability: 'web_search', note: 'web_search' },
  webfetch: { action: 'web.fetch', capability: 'web_search', note: 'web_open' },
  web_open: { action: 'web.fetch', capability: 'web_search', note: 'web_open' },
  fetch: { action: 'web.fetch', capability: 'web_search', note: 'web_open' },
  task: { action: 'agent.delegate', capability: 'agent_delegation', note: 'Agent/Swarm orchestration' },
  agent: { action: 'agent.delegate', capability: 'agent_delegation', note: 'Agent/Swarm orchestration' },
  subagent: { action: 'agent.delegate', capability: 'agent_delegation', note: 'Agent/Swarm orchestration' },
  todowrite: { action: 'task.track', capability: 'task_runtime', note: 'update_plan / task runtime' },
  todo: { action: 'task.track', capability: 'task_runtime', note: 'update_plan / task runtime' },
  update_plan: { action: 'task.track', capability: 'task_runtime', note: 'update_plan' },
  memory: { action: 'memory.access', capability: 'memory', note: 'memory_search / memory_write' },
  memory_search: { action: 'memory.access', capability: 'memory', note: 'memory_search' },
  memory_write: { action: 'memory.access', capability: 'memory', note: 'memory_write' },
  skill: { action: 'skill.resource', capability: null, note: 'load_skill / read_skill_file' },
  load_skill: { action: 'skill.resource', capability: null, note: 'load_skill' },
  read_skill_file: { action: 'skill.resource', capability: null, note: 'read_skill_file' },
  verify: { action: 'verification.check', capability: 'verification', note: 'existing verification infrastructure' },
  tests: { action: 'verification.check', capability: 'verification', note: 'existing verification infrastructure' },
};

/** Stable catalog of host actions this host can adapt, for diagnostics. */
export const HOST_ACTION_CATALOG: Readonly<Record<string, HostActionMapping>> = Object.freeze(
  Object.fromEntries(
    Object.values(TOOL_ALIASES).map((mapping) => [
      mapping.action,
      {
        action: mapping.action,
        capability: mapping.capability,
        supported: mapping.supported !== false,
        ...(mapping.note ? { note: mapping.note } : {}),
      },
    ]),
  ),
);

export function mapUpstreamTool(tool: string): HostActionMapping {
  const key = tool.trim().toLowerCase();
  const mapping = TOOL_ALIASES[key];
  if (!mapping) {
    return {
      action: `unsupported:${tool.trim()}`,
      capability: null,
      supported: false,
      note: 'No AP-Chat host adapter is declared for this upstream tool.',
    };
  }
  return {
    action: mapping.action,
    capability: mapping.capability,
    supported: mapping.supported !== false,
    ...(mapping.note ? { note: mapping.note } : {}),
  };
}

export interface SkillRequirementInput {
  allowedTools?: unknown;
  dependencies?: unknown;
  compatibility?: string;
  sourceMetadata?: Readonly<Record<string, unknown>>;
  files?: ReadonlyArray<{ path: string; isExecutable?: boolean }>;
}

export interface SkillRequirementAnalysis {
  declaredTools: string[];
  hostActions: string[];
  capabilities: string[];
  unsupportedTools: string[];
  dependencies: string[];
  environmentVars: string[];
  scripts: string[];
  externalServices: string[];
  warnings: string[];
}

export function parseToolList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const tokens: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') tokens.push(...entry.split(/[\s,]+/));
    }
  } else if (typeof raw === 'string') {
    tokens.push(...raw.split(/[\s,]+/));
  }
  return [...new Set(tokens.map((token) => token.trim()).filter(Boolean))];
}

function collectEnvironmentVars(metadata: unknown, out: Set<string>): void {
  if (!metadata || typeof metadata !== 'object') return;
  if (Array.isArray(metadata)) {
    for (const entry of metadata) collectEnvironmentVars(entry, out);
    return;
  }
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if ((lower === 'primaryenv' || lower === 'requiredenv' || lower === 'environment') && typeof value === 'string') {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) out.add(value);
    }
    if (lower === 'envvars' && Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) out.add(entry);
        } else if (entry && typeof entry === 'object') {
          const name = (entry as { name?: unknown }).name;
          if (typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out.add(name);
        }
      }
    }
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\b([A-Z][A-Z0-9_]+_(?:API_KEY|KEY|TOKEN|SECRET|URL|ENDPOINT))\b/g)) {
        out.add(match[1]);
      }
    } else if (value && typeof value === 'object') {
      collectEnvironmentVars(value, out);
    }
  }
}

function parseDependencyList(raw: unknown): string[] {
  const values: string[] = [];
  if (raw === undefined || raw === null) return values;
  if (typeof raw === 'string') {
    values.push(...raw.split(/[\n,;]+/).map((entry) => entry.trim()).filter(Boolean));
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string' && entry.trim()) values.push(entry.trim());
    }
  } else if (typeof raw === 'object') {
    values.push(...parseDependencyList((raw as { packages?: unknown }).packages));
    values.push(...parseDependencyList((raw as { python?: unknown }).python));
  }
  return [...new Set(values)];
}

/**
 * Analyze one skill's declared upstream requirements. Deterministic and pure.
 * Declarations never grant permissions; they are diagnostics and routing hints.
 */
export function analyzeSkillRequirements(input: SkillRequirementInput): SkillRequirementAnalysis {
  const declaredTools = parseToolList(input.allowedTools);
  const hostActions = new Set<string>();
  const capabilities = new Set<string>();
  const unsupportedTools: string[] = [];
  const warnings: string[] = [];

  for (const tool of declaredTools) {
    const mapping = mapUpstreamTool(tool);
    hostActions.add(mapping.action);
    if (mapping.capability) capabilities.add(mapping.capability);
    if (!mapping.supported) {
      unsupportedTools.push(tool);
      warnings.push(
        `Declares upstream tool "${tool}", which has no direct AP-Chat host adapter. Instructions are preserved, but that operation is not available through this tool name.`,
      );
    }
  }

  const environmentVars = new Set<string>();
  collectEnvironmentVars(input.sourceMetadata, environmentVars);
  if (input.compatibility) {
    for (const match of input.compatibility.matchAll(/\b([A-Z][A-Z0-9_]+_(?:API_KEY|KEY|TOKEN|SECRET|URL|ENDPOINT))\b/g)) {
      environmentVars.add(match[1]);
    }
  }
  const envList = [...environmentVars].sort();

  const dependencies = parseDependencyList(input.dependencies);
  const scripts = (input.files ?? [])
    .filter((file) => file.isExecutable === true || /^(scripts?|tools?)\/.+\.(py|sh|bash|m?js|ts)$/i.test(file.path))
    .map((file) => file.path)
    .sort();
  const externalServices: string[] = [];
  const compatibility = (input.compatibility ?? '').trim();
  if (envList.length > 0) {
    externalServices.push(`credentials: ${envList.join(', ')}`);
    warnings.push(
      `Declares credential(s): ${envList.join(', ')}. Credentials are never read from skill metadata; configure them through AP-Chat settings and the authorized host.`,
    );
  }
  if (/\b(?:network access|external service|api endpoint|https?:\/\/)\b/i.test(compatibility)) {
    externalServices.push('network access');
  }
  if (scripts.length > 0) {
    warnings.push(
      `Includes executable script(s): ${scripts.slice(0, 6).join(', ')}${scripts.length > 6 ? ` (+${scripts.length - 6} more)` : ''}. Scripts run only through run_skill_script with sandbox authorization; discovery never executes them.`,
    );
  }
  if (/python\s*(?:>=|\d)/i.test(compatibility)) {
    const required = compatibility.match(/(?:requires?\s+)?python\s*>=?\s*[\d.]+(?:\+)?[^.;]*/i)?.[0]?.trim();
    if (required) dependencies.push(required);
  }

  return {
    declaredTools,
    hostActions: [...hostActions],
    capabilities: [...capabilities].sort(),
    unsupportedTools,
    dependencies: [...new Set(dependencies.map((entry) => entry.trim()).filter(Boolean))],
    environmentVars: envList,
    scripts,
    externalServices,
    warnings,
  };
}

/** Warnings for capabilities the current run cannot provide. */
export function compatibilityGaps(
  requiredCapabilities: readonly string[],
  availableCapabilities: readonly string[] | undefined,
): string[] {
  if (!availableCapabilities) return [];
  const available = new Set(availableCapabilities);
  return requiredCapabilities.filter((capability) => !available.has(capability));
}

export function describeCapabilityGap(capabilities: readonly string[]): string {
  return capabilities.length > 0
    ? `This skill declares host capabilities not enabled for this run: ${capabilities.join(', ')}. Its instructions still apply; operations that need those capabilities are unavailable until the matching host switch is enabled.`
    : '';
}
