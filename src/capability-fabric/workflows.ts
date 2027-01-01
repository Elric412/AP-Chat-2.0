import {
  classifyCommandText,
  normalizeVersionSpec,
  workflowScripts,
} from './requirements';
import {
  type CapabilityProvenance,
  type CommandClassification,
  type EvidenceClass,
  type ManifestWorkflow,
  type Requirement,
  type RequirementAnalysis,
  type SkillAnalysisInput,
  type SkillWorkflow,
  type WorkflowIntent,
} from './types';

function requirementId(kind: Requirement['kind'], name: string, ecosystem: string | undefined, optional: boolean): string {
  const safe = name.toLowerCase().replace(/[^a-z0-9_.+-]+/g, '-');
  return `${kind}:${ecosystem ?? 'any'}:${safe}${optional ? ':optional' : ''}`;
}

function req(input: {
  kind: Requirement['kind'];
  name: string;
  spec?: string;
  ecosystem?: Requirement['ecosystem'];
  optional?: boolean;
  evidence: EvidenceClass;
  confidence: number;
  reason: string;
  provenance: CapabilityProvenance;
}): Requirement {
  const optional = Boolean(input.optional) || input.evidence === 'optional';
  return {
    id: requirementId(input.kind, input.name, input.ecosystem, optional),
    kind: input.kind,
    name: input.name,
    ...(input.spec ? { spec: input.spec } : {}),
    ...(input.ecosystem ? { ecosystem: input.ecosystem } : {}),
    optional,
    evidence: input.evidence,
    confidence: input.confidence,
    reason: input.reason,
    provenance: [input.provenance],
  };
}

function manifestProv(id: string, note?: string): CapabilityProvenance {
  return {
    source: 'manifest',
    locator: `apchat.skill.yaml#workflows.${id}`,
    confidence: 1,
    evidence: 'explicit',
    ...(note ? { note } : {}),
  };
}

function scriptLanguage(path: string): 'python' | 'node' | 'shell' | undefined {
  if (path.endsWith('.py')) return 'python';
  if (/\.(js|mjs|cjs|ts)$/.test(path)) return 'node';
  if (path.endsWith('.sh')) return 'shell';
  return undefined;
}

function runtimeRequirementFor(
  language: 'python' | 'node' | 'shell',
  provenance: CapabilityProvenance,
  reason: string,
  spec?: string,
): Requirement | undefined {
  if (language === 'shell') return undefined;
  return req({
    kind: 'runtime',
    name: language,
    ...(spec ? { spec: normalizeVersionSpec(spec) } : {}),
    ecosystem: language,
    evidence: provenance.evidence,
    confidence: provenance.confidence,
    reason,
    provenance,
  });
}

function scriptCommands(
  commands: readonly CommandClassification[],
  scripts: readonly string[],
  intents?: readonly CommandClassification['intent'][],
): CommandClassification[] {
  const scriptSet = new Set(scripts);
  return commands.filter((command) => {
    if (intents && !intents.includes(command.intent)) return false;
    if (command.script) return scriptSet.has(command.script);
    return false;
  });
}

function commandsForIntent(
  commands: readonly CommandClassification[],
  intent: CommandClassification['intent'],
): CommandClassification[] {
  return commands.filter((command) => command.intent === intent);
}

// ---------------------------------------------------------------------------
// Manifest-backed workflows
// ---------------------------------------------------------------------------

function workflowFromManifest(
  manifestWorkflow: ManifestWorkflow,
  input: SkillAnalysisInput,
  analysis: RequirementAnalysis,
): SkillWorkflow {
  const prov = manifestProv(manifestWorkflow.id);
  const requirements: Requirement[] = [];
  const add = (item: Requirement): void => {
    const index = requirements.findIndex((existing) => existing.id === item.id);
    if (index >= 0) {
      const existing = requirements[index];
      if (!existing.spec && item.spec) requirements[index] = item;
      return;
    }
    requirements.push(item);
  };

  if (manifestWorkflow.runtime) {
    for (const [runtime, spec] of Object.entries(manifestWorkflow.runtime)) {
      if (!spec) continue;
      add(
        requirementFor(runtime, spec, prov, 'manifest runtime declaration'),
      );
    }
  }

  const scripts = new Set<string>([
    ...(manifestWorkflow.scripts ?? []),
    ...(manifestWorkflow.entrypoints ?? []).map((entry) => entry.script),
  ]);

  for (const dependency of manifestWorkflow.requirements ?? []) {
    add(
      req({
        kind: 'package',
        name: dependency.name,
        ...(dependency.spec ? { spec: normalizeVersionSpec(dependency.spec) } : {}),
        ecosystem: dependency.ecosystem,
        optional: dependency.optional,
        evidence: dependency.optional ? 'optional' : 'explicit',
        confidence: 1,
        reason: dependency.reason ?? 'manifest requirement',
        provenance: prov,
      }),
    );
    if (dependency.ecosystem === 'python' || dependency.ecosystem === 'conda') {
      if (!requirements.some((entry) => entry.kind === 'runtime' && entry.name === 'python')) {
        add(
          runtimeRequirementFor(
            'python',
            { ...prov, confidence: 0.85, note: 'runtime implied by manifest package ecosystem' },
            'manifest package ecosystem',
          )!,
        );
      }
    }
    if (dependency.ecosystem === 'node') {
      if (!requirements.some((entry) => entry.kind === 'runtime' && entry.name === 'node')) {
        add(
          runtimeRequirementFor(
            'node',
            { ...prov, confidence: 0.85, note: 'runtime implied by manifest package ecosystem' },
            'manifest package ecosystem',
          )!,
        );
      }
    }
  }

  for (const dependency of manifestWorkflow.environmentProfile?.packages ?? []) {
    add(
      req({
        kind: 'package',
        name: dependency.name,
        ...(dependency.spec ? { spec: normalizeVersionSpec(dependency.spec) } : {}),
        ecosystem: dependency.ecosystem,
        optional: dependency.optional,
        evidence: dependency.optional ? 'optional' : 'explicit',
        confidence: 0.95,
        reason: `manifest environment profile ${manifestWorkflow.environmentProfile?.id}`,
        provenance: {
          ...prov,
          locator: `apchat.skill.yaml#workflows.${manifestWorkflow.id}.environmentProfile`,
        },
      }),
    );
  }
  if (manifestWorkflow.environmentProfile?.python && !requirements.some((r) => r.kind === 'runtime' && r.name === 'python')) {
    add(
      requirementFor(
        'python',
        manifestWorkflow.environmentProfile.python,
        { ...prov, locator: `apchat.skill.yaml#workflows.${manifestWorkflow.id}.environmentProfile` },
        'manifest environment profile python',
      ),
    );
  }

  if (manifestWorkflow.hardware?.gpu && manifestWorkflow.hardware.gpu !== 'none') {
    const optional = manifestWorkflow.hardware.gpu === 'optional';
    add(
      req({
        kind: 'hardware', name: 'gpu', optional,
        evidence: optional ? 'optional' : 'explicit',
        confidence: 1, reason: 'manifest hardware requirement', provenance: prov,
      }),
    );
  }
  if (manifestWorkflow.hardware?.minMemoryMb) {
    add(
      req({
        kind: 'hardware', name: 'memory', spec: `>=${manifestWorkflow.hardware.minMemoryMb}MB`,
        ecosystem: 'system', evidence: 'explicit', confidence: 1,
        reason: 'manifest minimum memory', provenance: prov,
      }),
    );
  }
  if (manifestWorkflow.hardware?.minCpuCores) {
    add(
      req({
        kind: 'hardware', name: 'cpu', spec: `>=${manifestWorkflow.hardware.minCpuCores}cores`,
        ecosystem: 'system', evidence: 'explicit', confidence: 1,
        reason: 'manifest minimum CPU cores', provenance: prov,
      }),
    );
  }

  if (manifestWorkflow.native) {
    for (const name of manifestWorkflow.native.toolchains ?? []) {
      add(req({
        kind: 'toolchain', name, ecosystem: 'system', evidence: 'explicit', confidence: 1,
        reason: 'manifest native toolchain requirement', provenance: prov,
      }));
    }
    for (const name of manifestWorkflow.native.compilers ?? []) {
      add(req({
        kind: 'toolchain', name, ecosystem: 'system', evidence: 'explicit', confidence: 1,
        reason: 'manifest compiler requirement', provenance: prov,
      }));
    }
    for (const name of manifestWorkflow.native.systemLibraries ?? []) {
      add(req({
        kind: 'system_library', name, ecosystem: 'system', evidence: 'explicit', confidence: 1,
        reason: 'manifest system library requirement', provenance: prov,
      }));
    }
  }

  if (manifestWorkflow.network) {
    const required = manifestWorkflow.network.required;
    add(
      req({
        kind: 'network', name: 'egress', spec: required ? 'required' : 'optional',
        optional: !required,
        evidence: required ? 'explicit' : 'optional',
        confidence: 1,
        reason: manifestWorkflow.network.reason ?? 'manifest network declaration',
        provenance: prov,
      }),
    );
  }

  for (const credential of manifestWorkflow.credentials ?? []) {
    const optional = !credential.required;
    add(
      req({
        kind: 'credential', name: credential.name, optional,
        evidence: optional ? 'optional' : 'explicit',
        confidence: 1,
        reason: credential.reason ?? 'manifest credential requirement',
        provenance: prov,
      }),
    );
  }

  // Declared scripts contribute runtime and imports from those files only.
  for (const script of scripts) {
    const language = scriptLanguage(script);
    if (!language) continue;
    const scriptProv: CapabilityProvenance = {
      source: 'script_analysis',
      locator: script,
      confidence: 0.9,
      evidence: 'inferred',
    };
    if (!requirements.some((entry) => entry.kind === 'runtime' && entry.name === language)) {
      add(runtimeRequirementFor(language, scriptProv, 'runtime implied by manifest script', undefined)!);
    }
    for (const globalReq of analysis.requirements) {
      if (globalReq.kind !== 'package') continue;
      const fromThisScript = globalReq.provenance.some(
        (p) => p.source === 'script_analysis' && p.locator.startsWith(script),
      );
      if (fromThisScript) add(globalReq);
    }
  }
  if (scripts.size === 0) {
    for (const dependency of requirements) {
      if (dependency.kind === 'package' && dependency.ecosystem === 'python' && !requirements.some((r) => r.kind === 'runtime' && r.name === 'python')) {
        add(runtimeRequirementFor('python', { ...prov, evidence: 'inferred', confidence: 0.8 }, 'package ecosystem')!);
        break;
      }
    }
  }

  // Declared entrypoint commands and verification commands.
  const commands: CommandClassification[] = [];
  for (const entrypoint of manifestWorkflow.entrypoints ?? []) {
    if (entrypoint.command) {
      commands.push(
        classifyCommandText(
          entrypoint.command,
          languageForCommand(entrypoint.command),
          `apchat.skill.yaml#workflows.${manifestWorkflow.id}.entrypoints.${entrypoint.script}`,
        ),
      );
    } else {
      const language = scriptLanguage(entrypoint.script);
      const prefix = language === 'python' ? 'python3' : language === 'node' ? 'node' : 'sh';
      commands.push({
        command: `${prefix} ${entrypoint.script}`,
        intent: entrypoint.purpose === 'train' ? 'train' : entrypoint.purpose === 'verify' || entrypoint.purpose === 'validate' ? 'validate' : entrypoint.purpose === 'execute' ? 'execute' : 'inspect',
        risk: 'low',
        network: false,
        installs: false,
        destructive: false,
        requires: [`script:${entrypoint.script}`],
        script: entrypoint.script,
        language: language ?? 'text',
        illustrative: false,
        provenance: { ...prov, locator: `apchat.skill.yaml#workflows.${manifestWorkflow.id}.entrypoints.${entrypoint.script}`, evidence: 'explicit' },
        reason: 'declared manifest entrypoint',
      });
    }
  }
  for (const command of manifestWorkflow.verificationCommands ?? []) {
    const classification = classifyCommandText(
      command,
      languageForCommand(command),
      `apchat.skill.yaml#workflows.${manifestWorkflow.id}.verificationCommands`,
    );
    commands.push({
      ...classification,
      intent: classification.intent === 'execute' || classification.intent === 'inspect' ? 'validate' : classification.intent,
      illustrative: false,
      provenance: {
        ...classification.provenance,
        source: 'manifest',
        evidence: 'explicit',
        confidence: 1,
      },
      reason: classification.reason || 'declared verification command',
    });
  }

  // Illustrative Markdown commands remain in analysis.commands for inspection
  // and Skill Doctor findings; manifest workflows expose only declared commands.
  const verification = [
    ...(manifestWorkflow.verificationCommands ?? []),
    ...commands.filter((command) => !command.illustrative && command.intent === 'validate').map((command) => command.command),
  ];

  return {
    id: manifestWorkflow.id,
    skillId: input.skillId,
    title: manifestWorkflow.title,
    intent: manifestWorkflow.intent,
    description: manifestWorkflow.description ?? manifestWorkflow.title,
    source: 'manifest',
    optional: Boolean(manifestWorkflow.optional),
    ...(manifestWorkflow.environmentProfile ? { environmentProfileId: manifestWorkflow.environmentProfile.id } : {}),
    requirements: requirements.sort((a, b) => a.id.localeCompare(b.id)),
    scripts: [...scripts].sort(),
    commands,
    outputs: manifestWorkflow.outputs ?? [],
    verification: [...new Set(verification)],
    provenance: [prov],
  };
}

function languageForCommand(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? '';
  if (/^python3?$/.test(first)) return 'python';
  if (/^(node|npm|npx|pnpm|yarn|bun)$/.test(first)) return 'bash';
  return 'bash';
}

function requirementFor(runtime: string, spec: string, provenance: CapabilityProvenance, reason: string): Requirement {
  const normalizedRuntime = runtime === 'rust' ? 'rust' : runtime;
  const ecosystem: Requirement['ecosystem'] =
    normalizedRuntime === 'python' || normalizedRuntime === 'node'
      ? normalizedRuntime
      : normalizedRuntime === 'rust'
        ? 'cargo'
        : 'any';
  return req({
    kind: 'runtime',
    name: normalizedRuntime,
    spec: normalizeVersionSpec(spec),
    ecosystem,
    evidence: 'explicit',
    confidence: provenance.confidence,
    reason,
    provenance,
  });
}

// ---------------------------------------------------------------------------
// Inferred workflows (skills without a manifest)
// ---------------------------------------------------------------------------

const INTENT_KEYWORDS: Record<Exclude<WorkflowIntent, 'other' | 'inspect'>, RegExp> = {
  install: /\b(install|setup|set up|dependencies|requirements)\b/i,
  validate: /\b(validat|verify|verification|smoke test|test|check|benchmark)\b/i,
  inference: /\b(infer|inference|predict|generate|transcribe|classification)\b/i,
  train: /\b(train|training|fine-?tune|finetun|distributed|lora|peft)\b/i,
  process: /\b(process|preprocess|pipeline|dataset|data preparation)\b/i,
  export: /\b(export|save|reload|serialize|checkpoint)\b/i,
  evaluate: /\b(evaluat|metrics|score|benchmark|repro)\b/i,
};

function intentForScript(script: string): Exclude<WorkflowIntent, 'install'> {
  const lower = script.toLowerCase();
  if (/validat/.test(lower)) return 'validate';
  if (/benchmark|repro|eval/.test(lower)) return 'evaluate';
  if (/train/.test(lower)) return 'train';
  if (/env_template|inspect|probe|doctor/.test(lower)) return 'inspect';
  if (/export|save/.test(lower)) return 'export';
  return 'other';
}

function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim();
}

function inferredWorkflows(input: SkillAnalysisInput, analysis: RequirementAnalysis): SkillWorkflow[] {
  const workflows: SkillWorkflow[] = [];
  const markdown = input.files.find((file) => file.path.endsWith('SKILL.md')) ?? input.files.find((file) => file.kind === 'skill_markdown');
  const body = markdown?.content ?? '';
  const mdLocator = markdown?.path ?? 'SKILL.md';
  const infProv = (note: string, confidence = 0.6): CapabilityProvenance => ({
    source: 'skill_markdown',
    locator: mdLocator,
    confidence,
    evidence: 'inferred',
    note,
  });
  const scripts = workflowScripts(input.files);
  const runtimeReqs = analysis.requirements.filter((r) => r.kind === 'runtime');
  const explicitPackages = analysis.requirements.filter(
    (r) => r.kind === 'package' && !r.optional && r.evidence !== 'illustrative',
  );
  const optionalPackages = analysis.requirements.filter(
    (r) => r.kind === 'package' && (r.optional || r.evidence === 'illustrative'),
  );
  const hardwareReqs = analysis.requirements.filter((r) => r.kind === 'hardware');
  const credentialReqs = analysis.requirements.filter((r) => r.kind === 'credential');
  const networkReqs = analysis.requirements.filter((r) => r.kind === 'network');

  const runtimeForScripts = (scriptList: readonly string[]): Requirement[] => {
    const needed = new Set<'python' | 'node'>();
    for (const script of scriptList) {
      const lang = scriptLanguage(script);
      if (lang === 'python' || lang === 'node') needed.add(lang);
    }
    const out: Requirement[] = [];
    for (const language of needed) {
      const existing = runtimeReqs.find((r) => r.name === language);
      out.push(existing ?? runtimeRequirementFor(language, infProv(`runtime inferred from ${language} script`), 'script language', undefined)!);
    }
    return out;
  };

  const baseRuntime = runtimeReqs.length > 0 ? runtimeReqs : runtimeForScripts(scripts).slice(0, 1);

  // 1. Inspect workflow: always present and harmless (read-only).
  workflows.push({
    id: 'inspect',
    skillId: input.skillId,
    title: 'Inspect skill and environment',
    intent: 'inspect',
    description: 'Discover resources, runtimes, and prerequisites without modifying the workspace.',
    source: 'inferred',
    optional: false,
    requirements: baseRuntime,
    scripts: [],
    commands: commandsForIntent(analysis.commands, 'inspect').slice(0, 8),
    outputs: [],
    verification: [],
    provenance: [infProv('base inspect workflow')],
  });

  // 2. Group inferred scripts by intent (except inspect, which is represented
  // at the skill level; scripts still appear under their matching workflow).
  const scriptsByIntent = new Map<Exclude<WorkflowIntent, 'install' | 'other'>, Set<string>>();
  for (const script of scripts) {
    const intent = intentForScript(script);
    if (intent === 'inspect') continue;
    const key: Exclude<WorkflowIntent, 'install' | 'other'> = intent === 'other' ? 'validate' : intent;
    if (!scriptsByIntent.has(key)) scriptsByIntent.set(key, new Set());
    scriptsByIntent.get(key)!.add(script);
  }

  for (const [intent, scriptSet] of scriptsByIntent) {
    const scriptList = [...scriptSet].sort();
    const relatedCommands = analysis.commands.filter(
      (command) => (command.script && scriptSet.has(command.script)) || (command.intent === intent && command.script),
    );
    const requirements = [...runtimeForScripts(scriptList)];
    const isTraining = intent === 'train';
    for (const pkg of explicitPackages) {
      if (intent === 'validate' && !pkg.provenance.some((p) => p.source === 'script_analysis')) continue;
      requirements.push(pkg);
    }
    if (isTraining) {
      for (const hw of hardwareReqs) requirements.push({ ...hw, optional: hw.optional || hw.evidence === 'optional' });
    }
    for (const cred of credentialReqs) {
      if (cred.optional || cred.evidence === 'environment_specific' || cred.evidence === 'optional') {
        requirements.push({ ...cred, optional: true });
      }
    }
    workflows.push({
      id: `script-${intent}`,
      skillId: input.skillId,
      title: `${titleCase(intent)} scripts`,
      intent,
      description: `Bundled ${intent} scripts inferred from the skill's scripts directory.`,
      source: 'inferred',
      optional: intent === 'train',
      requirements: dedupeRequirements(requirements),
      scripts: scriptList,
      commands: relatedCommands.slice(0, 12),
      outputs: [],
      verification: relatedCommands
        .filter((command) => command.intent === 'validate' || intent === 'validate')
        .map((command) => command.command)
        .slice(0, 8),
      provenance: [infProv(`scripts grouped by intent: ${intent}`)],
    });
  }

  // 3. Intent workflows from documentation keywords.
  const coveredIntents = new Set(workflows.map((workflow) => workflow.intent));
  const headings = [...body.matchAll(/^(#{1,6})\s+(.+?)\s*$/gm)].map((match) => match[2]).join('\n');
  const haystack = `${headings}\n${body}`;
  for (const [intent, pattern] of Object.entries(INTENT_KEYWORDS) as [Exclude<WorkflowIntent, 'other' | 'inspect'>, RegExp][]) {
    if (coveredIntents.has(intent)) continue;
    if (!pattern.test(haystack)) continue;
    if (intent === 'install') {
      const installCommands = commandsForIntent(analysis.commands, 'install').slice(0, 8);
      if (installCommands.length === 0) continue;
      workflows.push({
        id: 'install',
        skillId: input.skillId,
        title: 'Install dependencies',
        intent: 'install',
        description: 'Illustrative installation commands from the skill documentation. Never run automatically.',
        source: 'inferred',
        optional: true,
        requirements: dedupeRequirements([
          ...baseRuntime,
          ...analysis.requirements.filter((r) => r.kind === 'package' || r.kind === 'package_manager'),
          req({
            kind: 'network', name: 'egress', spec: 'required', optional: false,
            evidence: 'environment_specific', confidence: 0.6,
            reason: 'installing dependencies contacts package sources',
            provenance: infProv('installation workflow requires package downloads'),
          }),
        ]),
        scripts: scripts.filter((script) => /\binstall|setup|bootstrap\b/.test(script)).slice(0, 12),
        commands: installCommands,
        outputs: [],
        verification: [],
        provenance: [infProv('documentation mentions installation')],
      });
      continue;
    }
    const relatedCommands = commandsForIntent(
      analysis.commands,
      intent === 'inference' || intent === 'process' || intent === 'export' ? 'execute' : intent === 'evaluate' ? 'validate' : intent === 'train' ? 'train' : 'validate',
    );
    if (intent === 'evaluate' && relatedCommands.length === 0 && scriptsByIntent.has('evaluate')) continue;
    const requirements: Requirement[] = [...baseRuntime, ...explicitPackages];
    if (intent === 'train') {
      for (const hw of hardwareReqs) requirements.push(hw);
      for (const pkg of optionalPackages) requirements.push({ ...pkg, optional: true });
    }
    if (intent === 'inference' || intent === 'process' || intent === 'export' || intent === 'evaluate') {
      for (const hw of hardwareReqs) {
        if (hw.name === 'memory' || hw.name === 'cpu') requirements.push(hw);
      }
      for (const cred of credentialReqs) requirements.push({ ...cred, optional: true });
    }
    if (intent === 'validate') {
      for (const cred of credentialReqs) requirements.push({ ...cred, optional: true });
    }
    workflows.push({
      id: intent,
      skillId: input.skillId,
      title: titleCase(intent),
      intent,
      description: `${titleCase(intent)} workflow inferred from skill documentation.`,
      source: 'inferred',
      optional: intent === 'train' || intent === 'process' || intent === 'export',
      requirements: dedupeRequirements(requirements),
      scripts: scriptsByIntent.get(intent as Exclude<WorkflowIntent, 'install' | 'other'>)
        ? [...(scriptsByIntent.get(intent as Exclude<WorkflowIntent, 'install' | 'other'>) ?? [])]
        : [],
      commands: relatedCommands.slice(0, 12),
      outputs: [],
      verification: relatedCommands
        .filter((command) => command.intent === 'validate')
        .map((command) => command.command)
        .slice(0, 8),
      provenance: [infProv(`documentation keyword match for ${intent}`)],
    });
  }

  // 4. Separate profiles for optional audio/gated/remote capabilities, so the
  // lightweight validation workflow is not blocked by them.
  const optionalAudio = optionalPackages.filter((pkg) => /librosa|soundfile|audio/i.test(pkg.name));
  if (optionalAudio.length > 0) {
    workflows.push({
      id: 'optional-audio',
      skillId: input.skillId,
      title: 'Optional audio profile',
      intent: 'process',
      description: 'Optional audio processing dependencies from documentation (separate profile).',
      source: 'inferred',
      optional: true,
      requirements: dedupeRequirements([...baseRuntime, ...optionalAudio.map((pkg) => ({ ...pkg, optional: true }))]),
      scripts: [],
      commands: [],
      outputs: [],
      verification: [],
      provenance: [infProv('optional audio dependencies found in documentation')],
    });
  }
  if (credentialReqs.length > 0) {
    workflows.push({
      id: 'gated-access',
      skillId: input.skillId,
      title: 'Gated or external model access',
      intent: 'inference',
      description: 'Requires credentials and network access; never part of the local smoke workflow.',
      source: 'inferred',
      optional: true,
      requirements: dedupeRequirements([
        ...baseRuntime,
        ...explicitPackages,
        ...credentialReqs.map((cred) => ({ ...cred, optional: false, evidence: 'environment_specific' as const })),
        ...(networkReqs.length > 0
          ? networkReqs
          : [
              req({
                kind: 'network', name: 'egress', spec: 'required', optional: false,
                evidence: 'environment_specific', confidence: 0.6,
                reason: 'gated model access requires network egress',
                provenance: infProv('credentials imply network access'),
              }),
            ]),
      ]),
      scripts: [],
      commands: [],
      outputs: [],
      verification: [],
      provenance: [infProv('credential references found in documentation')],
    });
  }

  return workflows;
}

function dedupeRequirements(requirements: readonly Requirement[]): Requirement[] {
  const byId = new Map<string, Requirement>();
  for (const requirement of requirements) {
    const existing = byId.get(requirement.id);
    if (!existing) {
      byId.set(requirement.id, requirement);
    } else {
      byId.set(requirement.id, {
        ...existing,
        ...(requirement.spec ? { spec: requirement.spec } : {}),
        provenance: [...existing.provenance, ...requirement.provenance],
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Build workflow models for a skill. Manifest workflows win; skills without a
 * manifest receive best-effort inferred workflows with evidence attached.
 */
export function buildWorkflows(input: SkillAnalysisInput, analysis: RequirementAnalysis): SkillWorkflow[] {
  if (input.manifest && input.manifest.workflows.length > 0) {
    const manifestWorkflows = input.manifest.workflows.map((workflow) => workflowFromManifest(workflow, input, analysis));
    // Keep parsed dependency-manifest packages consistent across manifest
    // workflows that use the same runtime, without overriding scoped specs.
    return manifestWorkflows;
  }
  return inferredWorkflows(input, analysis);
}
