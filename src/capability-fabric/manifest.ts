import { parse as parseYaml } from 'yaml';
import {
  SKILL_MANIFEST_FORMAT,
  type JsonValue,
  type ManifestDependency,
  type ManifestEntrypoint,
  type ManifestWorkflow,
  type PackageEcosystem,
  type SkillManifest,
  type WorkflowIntent,
} from './types';

const WORKFLOW_INTENTS: readonly WorkflowIntent[] = [
  'inspect',
  'validate',
  'install',
  'inference',
  'train',
  'process',
  'export',
  'evaluate',
  'other',
];
const ECOSYSTEMS: readonly PackageEcosystem[] = ['python', 'node', 'cargo', 'go', 'system', 'conda', 'other'];

export interface ManifestParseResult {
  readonly ok: boolean;
  readonly manifest?: SkillManifest;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** A manifest resource path must stay inside the skill directory. */
export function isSafeRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part !== '..' && part !== '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readStringArray(value: unknown, field: string, errors: string[], safePaths = false): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    errors.push(`${field} must be an array of strings`);
    return undefined;
  }
  const out: string[] = [];
  for (const item of value as string[]) {
    if (!item.trim()) {
      errors.push(`${field} contains an empty value`);
      continue;
    }
    if (safePaths && !isSafeRelativePath(item)) {
      errors.push(`${field} contains an unsafe path: ${item}`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function parseDependencies(value: unknown, field: string, errors: string[]): ManifestDependency[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return undefined;
  }
  const out: ManifestDependency[] = [];
  value.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(`${field}[${index}] must be an object`);
      return;
    }
    const name = readString(item.name);
    if (!name) {
      errors.push(`${field}[${index}].name is required`);
      return;
    }
    // Bare strings are accepted and treated as Python packages for brevity.
    const ecosystemRaw = readString(item.ecosystem) ?? 'python';
    if (!ECOSYSTEMS.includes(ecosystemRaw as PackageEcosystem)) {
      errors.push(`${field}[${index}].ecosystem must be one of ${ECOSYSTEMS.join(', ')}`);
      return;
    }
    out.push({
      name,
      ...(readString(item.spec) ? { spec: readString(item.spec) } : {}),
      ecosystem: ecosystemRaw as PackageEcosystem,
      ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
      ...(typeof item.optional === 'boolean' ? { optional: item.optional } : {}),
    });
  });
  return out;
}

function parseEntrypoints(value: unknown, field: string, errors: string[]): ManifestEntrypoint[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    errors.push(`${field} must be an array`);
    return undefined;
  }
  const out: ManifestEntrypoint[] = [];
  value.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(`${field}[${index}] must be an object`);
      return;
    }
    const script = readString(item.script);
    if (!script) {
      errors.push(`${field}[${index}].script is required`);
      return;
    }
    if (!isSafeRelativePath(script)) {
      errors.push(`${field}[${index}].script is an unsafe path: ${script}`);
      return;
    }
    const purpose = readString(item.purpose);
    if (purpose && !['inspect', 'validate', 'execute', 'verify', 'benchmark', 'train'].includes(purpose)) {
      errors.push(`${field}[${index}].purpose is not recognized`);
      return;
    }
    out.push({
      script,
      ...(readString(item.command) ? { command: readString(item.command) } : {}),
      ...(purpose ? { purpose: purpose as ManifestEntrypoint['purpose'] } : {}),
      ...(readString(item.verify) ? { verify: readString(item.verify) } : {}),
    });
  });
  return out;
}

function parseWorkflow(value: unknown, index: number, errors: string[]): ManifestWorkflow | undefined {
  const field = `workflows[${index}]`;
  if (!isRecord(value)) {
    errors.push(`${field} must be an object`);
    return undefined;
  }
  const id = readString(value.id);
  const title = readString(value.title);
  if (!id) errors.push(`${field}.id is required`);
  if (!title) errors.push(`${field}.title is required`);
  if (!id || !title) return undefined;
  const intentRaw = readString(value.intent) ?? 'other';
  if (!WORKFLOW_INTENTS.includes(intentRaw as WorkflowIntent)) {
    errors.push(`${field}.intent must be one of ${WORKFLOW_INTENTS.join(', ')}`);
    return undefined;
  }

  const runtime: ManifestWorkflow['runtime'] = {};
  if (value.runtime !== undefined) {
    if (!isRecord(value.runtime)) {
      errors.push(`${field}.runtime must be an object`);
    } else {
      for (const key of ['python', 'node', 'ruby', 'go', 'rust', 'java'] as const) {
        const entry = value.runtime[key];
        if (entry !== undefined) {
          if (typeof entry !== 'string') errors.push(`${field}.runtime.${key} must be a string`);
          else (runtime as Record<string, string>)[key] = entry;
        }
      }
    }
  }

  let network: ManifestWorkflow['network'];
  if (value.network !== undefined) {
    if (typeof value.network === 'boolean') network = { required: value.network };
    else if (isRecord(value.network) && typeof value.network.required === 'boolean') {
      network = {
        required: value.network.required,
        ...(typeof value.network.reason === 'string' ? { reason: value.network.reason } : {}),
      };
    } else errors.push(`${field}.network must be a boolean or { required: boolean, reason?: string }`);
  }

  let credentials: ManifestWorkflow['credentials'];
  if (value.credentials !== undefined) {
    if (!Array.isArray(value.credentials)) errors.push(`${field}.credentials must be an array`);
    else {
      const parsed: { name: string; required: boolean; reason?: string }[] = [];
      value.credentials.forEach((item, credentialIndex) => {
        if (typeof item === 'string' && item.trim()) {
          parsed.push({ name: item.trim(), required: true });
        } else if (isRecord(item) && typeof item.name === 'string' && item.name.trim()) {
          parsed.push({
            name: item.name.trim(),
            required: typeof item.required === 'boolean' ? item.required : true,
            ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
          });
        } else errors.push(`${field}.credentials[${credentialIndex}] is invalid`);
      });
      credentials = parsed;
    }
  }

  let hardware: ManifestWorkflow['hardware'];
  if (value.hardware !== undefined) {
    if (!isRecord(value.hardware)) errors.push(`${field}.hardware must be an object`);
    else {
      const gpu = readString(value.hardware.gpu);
      if (gpu !== undefined && !['none', 'optional', 'required'].includes(gpu)) {
        errors.push(`${field}.hardware.gpu must be none, optional, or required`);
      }
      hardware = {
        ...(gpu ? { gpu: gpu as 'none' | 'optional' | 'required' } : {}),
        ...(typeof value.hardware.minMemoryMb === 'number' ? { minMemoryMb: value.hardware.minMemoryMb } : {}),
        ...(typeof value.hardware.minCpuCores === 'number' ? { minCpuCores: value.hardware.minCpuCores } : {}),
      };
    }
  }

  let native: ManifestWorkflow['native'];
  if (value.native !== undefined) {
    if (!isRecord(value.native)) errors.push(`${field}.native must be an object`);
    else {
      native = {
        ...(value.native.toolchains !== undefined
          ? { toolchains: readStringArray(value.native.toolchains, `${field}.native.toolchains`, errors) }
          : {}),
        ...(value.native.systemLibraries !== undefined
          ? { systemLibraries: readStringArray(value.native.systemLibraries, `${field}.native.systemLibraries`, errors) }
          : {}),
        ...(value.native.compilers !== undefined
          ? { compilers: readStringArray(value.native.compilers, `${field}.native.compilers`, errors) }
          : {}),
      };
    }
  }

  let limits: ManifestWorkflow['limits'];
  if (value.limits !== undefined) {
    if (!isRecord(value.limits)) errors.push(`${field}.limits must be an object`);
    else {
      limits = {
        ...(typeof value.limits.timeoutMs === 'number' ? { timeoutMs: value.limits.timeoutMs } : {}),
        ...(typeof value.limits.memoryMb === 'number' ? { memoryMb: value.limits.memoryMb } : {}),
      };
    }
  }

  let environmentProfile: ManifestWorkflow['environmentProfile'];
  if (value.environmentProfile !== undefined) {
    if (!isRecord(value.environmentProfile) || !readString(value.environmentProfile.id)) {
      errors.push(`${field}.environmentProfile must have an id`);
    } else {
      environmentProfile = {
        id: readString(value.environmentProfile.id)!,
        ...(readString(value.environmentProfile.python) ? { python: readString(value.environmentProfile.python) } : {}),
        ...(value.environmentProfile.packages !== undefined
          ? { packages: parseDependencies(value.environmentProfile.packages, `${field}.environmentProfile.packages`, errors) }
          : {}),
      };
    }
  }

  return {
    id,
    title,
    intent: intentRaw as WorkflowIntent,
    ...(readString(value.description) ? { description: readString(value.description) } : {}),
    ...(typeof value.optional === 'boolean' ? { optional: value.optional } : {}),
    runtime,
    ...(value.requirements !== undefined
      ? { requirements: parseDependencies(value.requirements, `${field}.requirements`, errors) }
      : {}),
    ...(value.scripts !== undefined ? { scripts: readStringArray(value.scripts, `${field}.scripts`, errors, true) } : {}),
    ...(value.entrypoints !== undefined
      ? { entrypoints: parseEntrypoints(value.entrypoints, `${field}.entrypoints`, errors) }
      : {}),
    ...(network ? { network } : {}),
    ...(credentials ? { credentials } : {}),
    ...(hardware ? { hardware } : {}),
    ...(native ? { native } : {}),
    ...(value.outputs !== undefined ? { outputs: readStringArray(value.outputs, `${field}.outputs`, errors) } : {}),
    ...(value.verificationCommands !== undefined
      ? { verificationCommands: readStringArray(value.verificationCommands, `${field}.verificationCommands`, errors) }
      : {}),
    ...(limits ? { limits } : {}),
    ...(environmentProfile ? { environmentProfile } : {}),
  };
}

/**
 * Parse and validate an optional apchat.skill.yaml manifest. The manifest is
 * additive: skills without one continue to work via inference.
 */
export function parseSkillManifest(raw: string | unknown): ManifestParseResult {
  let value: unknown;
  if (typeof raw === 'string') {
    try {
      value = parseYaml(raw);
    } catch (error) {
      return { ok: false, errors: [`manifest YAML parse error: ${(error as Error).message}`], warnings: [] };
    }
  } else {
    value = raw;
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ['manifest must be a YAML mapping'], warnings };

  if (value.formatVersion !== SKILL_MANIFEST_FORMAT) {
    errors.push(`formatVersion must be ${SKILL_MANIFEST_FORMAT}`);
  }

  const skillRaw = value.skill;
  if (!isRecord(skillRaw)) {
    errors.push('skill must be an object with id and name');
  } else {
    if (!readString(skillRaw.id)) errors.push('skill.id is required');
    if (!readString(skillRaw.name)) errors.push('skill.name is required');
  }

  let plugin: SkillManifest['plugin'];
  if (value.plugin !== undefined) {
    if (!isRecord(value.plugin) || !readString(value.plugin.id)) errors.push('plugin.id is required');
    else plugin = { id: readString(value.plugin.id)! };
  }

  let resources: SkillManifest['resources'];
  if (value.resources !== undefined) {
    if (!isRecord(value.resources)) errors.push('resources must be an object');
    else {
      resources = {
        ...(value.resources.scripts !== undefined
          ? { scripts: readStringArray(value.resources.scripts, 'resources.scripts', errors, true) }
          : {}),
        ...(value.resources.references !== undefined
          ? { references: readStringArray(value.resources.references, 'resources.references', errors, true) }
          : {}),
        ...(value.resources.assets !== undefined
          ? { assets: readStringArray(value.resources.assets, 'resources.assets', errors, true) }
          : {}),
        ...(value.resources.templates !== undefined
          ? { templates: readStringArray(value.resources.templates, 'resources.templates', errors, true) }
          : {}),
        ...(value.resources.lockfiles !== undefined
          ? { lockfiles: readStringArray(value.resources.lockfiles, 'resources.lockfiles', errors, true) }
          : {}),
      };
    }
  }

  const workflows: ManifestWorkflow[] = [];
  if (value.workflows !== undefined) {
    if (!Array.isArray(value.workflows)) errors.push('workflows must be an array');
    else {
      const seen = new Set<string>();
      value.workflows.forEach((item, index) => {
        const parsed = parseWorkflow(item, index, errors);
        if (!parsed) return;
        if (seen.has(parsed.id)) errors.push(`duplicate workflow id: ${parsed.id}`);
        seen.add(parsed.id);
        workflows.push(parsed);
      });
    }
  }

  let extensions: Record<string, JsonValue> | undefined;
  if (value.extensions !== undefined) {
    if (!isRecord(value.extensions)) errors.push('extensions must be a mapping');
    else extensions = value.extensions as Record<string, JsonValue>;
  }

  const knownTop = new Set(['formatVersion', 'skill', 'plugin', 'resources', 'workflows', 'extensions']);
  for (const key of Object.keys(value)) {
    if (!knownTop.has(key)) {
      if (key.startsWith('x-')) {
        extensions = { ...(extensions ?? {}), [key]: value[key] as JsonValue };
      } else {
        warnings.push(`unknown top-level field ignored: ${key}`);
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings };
  const skill = skillRaw as Record<string, unknown>;
  const manifest: SkillManifest = {
    formatVersion: SKILL_MANIFEST_FORMAT,
    skill: {
      id: readString(skill.id)!,
      name: readString(skill.name)!,
      ...(readString(skill.version) ? { version: readString(skill.version) } : {}),
      ...(readString(skill.description) ? { description: readString(skill.description) } : {}),
    },
    ...(plugin ? { plugin } : {}),
    ...(resources ? { resources } : {}),
    workflows,
    ...(extensions ? { extensions } : {}),
  };
  return { ok: true, manifest, errors, warnings };
}
