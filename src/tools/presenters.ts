/**
 * Tool presenters — one pure presenter per tool.
 *
 * The UI used to guess how to draw a call from substrings of its name
 * (`name.includes('run')`, `name.includes('file')`, …). That meant a new tool
 * needed a new branch in a component. Here each tool states its own card:
 * a title, a one-line argument summary, and a rendering family. The renderer
 * keys off `kind`, so adding a tool no longer touches the timeline.
 */

import { parseSpillMarker, type SpillMarker } from './spill';

/** Rendering families the timeline knows how to draw. */
export type ToolCardKind = 'file' | 'shell' | 'search' | 'memory' | 'skill' | 'generic';

export interface ToolCardModel {
  title: string;
  subtitle: string;
  kind: ToolCardKind;
  /** Set when the full result was spilled and can be read back with read_spill. */
  spilled: SpillMarker | null;
}

type Presenter = (args: Record<string, unknown>) => Omit<ToolCardModel, 'spilled'>;

function text(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value);
}

function short(value: unknown, max = 60): string {
  const raw = text(value).replace(/\s+/g, ' ').trim();
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}

/** Fallback argument summary for tools without a presenter. */
function summarizeArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return '{}';
  for (const key of ['command', 'query', 'path', 'id', 'name']) {
    if (key in args && text(args[key])) return short(args[key]);
  }
  if (keys.length === 1) return short(args[keys[0]]);
  const json = JSON.stringify(args);
  return json.length > 50 ? `${json.slice(0, 47)}…` : json;
}

function humanize(toolName: string): string {
  return toolName.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

const PRESENTERS: Record<string, Presenter> = {
  run_code: (a) => ({ title: 'Run code', subtitle: short(a.language ?? 'code', 20), kind: 'shell' }),
  run_shell: (a) => ({ title: 'Run command', subtitle: short(a.command), kind: 'shell' }),
  install_package: (a) => ({
    title: 'Install packages',
    subtitle: Array.isArray(a.packages) ? short((a.packages as unknown[]).join(', ')) : short(a.packages),
    kind: 'shell',
  }),
  read_file: (a) => ({ title: 'Read file', subtitle: text(a.path), kind: 'file' }),
  view_file: (a) => {
    const window = Number(a.offset) > 1 ? `lines ${Number(a.offset)}+` : '';
    return { title: 'View file', subtitle: [text(a.path), window].filter(Boolean).join(' · '), kind: 'file' };
  },
  write_file: (a) => ({ title: 'Write file', subtitle: text(a.path), kind: 'file' }),
  edit_file: (a) => ({ title: 'Edit file', subtitle: text(a.path), kind: 'file' }),
  list_files: (a) => ({ title: 'List files', subtitle: text(a.path) || '/sandbox', kind: 'file' }),
  reset_sandbox: () => ({ title: 'Reset sandbox', subtitle: '', kind: 'file' }),
  web_search: (a) => ({
    title: 'Web search',
    subtitle: short(Array.isArray(a.queries) ? (a.queries as unknown[]).join(' · ') : a.query),
    kind: 'search',
  }),
  web_open: (a) => ({ title: 'Open page', subtitle: short(a.handle ?? a.url), kind: 'search' }),
  web_find: (a) => ({ title: 'Find in sources', subtitle: short(a.pattern), kind: 'search' }),
  web_plan: (a) => ({ title: 'Plan research', subtitle: short(a.task), kind: 'search' }),
  web_research: (a) => ({
    title: a.profile === 'deep' || a.depth === 'deep' || a.run_id ? 'Deep research' : 'Research',
    subtitle: short(a.task ?? a.run_id),
    kind: 'search',
  }),
  research_inspect: (a) => ({ title: 'Inspect research', subtitle: short(a.run_id ?? a.project_id), kind: 'search' }),
  research_continue: (a) => ({ title: 'Continue research', subtitle: short(a.objective ?? a.project_id), kind: 'search' }),
  research_control: (a) => ({ title: `${short(a.action, 12) || 'Control'} research`, subtitle: short(a.run_id), kind: 'search' }),
  memory_search: (a) => ({ title: 'Recall memory', subtitle: short(a.query), kind: 'memory' }),
  memory_manage: (a) => ({ title: 'Manage memory', subtitle: String(a.action ?? 'list'), kind: 'memory' }),
  memory_write: (a) => ({ title: 'Remember', subtitle: short(a.content), kind: 'memory' }),
  read_spill: (a) => ({ title: 'Read spilled output', subtitle: short(a.id, 24), kind: 'generic' }),
  skill_load: (a) => ({ title: 'Load skill', subtitle: short(a.id, 40), kind: 'skill' }),
  run_skill_script: (a) => ({ title: 'Run skill script', subtitle: short(a.script ?? a.name), kind: 'skill' }),
};

/**
 * Describe a tool call for the UI. Never throws: an unknown tool gets a
 * generic card instead of breaking the timeline.
 */
export function presentTool(
  toolName: string,
  args: Record<string, unknown> | undefined,
  output?: string,
): ToolCardModel {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const presenter = PRESENTERS[toolName];
  const base = presenter
    ? presenter(safeArgs)
    : { title: humanize(toolName || 'tool'), subtitle: summarizeArgs(safeArgs), kind: 'generic' as const };
  return { ...base, spilled: parseSpillMarker(output) };
}
