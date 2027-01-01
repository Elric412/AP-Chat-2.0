import { parse as parseYaml } from 'yaml';
import { isSafeRelativePath } from './manifest';
import { detectPackageConflicts } from './planner';
import { parsePythonImports, workflowScripts } from './requirements';
import {
  CAPABILITY_FABRIC_VERSION,
  type CapabilityProvenance,
  type DetectedEnvironment,
  type MaturityEvidence,
  type MaturityLevel,
  type Requirement,
  type SkillDoctorFinding,
  type SkillDoctorReport,
  type SkillDoctorSkillReport,
  type SkillSourceFile,
  type SkillWorkflow,
  type WorkflowCertification,
} from './types';
import type { SkillCapabilityPackage } from './graph';

export interface PreparedEnvironmentEvidence {
  readonly skillId: string;
  readonly workflowId: string;
  readonly fingerprint: string;
  readonly capsuleId?: string;
  readonly verifiedAt?: string;
}

export interface SmokeTestEvidence {
  readonly skillId: string;
  readonly workflowId: string;
  readonly command?: string;
  readonly exitCode: number;
  readonly ranAt?: string;
}

export interface WorkflowVerifiedEvidence {
  readonly skillId: string;
  readonly workflowId: string;
  readonly evidence: string;
  readonly verifiedAt?: string;
}

export interface ReproducibilityEvidence {
  readonly skillId: string;
  readonly workflowId: string;
  readonly fingerprint: string;
  readonly evidence: string;
  readonly verifiedAt?: string;
}

export interface DoctorEvidence {
  readonly preparedEnvironments?: readonly PreparedEnvironmentEvidence[];
  readonly smokeTests?: readonly SmokeTestEvidence[];
  readonly verifiedWorkflows?: readonly WorkflowVerifiedEvidence[];
  readonly reproducibility?: readonly ReproducibilityEvidence[];
}

export interface SkillDoctorInput extends SkillCapabilityPackage {
  readonly frontmatterIssues?: readonly string[];
  readonly manifestParseErrors?: readonly string[];
  readonly manifestWarnings?: readonly string[];
}

export interface SkillDoctorOptions {
  readonly generatedAt?: string;
  readonly environment?: DetectedEnvironment;
  readonly evidence?: DoctorEvidence;
}

const LEVELS: readonly MaturityLevel[] = ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6'];

const PACKAGE_NAME_MAP: Record<string, string> = {
  torch: 'torch', transformers: 'transformers', numpy: 'numpy', pandas: 'pandas', scipy: 'scipy',
  sklearn: 'scikit-learn', PIL: 'Pillow', yaml: 'PyYAML', cv2: 'opencv-python', matplotlib: 'matplotlib',
  requests: 'requests', tqdm: 'tqdm', datasets: 'datasets', huggingface_hub: 'huggingface-hub',
  tokenizers: 'tokenizers', accelerate: 'accelerate', safetensors: 'safetensors', librosa: 'librosa',
  soundfile: 'soundfile', gymnasium: 'gymnasium', gym: 'gym', pufferlib: 'pufferlib', ray: 'ray',
  einops: 'einops', sympy: 'sympy', numba: 'numba', pydantic: 'pydantic', pytest: 'pytest',
};

function finding(
  code: string,
  severity: SkillDoctorFinding['severity'],
  skillId: string | undefined,
  message: string,
  extras: Partial<Pick<SkillDoctorFinding, 'workflowId' | 'locator' | 'remediation'>> = {},
): SkillDoctorFinding {
  return { code, severity, ...(skillId ? { skillId } : {}), message, ...extras };
}

function hasLocalFile(files: ReadonlySet<string>, target: string): boolean {
  if (files.has(target)) return true;
  const prefix = target.endsWith('/') ? target : `${target}/`;
  return [...files].some((file) => file.startsWith(prefix));
}

function normalizePath(baseDir: string[], target: string): { path: string; escapes: boolean } {
  const stack = [...baseDir];
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return { path: '', escapes: true };
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return { path: stack.join('/'), escapes: false };
}

function findBrokenReferences(skillId: string, files: readonly SkillSourceFile[]): { broken: number; findings: SkillDoctorFinding[] } {
  const fileSet = new Set(files.map((file) => file.path));
  const findings: SkillDoctorFinding[] = [];
  let broken = 0;
  for (const file of files) {
    if (!file.path.endsWith('.md')) continue;
    const baseDir = file.path.includes('/') ? file.path.split('/').slice(0, -1) : [];
    const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkPattern.exec(file.content))) {
      let raw = match[1].trim();
      if (!raw || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('mailto:')) continue;
      if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1);
      raw = raw.split('#')[0].split('?')[0];
      if (!raw) continue;
      if (raw.startsWith('/')) {
        broken++;
        findings.push(finding('UNSAFE_ABSOLUTE_LINK', 'warning', skillId, `absolute local link is not portable: ${raw}`, {
          locator: file.path,
          remediation: 'Use a path relative to the skill package.',
        }));
        continue;
      }
      const resolved = normalizePath(baseDir, decodeURIComponent(raw));
      if (resolved.escapes) {
        broken++;
        findings.push(finding('PATH_TRAVERSAL_LINK', 'error', skillId, `link escapes the skill package: ${raw}`, {
          locator: file.path,
          remediation: 'Keep references inside the skill directory; plugin-shared resources need an explicit resource entry.',
        }));
        continue;
      }
      if (!hasLocalFile(fileSet, resolved.path)) {
        broken++;
        findings.push(finding('BROKEN_REFERENCE', 'warning', skillId, `referenced resource not found: ${raw}`, {
          locator: file.path,
          remediation: 'Add the missing resource or correct the link.',
        }));
      }
    }
  }
  return { broken, findings };
}

function validateFrontmatter(skillId: string, files: readonly SkillSourceFile[]): SkillDoctorFinding[] {
  const skillFile = files.find((file) => file.path.endsWith('SKILL.md')) ?? files.find((file) => file.kind === 'skill_markdown');
  if (!skillFile) {
    return [finding('MISSING_SKILL_MD', 'error', skillId, 'SKILL.md is missing', { remediation: 'Add a SKILL.md with YAML frontmatter.' })];
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillFile.content);
  if (!match) {
    return [finding('INVALID_FRONTMATTER', 'error', skillId, 'SKILL.md is missing YAML frontmatter', { locator: skillFile.path })];
  }
  try {
    const parsed = parseYaml(match[1]);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return [finding('INVALID_FRONTMATTER', 'error', skillId, 'frontmatter is not a YAML mapping', { locator: skillFile.path })];
    }
    const record = parsed as Record<string, unknown>;
    const findings: SkillDoctorFinding[] = [];
    if (typeof record.name !== 'string' || !record.name.trim()) {
      findings.push(finding('MISSING_FRONTMATTER_NAME', 'error', skillId, 'frontmatter.name is required', { locator: skillFile.path }));
    }
    if (typeof record.description !== 'string' || !record.description.trim()) {
      findings.push(finding('MISSING_FRONTMATTER_DESCRIPTION', 'warning', skillId, 'frontmatter.description is missing or empty', { locator: skillFile.path }));
    }
    return findings;
  } catch (error) {
    return [finding('INVALID_FRONTMATTER', 'error', skillId, `frontmatter YAML error: ${(error as Error).message}`, { locator: skillFile.path })];
  }
}

function scriptImportsFor(scriptFile: SkillSourceFile, localModules: ReadonlySet<string>): Requirement[] {
  if (!scriptFile.path.endsWith('.py')) return [];
  const out: Requirement[] = [];
  const seen = new Set<string>();
  for (const entry of parsePythonImports(scriptFile.content)) {
    const root = entry.module.split('.')[0];
    if (localModules.has(root)) continue;
    const name = PACKAGE_NAME_MAP[root];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      id: `inferred:${name}`,
      kind: 'package',
      name,
      ecosystem: 'python',
      optional: false,
      evidence: 'inferred',
      confidence: 0.66,
      reason: `import ${entry.module} in ${scriptFile.path}`,
      provenance: [{
        source: 'script_analysis',
        locator: `${scriptFile.path}#L${entry.line}`,
        confidence: 0.66,
        evidence: 'inferred',
      }],
    });
  }
  return out;
}

function evaluateCertification(
  skillId: string,
  skill: SkillDoctorInput,
  workflow: SkillWorkflow,
  skillValid: boolean,
  options: SkillDoctorOptions,
): WorkflowCertification {
  const evidence = options.evidence ?? {};
  const prepared = (evidence.preparedEnvironments ?? []).find(
    (entry) => entry.skillId === skillId && entry.workflowId === workflow.id && Boolean(entry.fingerprint),
  );
  const smoke = (evidence.smokeTests ?? []).find(
    (entry) => entry.skillId === skillId && entry.workflowId === workflow.id && entry.exitCode === 0,
  );
  const verified = (evidence.verifiedWorkflows ?? []).find(
    (entry) => entry.skillId === skillId && entry.workflowId === workflow.id && Boolean(entry.evidence),
  );
  const reproducible = (evidence.reproducibility ?? []).find(
    (entry) =>
      entry.skillId === skillId &&
      entry.workflowId === workflow.id &&
      Boolean(entry.fingerprint) &&
      Boolean(entry.evidence) &&
      (!prepared || entry.fingerprint === prepared.fingerprint),
  );

  const fileSet = new Set(skill.files.map((file) => file.path));
  const missingScripts = workflow.scripts.filter((script) => !fileSet.has(script));
  const requirementsWithProvenance = workflow.requirements.every((req) => req.provenance.length > 0);

  const ladder: MaturityEvidence[] = [];
  let previousReached = true;

  const addLevel = (level: MaturityLevel, reached: boolean, evidenceLines: readonly string[], missingLines: readonly string[]): void => {
    const effective = reached && previousReached;
    ladder.push({
      level,
      reached: effective,
      evidence: effective ? [...evidenceLines] : [],
      missing: effective ? [] : [...missingLines, ...(reached && !previousReached ? [`prerequisite ${level === 'C1' ? 'C0' : `C${Number(level[1]) - 1}`} not reached`] : [])],
    });
    previousReached = effective;
  };

  addLevel(
    'C0',
    true,
    [`skill package ${skillId} discovered with ${skill.files.length} files`],
    [],
  );
  addLevel(
    'C1',
    skillValid && missingScripts.length === 0,
    [
      `SKILL.md present; ${skill.files.length} resources inspected`,
      ...(workflow.scripts.length > 0 ? [`all ${workflow.scripts.length} workflow scripts exist inside the package`] : []),
    ],
    [
      ...(!skillValid ? ['structural errors remain (see findings)'] : []),
      ...missingScripts.map((script) => `missing workflow script: ${script}`),
    ],
  );
  addLevel(
    'C2',
    requirementsWithProvenance,
    [
      `requirements analyzed: ${workflow.requirements.length} requirement(s), each with provenance`,
      ...(workflow.source === 'manifest'
        ? [`workflow declared in versioned apchat.skill.yaml manifest`]
        : [`requirements inferred from SKILL.md/scripts because no manifest workflow exists`]),
    ],
    requirementsWithProvenance ? [] : ['some requirements lack provenance'],
  );
  addLevel(
    'C3',
    Boolean(prepared),
    prepared ? [`prepared environment fingerprint ${prepared.fingerprint.slice(0, 16)}…${prepared.capsuleId ? ` (capsule ${prepared.capsuleId})` : ''}`] : [],
    ['no prepared environment fingerprint/capsule evidence recorded'],
  );
  addLevel(
    'C4',
    Boolean(smoke),
    smoke ? [`smoke test exited 0${smoke.command ? `: ${smoke.command}` : ''}${smoke.ranAt ? ` at ${smoke.ranAt}` : ''}`] : [],
    ['no passing smoke-test evidence recorded for this workflow'],
  );
  addLevel(
    'C5',
    Boolean(verified),
    verified ? [`workflow verified: ${verified.evidence}${verified.verifiedAt ? ` (${verified.verifiedAt})` : ''}`] : [],
    ['no actual workflow verification evidence recorded'],
  );
  addLevel(
    'C6',
    Boolean(reproducible && prepared),
    reproducible
      ? [`reproducibility evidence with matching environment fingerprint: ${reproducible.evidence}`]
      : [],
    ['no reproducibility evidence bound to the prepared environment fingerprint'],
  );

  const reachedLevels = ladder.filter((entry) => entry.reached).map((entry) => entry.level);
  const maturity = reachedLevels[reachedLevels.length - 1] ?? 'C0';
  const blockers = ladder
    .filter((entry) => !entry.reached && entry.level !== 'C0')
    .map((entry) => `${entry.level} missing: ${entry.missing.join('; ')}`);
  const supported = ladder.find((entry) => entry.level === 'C2')?.reached ?? false;

  return { workflowId: workflow.id, maturity, ladder, supported, blockers };
}

export function auditSkill(skill: SkillDoctorInput, options: SkillDoctorOptions = {}): SkillDoctorSkillReport {
  const findings: SkillDoctorFinding[] = [];
  const files = skill.files;
  const fileSet = new Set(files.map((file) => file.path));
  const scripts = workflowScripts(files);

  // Structural checks.
  findings.push(...validateFrontmatter(skill.skillId, files));
  for (const issue of skill.frontmatterIssues ?? []) {
    findings.push(finding('FRONTMATTER_DIAGNOSTIC', 'warning', skill.skillId, issue, { locator: 'SKILL.md' }));
  }
  for (const error of skill.manifestParseErrors ?? []) {
    findings.push(finding('INVALID_MANIFEST', 'error', skill.skillId, error, {
      locator: 'apchat.skill.yaml',
      remediation: 'Fix the manifest or remove it; SKILL.md remains usable without a manifest.',
    }));
  }
  for (const warning of skill.manifestWarnings ?? []) {
    findings.push(finding('MANIFEST_WARNING', 'warning', skill.skillId, warning, { locator: 'apchat.skill.yaml' }));
  }
  if (skill.manifest && typeof skill.manifest === 'object') {
    const manifest = skill.manifest as {
      skill?: { id?: string };
      resources?: Record<string, readonly string[] | undefined>;
      workflows?: { id: string; scripts?: readonly string[]; environmentProfile?: { id: string; packages?: readonly { name: string }[] } }[];
    };
    if (manifest.skill?.id && manifest.skill.id !== skill.skillId) {
      findings.push(finding('MANIFEST_SKILL_ID_MISMATCH', 'warning', skill.skillId, `manifest skill.id "${manifest.skill.id}" differs from discovered skill id "${skill.skillId}"`, { locator: 'apchat.skill.yaml' }));
    }
    for (const [kind, paths] of Object.entries(manifest.resources ?? {})) {
      for (const path of paths ?? []) {
        if (!isSafeRelativePath(path)) {
          findings.push(finding('UNSAFE_MANIFEST_PATH', 'error', skill.skillId, `unsafe resource path in manifest ${kind}: ${path}`, { locator: 'apchat.skill.yaml' }));
        } else if (!hasLocalFile(fileSet, path)) {
          findings.push(finding('MISSING_MANIFEST_RESOURCE', 'error', skill.skillId, `declared manifest resource does not exist: ${path}`, { locator: 'apchat.skill.yaml' }));
        }
      }
    }
    for (const workflow of manifest.workflows ?? []) {
      for (const script of workflow.scripts ?? []) {
        if (!fileSet.has(script)) {
          findings.push(finding('MISSING_MANIFEST_SCRIPT', 'error', skill.skillId, `workflow ${workflow.id} declares missing script: ${script}`, {
            workflowId: workflow.id, locator: 'apchat.skill.yaml',
          }));
        }
      }
    }
  }

  // References and path traversal.
  const references = findBrokenReferences(skill.skillId, files);
  findings.push(...references.findings);

  // Scripts discoverable but not wired to any workflow, and manifest script
  // imports not declared by the workflow.
  const wiredScripts = new Set(skill.workflows.flatMap((workflow) => workflow.scripts));
  for (const script of scripts) {
    if (!wiredScripts.has(script)) {
      findings.push(finding('UNWIRED_SCRIPT', 'info', skill.skillId, `script is discoverable but not referenced by any workflow: ${script}`, {
        locator: script,
        remediation: 'Add a workflow/entrypoint for this script or remove it.',
      }));
    }
  }
  const localModules = new Set(scripts.map((script) => script.split('/').pop()!.replace(/\.[^.]+$/, '')));
  // Documentation commands are analyzed even when they are not part of a
  // declared manifest workflow (illustrative examples remain inert but visible).
  for (const command of skill.analysis.commands) {
    if (command.script && !fileSet.has(command.script)) {
      findings.push(finding('INVALID_CLI_EXAMPLE', 'warning', skill.skillId, `documented command references a missing script: ${command.command}`, {
        locator: command.provenance.locator,
      }));
    }
    if (command.destructive || /(^|\s)sudo\s+(rm|apt|apt-get|pip|npm)\b/.test(command.command)) {
      findings.push(finding('SUSPICIOUS_COMMAND', command.destructive ? 'warning' : 'error', skill.skillId, `suspicious or destructive command in documentation: ${command.command}`, {
        locator: command.provenance.locator,
        remediation: 'Keep the example clearly marked illustrative; do not pair it with automatic execution.',
      }));
    }
  }
  for (const workflow of skill.workflows) {
    // Missing workflow scripts.
    for (const script of workflow.scripts) {
      if (!fileSet.has(script)) {
        findings.push(finding('MISSING_WORKFLOW_SCRIPT', 'error', skill.skillId, `workflow references a missing script: ${script}`, {
          workflowId: workflow.id, locator: script,
        }));
      }
    }
    // Missing verification procedure.
    if (workflow.verification.length === 0) {
      findings.push(finding('MISSING_VERIFICATION', 'warning', skill.skillId, `workflow has no declared verification procedure: ${workflow.id}`, {
        workflowId: workflow.id,
      }));
    }
    // Requirements analysis gaps.
    for (const requirement of workflow.requirements) {
      if (requirement.provenance.length === 0) {
        findings.push(finding('REQUIREMENT_WITHOUT_PROVENANCE', 'error', skill.skillId, `requirement ${requirement.name} has no provenance`, {
          workflowId: workflow.id,
        }));
      }
      if (
        requirement.kind === 'package' &&
        !requirement.optional &&
        requirement.evidence === 'parsed' &&
        !requirement.spec &&
        requirement.provenance.some((prov) => prov.source === 'dependency_manifest')
      ) {
        findings.push(finding('UNPINNED_DEPENDENCY', 'warning', skill.skillId, `dependency ${requirement.name} is unpinned`, {
          workflowId: workflow.id, locator: requirement.provenance[0]?.locator,
          remediation: 'Pin a compatible version or lockfile for reproducible capsules.',
        }));
      }
      if (requirement.optional && requirement.evidence === 'illustrative') {
        // Illustrative imports stay low-confidence proposals; no finding unless
        // they are the only evidence for a non-optional requirement.
      }
    }
    // Conflicting constraints inside one workflow.
    for (const conflict of detectPackageConflicts(workflow.requirements)) {
      findings.push(finding('CONFLICTING_DEPENDENCIES', 'error', skill.skillId, conflict.reason, { workflowId: workflow.id }));
    }
    // Script imports not declared by a manifest workflow.
    if (workflow.source === 'manifest') {
      const declaredNames = new Set(
        workflow.requirements.filter((req) => req.kind === 'package').map((req) => req.name.toLowerCase()),
      );
      for (const script of workflow.scripts) {
        const scriptFile = files.find((file) => file.path === script);
        if (!scriptFile) continue;
        for (const imported of scriptImportsFor(scriptFile, localModules)) {
          if (!declaredNames.has(imported.name.toLowerCase())) {
            findings.push(finding('SCRIPT_IMPORT_NOT_DECLARED', 'warning', skill.skillId, `${script} imports ${imported.name}, which workflow ${workflow.id} does not declare`, {
              workflowId: workflow.id, locator: scriptFile.path,
              remediation: 'Add the package to the workflow manifest requirements or remove the import.',
            }));
          }
        }
      }
    }
    // Runtime support on the current host, when an empirical environment is supplied.
    if (options.environment) {
      for (const requirement of workflow.requirements) {
        if (requirement.kind !== 'runtime' || requirement.optional) continue;
        const available = options.environment.runtimes.filter((runtime) => runtime.name === requirement.name);
        if (available.length === 0) {
          findings.push(finding('RUNTIME_NOT_INSTALLED', 'warning', skill.skillId, `workflow ${workflow.id} requires ${requirement.name}${requirement.spec ? ` ${requirement.spec}` : ''}, not detected on this host`, {
            workflowId: workflow.id,
          }));
        }
      }
    }
    // No smoke-test evidence yet is already reflected in maturity C4 missing.
  }

  const errorCount = findings.filter((entry) => entry.severity === 'error').length;
  const valid = errorCount === 0;
  const workflows = skill.workflows.map((workflow) => evaluateCertification(skill.skillId, skill, workflow, valid, options));
  // A skill with zero workflows is structurally valid but cannot be certified
  // beyond C0; record a finding so it is discoverable.
  if (skill.workflows.length === 0) {
    findings.push(finding('NO_WORKFLOWS', 'warning', skill.skillId, 'skill exposes no workflow (manifest or inferred)', {
      remediation: 'Add apchat.skill.yaml workflows or documented entrypoints.',
    }));
  }

  return {
    skillId: skill.skillId,
    ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
    valid,
    resourceCount: files.length,
    scripts,
    workflows,
    requirementsInferred: skill.analysis.requirements.filter((req) => req.evidence === 'inferred').length,
    findings: [...findings].sort((a, b) => `${a.skillId ?? ''}:${a.code}:${a.locator ?? ''}:${a.message}`.localeCompare(`${b.skillId ?? ''}:${b.code}:${b.locator ?? ''}:${b.message}`)),
  };
}

export function runSkillDoctor(skills: readonly SkillDoctorInput[], options: SkillDoctorOptions = {}): SkillDoctorReport {
  const reports = skills.map((skill) => auditSkill(skill, options));
  const allFindings = reports.flatMap((report) => report.findings);
  const workflows = reports.flatMap((report) => report.workflows);
  const evidence = options.evidence ?? {};
  const passingSmoke = new Set(
    (evidence.smokeTests ?? []).filter((entry) => entry.exitCode === 0).map((entry) => `${entry.skillId}:${entry.workflowId}`),
  );
  const declaredVerification = new Map<string, boolean>();
  for (const report of reports) {
    const skill = skills.find((entry) => entry.skillId === report.skillId);
    for (const workflow of skill?.workflows ?? []) {
      declaredVerification.set(`${report.skillId}:${workflow.id}`, workflow.verification.length > 0);
    }
  }
  return {
    version: CAPABILITY_FABRIC_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    totals: {
      skills: reports.length,
      validSkills: reports.filter((report) => report.valid).length,
      invalidSkills: reports.filter((report) => !report.valid).length,
      workflows: workflows.length,
      scripts: new Set(reports.flatMap((report) => report.scripts.map((script) => `${report.skillId}/${script}`))).size,
      brokenReferences: allFindings.filter((entry) => entry.code === 'BROKEN_REFERENCE' || entry.code === 'PATH_TRAVERSAL_LINK').length,
      requirementsInferred: reports.reduce((sum, report) => sum + report.requirementsInferred, 0),
      workflowsWithSmokeTest: workflows.filter((workflow) => {
        // Look up the skill id through the report that owns the workflow.
        const report = reports.find((candidate) => candidate.workflows.includes(workflow));
        return report ? passingSmoke.has(`${report.skillId}:${workflow.workflowId}`) : false;
      }).length,
      workflowsWithVerification: [...declaredVerification.values()].filter(Boolean).length,
    },
    skills: reports,
    findings: allFindings,
  };
}

export function maturityRank(level: MaturityLevel): number {
  return LEVELS.indexOf(level);
}

export function maturityLevels(): readonly MaturityLevel[] {
  return LEVELS;
}

/** Helper: format maturity evidence for logs/UI without inflating claims. */
export function formatMaturity(workflow: WorkflowCertification): string {
  return `${workflow.workflowId}:${workflow.maturity}`;
}

export function provenanceSummary(provenance: readonly CapabilityProvenance[]): string {
  if (provenance.length === 0) return 'no provenance';
  const sources = [...new Set(provenance.map((entry) => entry.source))].join(', ');
  const minConfidence = Math.min(...provenance.map((entry) => entry.confidence));
  return `${sources} (min confidence ${minConfidence.toFixed(2)})`;
}
