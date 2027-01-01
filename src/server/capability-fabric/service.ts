/**
 * Server-side Capability Fabric service.
 *
 * Aggregates existing owners (skill loader, tool contracts, Tool Workshop
 * recipes, workspace script tools) into one analyzed capability graph. It does
 * not introduce a new skill catalog, tool registry, execution kernel, or
 * environment manager: it analyzes and plans over what those owners expose.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeSkillPackage,
  buildCapabilityGraph,
  defaultEnvironmentPolicy,
  indexCapabilityGraph,
  planCapabilityExecution,
  runSkillDoctor,
  type AnalyzedSkillPackage,
  type CapabilityGraph,
  type CapabilityToolDescriptor,
  type DoctorEvidence,
  type ExecutionPlan,
  type EnvironmentPolicy,
  type RawSkillPackage,
  type SkillDoctorReport,
  type SkillSourceFile,
} from '../../capability-fabric';
import type { DetectedEnvironment } from '../../capability-fabric/types';
import { loadSkillLibrary, type LoadedSkill } from '../skills/loader';
import { isSensitiveResourcePath } from '../../builtins/resources';
import { listToolContracts } from '../../tools/tool-contract';
import { serverRecipeStore } from '../agent/recipe-store';
import { workspaceService } from '../workspace/workspace-service';
import { WorkspaceScriptToolStore } from '../workspace/script-tools';
import { memoryTagFor } from '../../memory/engine';
import { clampToolOutput } from '../../agent/validate';
import { probeEnvironment } from './host-probe';
import { createCapsuleStore } from './capsules';
import { resolveDataDir } from '../storage/paths';

const MAX_FILES_PER_SKILL = 250;
const MAX_FILE_BYTES = 200_000;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_TTL_MS = 30_000;

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveSkillRoot(skill: LoadedSkill): string | undefined {
  const candidates: string[] = [];
  if (skill.dir) candidates.push(path.isAbsolute(skill.dir) ? skill.dir : path.resolve(process.cwd(), skill.dir));
  if (skill.sourcePath) {
    candidates.push(
      fs.existsSync(skill.sourcePath) && fs.statSync(skill.sourcePath).isFile()
        ? path.dirname(skill.sourcePath)
        : skill.sourcePath,
    );
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return fs.realpathSync(candidate);
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

function fileKind(relativePath: string): SkillSourceFile['kind'] {
  const base = relativePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'skill.md') return 'skill_markdown';
  if (/\.(py|js|mjs|cjs|ts|sh|ps1|rb|go|rs)$/.test(base)) return 'script';
  if (base.endsWith('.md')) return 'reference';
  if (base === 'requirements.txt' || base === 'pyproject.toml' || base === 'package.json' || base === 'cargo.toml' || base === 'go.mod' || base === 'environment.yml' || base === 'environment.yaml') {
    return 'dependency_manifest';
  }
  if (base.endsWith('.lock') || base === 'package-lock.json') return 'lockfile';
  return 'other';
}

/** Read a bounded, safe snapshot of the skill package through its existing loader metadata. */
function readSkillSourceFiles(skill: LoadedSkill, root: string): { files: SkillSourceFile[]; manifestRaw?: string } {
  const files: SkillSourceFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  // SKILL.md (loader excludes it from `files`, so resolve it case-insensitively).
  let skillMdPath: string | undefined;
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const match = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === 'skill.md');
    if (match) skillMdPath = path.join(root, match.name);
  } catch {
    // ignore
  }
  if (skillMdPath && isInside(root, fs.realpathSync(skillMdPath))) {
    const content = fs.readFileSync(skillMdPath, 'utf8');
    files.push({ path: 'SKILL.md', content, kind: 'skill_markdown' });
    seen.add('SKILL.md');
    totalBytes += Buffer.byteLength(content);
  }

  for (const entry of skill.files) {
    if (files.length >= MAX_FILES_PER_SKILL || totalBytes >= MAX_TOTAL_BYTES) break;
    if (!entry.isText) continue;
    if (entry.bytes > MAX_FILE_BYTES) continue;
    if (entry.path === 'apchat.skill.yaml' || entry.path.toLowerCase() === 'skill.md') continue;
    if (isSensitiveResourcePath(entry.path)) continue;
    const resolved = path.resolve(root, entry.path);
    if (!isInside(root, resolved)) continue;
    let real: string;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      continue;
    }
    if (!isInside(root, real)) continue;
    try {
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      const content = fs.readFileSync(real, 'utf8');
      files.push({ path: entry.path.split(path.sep).join('/'), content, kind: fileKind(entry.path) });
      seen.add(entry.path);
      totalBytes += Buffer.byteLength(content);
    } catch {
      // unreadable optional resource is skipped; loader diagnostics cover it
    }
  }

  let manifestRaw: string | undefined;
  const manifestPath = path.join(root, 'apchat.skill.yaml');
  try {
    if (fs.existsSync(manifestPath) && isInside(root, fs.realpathSync(manifestPath))) {
      const stat = fs.statSync(manifestPath);
      if (stat.isFile() && stat.size <= 256 * 1024) manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    }
  } catch {
    // absent or unreadable manifest -> inference path
  }
  void seen;
  return { files, ...(manifestRaw !== undefined ? { manifestRaw } : {}) };
}

function descriptorsFromBuiltinTools(): CapabilityToolDescriptor[] {
  return listToolContracts().map((contract) => ({
    name: contract.name,
    kind: 'builtin' as const,
    version: contract.version,
    description: contract.description,
    inputSchema: contract.inputSchema as unknown as CapabilityToolDescriptor['inputSchema'],
    approval: contract.security.requiresApproval ? 'external' : 'none',
    timeoutMs: contract.execution.timeoutMs,
    idempotent: contract.effects.idempotent,
    source: `tool-contract:${contract.id}`,
    testStatus: 'unknown',
    health: 'healthy',
  }));
}

async function descriptorsFromToolFactory(userId: string): Promise<CapabilityToolDescriptor[]> {
  const descriptors: CapabilityToolDescriptor[] = [];
  const scope = memoryTagFor(userId);
  try {
    const recipes = await serverRecipeStore.list(scope);
    for (const recipe of recipes) {
      descriptors.push({
        name: recipe.name,
        kind: 'composite',
        version: String(recipe.version ?? 1),
        description: recipe.description,
        inputSchema: recipe.inputSchema as unknown as CapabilityToolDescriptor['inputSchema'],
        approval: 'none',
        source: `agent-recipe:${recipe.id}`,
        testStatus: 'unknown',
        health: 'healthy',
        capabilities: ['runtime:any'],
      });
    }
  } catch {
    // recipe store unreadable: tool listing is best-effort, no crash
  }
  try {
    for (const workspace of workspaceService.list(userId)) {
      const tools = WorkspaceScriptToolStore.listInControlDir(workspaceService.workspaceControlDir(workspace.workspaceId));
      for (const tool of tools) {
        const latestVersion = tool.versions[tool.versions.length - 1];
        descriptors.push({
          name: tool.name,
          kind: 'workspace',
          version: String(tool.version),
          description: tool.description,
          inputSchema: tool.inputSchema as unknown as CapabilityToolDescriptor['inputSchema'],
          runtime: String(tool.runtime),
          approval: 'workspace-write',
          timeoutMs: tool.executionPolicy.timeoutMs,
          source: `workspace:${workspace.workspaceId}:${latestVersion?.sha256 ? `${tool.implementationPath}@${latestVersion.sha256.slice(0, 12)}` : tool.implementationPath}`,
          testStatus: tool.tests.length > 0 ? 'unknown' : 'untested',
          health: tool.enabled ? 'healthy' : 'unavailable',
          capabilities: [`workspace:${workspace.workspaceId}`],
        });
      }
    }
  } catch {
    // workspace store unavailable
  }
  return descriptors;
}

export interface CapabilitySnapshot {
  readonly generatedAt: string;
  readonly packages: readonly AnalyzedSkillPackage[];
  readonly graph: CapabilityGraph;
  readonly tools: readonly CapabilityToolDescriptor[];
  readonly libraryErrors: readonly { readonly dir: string; readonly error: string }[];
  readonly doctor: SkillDoctorReport;
}

export interface PlanInput {
  readonly task: string;
  readonly skill?: string;
  readonly workflow?: string;
  readonly policy?: Partial<EnvironmentPolicy>;
  readonly userId?: string;
}

export class CapabilityFabricService {
  private readonly cache = new Map<string, { at: number; snapshot: CapabilitySnapshot }>();
  /** Persistent capsule/workflow-memory owner; trusted server code records verified outcomes. */
  readonly capsules = createCapsuleStore(resolveDataDir());

  async getSnapshot(options: { userId?: string; refresh?: boolean } = {}): Promise<CapabilitySnapshot> {
    const key = options.userId ?? 'anonymous';
    const cached = this.cache.get(key);
    if (!options.refresh && cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.snapshot;
    const snapshot = await this.buildSnapshot(options.userId ?? 'anonymous', options.refresh === true);
    this.cache.set(key, { at: Date.now(), snapshot });
    return snapshot;
  }

  private async buildSnapshot(userId: string, force: boolean): Promise<CapabilitySnapshot> {
    const library = loadSkillLibrary({ userId, ...(force ? { force: true } : {}) });
    const rawPackages: RawSkillPackage[] = [];
    for (const skill of library.skills) {
      if (skill.missingResources.length > 0) {
        // Still include structurally broken skills for Skill Doctor, even when
        // the loader would refuse to select them.
      }
      const root = resolveSkillRoot(skill);
      if (!root) continue;
      const { files, manifestRaw } = readSkillSourceFiles(skill, root);
      if (!files.some((file) => file.path === 'SKILL.md')) continue;
      rawPackages.push({
        skillId: skill.id,
        name: skill.name,
        description: skill.description,
        version: skill.version,
        ...(skill.ownerPluginId ? { pluginId: skill.ownerPluginId } : {}),
        files,
        ...(manifestRaw !== undefined ? { manifestRaw } : {}),
        frontmatterIssues: [
          ...(skill.frontmatterDiagnostics ?? [])
            .filter((diagnostic) => diagnostic.severity === 'error' || diagnostic.severity === 'warning')
            .map((diagnostic) => diagnostic.message),
          ...skill.missingResources.map((resource) => `loader reported missing resource: ${resource}`),
        ],
      });
    }
    const packages = rawPackages.map((raw) => analyzeSkillPackage(raw));
    const plugins = new Map<string, { id: string; name?: string }>();
    for (const pkg of packages) {
      if (pkg.pluginId) plugins.set(pkg.pluginId, { id: pkg.pluginId });
    }
    const tools: CapabilityToolDescriptor[] = [
      ...descriptorsFromBuiltinTools(),
      ...(await descriptorsFromToolFactory(userId)),
    ];
    // Plan only over structurally usable skills; invalid skills remain visible
    // in doctor reports and skill detail.
    const usable = packages.filter((pkg) => pkg.manifestParseErrors.length === 0 && pkg.frontmatterIssues.every((issue) => !issue.startsWith('loader reported missing resource:')));
    const graph = buildCapabilityGraph({
      skills: usable,
      tools,
      plugins: [...plugins.values()],
      generatedAt: new Date().toISOString(),
    });
    const evidence = this.trustedEvidence;
    const environment = probeEnvironmentSafe();
    const doctor = runSkillDoctor(packages, {
      ...(evidence ? { evidence } : {}),
      ...(environment ? { environment } : {}),
      generatedAt: new Date().toISOString(),
    });
    return {
      generatedAt: new Date().toISOString(),
      packages,
      graph,
      tools,
      libraryErrors: library.errors,
      doctor,
    };
  }

  /** Evidence can only be injected by trusted server code/tests, never via HTTP. */
  private trustedEvidence: DoctorEvidence | undefined;

  setTrustedEvidenceForTests(evidence: DoctorEvidence | undefined): void {
    this.trustedEvidence = evidence;
    this.cache.clear();
  }

  clearCache(): void {
    this.cache.clear();
  }

  async getEnvironment(): Promise<DetectedEnvironment> {
    return probeEnvironment();
  }

  async getDoctor(options: { userId?: string; environment?: DetectedEnvironment; evidence?: DoctorEvidence } = {}): Promise<SkillDoctorReport> {
    const snapshot = await this.getSnapshot({ userId: options.userId });
    const environment = options.environment ?? probeEnvironmentSafe();
    const evidence = options.evidence ?? this.trustedEvidence;
    return runSkillDoctor(snapshot.packages, {
      ...(environment ? { environment } : {}),
      ...(evidence ? { evidence } : {}),
      generatedAt: new Date().toISOString(),
    });
  }

  async plan(input: PlanInput): Promise<ExecutionPlan> {
    const userId = input.userId ?? 'anonymous';
    const snapshot = await this.getSnapshot({ userId });
    const environment = await this.getEnvironment();
    const policy: EnvironmentPolicy = defaultEnvironmentPolicy({
      allowDependencyInstall: input.policy?.allowDependencyInstall === true,
      allowNetwork: input.policy?.allowNetwork === true,
      allowSystemPackages: input.policy?.allowSystemPackages === true,
      authorizedCredentials: Array.isArray(input.policy?.authorizedCredentials)
        ? input.policy!.authorizedCredentials.filter((entry): entry is string => typeof entry === 'string').slice(0, 20)
        : [],
      ...(typeof input.policy?.approvalThresholdPackages === 'number'
        ? { approvalThresholdPackages: Math.max(1, Math.min(100, input.policy.approvalThresholdPackages)) }
        : {}),
    });
    const index = indexCapabilityGraph(snapshot.graph);
    let explicitSkillId: string | undefined;
    if (input.skill) {
      const needle = input.skill.trim().toLowerCase();
      const skill = index.findByKind('skill').find(
        (node) =>
          node.owner?.skillId?.toLowerCase() === needle ||
          node.label.toLowerCase() === needle ||
          node.owner?.skillId?.toLowerCase() === `skill-${needle}`,
      );
      explicitSkillId = skill?.owner?.skillId;
    }
    let preferredWorkflows: Record<string, string> | undefined;
    if (input.workflow && explicitSkillId) {
      const match = index.workflowsForSkill(explicitSkillId).find(
        (node) =>
          node.owner?.workflowId?.toLowerCase() === input.workflow!.trim().toLowerCase() ||
          node.label.toLowerCase() === input.workflow!.trim().toLowerCase(),
      );
      if (match?.owner?.workflowId) preferredWorkflows = { [explicitSkillId]: match.owner.workflowId };
    }
    return planCapabilityExecution({
      task: input.task,
      graph: snapshot.graph,
      environment,
      policy,
      ...(explicitSkillId ? { explicitSkillId } : {}),
      ...(preferredWorkflows ? { preferredWorkflows } : {}),
    });
  }

  async skillDetail(skillId: string, userId?: string): Promise<{
    skill: AnalyzedSkillPackage;
    doctor: SkillDoctorReport['skills'][number] | undefined;
    workflows: AnalyzedSkillPackage['workflows'];
  } | null> {
    const snapshot = await this.getSnapshot({ userId });
    const skill = snapshot.packages.find((pkg) => pkg.skillId === skillId);
    if (!skill) return null;
    const report = runSkillDoctor([skill], {
      ...(this.trustedEvidence ? { evidence: this.trustedEvidence } : {}),
      generatedAt: new Date().toISOString(),
    });
    return { skill, doctor: report.skills[0], workflows: skill.workflows };
  }

  /** Compact, UI-ready overview (no full node map). */
  async overview(userId?: string): Promise<Record<string, unknown>> {
    const snapshot = await this.getSnapshot({ userId });
    const index = indexCapabilityGraph(snapshot.graph);
    const workflows = index.findByKind('workflow').map((node) => {
      const skillId = node.owner?.skillId ?? '';
      const workflowId = node.owner?.workflowId ?? '';
      const report = snapshot.doctor.skills.find((entry) => entry.skillId === skillId);
      const cert = report?.workflows.find((entry) => entry.workflowId === workflowId);
      return {
        skillId,
        skillName: snapshot.graph.nodes[`skill:${skillId}`]?.label ?? skillId,
        workflowId,
        title: node.label,
        intent: String(node.metadata.intent ?? 'other'),
        source: String(node.metadata.source ?? 'inferred'),
        optional: node.metadata.optional === true,
        maturity: cert?.maturity ?? 'C0',
        declaredVerification: Array.isArray(node.metadata.verification) ? node.metadata.verification.length : 0,
      };
    }).sort((a, b) => a.skillName.localeCompare(b.skillName) || a.workflowId.localeCompare(b.workflowId));
    const environment = await this.getEnvironment();
    return {
      generatedAt: snapshot.generatedAt,
      stats: index.stats(),
      totals: snapshot.doctor.totals,
      packages: snapshot.packages.length,
      usableSkills: index.findByKind('skill').length,
      tools: {
        total: snapshot.tools.length,
        byKind: snapshot.tools.reduce<Record<string, number>>((acc, tool) => {
          acc[tool.kind] = (acc[tool.kind] ?? 0) + 1;
          return acc;
        }, {}),
      },
      environment: {
        platform: environment.platform,
        arch: environment.arch,
        ...(environment.osRelease ? { osRelease: environment.osRelease } : {}),
        runtimes: environment.runtimes.map((runtime) => `${runtime.name}@${runtime.version}`),
        packageManagers: environment.packageManagers.map((manager) => `${manager.name}@${manager.version}`),
        sandbox: environment.sandbox,
        gpus: environment.hardware.gpus,
        memoryTotalMb: environment.hardware.memoryTotalMb,
        cpuCount: environment.hardware.cpuCount,
        networkEgressVerified: environment.network.egressVerified,
      },
      workflows,
      findingsBySeverity: snapshot.doctor.findings.reduce<Record<string, number>>((acc, entry) => {
        acc[entry.severity] = (acc[entry.severity] ?? 0) + 1;
        return acc;
      }, {}),
      libraryErrors: snapshot.libraryErrors.length,
    };
  }

  async planForTool(input: { task: string; skill?: string; workflow?: string; userId?: string }): Promise<string> {
    const plan = await this.plan(input);
    return clampToolOutput(JSON.stringify(plan, null, 2));
  }
}

function probeEnvironmentSafe(): DetectedEnvironment | undefined {
  try {
    return probeEnvironment();
  } catch {
    return undefined;
  }
}

export const capabilityFabricService = new CapabilityFabricService();
