import { fabricFingerprint, shortFingerprint } from './fingerprint';
import { versionSatisfies } from './requirements';
import {
  type CommandClassification,
  type CompiledEnvironmentPlan,
  type DetectedEnvironment,
  type DetectedRuntime,
  type EnvironmentAdapterId,
  type EnvironmentLayer,
  type EnvironmentPlan,
  type EnvironmentPolicy,
  type Requirement,
  type RequirementNegotiation,
  type CapabilityNegotiationStatus,
  type SkillWorkflow,
  type WorkflowIntent,
} from './types';

export interface EnvironmentCacheView {
  has(fingerprint: string): boolean;
}

export interface CompileEnvironmentInput {
  readonly skillId: string;
  readonly workflow: SkillWorkflow;
  readonly environment: DetectedEnvironment;
  readonly policy: EnvironmentPolicy;
  readonly cache?: EnvironmentCacheView;
}

const STATUS_RANK: Record<CapabilityNegotiationStatus, number> = {
  available: 0,
  substitutable: 1,
  preparable: 2,
  requires_authorization: 3,
  requires_external_infrastructure: 4,
  missing_hardware: 5,
  unsupported: 6,
};

export function worstNegotiationStatus(statuses: readonly CapabilityNegotiationStatus[]): CapabilityNegotiationStatus {
  let worst: CapabilityNegotiationStatus = 'available';
  let rank = 0;
  for (const status of statuses) {
    if (STATUS_RANK[status] > rank) {
      rank = STATUS_RANK[status];
      worst = status;
    }
  }
  return worst;
}

function selectedRuntimes(environment: DetectedEnvironment, name: string): DetectedRuntime[] {
  return environment.runtimes.filter((runtime) => runtime.name === name);
}

function pickRuntime(
  environment: DetectedEnvironment,
  name: string,
  spec: string | undefined,
): { selected?: DetectedRuntime; incompatible: DetectedRuntime[] } {
  const candidates = selectedRuntimes(environment, name);
  const compatible = candidates.filter((runtime) => versionSatisfies(runtime.version, spec));
  const sorted = [...compatible].sort((a, b) => {
    const pa = a.version.split('.').map(Number);
    const pb = b.version.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  });
  return { ...(sorted[0] ? { selected: sorted[0] } : {}), incompatible: candidates };
}

function hasTool(environment: DetectedEnvironment, name: string): DetectedRuntime | undefined {
  return [...environment.packageManagers, ...environment.runtimes].find((entry) => entry.name === name);
}

function packageInstalled(
  environment: DetectedEnvironment,
  ecosystem: string,
  name: string,
): string | undefined {
  const packages = environment.installedPackages[ecosystem];
  if (!packages) return undefined;
  if (packages[name] !== undefined) return packages[name];
  const lower = name.toLowerCase();
  const match = Object.keys(packages).find((key) => key.toLowerCase() === lower);
  return match ? packages[match] : undefined;
}

function selectPythonAdapter(environment: DetectedEnvironment): EnvironmentAdapterId | undefined {
  if (hasTool(environment, 'uv')) return 'python:uv';
  if (hasTool(environment, 'pip')) return 'python:venv-pip';
  if (hasTool(environment, 'mamba')) return 'python:conda';
  if (hasTool(environment, 'conda')) return 'python:conda';
  if (hasTool(environment, 'pixi')) return 'python:pixi';
  return undefined;
}

function selectCondaAdapter(environment: DetectedEnvironment): EnvironmentAdapterId | undefined {
  if (hasTool(environment, 'mamba')) return 'python:conda';
  if (hasTool(environment, 'conda')) return 'python:conda';
  if (hasTool(environment, 'pixi')) return 'python:pixi';
  return undefined;
}

function selectNodeAdapter(environment: DetectedEnvironment): EnvironmentAdapterId | undefined {
  for (const [name, adapter] of [
    ['npm', 'node:npm'],
    ['pnpm', 'node:pnpm'],
    ['yarn', 'node:yarn'],
    ['bun', 'node:bun'],
  ] as const) {
    if (hasTool(environment, name)) return adapter;
  }
  return undefined;
}

function adapterManager(adapter: EnvironmentAdapterId): string | undefined {
  const map: Partial<Record<EnvironmentAdapterId, string>> = {
    'python:uv': 'uv', 'python:venv-pip': 'pip', 'python:conda': 'conda', 'python:pixi': 'pixi',
    'node:npm': 'npm', 'node:pnpm': 'pnpm', 'node:yarn': 'yarn', 'node:bun': 'bun',
    'cargo:cargo': 'cargo', 'go:go': 'go', 'native:cmake': 'cmake',
  };
  return map[adapter];
}

function adapterRegistry(adapter: EnvironmentAdapterId): string | undefined {
  switch (adapter) {
    case 'python:uv':
    case 'python:venv-pip':
    case 'python:conda':
    case 'python:pixi':
      return 'PyPI / package index configured by the adapter';
    case 'node:npm':
    case 'node:pnpm':
    case 'node:yarn':
    case 'node:bun':
      return 'npm-compatible registry';
    case 'cargo:cargo':
      return 'crates.io';
    case 'go:go':
      return 'Go module proxy';
    default:
      return undefined;
  }
}

function parseMemoryMb(spec: string | undefined): number | undefined {
  if (!spec) return undefined;
  const match = /(\d+)\s*(MB|GB|MiB|GiB)?/i.exec(spec);
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = (match[2] ?? 'MB').toLowerCase();
  return unit.startsWith('g') ? value * 1024 : value;
}

function parseCoreCount(spec: string | undefined): number | undefined {
  if (!spec) return undefined;
  const match = /(\d+)/.exec(spec);
  return match ? Number(match[1]) : undefined;
}

function negotiationBase(requirement: Requirement, status: CapabilityNegotiationStatus, reason: string, action?: string): RequirementNegotiation {
  return {
    requirementId: requirement.id,
    name: requirement.name,
    kind: requirement.kind,
    optional: requirement.optional,
    status,
    reason,
    ...(action ? { action } : {}),
  };
}

interface NegotiationResult {
  negotiation: RequirementNegotiation;
  adapter?: EnvironmentAdapterId;
  runtimeVersion?: string;
  install?: { ecosystem: string; name: string; spec?: string };
}

function negotiateRequirement(
  requirement: Requirement,
  environment: DetectedEnvironment,
  policy: EnvironmentPolicy,
  selectedPython?: DetectedRuntime,
): NegotiationResult {
  const optional = requirement.optional;
  const suffix = optional ? ' (optional)' : '';

  if (requirement.kind === 'runtime') {
    const name = requirement.name.toLowerCase();
    const { selected, incompatible } = pickRuntime(environment, name, requirement.spec);
    if (selected) {
      return {
        negotiation: negotiationBase(requirement, 'available', `${name} ${selected.version} detected${suffix}`, undefined),
        runtimeVersion: selected.version,
        ...(name === 'python' ? { adapter: selectPythonAdapter(environment) ?? 'none' } : {}),
      };
    }
    if (incompatible.length > 0) {
      const found = incompatible.map((entry) => entry.version).join(', ');
      return {
        negotiation: negotiationBase(
          requirement,
          'unsupported',
          `installed ${name} (${found}) does not satisfy ${requirement.spec ?? 'the constraint'}${suffix}; runtime versions are not replaced automatically`,
          `Install a compatible ${name}${requirement.spec ? ` ${requirement.spec}` : ''} or choose a workflow that accepts the installed version.`,
        ),
      };
    }
    if (name === 'python' && hasTool(environment, 'uv')) {
      if (!policy.allowDependencyInstall) {
        return {
          negotiation: negotiationBase(
            requirement,
            'requires_authorization',
            `Python is not installed; uv can provision a managed runtime${suffix}`,
            'Allow dependency/toolchain installation or install Python manually.',
          ),
        };
      }
      if (!policy.allowNetwork) {
        return {
          negotiation: negotiationBase(
            requirement,
            'requires_authorization',
            `Python is not installed; uv provisioning requires network access${suffix}`,
            'Allow network access for uv python install, or provide a local Python runtime.',
          ),
        };
      }
      return {
        negotiation: negotiationBase(
          requirement,
          'preparable',
          `Python runtime can be provisioned with uv${suffix}`,
          `uv python install ${requirement.spec?.replace(/[^0-9.]/g, '') || '3.11'}`,
        ),
        adapter: 'python:uv',
      };
    }
    return {
      negotiation: negotiationBase(
        requirement,
        'unsupported',
        `${name}${requirement.spec ? ` ${requirement.spec}` : ''} is not installed${suffix}`,
        `Install ${name} on the host or select a runtime adapter that can provision it.`,
      ),
    };
  }

  if (requirement.kind === 'package') {
    const ecosystem = requirement.ecosystem ?? 'other';
    const installed = packageInstalled(environment, ecosystem, requirement.name);
    if (installed && versionSatisfies(installed, requirement.spec)) {
      return {
        negotiation: negotiationBase(requirement, 'available', `${requirement.name} ${installed} is already installed in the ${ecosystem} environment${suffix}`),
      };
    }

    if (ecosystem === 'python' || ecosystem === 'conda') {
      const python = selectedPython ?? pickRuntime(environment, 'python', undefined).selected;
      if (!python) {
        return {
          negotiation: negotiationBase(requirement, 'unsupported', `a Python runtime is required before installing ${requirement.name}${suffix}`),
        };
      }
      const adapter = ecosystem === 'conda'
        ? (selectCondaAdapter(environment) ?? selectPythonAdapter(environment))
        : selectPythonAdapter(environment);
      if (!adapter) {
        return {
          negotiation: negotiationBase(
            requirement,
            'unsupported',
            `no isolated Python environment adapter (uv, pip/venv, conda, or pixi) is available for ${requirement.name}${suffix}`,
            'Install uv or pip/venv; global site-packages are not used for capsule preparation.',
          ),
        };
      }
      if (!policy.allowDependencyInstall) {
        return {
          negotiation: negotiationBase(
            requirement,
            'requires_authorization',
            `${requirement.name}${requirement.spec ? ` ${requirement.spec}` : ''} is not installed; policy forbids dependency installation${suffix}`,
            `Authorize an isolated environment install using ${adapterManager(adapter)}.`,
          ),
          adapter,
          install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
        };
      }
      if (!policy.allowNetwork) {
        return {
          negotiation: negotiationBase(
            requirement,
            'requires_authorization',
            `installing ${requirement.name} requires package downloads; policy forbids network egress${suffix}`,
            'Allow network access for the package registry, or provide a pre-populated capsule cache.',
          ),
          adapter,
          install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
        };
      }
      return {
        negotiation: negotiationBase(
          requirement,
          'preparable',
          installed
            ? `${requirement.name} ${installed} does not satisfy ${requirement.spec}; it can be installed at the requested version in an isolated capsule${suffix}`
            : `${requirement.name}${requirement.spec ? ` ${requirement.spec}` : ''} can be installed with ${adapterManager(adapter)} in an isolated capsule${suffix}`,
          `Prepare a fingerprinted environment layer with ${adapterManager(adapter)}; never install into global site-packages.`,
        ),
        adapter,
        install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
      };
    }

    if (ecosystem === 'node') {
      const node = pickRuntime(environment, 'node', undefined).selected ?? pickRuntime(environment, 'bun', undefined).selected;
      if (!node) {
        return {
          negotiation: negotiationBase(requirement, 'unsupported', `Node.js or Bun is required for ${requirement.name}${suffix}`),
        };
      }
      const adapter = selectNodeAdapter(environment);
      if (!adapter) {
        return {
          negotiation: negotiationBase(requirement, 'unsupported', `no Node package manager is available for ${requirement.name}${suffix}`),
        };
      }
      if (!policy.allowDependencyInstall) {
        return {
          negotiation: negotiationBase(requirement, 'requires_authorization', `${requirement.name} is not installed; policy forbids dependency installation${suffix}`, `Authorize a workspace-isolated ${adapterManager(adapter)} install.`),
          adapter,
          install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
        };
      }
      if (!policy.allowNetwork) {
        return {
          negotiation: negotiationBase(requirement, 'requires_authorization', `installing ${requirement.name} requires registry access${suffix}`, 'Allow package registry access or use a pre-populated cache.'),
          adapter,
          install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
        };
      }
      return {
        negotiation: negotiationBase(requirement, 'preparable', `${requirement.name} can be installed with ${adapterManager(adapter)} in a workspace-local capsule${suffix}`),
        adapter,
        install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
      };
    }

    if (ecosystem === 'cargo' || ecosystem === 'go') {
      const runtimeName = ecosystem === 'cargo' ? 'rust' : 'go';
      const runtime = pickRuntime(environment, runtimeName, undefined).selected;
      if (!runtime) {
        return {
          negotiation: negotiationBase(requirement, 'unsupported', `${runtimeName} toolchain is required for ${requirement.name}${suffix}`),
        };
      }
      if (!policy.allowDependencyInstall || !policy.allowNetwork) {
        return {
          negotiation: negotiationBase(requirement, 'requires_authorization', `${requirement.name} requires ${ecosystem} dependency resolution${suffix}`, 'Authorize dependency installation and network access for the package registry.'),
          adapter: ecosystem === 'cargo' ? 'cargo:cargo' : 'go:go',
          install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
        };
      }
      return {
        negotiation: negotiationBase(requirement, 'preparable', `${requirement.name} can be resolved in a workspace-local ${ecosystem} layer${suffix}`),
        adapter: ecosystem === 'cargo' ? 'cargo:cargo' : 'go:go',
        install: { ecosystem, name: requirement.name, ...(requirement.spec ? { spec: requirement.spec } : {}) },
      };
    }

    return {
      negotiation: negotiationBase(requirement, 'unsupported', `package ecosystem ${ecosystem} for ${requirement.name} has no environment adapter${suffix}`),
    };
  }

  if (requirement.kind === 'package_manager') {
    const found = hasTool(environment, requirement.name) ?? [...environment.runtimes].find((entry) => entry.name === requirement.name);
    if (found) return { negotiation: negotiationBase(requirement, 'available', `${requirement.name} ${found.version} detected${suffix}`) };
    return { negotiation: negotiationBase(requirement, 'unsupported', `package manager ${requirement.name} is not available${suffix}`) };
  }

  if (requirement.kind === 'toolchain' || requirement.kind === 'system_library') {
    const found = hasTool(environment, requirement.name) ?? environment.runtimes.find((entry) => entry.name === requirement.name);
    if (found) return { negotiation: negotiationBase(requirement, 'available', `${requirement.name} ${found.version} detected${suffix}`) };
    if (requirement.kind === 'system_library' && environment.installedPackages.system?.[requirement.name]) {
      return { negotiation: negotiationBase(requirement, 'available', `${requirement.name} present in system libraries${suffix}`) };
    }
    return {
      negotiation: negotiationBase(
        requirement,
        'unsupported',
        `${requirement.kind === 'toolchain' ? 'native toolchain' : 'system library'} ${requirement.name} is not installed${suffix}`,
        'Install the system dependency on the host; the compiler does not run privileged system package installs.',
      ),
    };
  }

  if (requirement.kind === 'hardware') {
    const name = requirement.name.toLowerCase();
    if (name === 'gpu') {
      if (environment.hardware.gpus.length > 0) {
        const gpu = environment.hardware.gpus[0];
        return {
          negotiation: negotiationBase(requirement, 'available', `${gpu.vendor} GPU detected: ${gpu.model}${gpu.memoryMb ? ` (${gpu.memoryMb} MB)` : ''}${suffix}`),
        };
      }
      return {
        negotiation: negotiationBase(requirement, 'missing_hardware', `no compatible GPU was detected${suffix}`, 'Run the CPU-compatible workflow instead or provide GPU hardware.'),
      };
    }
    if (name === 'memory') {
      const requiredMb = parseMemoryMb(requirement.spec) ?? 0;
      const availableMb = environment.hardware.memoryTotalMb ?? 0;
      if (availableMb >= requiredMb) {
        return { negotiation: negotiationBase(requirement, 'available', `${availableMb} MB RAM detected, requirement ${requirement.spec}${suffix}`) };
      }
      return { negotiation: negotiationBase(requirement, 'missing_hardware', `${availableMb} MB RAM detected, ${requirement.spec} required${suffix}`) };
    }
    if (name === 'cpu') {
      const cores = parseCoreCount(requirement.spec) ?? 0;
      if ((environment.hardware.cpuCount ?? 0) >= cores) {
        return { negotiation: negotiationBase(requirement, 'available', `${environment.hardware.cpuCount} CPU cores detected${suffix}`) };
      }
      return { negotiation: negotiationBase(requirement, 'missing_hardware', `${environment.hardware.cpuCount ?? 0} CPU cores detected, ${cores} required${suffix}`) };
    }
    return { negotiation: negotiationBase(requirement, 'unsupported', `hardware requirement ${requirement.name} is not recognized${suffix}`) };
  }

  if (requirement.kind === 'network') {
    if (!requirement.optional && !policy.allowNetwork) {
      return {
        negotiation: negotiationBase(requirement, 'requires_authorization', `workflow requires network access (${requirement.name})${suffix}`, 'Grant network permission for this workflow.'),
      };
    }
    if (!requirement.optional && policy.allowNetwork) {
      return {
        negotiation: negotiationBase(requirement, 'available', `network egress is permitted by policy for ${requirement.name}; reachability was not verified${suffix}`),
      };
    }
    return { negotiation: negotiationBase(requirement, 'available', `optional network capability ${requirement.name}${suffix}`) };
  }

  if (requirement.kind === 'credential') {
    const present = environment.credentialsPresent.includes(requirement.name);
    if (!policy.authorizedCredentials.includes(requirement.name)) {
      return {
        negotiation: negotiationBase(
          requirement,
          'requires_authorization',
          present
            ? `${requirement.name} is present in the host environment but not authorized for this workflow${suffix}`
            : `${requirement.name} is required and not authorized${suffix}`,
          `Authorize ${requirement.name} for this workflow; credential values are never read into plans.`,
        ),
      };
    }
    if (!present) {
      return {
        negotiation: negotiationBase(
          requirement,
          'requires_authorization',
          `${requirement.name} is authorized but was not detected in the environment${suffix}`,
          `Set ${requirement.name} in the local environment (value not logged), then retry.`,
        ),
      };
    }
    return { negotiation: negotiationBase(requirement, 'available', `${requirement.name} is present and authorized${suffix}`) };
  }

  if (requirement.kind === 'service') {
    return {
      negotiation: negotiationBase(
        requirement,
        'requires_external_infrastructure',
        `external service ${requirement.name} cannot be provisioned locally${suffix}`,
        'Verify service reachability and credentials separately; use a local/mock workflow for offline verification.',
      ),
    };
  }

  if (requirement.kind === 'artifact' || requirement.kind === 'model' || requirement.kind === 'dataset') {
    return {
      negotiation: negotiationBase(
        requirement,
        'requires_external_infrastructure',
        `${requirement.kind} ${requirement.name} is not present in local capsule metadata${suffix}`,
        'Provide the artifact locally or authorize a download workflow.',
      ),
    };
  }

  if (requirement.kind === 'verification') {
    return {
      negotiation: negotiationBase(requirement, 'preparable', `verification procedure is declared but has not run${suffix}`, 'Run the verification stage and record its evidence.'),
    };
  }

  return { negotiation: negotiationBase(requirement, 'unsupported', `unsupported requirement kind${suffix}`) };
}

interface AdapterSelection {
  adapters: EnvironmentAdapterId[];
  runtime: string;
  runtimeVersion?: string;
}

function selectAdapters(
  requirements: readonly Requirement[],
  negotiations: readonly RequirementNegotiation[],
  environment: DetectedEnvironment,
): AdapterSelection {
  const adapters: EnvironmentAdapterId[] = [];
  const add = (adapter: EnvironmentAdapterId | undefined): void => {
    if (adapter && adapter !== 'none' && !adapters.includes(adapter)) adapters.push(adapter);
  };
  const required = requirements.filter((req) => !req.optional);
  const hasPythonPackages = required.some((req) => req.kind === 'package' && (req.ecosystem === 'python' || req.ecosystem === 'conda'));
  const hasNodePackages = required.some((req) => req.kind === 'package' && req.ecosystem === 'node');
  const hasCargo = required.some((req) => req.kind === 'package' && req.ecosystem === 'cargo');
  const hasGo = required.some((req) => req.kind === 'package' && req.ecosystem === 'go');

  if (hasPythonPackages) {
    add(selectPythonAdapter(environment) ?? selectCondaAdapter(environment));
  }
  if (hasNodePackages) add(selectNodeAdapter(environment));
  if (hasCargo) add('cargo:cargo');
  if (hasGo) add('go:go');

  const pythonRuntime = required.find((req) => req.kind === 'runtime' && req.name === 'python');
  const nodeRuntime = required.find((req) => req.kind === 'runtime' && req.name === 'node');
  let runtime = 'shell';
  let runtimeVersion: string | undefined;
  if (pythonRuntime) {
    const picked = pickRuntime(environment, 'python', pythonRuntime.spec);
    runtime = 'python';
    runtimeVersion = picked.selected?.version;
  } else if (nodeRuntime) {
    const picked = pickRuntime(environment, 'node', nodeRuntime.spec);
    runtime = 'node';
    runtimeVersion = picked.selected?.version;
  } else if (hasPythonPackages) {
    const picked = pickRuntime(environment, 'python', undefined);
    runtime = 'python';
    runtimeVersion = picked.selected?.version;
  } else if (hasNodePackages) {
    const picked = pickRuntime(environment, 'node', undefined);
    runtime = 'node';
    runtimeVersion = picked.selected?.version;
  } else {
    const runtimeReq = required.find((req) => req.kind === 'runtime');
    if (runtimeReq) {
      runtime = runtimeReq.name;
      runtimeVersion = pickRuntime(environment, runtimeReq.name, runtimeReq.spec).selected?.version;
      const negotiated = negotiations.find((entry) => entry.requirementId === runtimeReq.id);
      if (!negotiated || negotiated.status !== 'available') runtimeVersion = undefined;
    }
  }
  return { adapters, runtime, ...(runtimeVersion ? { runtimeVersion } : {}) };
}

function layer(
  name: string,
  kind: EnvironmentLayer['kind'],
  inputs: readonly unknown[],
  options: { cacheable: boolean; mutable: boolean },
): EnvironmentLayer {
  return {
    name,
    kind,
    fingerprint: fabricFingerprint({ layer: name, kind, inputs }),
    cacheable: options.cacheable,
    mutable: options.mutable,
    inputs: inputs.map((input) => (typeof input === 'string' ? input : JSON.stringify(input))),
  };
}

function workflowCommands(workflow: SkillWorkflow): string[] {
  return workflow.commands.map((command) => command.command);
}

function hasDestructive(workflow: SkillWorkflow): CommandClassification | undefined {
  return workflow.commands.find((command) => command.destructive);
}

/**
 * Compile a deterministic, fingerprinted environment plan for one workflow.
 * The plan is a dry-run description: it does not install packages or mutate
 * host or workspace state. It predicts adapters, cache reuse, approvals and
 * capability negotiation from empirically detected environment facts.
 */
export function compileEnvironmentPlan(input: CompileEnvironmentInput): CompiledEnvironmentPlan {
  const { skillId, workflow, environment, policy, cache } = input;
  const requirements = workflow.requirements;
  const selectedPython = pickRuntime(environment, 'python', undefined).selected;

  const negotiations: RequirementNegotiation[] = [];
  const installMap = new Map<string, { ecosystem: string; name: string; spec?: string }>();
  for (const requirement of requirements) {
    const result = negotiateRequirement(requirement, environment, policy, selectedPython);
    negotiations.push(result.negotiation);
    if (result.install && result.negotiation.status === 'preparable') {
      const key = `${result.install.ecosystem}:${result.install.name}`;
      if (!installMap.has(key)) installMap.set(key, result.install);
    }
  }

  const requiredNegotiations = negotiations.filter((entry) => !entry.optional);
  const status = worstNegotiationStatus(requiredNegotiations.map((entry) => entry.status));
  const adapterSelection = selectAdapters(requirements, negotiations, environment);
  const adapters = adapterSelection.adapters;
  const primary = adapters[0] ?? 'none';
  const required = requirements.filter((req) => !req.optional);
  const dependencyInputs = required
    .filter((req) => req.kind === 'package')
    .map((req) => ({ ecosystem: req.ecosystem ?? 'other', name: req.name, spec: req.spec ?? '*' }))
    .sort((a, b) => `${a.ecosystem}:${a.name}:${a.spec}`.localeCompare(`${b.ecosystem}:${b.name}:${b.spec}`));
  const toolchainInputs = required
    .filter((req) => req.kind === 'toolchain' || req.kind === 'system_library')
    .map((req) => ({ kind: req.kind, name: req.name, spec: req.spec ?? '*' }));
  const hardwareInputs = required
    .filter((req) => req.kind === 'hardware')
    .map((req) => ({ name: req.name, spec: req.spec ?? '*' }));
  const modelInputs = required
    .filter((req) => req.kind === 'model' || req.kind === 'dataset')
    .map((req) => ({ kind: req.kind, name: req.name }));
  const profileId = workflow.environmentProfileId ?? (workflow.source === 'manifest' ? `${workflow.id}:default` : `${workflow.id}:inferred`);
  const lockfiles = required
    .filter((req) => req.kind === 'package')
    .flatMap((req) => req.provenance.filter((p) => p.source === 'lockfile').map((p) => p.locator))
    .sort();

  const selectedRuntimeEntry = [...environment.runtimes].find(
    (entry) => entry.name === adapterSelection.runtime && (!adapterSelection.runtimeVersion || entry.version === adapterSelection.runtimeVersion),
  );

  // Environment fingerprint identity: every input that can change installed
  // behavior. Skill/workflow identity is deliberately excluded except for
  // workflow-declared scripts/profile, so compatible workflows can share cache.
  const identityInputs = {
    platform: environment.platform,
    arch: environment.arch,
    ...(environment.osRelease ? { osRelease: environment.osRelease } : {}),
    ...(environment.libc ? { libc: environment.libc } : {}),
    runtime: {
      name: adapterSelection.runtime,
      version: adapterSelection.runtimeVersion ?? 'unresolved',
      path: selectedRuntimeEntry?.path,
      variant: selectedRuntimeEntry?.variant,
    },
    adapters,
    dependencies: dependencyInputs,
    packageSources: adapters.map((adapter) => adapterRegistry(adapter)).filter(Boolean),
    lockfiles,
    native: toolchainInputs,
    hardwareRequirements: hardwareInputs,
    configuration: { profileId, workflowId: `${skillId}:${workflow.id}`, scripts: workflow.scripts, commands: workflowCommands(workflow) },
    isolation: {
      adapter: environment.sandbox.adapter,
      enforced: environment.sandbox.enforced,
      filesystemIsolation: environment.sandbox.filesystemIsolation,
      networkIsolation: environment.sandbox.networkIsolation,
    },
    grants: {
      allowDependencyInstall: policy.allowDependencyInstall,
      allowNetwork: policy.allowNetwork,
      allowSystemPackages: policy.allowSystemPackages,
      authorizedCredentials: [...policy.authorizedCredentials].sort(),
    },
  };
  const fingerprint = fabricFingerprint(identityInputs);
  const capsuleId = `cap_${shortFingerprint(identityInputs, 20)}`;
  const workspacePath = `.apchat/capsules/${capsuleId}`;

  const layers: EnvironmentLayer[] = [
    layer('base-runtime', 'base_runtime', [
      adapterSelection.runtime,
      adapterSelection.runtimeVersion ?? 'unresolved',
      environment.platform,
      environment.arch,
      environment.libc ?? 'libc-unknown',
      environment.osRelease ?? 'os-unknown',
    ], { cacheable: true, mutable: false }),
    layer('system-toolchain', 'system_toolchain', [
      toolchainInputs,
      environment.runtimes.filter((entry) => ['gcc', 'g++', 'clang', 'cmake', 'make', 'ninja', 'rust', 'go'].includes(entry.name)).map((entry) => `${entry.name}@${entry.version}`).sort(),
    ], { cacheable: true, mutable: false }),
    layer('dependencies', 'dependency', [
      adapters,
      dependencyInputs,
      lockfiles,
      adapters.map((adapter) => adapterRegistry(adapter)).filter(Boolean),
      environment.sandbox.adapter,
    ], { cacheable: true, mutable: false }),
    layer('workflow-dependencies', 'workflow_dependency', [
      profileId,
      workflow.scripts,
      workflowCommands(workflow),
      hardwareInputs,
    ], { cacheable: true, mutable: false }),
    layer('resources', 'resource', [modelInputs, workflow.outputs], { cacheable: true, mutable: false }),
    layer('workspace', 'workspace', [capsuleId, 'mutable-execution-workspace'], { cacheable: false, mutable: true }),
  ];

  // The dependency layer is reusable only when all of its inputs match. A
  // cache hit avoids registry downloads for that layer.
  const dependencyLayer = layers.find((entry) => entry.kind === 'dependency')!;
  const dependencyCached = cache?.has(dependencyLayer.fingerprint) ?? false;
  const cacheHits = layers
    .filter((entry) => entry.cacheable && cache?.has(entry.fingerprint))
    .map((entry) => entry.name);

  const installs = [...installMap.values()];
  const effectiveInstalls = dependencyCached ? [] : installs;
  const runtimeProvisioning = requiredNegotiations.some(
    (entry) => entry.kind === 'runtime' && entry.status === 'preparable',
  );
  const cachedReady = dependencyCached && requiredNegotiations.every(
    (entry) => entry.status === 'available' || (entry.kind === 'package' && entry.status === 'preparable'),
  );
  const effectiveStatus: CapabilityNegotiationStatus = cachedReady ? 'available' : status;

  // Optional requirements are never installed as part of the required plan;
  // optional profiles are separate workflows.
  const downloads: string[] = [];
  if (effectiveInstalls.length > 0 || runtimeProvisioning) {
    for (const adapter of adapters) {
      const registry = adapterRegistry(adapter);
      if (registry && !downloads.includes(registry)) downloads.push(registry);
    }
    if (runtimeProvisioning) downloads.push('Python runtime provisioned by uv');
  }
  const servicesContacted = [...new Set([
    ...downloads,
    ...required
      .filter((req) => req.kind === 'network' || req.kind === 'service')
      .map((req) => (req.name === 'egress' ? 'network egress (endpoint declared by workflow)' : req.name)),
  ])];
  const permissions: string[] = [];
  if (effectiveInstalls.length > 0 || downloads.length > 0) {
    permissions.push('network:package-registry', 'filesystem:workspace-write');
  }
  if (required.some((req) => req.kind === 'network')) permissions.push('network:egress');
  if (required.some((req) => req.kind === 'credential')) {
    for (const cred of required.filter((req) => req.kind === 'credential')) permissions.push(`credential:${cred.name}`);
  }
  if (workflow.scripts.length > 0) permissions.push('filesystem:read-skill-resources');

  const approvals: string[] = [];
  for (const negotiation of requiredNegotiations) {
    if (negotiation.status === 'requires_authorization') {
      approvals.push(`${negotiation.name}: ${negotiation.action ?? 'authorization required'}`);
    }
  }
  const threshold = policy.approvalThresholdPackages ?? 10;
  if (effectiveInstalls.length >= threshold) {
    approvals.push(`Approve installing ${effectiveInstalls.length} packages into isolated capsule ${capsuleId}.`);
  }
  const destructive = hasDestructive(workflow);
  if (destructive) {
    approvals.push(`Workflow contains a destructive illustrative command that would need separate approval: ${destructive.command}`);
  }
  const reasons = effectiveStatus === 'available' && cachedReady
    ? [`Reusing cached dependency layer for ${workflow.id}`]
    : requiredNegotiations
        .filter((entry) => entry.status !== 'available')
        .map((entry) => `${entry.name}: ${entry.reason}`);

  const selectedProfileScripts = workflow.scripts.length;
  const estimatedSetupMs =
    effectiveStatus === 'preparable'
      ? effectiveInstalls.length * 2500 + selectedProfileScripts * 50 + (downloads.length > 0 ? 1000 : 0)
      : cachedReady
        ? 25
        : 0;
  const filesModified = effectiveInstalls.length > 0 || downloads.length > 0 || workflow.scripts.length > 0 ? [workspacePath] : [];

  const plan: EnvironmentPlan = {
    id: `envplan_${capsuleId}`,
    fingerprint,
    skillId,
    workflowId: workflow.id,
    adapter: primary,
    adapters,
    runtime: adapterSelection.runtime,
    ...(adapterSelection.runtimeVersion ? { runtimeVersion: adapterSelection.runtimeVersion } : {}),
    layers,
    installs: effectiveInstalls,
    downloads,
    filesModified,
    servicesContacted,
    permissions: [...new Set(permissions)],
    approvals,
    cacheHits,
    estimatedSetupMs,
    status: effectiveStatus,
    reasons,
    dryRun: true,
  };

  return {
    plan,
    negotiations,
    requirements,
    capsuleId,
    workspacePath,
  };
}

/** Deterministic compatibility check used by workflow recall/replay. */
export function environmentPlanMatches(
  plan: EnvironmentPlan,
  workflow: SkillWorkflow,
  environment: DetectedEnvironment,
  policy: EnvironmentPolicy,
): boolean {
  const compiled = compileEnvironmentPlan({ skillId: plan.skillId, workflow, environment, policy });
  return compiled.plan.fingerprint === plan.fingerprint;
}

/**
 * Compatibility of a previously verified environment fingerprint with current
 * facts. Any change to runtime versions, OS/arch, isolation, or grants can
 * invalidate reuse; caches are only reused when the fingerprint matches.
 */
export function isEnvironmentReusable(
  cachedFingerprint: string,
  workflow: SkillWorkflow,
  environment: DetectedEnvironment,
  policy: EnvironmentPolicy,
  skillId: string,
  cache?: EnvironmentCacheView,
): boolean {
  const compiled = compileEnvironmentPlan({ skillId, workflow, environment, policy, cache });
  return compiled.plan.fingerprint === cachedFingerprint;
}

export function defaultEnvironmentPolicy(overrides: Partial<EnvironmentPolicy> = {}): EnvironmentPolicy {
  return {
    allowDependencyInstall: false,
    allowNetwork: false,
    allowSystemPackages: false,
    authorizedCredentials: [],
    approvalThresholdPackages: 10,
    ...overrides,
  };
}

export function workflowIntentRequiresExecution(intent: WorkflowIntent): boolean {
  return intent === 'inference' || intent === 'train' || intent === 'process' || intent === 'export' || intent === 'evaluate' || intent === 'validate';
}
