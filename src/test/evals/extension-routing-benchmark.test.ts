/**
 * Frozen routing regression benchmark (12 supplied scenarios + metrics).
 *
 * This is a version-controlled dataset, not a generated snapshot: every change
 * to skill or design routing must be measured against it. Assertions are
 * deterministic; confidence-like route scores remain diagnostic signals, not
 * calibrated probabilities.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadSkillLibrary, selectSkills, type SkillSelection } from '../../server/skills/loader';
import {
  loadServerDesignSystem,
  resolveServerDesignContext,
} from '../../design-systems/server-repository';
import { listServerDesignSystems } from '../../design-systems/server-repository';
import { resolveDesignSystemPlan } from '../../extensions/design-resolver';
import { buildDesignConformanceReport } from '../../extensions/design-conformance';
import { assembleExtensionPlan } from '../../extensions/coordinator';
import { analyzeProjectDesignContext, type ProjectFileSample } from '../../extensions/design-project-context';
import { detectUiIntent } from '../../extensions/ui-intent';
import { renderSkillRoutingDirective } from '../../extensions/trace';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS, type ProjectDesignContextSnapshot } from '../../types/design-systems';
import type { DesignSystemSummary } from '../../types/design-systems';

interface SkillExpected {
  selected?: string[];
  commandExecution?: boolean;
  commandSkills?: string[];
  explicitResolved?: Record<string, string>;
  mustNotSelect?: string[];
  mustSelectAny?: string[];
  allowedSelected?: string[];
  requiredTools?: string[];
  directiveIncludes?: string[];
}

interface DesignExpected {
  intent?: string;
  selected?: string[];
  primary?: string;
  sourcePath?: string;
  applicationMode?: string;
  needsClarification?: boolean;
  conformanceRequired?: boolean;
  requiredSections?: string[];
  skill?: string;
  excluded?: string[];
  excludedReason?: string;
  overriddenId?: string;
  existingDesignSystemId?: string;
  framework?: string;
  tailwind?: boolean;
  preserve?: boolean;
  noSilentRevert?: boolean;
  abstain?: boolean;
  supplementary?: string[];
}

interface AliasCase {
  task: string;
  expectedId: string;
  expectedIntent: string;
}

interface BenchmarkFixture {
  version: number;
  frozenAt: string;
  reviewed: string;
  skills: Array<{ id: string; task: string; mode: 'chat' | 'agent' | 'research' | 'swarm'; ui: boolean; expected: SkillExpected }>;
  design: Array<{
    id: string;
    task?: string;
    ui: boolean;
    cases?: AliasCase[];
    forbiddenSubstitution?: boolean;
    projectDesignId?: string;
    projectFiles?: ProjectFileSample[];
    expected?: DesignExpected;
  }>;
  providers: string[];
  providerConsistencyTasks: string[];
}

const fixturePath = fileURLToPath(new URL('./fixtures/extension-routing-benchmark.json', import.meta.url));
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as BenchmarkFixture;

let skills: ReturnType<typeof loadSkillLibrary>['skills'];
let summaries: DesignSystemSummary[];

function skillFixture(id: string): { task: string; mode: 'chat' | 'agent' | 'research' | 'swarm'; expected: SkillExpected } {
  const entry = fixture.skills.find((item) => item.id === id);
  if (!entry) throw new Error(`Missing skill fixture ${id}`);
  return entry;
}

function designFixture(id: string): BenchmarkFixture['design'][number] {
  const entry = fixture.design.find((item) => item.id === id);
  if (!entry) throw new Error(`Missing design fixture ${id}`);
  return entry;
}

function selectFor(task: string, mode: 'chat' | 'agent' | 'research' | 'swarm'): SkillSelection {
  return selectSkills(skills, task, undefined, { mode, telemetry: false });
}

function designPlan(task: string, extra: { projectDesign?: { id: string } | null; projectContext?: ProjectDesignContextSnapshot } = {}) {
  return resolveDesignSystemPlan(task, summaries, {
    settings: DEFAULT_DESIGN_SYSTEM_SETTINGS,
    ...(extra.projectDesign !== undefined ? { projectDesign: extra.projectDesign } : {}),
    ...(extra.projectContext ? { projectContext: extra.projectContext } : {}),
  });
}

function selectedIds(selection: SkillSelection): string[] {
  return selection.selected.map((skill) => skill.id);
}

beforeAll(() => {
  skills = loadSkillLibrary({ force: true }).skills;
  summaries = listServerDesignSystems(true).summaries;
});

describe('frozen extension routing benchmark — skill routing', () => {
  it('1. explicit Wayfinder CLI request is command execution, never book-to', () => {
    const f = skillFixture('explicit-wayfinder');
    const selection = selectFor(f.task, f.mode);
    const plan = assembleExtensionPlan({
      task: f.task,
      mode: f.mode,
      skillComposition: selection.composition!,
      ...(selection.routing ? { skillDecision: selection.routing } : {}),
      designCatalog: summaries,
    });
    expect(selectedIds(selection)).toEqual([]);
    expect(plan.skills.commandExecution.detected).toBe(true);
    expect(plan.skills.commandExecution.skills).toEqual(['wayfinder']);
    expect(plan.skills.commandExecution.command).toContain('--skill "wayfinder"');
    expect(plan.skills.explicitReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({ normalized: 'wayfinder', status: 'not-found' }),
    ]));
    for (const forbidden of f.expected.mustNotSelect ?? []) {
      expect(plan.trace.selected.skills).not.toContain(forbidden);
      expect(plan.trace.rejected.map((item) => item.id)).not.toContain(forbidden);
    }
    for (const tool of f.expected.requiredTools ?? []) {
      expect(plan.execution.requiredTools).toContain(tool);
    }
    const directive = renderSkillRoutingDirective(plan.skills);
    for (const phrase of f.expected.directiveIncludes ?? []) {
      expect(directive).toContain(phrase);
    }
    expect(plan.trace.applicationStatus).toBe('planned');
  });

  it('2. scientific research selects research skills only, no frontend skills', () => {
    const f = skillFixture('scientific-research');
    const selection = selectFor(f.task, f.mode);
    const ids = selectedIds(selection);
    expect(ids.some((id) => f.expected.mustSelectAny?.includes(id))).toBe(true);
    for (const forbidden of f.expected.mustNotSelect ?? []) {
      expect(ids).not.toContain(forbidden);
    }
    for (const id of ids) {
      expect(f.expected.allowedSelected ?? []).toContain(id);
    }
    const rejected = selection.routing?.rejected ?? [];
    expect(rejected.some((item) => item.id === 'skill-make-interfaces-feel-better' && item.reason.includes('requires-ui-intent'))).toBe(true);
    expect(selection.composition?.selections.every((entry) => entry.explicit === false)).toBe(true);
  });

  it('3. simple explanation activates no skill', () => {
    const f = skillFixture('simple-explanation');
    const selection = selectFor(f.task, f.mode);
    expect(selectedIds(selection)).toEqual([]);
    expect(selection.routing?.abstained).toBe(true);
    expect(selection.routing?.policy.autoSelectAllowed).toBe(true);
  });

  it('4. creative writing activates no unrelated skills or orchestration', () => {
    const f = skillFixture('creative-writing');
    const selection = selectFor(f.task, f.mode);
    expect(selectedIds(selection)).toEqual([]);
    expect(selection.composition?.selections).toEqual([]);
    expect(selection.routing?.abstained).toBe(true);
  });
});

describe('frozen extension routing benchmark — design-system routing', () => {
  it('5. explicit Huly request loads Huly DESIGN.md, matching skill separately, and validates honestly', () => {
    const f = designFixture('explicit-huly');
    const task = f.task!;
    expect(detectUiIntent(task).isUi).toBe(true);
    const design = designPlan(task);
    expect(design.route.intent).toBe('explicit_exact');
    expect(design.decision.primary?.id).toBe('huly');
    expect(design.decision.applicationMode).toBe('strict');
    expect(design.decision.needsClarification).toBe(false);
    expect(design.decision.conformanceRequired).toBe(true);
    const hulySummary = summaries.find((entry) => entry.id === 'huly');
    expect(hulySummary?.sourcePath).toBe('huly/DESIGN.md');
    expect(design.decision.primary?.hash).toBe(hulySummary?.contentHash);
    expect(design.decision.explicitReferences.some((ref) => ref.designSystemId === 'huly' && ref.status === 'resolved')).toBe(true);

    const server = resolveServerDesignContext(task);
    expect(server.loaded.map((ds) => ds.id)).toEqual(['huly']);
    expect(server.loaded[0]?.sourcePath).toBe('huly/DESIGN.md');
    expect(server.context.selected.map((entry) => entry.id)).toEqual(['huly']);
    expect(server.context.block).toContain('huly/DESIGN.md');
    expect(server.context.block).toContain('<design_resources');
    expect(server.context.block).toContain('<load_levels');
    expect(server.context.selected[0]?.sections.length).toBeGreaterThan(0);
    expect(server.context.selected[0]?.sections.length).toBeLessThan(42);
    for (const section of f.expected?.requiredSections ?? []) {
      expect(server.context.selected[0]?.sections).toContain(section);
    }
    expect(server.context.tokenEstimate).toBeLessThan(7000);

    // Compatible frontend skill is selected independently from the design system.
    const hulySkillTask = f.expected?.skill;
    expect(hulySkillTask).toBe('skill-frontend-design');
    const selection = selectFor(task, 'agent');
    expect(selectedIds(selection)).toContain('skill-frontend-design');
    expect(selection.routing?.selected.some((item) => item.id.startsWith('skill-huly'))).toBe(false);

    // Conformance: deterministic checks, never 100% from loading alone.
    const hulyDoc = loadServerDesignSystem('huly');
    expect(hulyDoc?.sections.length).toBeGreaterThan(30);
    const palette = server.context.constraints?.palette ?? [];
    expect(palette.length).toBeGreaterThan(0);
    const good = buildDesignConformanceReport({
      selectedSystems: [{
        id: 'huly',
        name: 'Huly',
        sourcePath: 'huly/DESIGN.md',
        contentHash: hulySummary!.contentHash,
        capabilities: ['visual-language', 'typography-color', 'component-specs', 'layout'],
        sectionsLoaded: server.context.selected[0]?.sections ?? [],
        omittedSectionIds: server.context.route.stats.omittedSections.huly ?? [],
      }],
      constraints: server.context.constraints,
      artifacts: [{
        path: 'index.html',
        content: `<!doctype html><html><head><style>:root{--bg:${palette[0]!}} @media (max-width: 700px){body{padding:8px}} button:hover{opacity:.9} button:focus-visible{outline:2px solid} @media (prefers-reduced-motion: reduce){*{transition:none}}</style></head><body><main><button>Run</button><img alt="debugger preview" src="preview.png"></main></body></html>`,
      }],
    });
    expect(good.adherence).toBe('partial');
    expect(good.appliedRules.length).toBeGreaterThan(0);
    expect(good.violations).toEqual([]);
    expect(good.unverifiedVisualRequirements.some((item) => item.includes('screenshots'))).toBe(true);

    const bad = buildDesignConformanceReport({
      selectedSystems: [],
      constraints: server.context.constraints,
      artifacts: [{ path: 'index.html', content: '<html><body><img src="x.png"><button>Run</button></body></html>' }],
    });
    expect(bad.adherence).not.toBe('verified');
    expect(bad.violations.map((item) => item.check)).toEqual(expect.arrayContaining(['img-alt-missing', 'focus-style-missing', 'interaction-state-missing']));
  });

  it('6. explicit design aliases, case variants and filenames resolve to canonical identity (100%, zero substitution)', () => {
    const f = designFixture('explicit-aliases');
    const cases = f.cases ?? [];
    expect(cases.length).toBeGreaterThan(0);
    let correct = 0;
    for (const entry of cases) {
      const plan = designPlan(entry.task);
      const got = plan.route.selected[0]?.designSystemId;
      if (got === entry.expectedId) correct += 1;
      expect(got, entry.task).toBe(entry.expectedId);
      expect(plan.route.intent, entry.task).toBe(entry.expectedIntent);
      expect(plan.route.selected.length, entry.task).toBe(1);
      expect(plan.route.needsClarification, entry.task).toBe(false);
    }
    // Missing named design.md must report clearly and never substitute.
    const missing = designFixture('missing-named-design');
    const missingPlan = designPlan(missing.task!);
    expect(missingPlan.route.intent).toBe('explicit_not_found');
    expect(missingPlan.route.selected).toEqual([]);
    expect(missingPlan.route.needsClarification).toBe(true);
    expect(missingPlan.route.explanation).toContain('Aurora');
    expect(correct / cases.length).toBe(1);
  });

  it('7. non-design Huly mention does not activate the design system', () => {
    const f = designFixture('non-design-mention');
    const design = designPlan(f.task!);
    expect(design.route.selected).toEqual([]);
    expect(design.route.intent).toBe('explicit_reference');
    expect(design.route.excluded).toEqual(expect.arrayContaining([{ designSystemId: 'huly', reason: 'incidental_brand_mention' }]));
    expect(design.decision.primary).toBeNull();
  });

  it('8. existing project design is inspected and preserved for a continuation request', () => {
    const f = designFixture('project-continuation');
    const projectContext = analyzeProjectDesignContext(f.projectFiles ?? [], summaries);
    expect(projectContext.hasDesignMd).toBe(true);
    expect(projectContext.existingDesignSystemId).toBe('linear-app');
    expect(projectContext.framework).toBe('react');
    expect(projectContext.tailwind).toBe(true);
    expect(projectContext.cssVariables).toEqual(['--color-bg', '--radius-md']);
    const design = designPlan(f.task!, {
      projectDesign: f.projectDesignId ? { id: f.projectDesignId } : null,
      projectContext,
    });
    expect(design.route.intent).toBe('project_continuation');
    expect(design.route.selected[0]?.designSystemId).toBe('linear-app');
    expect(design.decision.projectContext?.existingDesignSystemId).toBe('linear-app');
    expect(design.route.needsClarification).toBe(false);
    expect(design.route.explanation).toContain('Linear');
  });

  it('9. explicit override of project design is respected, conflicts identified, never silently reverted', () => {
    const f = designFixture('explicit-override');
    const design = designPlan(f.task!, {
      projectDesign: f.projectDesignId ? { id: f.projectDesignId } : null,
    });
    expect(design.route.selected[0]?.designSystemId).toBe('huly');
    expect(design.route.selected.map((entry) => entry.designSystemId)).not.toContain('linear-app');
    expect(design.decision.applicationMode).toBe('adapt');
    expect(design.decision.projectOverride).toEqual({ overriddenId: 'linear-app', requestedId: 'huly' });
    expect(design.decision.excluded).toEqual(expect.arrayContaining([
      { designSystemId: 'linear-app', reason: 'overridden_by_explicit_request' },
    ]));
    expect(design.route.explanation).toContain('overrides the project design');
  });

  it('10. no suitable design system abstains instead of picking randomly', () => {
    const f = designFixture('no-suitable-system');
    const design = designPlan(f.task!);
    expect(design.uiIntent.isUi).toBe(true);
    expect(design.route.selected).toEqual([]);
    expect(design.decision.primary).toBeNull();
    expect(design.decision.applicationMode).toBeNull();
    expect(design.route.intent).toBe('generic_design_task');
    // Recommendations may be offered as non-binding candidates, never selected.
    expect(design.route.recommendations?.every((rec) => rec.id !== '')).toBe(true);
  });

  it('11. backend-only work selects no design system', () => {
    const f = designFixture('backend-only');
    const design = designPlan(f.task!);
    expect(design.uiIntent.isUi).toBe(false);
    expect(design.route.intent).toBe('none');
    expect(design.route.selected).toEqual([]);
    expect(design.decision.primary).toBeNull();
  });

  it('12. multiple incompatible systems do not merge accidentally; roles or clarification are explicit', () => {
    const f = designFixture('multiple-incompatible');
    const design = designPlan(f.task!);
    expect(design.route.selected.map((entry) => entry.designSystemId)).toEqual(['huly']);
    expect(design.route.needsClarification).toBe(true);
    expect(design.decision.primary?.id).toBe('huly');
    expect(design.decision.supplementary).toEqual([]);
    expect(design.decision.excluded).toEqual(expect.arrayContaining([
      { designSystemId: 'linear-app', reason: 'requires_primary_selection' },
    ]));

    const combineFixture = designFixture('multiple-combine');
    const combine = designPlan(combineFixture.task!);
    expect(combine.route.needsClarification).toBe(false);
    expect(combine.decision.primary?.id).toBe('huly');
    expect(combine.decision.supplementary.map((item) => item.id)).toEqual(['linear-app']);
    expect(combine.decision.applicationMode).toBe('hybrid');
  });
});

describe('frozen extension routing benchmark — metrics and cross-provider consistency', () => {
  it('meets deterministic quality metrics and reports measured rates', () => {
    // Skill metrics over frozen fixtures.
    let selectedTotal = 0;
    let selectedRelevant = 0;
    let recallHits = 0;
    let recallTotal = 0;
    let emptyExpected = 0;
    let falseActivations = 0;
    let unnecessarySkills = 0;
    for (const entry of fixture.skills) {
      const selection = selectFor(entry.task, entry.mode);
      const ids = selectedIds(selection);
      selectedTotal += ids.length;
      const allowed = entry.expected.allowedSelected ?? entry.expected.mustSelectAny ?? entry.expected.selected ?? [];
      selectedRelevant += ids.filter((id) => allowed.includes(id)).length;
      if ((entry.expected.mustSelectAny ?? []).length > 0) {
        recallTotal += 1;
        if (ids.some((id) => entry.expected.mustSelectAny!.includes(id))) recallHits += 1;
      }
      if (Array.isArray(entry.expected.selected) && entry.expected.selected.length === 0) {
        emptyExpected += 1;
        if (ids.length > 0) falseActivations += 1;
        unnecessarySkills += ids.length;
      }
      if ((entry.expected.mustNotSelect ?? []).some((id) => ids.includes(id))) falseActivations += 1;
    }
    const skillPrecision = selectedTotal === 0 ? 1 : selectedRelevant / selectedTotal;
    const skillRecall = recallTotal === 0 ? 1 : recallHits / recallTotal;
    const skillFalseActivationRate = emptyExpected === 0 ? 0 : falseActivations / emptyExpected;

    // Explicit invocation accuracy: wayfinder exact command + named ref not substituted.
    const wayfinder = skillFixture('explicit-wayfinder');
    const wayfinderSelection = selectFor(wayfinder.task, wayfinder.mode);
    const explicitAccuracy = wayfinderSelection.routing?.commandExecution.detected
      && wayfinderSelection.routing.commandExecution.skills.includes('wayfinder')
      && selectedIds(wayfinderSelection).length === 0
      ? 1 : 0;

    // UI-intent accuracy across every labelled task.
    const uiCases: Array<{ task: string; ui: boolean }> = [
      ...fixture.skills.map((entry) => ({ task: entry.task, ui: entry.ui })),
      ...fixture.design.flatMap((entry) => entry.cases
        ? entry.cases.map((aliasCase) => ({ task: aliasCase.task, ui: entry.ui }))
        : entry.task ? [{ task: entry.task, ui: entry.ui }] : []),
    ];
    const uiCorrect = uiCases.filter((entry) => detectUiIntent(entry.task).isUi === entry.ui).length;
    const uiIntentAccuracy = uiCorrect / uiCases.length;

    // Design metrics.
    const aliasCases = designFixture('explicit-aliases').cases ?? [];
    const aliasCorrect = aliasCases.filter((entry) => designPlan(entry.task).route.selected[0]?.designSystemId === entry.expectedId).length;
    const aliasAccuracy = aliasCases.length === 0 ? 1 : aliasCorrect / aliasCases.length;
    const missing = designPlan(designFixture('missing-named-design').task!);
    const silentSubstitutions = aliasCases.filter((entry) => designPlan(entry.task).route.selected[0]?.designSystemId !== entry.expectedId).length
      + (missing.route.selected.length === 0 && missing.route.intent === 'explicit_not_found' ? 0 : 1);

    const hulyTask = designFixture('explicit-huly').task!;
    const hulyServer = resolveServerDesignContext(hulyTask);
    const exactDesignMdLoading = hulyServer.loaded[0]?.sourcePath === 'huly/DESIGN.md' && hulyServer.context.selected[0]?.sections.length
      ? 1 : 0;

    const projectFixture = designFixture('project-continuation');
    const projectContext = analyzeProjectDesignContext(projectFixture.projectFiles ?? [], summaries);
    const projectDesign = designPlan(projectFixture.task!, {
      projectDesign: projectFixture.projectDesignId ? { id: projectFixture.projectDesignId } : null,
      projectContext,
    });
    const projectDefaultPreservation = projectDesign.route.selected[0]?.designSystemId === projectFixture.projectDesignId
      && projectDesign.route.intent === 'project_continuation' ? 1 : 0;

    const frameworkCompatibility = projectDesign.decision.projectContext?.framework === 'react'
      && projectDesign.decision.projectContext?.tailwind === true
      && (projectDesign.decision.projectContext?.componentLibraries.length ?? 0) > 0 ? 1 : 0;

    const nonUiDesignSelected = [
      designFixture('non-design-mention').task!,
      designFixture('backend-only').task!,
      designFixture('no-suitable-system').task!,
    ].filter((task) => designPlan(task).route.selected.length > 0).length;
    const designFalseActivationRate = nonUiDesignSelected / 3;

    const conformance = buildDesignConformanceReport({
      selectedSystems: [],
      constraints: hulyServer.context.constraints,
      artifacts: [{ path: 'index.html', content: '<html><body><button>Go</button></body></html>' }],
    });
    const conformanceHonest = conformance.adherence !== 'verified'
      && conformance.unverifiedVisualRequirements.length > 0 ? 1 : 0;

    const metrics = {
      skill: {
        precision: Number(skillPrecision.toFixed(3)),
        recall: Number(skillRecall.toFixed(3)),
        explicitInvocationAccuracy: explicitAccuracy,
        falseActivationRate: Number(skillFalseActivationRate.toFixed(3)),
        unnecessarySkillCount: unnecessarySkills,
        resourceRetrieval: selectedTotal === 0 ? 1 : selectedRelevant / selectedTotal,
      },
      design: {
        explicitNameResolutionAccuracy: Number(aliasAccuracy.toFixed(3)),
        uiIntentClassificationAccuracy: Number(uiIntentAccuracy.toFixed(3)),
        projectDefaultPreservation,
        frameworkCompatibility,
        exactDesignMdLoading,
        conformanceVerifiedHonestly: conformanceHonest,
        falseActivationRate: Number(designFalseActivationRate.toFixed(3)),
        silentSubstitutions,
      },
    };
    console.info('[extension-routing-benchmark] measured metrics', JSON.stringify(metrics));

    expect(skillPrecision).toBeGreaterThanOrEqual(1);
    expect(skillRecall).toBeGreaterThanOrEqual(1);
    expect(skillFalseActivationRate).toBe(0);
    expect(unnecessarySkills).toBe(0);
    expect(explicitAccuracy).toBe(1);
    expect(aliasAccuracy).toBe(1);
    expect(uiIntentAccuracy).toBe(1);
    expect(projectDefaultPreservation).toBe(1);
    expect(frameworkCompatibility).toBe(1);
    expect(exactDesignMdLoading).toBe(1);
    expect(designFalseActivationRate).toBe(0);
    expect(silentSubstitutions).toBe(0);
    expect(conformanceHonest).toBe(1);
  });

  it('produces identical routing decisions across providers (provider only affects serialization)', () => {
    const signatures = fixture.providers.map((provider) => {
      const perTask = fixture.providerConsistencyTasks.map((task) => {
        const mode = task.includes('skills use') ? 'agent' as const : task.includes('brain-computer') ? 'research' as const : 'chat' as const;
        const selection = selectFor(task, mode);
        const design = designPlan(task);
        const plan = assembleExtensionPlan({
          task,
          mode,
          provider,
          skillComposition: selection.composition!,
          ...(selection.routing ? { skillDecision: selection.routing } : {}),
          designResolution: {
            route: design.route,
            decision: design.decision,
            registry: design.registry,
          },
        });
        return {
          skillIds: plan.trace.selected.skills,
          skillInvocation: plan.skills.selected.map((item) => `${item.id}:${item.invocation}:${item.policy}`),
          skillRejected: plan.skills.rejected.slice(0, 8).map((item) => `${item.id}:${item.reason}`),
          commandExecution: plan.skills.commandExecution,
          designIds: plan.trace.selected.designSystems,
          designIntent: plan.design.intent,
          applicationMode: plan.design.applicationMode,
          execution: plan.execution,
          status: plan.trace.applicationStatus,
        };
      });
      return JSON.stringify(perTask);
    });
    expect(new Set(signatures).size).toBe(1);
  });
});
