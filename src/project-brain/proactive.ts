/**
 * Proactive project intelligence.
 *
 * Read-only scanning over an authorized workspace snapshot. Every finding
 * names its evidence, is deterministic, and proposes work rather than doing it.
 * Repeated scans notify once; a finding that disappears is withdrawn, not left
 * to look current.
 */

export type ProactiveFindingKind =
  | 'dependency_drift'
  | 'broken_script'
  | 'broken_reference'
  | 'unresolved_todos';

export type ProactiveSeverity = 'info' | 'warning' | 'critical';

export interface ProactiveFinding {
  /** Stable across scans, so a repeat is recognisable as the same finding. */
  id: string;
  kind: ProactiveFindingKind;
  severity: ProactiveSeverity;
  title: string;
  detail: string;
  files: string[];
  /** What a person would check to confirm the finding. */
  evidence: string;
  confidence: number;
  proposedAction: 'read_only' | 'prepare';
}

export interface ProactiveScan extends ProactiveState {
  scannedFiles: number;
  /** True when the workspace had more candidate files than the read bound. */
  truncated: boolean;
}

export interface ScanSource {
  readFile(path: string): string | null;
  listFiles(): string[];
}

export interface ProactiveState {
  version: 1;
  findings: ProactiveFinding[];
  generatedAt: number;
}

export type ProactiveNotification = {
  finding: ProactiveFinding;
  reason: 'new' | 'changed';
};

export interface MonitorResult {
  notifications: ProactiveNotification[];
  withdrawn: string[];
  unchanged: string[];
  suppressed: number;
}

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies'] as const;
const SCRIPT_PATH = /(?:^|\s)((?:\.?\/)?[\w./@-]+\.(?:ts|tsx|js|mjs|cjs|py|sh))(?:\s|$)/g;
const MARKDOWN_LINK = /\]\(([^)\s]+)\)/g;
const TODO_RE = /\b(TODO|FIXME)\b/g;
const MAX_FINDINGS = 200;
const SEVERITY_RANK: Record<ProactiveSeverity, number> = { critical: 3, warning: 2, info: 1 };

function severityFor(kind: ProactiveFindingKind): ProactiveSeverity {
  if (kind === 'dependency_drift') return 'warning';
  if (kind === 'broken_script') return 'warning';
  return 'info';
}

function normalizeVersion(value: string): string {
  return value.trim().replace(/^[\^~>=<]+/, '');
}

function stripRelative(prefix: string): string {
  return prefix.replace(/^\.\//, '').replace(/\/$/, '');
}

function joinPath(dir: string, target: string): string {
  const parts = `${dir ? `${dir}/` : ''}${target}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function dirOf(file: string): string {
  const index = file.lastIndexOf('/');
  return index === -1 ? '' : file.slice(0, index);
}

function finding(
  id: string,
  kind: ProactiveFindingKind,
  title: string,
  detail: string,
  files: string[],
  evidence: string,
  confidence = 1,
): ProactiveFinding {
  return {
    id,
    kind,
    severity: severityFor(kind),
    title,
    detail,
    files: [...new Set(files)].slice(0, 20),
    evidence,
    confidence,
    proposedAction: 'read_only',
  };
}

function scanDependencyDrift(source: ScanSource): ProactiveFinding[] {
  const manifest = source.readFile('package.json');
  const lock = source.readFile('package-lock.json');
  if (!manifest || !lock) return [];
  let declared: Record<string, string>;
  let lockedDeps: Record<string, string>;
  try {
    const manifestJson = JSON.parse(manifest) as Record<string, unknown>;
    const lockJson = JSON.parse(lock) as { packages?: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }> };
    const root = lockJson.packages?.[''] ?? {};
    declared = {};
    for (const section of DEP_SECTIONS) {
      const group = manifestJson[section];
      if (group && typeof group === 'object') Object.assign(declared, group as Record<string, string>);
    }
    lockedDeps = { ...(root.dependencies ?? {}), ...(root.devDependencies ?? {}) };
  } catch {
    return [
      finding(
        'dependency_drift:unparseable_manifest',
        'dependency_drift',
        'The dependency manifest or lockfile does not parse',
        'A dependency change cannot be reasoned about until both files parse as JSON.',
        ['package.json', 'package-lock.json'],
        'JSON.parse failed on one of the two files',
      ),
    ];
  }

  const missing = Object.keys(declared).filter((name) => !(name in lockedDeps));
  const mismatched = Object.entries(declared)
    .filter(([name, range]) => lockedDeps[name] !== undefined && normalizeVersion(range) !== normalizeVersion(lockedDeps[name]))
    .map(([name, range]) => `${name} ${range} → lock ${lockedDeps[name]}`);
  const extra = Object.keys(lockedDeps).filter((name) => !(name in declared));

  const findings: ProactiveFinding[] = [];
  if (missing.length > 0 || mismatched.length > 0) {
    findings.push(
      finding(
        'dependency_drift:root',
        'dependency_drift',
        'package.json and package-lock.json disagree',
        [
          missing.length ? `missing from lock: ${missing.slice(0, 8).join(', ')}` : '',
          mismatched.length ? `version mismatch: ${mismatched.slice(0, 5).join('; ')}` : '',
        ]
          .filter(Boolean)
          .join('. '),
        ['package.json', 'package-lock.json'],
        'declared dependency names and versions were compared with packages[""] in the lockfile',
        0.95,
      ),
    );
  }
  if (extra.length > 0) {
    findings.push(
      finding(
        'dependency_drift:extra',
        'dependency_drift',
        'The lockfile pins packages the manifest no longer declares',
        `${extra.slice(0, 8).join(', ')} remain in the lockfile root and make installs larger than the manifest says.`,
        ['package.json', 'package-lock.json'],
        'packages[""] dependencies were compared with the manifest',
        0.9,
      ),
    );
  }
  return findings;
}

function scanScripts(source: ScanSource): ProactiveFinding[] {
  const manifest = source.readFile('package.json');
  if (!manifest) return [];
  let scripts: Record<string, string>;
  try {
    const parsed = JSON.parse(manifest) as { scripts?: Record<string, string> };
    scripts = parsed.scripts ?? {};
  } catch {
    return [];
  }
  const files = new Set(source.listFiles());
  const findings: ProactiveFinding[] = [];
  for (const [name, command] of Object.entries(scripts)) {
    for (const match of command.matchAll(SCRIPT_PATH)) {
      const candidate = stripRelative(match[1]);
      if (candidate.includes('$') || candidate.startsWith('-')) continue;
      if (files.has(candidate)) continue;
      findings.push(
        finding(
          `broken_script:${name}:${candidate}`,
          'broken_script',
          `Script "${name}" points at a file that does not exist`,
          `The command references ${candidate}, which is not in the workspace snapshot.`,
          ['package.json', candidate],
          `read package.json scripts.${name}`,
        ),
      );
    }
  }
  return findings;
}

function scanReferences(source: ScanSource): ProactiveFinding[] {
  const files = new Set(source.listFiles());
  const findings: ProactiveFinding[] = [];
  const markdown = [...files].filter((path) => path.endsWith('.md') && path.startsWith('docs/'));
  for (const doc of markdown) {
    const content = source.readFile(doc);
    if (!content) continue;
    for (const match of content.matchAll(MARKDOWN_LINK)) {
      const target = match[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const clean = target.split('#')[0].split('?')[0];
      if (!clean) continue;
      const resolved = joinPath(dirOf(doc), clean);
      if (files.has(resolved)) continue;
      findings.push(
        finding(
          `broken_reference:${doc}:${resolved}`,
          'broken_reference',
          `${doc} links to a missing file`,
          `${doc} links to ${clean}, which resolves to ${resolved} and does not exist.`,
          [doc, resolved],
          `markdown link in ${doc}`,
        ),
      );
    }
  }
  return findings;
}

function scanTodos(source: ScanSource): ProactiveFinding[] {
  const files = [...new Set(source.listFiles())].filter((path) => /^(src|scripts|docs)\/.*\.(ts|tsx|js|md)$/.test(path));
  const counts: Array<{ file: string; count: number }> = [];
  for (const file of files) {
    const content = source.readFile(file);
    if (!content) continue;
    const count = [...content.matchAll(TODO_RE)].length;
    if (count > 0) counts.push({ file, count });
  }
  const total = counts.reduce((sum, item) => sum + item.count, 0);
  if (total < 5) return [];
  counts.sort((a, b) => b.count - a.count);
  return [
    finding(
      'unresolved_todos:workspace',
      'unresolved_todos',
      `${total} TODO or FIXME markers remain`,
      `Most marked files: ${counts.slice(0, 5).map((item) => `${item.file} (${item.count})`).join(', ')}.`,
      counts.slice(0, 10).map((item) => item.file),
      'TODO and FIXME were counted in src, scripts and docs',
      0.8,
    ),
  ];
}

/** Deterministic scan. No file is written and no network call is made. */
export function scanProject(source: ScanSource, now: number): ProactiveState {
  const findings = [
    ...scanDependencyDrift(source),
    ...scanScripts(source),
    ...scanReferences(source),
    ...scanTodos(source),
  ]
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.id.localeCompare(b.id))
    .slice(0, MAX_FINDINGS);
  return { version: 1, findings, generatedAt: now };
}

export interface MonitorPolicy {
  enabled: boolean;
  /** Cap per evaluation so a large diff does not become a wall of alerts. */
  maxNotifications: number;
}

export const DEFAULT_MONITOR_POLICY: MonitorPolicy = { enabled: true, maxNotifications: 5 };

/**
 * Compare a new scan with the previous one. A finding notifies when it is new or
 * its severity/detail changed; an absent finding is withdrawn; everything else
 * is silent. Running the same scan twice notifies nothing.
 */
export class ProactiveMonitor {
  private current = new Map<string, ProactiveFinding>();

  constructor(private readonly policy: MonitorPolicy = DEFAULT_MONITOR_POLICY) {}

  evaluate(state: ProactiveState): MonitorResult {
    const next = new Map(state.findings.map((item) => [item.id, item]));
    const notifications: ProactiveNotification[] = [];
    const unchanged: string[] = [];
    const withdrawn: string[] = [];

    for (const [id, findingValue] of next) {
      const previous = this.current.get(id);
      if (!previous) {
        notifications.push({ finding: findingValue, reason: 'new' });
      } else if (previous.severity !== findingValue.severity || previous.detail !== findingValue.detail) {
        notifications.push({ finding: findingValue, reason: 'changed' });
      } else {
        unchanged.push(id);
      }
    }
    for (const id of this.current.keys()) {
      if (!next.has(id)) withdrawn.push(id);
    }
    this.current = next;

    if (!this.policy.enabled) {
      return { notifications: [], withdrawn, unchanged, suppressed: notifications.length };
    }
    const ranked = [...notifications].sort((a, b) => {
      const weight = { critical: 3, warning: 2, info: 1 } as const;
      const diff = weight[b.finding.severity] - weight[a.finding.severity];
      return diff !== 0 ? diff : b.finding.confidence - a.finding.confidence;
    });
    const kept = ranked.slice(0, Math.max(0, this.policy.maxNotifications));
    return {
      notifications: kept,
      withdrawn,
      unchanged,
      suppressed: notifications.length - kept.length,
    };
  }

  snapshot(): ProactiveState {
    return { version: 1, findings: [...this.current.values()], generatedAt: Date.now() };
  }

  restore(state: ProactiveState): void {
    this.current = new Map(state.findings.map((item) => [item.id, item]));
  }
}
