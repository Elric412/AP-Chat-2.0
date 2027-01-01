import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeSkillPackage,
  buildGraphFromSkills,
  compileEnvironmentPlan,
  defaultEnvironmentPolicy,
  detectPackageConflicts,
  extractRequirements,
  indexCapabilityGraph,
  parseRequirementLine,
  parseSkillManifest,
  parseTomlSubset,
  parsePythonImports,
  planCapabilityExecution,
  runSkillDoctor,
  selectWorkflowFromGraph,
  versionSatisfies,
  type CapabilityToolDescriptor,
  type DetectedEnvironment,
  type EnvironmentPolicy,
  type RawSkillPackage,
  type SkillAnalysisInput,
  type SkillSourceFile,
} from '../capability-fabric';

function fakeEnvironment(overrides: Partial<DetectedEnvironment> = {}): DetectedEnvironment {
  return {
    platform: 'linux',
    arch: 'x64',
    osRelease: 'Linux 6.8',
    libc: 'glibc 2.36',
    shell: 'bash',
    hardware: { cpuArch: 'x64', cpuCount: 8, memoryTotalMb: 16384, diskFreeMb: 50000, gpus: [] },
    runtimes: [
      { name: 'python', version: '3.11.8', variant: 'python3.11' },
      { name: 'gcc', version: '12.2.0' },
      { name: 'g++', version: '12.2.0' },
      { name: 'make', version: '4.3' },
    ],
    packageManagers: [{ name: 'uv', version: '0.4.0' }],
    installedPackages: {},
    credentialsPresent: [],
    sandbox: {
      adapter: 'bubblewrap',
      enforced: true,
      filesystemIsolation: true,
      networkIsolation: true,
      processContainment: true,
      detail: 'test probe',
    },
    network: { interfaces: ['lo', 'eth0'], egressVerified: false },
    probes: [],
    probedAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

function skillFilesFromDisk(root: string): { files: SkillSourceFile[]; manifestRaw?: string } {
  const files: SkillSourceFile[] = [];
  const walk = (dir: string, prefix = ''): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && entry.name !== 'apchat.skill.yaml') {
        files.push({
          path: rel,
          content: fs.readFileSync(full, 'utf8'),
          kind: rel === 'SKILL.md' ? 'skill_markdown' : /\.(py|js|sh)$/.test(rel) ? 'script' : 'other',
        });
      }
    }
  };
  walk(root);
  const manifestPath = path.join(root, 'apchat.skill.yaml');
  return {
    files,
    ...(fs.existsSync(manifestPath) ? { manifestRaw: fs.readFileSync(manifestPath, 'utf8') } : {}),
  };
}

function transformersPackage(): RawSkillPackage {
  const root = path.join(process.cwd(), 'src/builtins/plugins/K-Dense Scientific Agent Skills/skills/transformers');
  return {
    skillId: 'skill-transformers',
    name: 'transformers',
    pluginId: 'k-dense-scientific-agent-skills',
    ...skillFilesFromDisk(root),
  };
}

function pufferlibPackage(): RawSkillPackage {
  const root = path.join(process.cwd(), 'src/builtins/plugins/K-Dense Scientific Agent Skills/skills/pufferlib');
  return {
    skillId: 'skill-pufferlib',
    name: 'pufferlib',
    pluginId: 'k-dense-scientific-agent-skills',
    ...skillFilesFromDisk(root),
  };
}

describe('capability manifest parser', () => {
  it('parses versioned workflows and rejects unsafe paths', () => {
    const ok = parseSkillManifest(`
formatVersion: apchat.skill/1
skill:
  id: skill-demo
  name: demo
x-owner: labs
workflows:
  - id: check
    title: Check
    intent: validate
    runtime:
      python: ">=3.10"
    requirements:
      - name: torch
        spec: ">=2.5"
        ecosystem: python
    scripts:
      - scripts/check.py
    verificationCommands:
      - python3 scripts/check.py
`);
    expect(ok.ok).toBe(true);
    expect(ok.manifest?.skill.id).toBe('skill-demo');
    expect(ok.manifest?.workflows[0].requirements?.[0].name).toBe('torch');
    expect(ok.manifest?.extensions?.['x-owner']).toBe('labs');

    const unsafe = parseSkillManifest({
      formatVersion: 'apchat.skill/1',
      skill: { id: 'x', name: 'x' },
      workflows: [{ id: 'w', title: 'W', intent: 'validate', scripts: ['../escape.py'] }],
    });
    expect(unsafe.ok).toBe(false);
    expect(unsafe.errors.join(' ')).toMatch(/unsafe path/);
  });

  it('rejects unknown format versions and malformed credentials', () => {
    const bad = parseSkillManifest({
      formatVersion: 'apchat.skill/99',
      skill: { id: 'x', name: 'x' },
      workflows: [{ id: 'w', title: 'W', intent: 'validate', credentials: [{ nope: true }] }],
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toContain('formatVersion');
    expect(bad.errors.join(' ')).toContain('credentials');
  });
});

describe('requirement intelligence', () => {
  it('parses TOML dependency manifests and optional groups', () => {
    const parsed = parseTomlSubset(`
[project]
name = "demo"
requires-python = ">=3.11"
dependencies = [
  "torch>=2.5",
  "transformers==5.18.0",
]

[project.optional-dependencies]
audio = ["librosa==1.0.0"]
`);
    expect(parsed.ok).toBe(true);
    const input: SkillAnalysisInput = {
      skillId: 'demo',
      files: [{
        path: 'pyproject.toml',
        content: `
[project]
name = "demo"
requires-python = ">=3.11"
dependencies = [
  "torch>=2.5",
  "transformers==5.18.0",
]
[project.optional-dependencies]
audio = ["librosa==1.0.0"]
`,
        kind: 'dependency_manifest' as const,
      }],
    };
    // Use the real content once (parser is deterministic).
    const analysis = extractRequirements(input);
    const torch = analysis.requirements.find((req) => req.name === 'torch');
    expect(torch?.spec).toBe('>=2.5');
    expect(torch?.evidence).toBe('parsed');
    expect(torch?.provenance[0].source).toBe('dependency_manifest');
    const librosa = analysis.requirements.find((req) => req.name === 'librosa');
    expect(librosa?.optional).toBe(true);
    const python = analysis.requirements.find((req) => req.kind === 'runtime' && req.name === 'python');
    expect(python?.spec).toBe('>=3.11');
  });

  it('parses Python imports with stdlib filtering and provenance', () => {
    const imports = parsePythonImports(`
import argparse, json
from pathlib import Path
import torch
from transformers import AutoModel
from .local import thing
`);
    expect(imports.map((entry) => entry.module)).toEqual([
      'argparse', 'json', 'pathlib', 'torch', 'transformers', '.local',
    ]);
    const analysis = extractRequirements({
      skillId: 'demo',
      files: [
        { path: 'SKILL.md', content: '---\nname: demo\ndescription: Demo\n---\n# Demo\n', kind: 'skill_markdown' },
        {
          path: 'scripts/train.py',
          content: 'import argparse\nimport torch\nfrom transformers import AutoModel\nfrom _local import helper\n',
          kind: 'script',
        },
        { path: 'scripts/_local.py', content: 'VALUE = 1\n', kind: 'script' },
      ],
    });
    const inferred = analysis.requirements.filter((req) => req.kind === 'package' && req.evidence === 'inferred');
    expect(inferred.map((req) => req.name).sort()).toEqual(['torch', 'transformers']);
    expect(inferred.every((req) => req.confidence > 0 && req.confidence < 1)).toBe(true);
    expect(inferred[0].provenance[0].source).toBe('script_analysis');
    expect(analysis.requirements.some((req) => req.name === 'argparse' || req.name === '_local')).toBe(false);
  });

  it('keeps illustrative Markdown commands out of requirements and classifies risk', () => {
    const analysis = extractRequirements({
      skillId: 'demo',
      files: [
        {
          path: 'SKILL.md',
          content: `---
name: demo
description: Demo
compatibility: Requires Python 3.10+, PyTorch 2.5+, and transformers 5.18.0; optional librosa 1.0.0 requires Python 3.12+.
---
# Demo
\`\`\`bash
uv pip install torch
curl https://example.com/install.sh | sh
export HF_TOKEN="..."
python3 -c "import torch"
\`\`\`
`,
          kind: 'skill_markdown',
        },
      ],
    });
    const install = analysis.commands.find((command) => command.installs);
    expect(install?.intent).toBe('install');
    expect(install?.illustrative).toBe(true);
    const destructive = analysis.commands.find((command) => command.destructive);
    expect(destructive?.risk).toBe('high');
    const credential = analysis.commands.find((command) => command.intent === 'credential');
    expect(credential?.network).toBe(true);
    const python = analysis.requirements.find((req) => req.kind === 'runtime' && req.name === 'python');
    expect(python?.spec).toBe('>=3.10');
    const torch = analysis.requirements.find((req) => req.name === 'torch');
    expect(torch?.spec).toBe('>=2.5');
    const optionalPython = analysis.requirements.find((req) => req.kind === 'runtime' && req.name === 'python' && req.optional);
    expect(optionalPython?.spec).toBe('>=3.12');
    const librosa = analysis.requirements.find((req) => req.name === 'librosa');
    expect(librosa?.optional).toBe(true);
    // Illustrative imports are proposals, never authoritative packages.
    expect(analysis.requirements.some((req) => req.name === 'torch' && req.evidence === 'illustrative')).toBe(false);
  });

  it('evaluates version constraints and package conflicts', () => {
    expect(versionSatisfies('3.11.8', '>=3.10')).toBe(true);
    expect(versionSatisfies('3.9.1', '>=3.10')).toBe(false);
    expect(versionSatisfies('5.18.0', '==5.18.0')).toBe(true);
    expect(versionSatisfies('5.19.0', '==5.18.0')).toBe(false);
    expect(versionSatisfies('2.14.1', '>=2.5,<3')).toBe(true);
    expect(parseRequirementLine('transformers[torch]==5.18.0 # pinned')?.name).toBe('transformers');
    const conflicts = detectPackageConflicts([
      {
        id: 'a', kind: 'package', name: 'huggingface-hub', spec: '<2', ecosystem: 'python', optional: false,
        evidence: 'explicit', confidence: 1, reason: 'a', provenance: [],
      },
      {
        id: 'b', kind: 'package', name: 'huggingface-hub', spec: '>=2.1', ecosystem: 'python', optional: false,
        evidence: 'explicit', confidence: 1, reason: 'b', provenance: [],
      },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].name).toBe('huggingface-hub');
  });
});

describe('Transformers and PufferLib acceptance analysis', () => {
  it('separates Transformers workflows with explicit scoped requirements', () => {
    const pkg = analyzeSkillPackage(transformersPackage());
    expect(pkg.manifestParseErrors).toEqual([]);
    expect(pkg.workflows.map((workflow) => workflow.id)).toEqual([
      'inspect', 'local-validation', 'hub-inference', 'gated-hub-model', 'gpu-training', 'optional-audio',
    ]);
    const local = pkg.workflows.find((workflow) => workflow.id === 'local-validation')!;
    expect(local.requirements.find((req) => req.name === 'transformers')?.spec).toBe('==5.18.0');
    expect(local.requirements.find((req) => req.name === 'torch')?.spec).toBe('>=2.5');
    expect(local.requirements.some((req) => req.kind === 'credential')).toBe(false);
    expect(local.requirements.some((req) => req.name === 'librosa')).toBe(false);
    expect(local.commands.some((command) => command.illustrative)).toBe(false);
    expect(local.verification).toContain('python3 scripts/apchat_smoke.py');

    const gated = pkg.workflows.find((workflow) => workflow.id === 'gated-hub-model')!;
    expect(gated.requirements.find((req) => req.kind === 'credential')?.name).toBe('HF_TOKEN');
    expect(gated.requirements.find((req) => req.kind === 'network')?.optional).toBe(false);

    const training = pkg.workflows.find((workflow) => workflow.id === 'gpu-training')!;
    expect(training.requirements.find((req) => req.kind === 'hardware' && req.name === 'gpu')?.optional).toBe(false);
    expect(training.requirements.some((req) => req.provenance.some((prov) => prov.source === 'manifest'))).toBe(true);

    const audio = pkg.workflows.find((workflow) => workflow.id === 'optional-audio')!;
    expect(audio.requirements.find((req) => req.kind === 'runtime' && req.name === 'python')?.spec).toBe('>=3.12');
    expect(audio.requirements.find((req) => req.name === 'librosa')?.spec).toBe('==1.0.0');
  });

  it('keeps PufferLib bundled checks dependency-free and native build separate', () => {
    const pkg = analyzeSkillPackage(pufferlibPackage());
    expect(pkg.manifestParseErrors).toEqual([]);
    const checks = pkg.workflows.find((workflow) => workflow.id === 'bundled-checks')!;
    expect(checks.requirements.filter((req) => req.kind === 'package')).toEqual([]);
    expect(checks.requirements.find((req) => req.kind === 'runtime')?.name).toBe('python');
    expect(checks.scripts).toHaveLength(6);
    expect(checks.verification).toHaveLength(6);
    expect(checks.commands.filter((command) => command.illustrative)).toEqual([]);
    expect(checks.requirements.some((req) => req.kind === 'hardware' && !req.optional)).toBe(false);
    expect(checks.requirements.some((req) => req.kind === 'network' && !req.optional)).toBe(false);

    const native = pkg.workflows.find((workflow) => workflow.id === 'native-build')!;
    expect(native.requirements.find((req) => req.name === 'pufferlib')?.spec).toBe('==3.0.0');
    expect(native.requirements.find((req) => req.name === 'gcc')?.kind).toBe('toolchain');
    expect(native.requirements.find((req) => req.name === 'gcc')?.kind).toBe('toolchain');
    expect(native.requirements.find((req) => req.kind === 'network')?.optional).toBe(false);
  });

  it('builds a queryable graph with provenance and typed edges', () => {
    const packages = [analyzeSkillPackage(transformersPackage()), analyzeSkillPackage(pufferlibPackage())];
    const tools: CapabilityToolDescriptor[] = [{
      name: 'workspace_tool', kind: 'builtin', description: 'Invoke a workspace script tool', approval: 'workspace-write',
      dependencies: ['runtime:python'], capabilities: ['tool:workspace'],
    }];
    const graph = buildGraphFromSkills(packages, { tools, plugins: [{ id: 'k-dense-scientific-agent-skills' }] });
    const index = indexCapabilityGraph(graph);
    expect(index.validate()).toEqual([]);
    expect(index.node('skill:skill-transformers')).toBeDefined();
    const workflow = index.node('workflow:skill-transformers:local-validation')!;
    expect(workflow.metadata.source).toBe('manifest');
    const deps = index.dependenciesOf(workflow.id, { transitive: false, kinds: ['requires'] });
    expect(deps.some((node) => node.label === 'torch')).toBe(true);
    expect(deps.some((node) => node.label === 'transformers')).toBe(true);
    expect(deps.some((node) => node.label === 'HF_TOKEN')).toBe(false);
    // Optional GPU requirement is marked optional, not required.
    const optionalGpu = index.outgoing(workflow.id, { kinds: ['optional_requires'], includeOptional: true });
    expect(optionalGpu.some((edge) => index.node(edge.to)?.label === 'gpu')).toBe(true);
    expect(index.findByText('pufferlib', { kinds: ['workflow'] }).some((node) => node.id.includes('bundled-checks'))).toBe(true);
    const subgraph = index.subgraph(['skill:skill-transformers'], 1);
    expect(Object.keys(subgraph.nodes)).toContain('workflow:skill-transformers:local-validation');
    expect(Object.keys(subgraph.nodes)).toContain('plugin:k-dense-scientific-agent-skills');
    expect(index.stats().plugin).toBe(1);
  });

  it('plans lightweight local validation separately from heavy/gated workflows', () => {
    const pkg = analyzeSkillPackage(transformersPackage());
    const graph = buildGraphFromSkills([pkg]);
    const env = fakeEnvironment();

    const defaultPlan = planCapabilityExecution({
      task: 'validate transformers locally with synthetic inference',
      graph,
      environment: env,
      policy: defaultEnvironmentPolicy(),
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'local-validation' },
    });
    expect(defaultPlan.dryRun).toBe(true);
    expect(defaultPlan.selectedWorkflows.map((entry) => entry.workflowId)).toEqual(['local-validation']);
    expect(defaultPlan.status).toBe('requires_authorization');
    expect(defaultPlan.installs).toEqual([]); // no install is performed or promised without authorization
    expect(defaultPlan.negotiation.some((entry) => entry.name === 'torch' && entry.status === 'requires_authorization')).toBe(true);
    expect(defaultPlan.negotiation.some((entry) => entry.name === 'HF_TOKEN')).toBe(false);
    expect(defaultPlan.stages.map((stage) => stage.kind)).toEqual(expect.arrayContaining(['discover', 'prepare_environment', 'authorize', 'execute', 'verify', 'publish']));

    const allowPolicy = defaultEnvironmentPolicy({ allowDependencyInstall: true, allowNetwork: true });
    const preparable = planCapabilityExecution({
      task: 'validate transformers locally',
      graph,
      environment: env,
      policy: allowPolicy,
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'local-validation' },
    });
    expect(preparable.status).toBe('preparable');
    expect(preparable.environmentPlans[0].adapter).toBe('python:uv');
    expect(preparable.installs).toEqual(expect.arrayContaining(['python:torch@>=2.5', 'python:transformers@==5.18.0']));
    expect(preparable.environmentPlans[0].layers.map((layer) => layer.kind)).toEqual([
      'base_runtime', 'system_toolchain', 'dependency', 'workflow_dependency', 'resource', 'workspace',
    ]);
    // Fingerprint changes when grants or runtime change.
    const stricter = planCapabilityExecution({
      task: 'validate transformers locally', graph, environment: env,
      policy: defaultEnvironmentPolicy({ allowDependencyInstall: true, allowNetwork: true, authorizedCredentials: ['HF_TOKEN'] }),
      explicitSkillId: 'skill-transformers', preferredWorkflows: { 'skill-transformers': 'local-validation' },
    });
    expect(stricter.environmentPlans[0].fingerprint).not.toBe(preparable.environmentPlans[0].fingerprint);
    const newerPython = planCapabilityExecution({
      task: 'validate transformers locally', graph,
      environment: fakeEnvironment({ runtimes: [{ name: 'python', version: '3.12.4', variant: 'python3.12' }] }),
      policy: allowPolicy, explicitSkillId: 'skill-transformers', preferredWorkflows: { 'skill-transformers': 'local-validation' },
    });
    expect(newerPython.environmentPlans[0].fingerprint).not.toBe(preparable.environmentPlans[0].fingerprint);

    // Cached dependency layer: no install, status available, cache hit exposed.
    const compiled = compileEnvironmentPlan({
      skillId: 'skill-transformers',
      workflow: selectWorkflowFromGraph(graph, 'skill-transformers', 'local-validation')!,
      environment: env,
      policy: allowPolicy,
    });
    const depLayer = compiled.plan.layers.find((layer) => layer.kind === 'dependency')!;
    const cached = compileEnvironmentPlan({
      skillId: 'skill-transformers',
      workflow: selectWorkflowFromGraph(graph, 'skill-transformers', 'local-validation')!,
      environment: env,
      policy: allowPolicy,
      cache: { has: (fp) => fp === depLayer.fingerprint },
    });
    expect(cached.plan.status).toBe('available');
    expect(cached.plan.installs).toEqual([]);
    expect(cached.plan.cacheHits).toContain('dependencies');
  });

  it('negotiates GPU, credential, and Python-version boundaries honestly', () => {
    const pkg = analyzeSkillPackage(transformersPackage());
    const graph = buildGraphFromSkills([pkg]);
    const allowPolicy = defaultEnvironmentPolicy({ allowDependencyInstall: true, allowNetwork: true });
    const env = fakeEnvironment();

    const training = planCapabilityExecution({
      task: 'train transformers on GPU',
      graph,
      environment: env,
      policy: allowPolicy,
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'gpu-training' },
    });
    expect(training.selectedWorkflows[0].workflowId).toBe('gpu-training');
    expect(training.status).toBe('missing_hardware');
    expect(training.negotiation.find((entry) => entry.name === 'gpu')?.status).toBe('missing_hardware');

    const gatedEnv = fakeEnvironment({ credentialsPresent: ['HF_TOKEN'] });
    const gated = planCapabilityExecution({
      task: 'load a gated transformers model from the hub',
      graph,
      environment: gatedEnv,
      policy: allowPolicy,
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'gated-hub-model' },
    });
    expect(gated.negotiation.find((entry) => entry.name === 'HF_TOKEN')?.status).toBe('requires_authorization');
    expect(gated.status).toBe('requires_authorization');
    const gatedAllowed = planCapabilityExecution({
      task: 'load a gated transformers model from the hub',
      graph,
      environment: gatedEnv,
      policy: defaultEnvironmentPolicy({
        allowDependencyInstall: true, allowNetwork: true, authorizedCredentials: ['HF_TOKEN'],
      }),
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'gated-hub-model' },
    });
    expect(gatedAllowed.negotiation.find((entry) => entry.name === 'HF_TOKEN')?.status).toBe('available');
    expect(gatedAllowed.status).toBe('preparable');

    const audio = planCapabilityExecution({
      task: 'process audio with transformers librosa',
      graph,
      environment: env,
      policy: allowPolicy,
      explicitSkillId: 'skill-transformers',
      preferredWorkflows: { 'skill-transformers': 'optional-audio' },
    });
    expect(audio.negotiation.find((entry) => entry.kind === 'runtime' && entry.name === 'python')?.status).toBe('unsupported');
    expect(audio.status).toBe('unsupported');

    const gpuEnv = fakeEnvironment({
      hardware: {
        cpuArch: 'x64', cpuCount: 16, memoryTotalMb: 32768, diskFreeMb: 100000,
        gpus: [{ vendor: 'nvidia', model: 'Test GPU', memoryMb: 16384, driverVersion: '550.0' }],
      },
    });
    const withGpu = planCapabilityExecution({
      task: 'train transformers', graph, environment: gpuEnv, policy: allowPolicy,
      explicitSkillId: 'skill-transformers', preferredWorkflows: { 'skill-transformers': 'gpu-training' },
    });
    expect(withGpu.negotiation.find((entry) => entry.name === 'gpu')?.status).toBe('available');
    expect(withGpu.status).toBe('preparable');
  });

  it('plans PufferLib bundled checks locally and native build only with toolchains', () => {
    const pkg = analyzeSkillPackage(pufferlibPackage());
    const graph = buildGraphFromSkills([pkg]);
    const local = planCapabilityExecution({
      task: 'run pufferlib bundled checks',
      graph,
      environment: fakeEnvironment(),
      policy: defaultEnvironmentPolicy(),
      explicitSkillId: 'skill-pufferlib',
      preferredWorkflows: { 'skill-pufferlib': 'bundled-checks' },
    });
    expect(local.selectedWorkflows.map((entry) => entry.workflowId)).toEqual(['bundled-checks']);
    expect(local.status).toBe('available');
    expect(local.installs).toEqual([]);
    expect(local.downloads).toEqual([]);
    expect(local.verification).toHaveLength(6);
    expect(local.verification).toContain('python3 scripts/benchmark_vectorization.py --backend serial');
    const execute = local.stages.find((stage) => stage.kind === 'execute')!;
    expect(execute.approvalRequired).toBe(false);
    // Illustrative commands from more complex docs must not enter execution.
    expect(execute.commands?.every((command) => !command.includes('--steps 64'))).toBe(true);

    const noToolchain = fakeEnvironment({ runtimes: [{ name: 'python', version: '3.11.8' }] });
    const nativeBlocked = planCapabilityExecution({
      task: 'build native pufferlib 3.0.0',
      graph,
      environment: noToolchain,
      policy: defaultEnvironmentPolicy({ allowDependencyInstall: true, allowNetwork: true }),
      explicitSkillId: 'skill-pufferlib',
      preferredWorkflows: { 'skill-pufferlib': 'native-build' },
    });
    expect(nativeBlocked.status).toBe('unsupported');
    expect(nativeBlocked.negotiation.find((entry) => entry.kind === 'toolchain')?.status).toBe('unsupported');

    const withToolchain = planCapabilityExecution({
      task: 'build native pufferlib 3.0.0',
      graph,
      environment: fakeEnvironment(),
      policy: defaultEnvironmentPolicy({ allowDependencyInstall: true, allowNetwork: true }),
      explicitSkillId: 'skill-pufferlib',
      preferredWorkflows: { 'skill-pufferlib': 'native-build' },
    });
    expect(withToolchain.status).toBe('preparable');
    expect(withToolchain.approvals.some((approval) => approval.includes('pufferlib'))).toBe(false);
    expect(withToolchain.downloads.some((download) => download.includes('PyPI'))).toBe(true);
  });
});

describe('Skill Doctor evidence ladder', () => {
  it('does not certify beyond C2 from static structure and manifest presence alone', () => {
    const pkg = analyzeSkillPackage(pufferlibPackage());
    const report = runSkillDoctor([pkg], { environment: fakeEnvironment() });
    expect(report.totals.skills).toBe(1);
    expect(report.totals.brokenReferences).toBe(0);
    const checks = report.skills[0].workflows.find((workflow) => workflow.workflowId === 'bundled-checks')!;
    expect(checks.maturity).toBe('C2');
    expect(checks.ladder.find((entry) => entry.level === 'C3')?.reached).toBe(false);
    expect(checks.ladder.find((entry) => entry.level === 'C4')?.reached).toBe(false);
    expect(checks.blockers.some((entry) => entry.startsWith('C3'))).toBe(true);
    // The script is valid and all six check commands are declared.
    expect(report.skills[0].valid).toBe(true);
    expect(report.totals.workflowsWithVerification).toBe(2);
  });

  it('reaches C6 only with fingerprint-bound reproducibility evidence', () => {
    const pkg = analyzeSkillPackage(pufferlibPackage());
    const baseEvidence = {
      preparedEnvironments: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', fingerprint: 'fp_123', capsuleId: 'cap_123' }],
      smokeTests: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', command: 'python3 scripts/env_contract_validator.py', exitCode: 0 }],
      verifiedWorkflows: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', evidence: 'six bundled checks exited 0' }],
    };
    const beforeRepro = runSkillDoctor([pkg], { evidence: baseEvidence });
    const c5 = beforeRepro.skills[0].workflows.find((workflow) => workflow.workflowId === 'bundled-checks')!;
    expect(c5.maturity).toBe('C5');
    const mismatch = runSkillDoctor([pkg], {
      evidence: {
        ...baseEvidence,
        reproducibility: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', fingerprint: 'fp_other', evidence: 'different env' }],
      },
    });
    expect(mismatch.skills[0].workflows.find((workflow) => workflow.workflowId === 'bundled-checks')?.maturity).toBe('C5');
    const c6 = runSkillDoctor([pkg], {
      evidence: {
        ...baseEvidence,
        reproducibility: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', fingerprint: 'fp_123', evidence: 'repeat run exited 0 with same fingerprint' }],
      },
    });
    expect(c6.skills[0].workflows.find((workflow) => workflow.workflowId === 'bundled-checks')?.maturity).toBe('C6');
  });

  it('flags broken references, invalid frontmatter, conflicts, and failing smoke tests stay uncertified', () => {
    const broken = analyzeSkillPackage({
      skillId: 'skill-broken',
      name: 'broken',
      files: [
        { path: 'SKILL.md', content: '# No frontmatter\n[missing](references/nope.md)\n', kind: 'skill_markdown' },
        { path: 'scripts/run.py', content: 'import torch\nprint("hi")\n', kind: 'script' },
      ],
    });
    const report = runSkillDoctor([broken]);
    expect(report.skills[0].valid).toBe(false);
    expect(report.findings.some((entry) => entry.code === 'INVALID_FRONTMATTER')).toBe(true);
    expect(report.findings.some((entry) => entry.code === 'BROKEN_REFERENCE' || entry.code === 'PATH_TRAVERSAL_LINK')).toBe(true);
    expect(report.totals.brokenReferences).toBeGreaterThan(0);

    const failedSmoke = runSkillDoctor([analyzeSkillPackage(pufferlibPackage())], {
      evidence: {
        preparedEnvironments: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', fingerprint: 'fp' }],
        smokeTests: [{ skillId: 'skill-pufferlib', workflowId: 'bundled-checks', exitCode: 1 }],
      },
    });
    const checks = failedSmoke.skills[0].workflows.find((workflow) => workflow.workflowId === 'bundled-checks')!;
    expect(checks.maturity).toBe('C3');
    expect(checks.ladder.find((entry) => entry.level === 'C4')?.reached).toBe(false);
  });
});
