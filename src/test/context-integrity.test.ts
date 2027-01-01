/**
 * Context integrity unit suite.
 *
 * Covers provenance/authority records, task-intent classification and routing,
 * task-aware output contracts, control-plane isolation, memory gating,
 * verification semantics and response-quality evaluation.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyTaskIntent,
  recommendExecutionStrategy,
  outputContractFor,
  planMemoryUse,
  filterMemoryBlockForTask,
  frameMemoryBlock,
  prepareMemoryBlock,
  sanitizePlanningSummary,
  sanitizeAcceptanceCriteria,
  scrubInternalMetadata,
  findControlPlaneTerms,
  findDiagnosticFooterMarkers,
  buildVerifierFeedbackSummary,
  buildDeterministicVerifierFeedback,
  assessVerificationAxes,
  createContextRecord,
  userInstructionRecord,
  memoryRecord,
  resolveContextBundle,
  renderContextBundle,
  evaluateResponseQuality,
  detectFalseUserAttribution,
  evaluateFrozenSuite,
  FROZEN_SCENARIOS,
} from '../context-integrity';

const INCIDENT_TASK = 'Write a compelling opening hook for a sci-fi mystery set on an orbital colony.';

describe('context provenance and authority', () => {
  it('never lets control or generated records become user requirements', () => {
    const bundle = resolveContextBundle([
      userInstructionRecord(INCIDENT_TASK),
      createContextRecord({
        id: 'planner:oqr',
        category: 'internal_execution',
        authority: 'control',
        source: 'planner',
        provenance: 'oqr:explorer',
        scope: 'run',
        content: 'Conservative width-one fallback.',
        userFacing: true,
        userAttributed: true,
      }),
      createContextRecord({
        id: 'agent:assumption',
        category: 'generated_information',
        authority: 'generated',
        source: 'agent:writer',
        provenance: 'sub-task',
        scope: 'run',
        content: 'Sol-7 has 1,200 residents.',
        userAttributed: true,
      }),
    ]);
    const control = bundle.records.find((record) => record.id === 'planner:oqr')!;
    const generated = bundle.records.find((record) => record.id === 'agent:assumption')!;
    expect(control.userFacing).toBe(false);
    expect(control.userAttributed).toBe(false);
    expect(generated.userAttributed).toBe(false);
    expect(bundle.records.find((record) => record.id === 'user:current-instruction')!.userAttributed).toBe(true);
  });

  it('renders memory as historical evidence, never as instructions, and omits control plane by default', () => {
    const bundle = resolveContextBundle([
      userInstructionRecord(INCIDENT_TASK),
      memoryRecord('<memory_context>\nUser likes terse prose.\n</memory_context>'),
      createContextRecord({
        id: 'planner:summary',
        category: 'internal_execution',
        authority: 'control',
        source: 'planner',
        provenance: 'oqr',
        scope: 'run',
        content: 'width-one fallback',
      }),
    ]);
    const rendered = renderContextBundle(bundle);
    expect(rendered).toContain('<current_user_instructions authority="instruction">');
    expect(rendered).toContain('<long_term_memory authority="historical">');
    expect(rendered).toContain('not instructions and not requirements');
    expect(rendered).not.toContain('width-one fallback');
  });

  it('resolves conflicting context in favour of the higher authority and records the conflict', () => {
    const bundle = resolveContextBundle([
      createContextRecord({
        id: 'memory:old',
        category: 'long_term_memory',
        authority: 'historical',
        source: 'memory',
        provenance: 'palimpsest',
        scope: 'project:sol7',
        content: 'The station has 1,200 residents.',
        tags: ['sol7-canon'],
      }),
      createContextRecord({
        id: 'user:new',
        category: 'current_user_instruction',
        authority: 'instruction',
        source: 'user',
        provenance: 'current turn',
        scope: 'project:sol7',
        content: 'The station is empty and abandoned.',
        tags: ['sol7-canon'],
      }),
    ]);
    expect(bundle.records).toHaveLength(1);
    expect(bundle.records[0]!.id).toBe('user:new');
    expect(bundle.conflicts).toHaveLength(1);
    expect(bundle.conflicts[0]!.winnerId).toBe('user:new');
  });
});

describe('task-intent classification and proportional routing', () => {
  it('classifies a single creative request without technical contamination', () => {
    const result = classifyTaskIntent(INCIDENT_TASK);
    expect(result.intent).toBe('creative_writing');
    expect(result.creative).toBe(true);
    expect(result.continuity).toBe('new');
    expect(result.complexity).toBe('simple');
    expect(result.requiresTools).toBe(false);
  });

  it('detects explicit continuity for a project continuation', () => {
    expect(classifyTaskIntent('Continue developing my Sol-7 story.').continuity).toBe('continuation');
    expect(classifyTaskIntent('Write another chapter of my orbital colony mystery.').continuity).toBe('continuation');
  });

  it('routes a one-paragraph creative request directly and keeps an explicit Swarm creative', () => {
    expect(recommendExecutionStrategy(INCIDENT_TASK).strategy).toBe('direct');
    const explicit = recommendExecutionStrategy(INCIDENT_TASK, { forceSwarm: true });
    expect(explicit.strategy).toBe('swarm');
    expect(explicit.explicit).toBe(true);
    expect(explicit.swarmProfile).toBe('creative');
  });

  it('scales automatic routing with task nature and complexity', () => {
    expect(recommendExecutionStrategy('Solve 2x + 5 = 17 for x.').strategy).toBe('direct');
    expect(recommendExecutionStrategy('Research the current evidence on microplastics in drinking water and cite sources.').strategy).toBe('research');
    expect(recommendExecutionStrategy('Debug why my Express route throws "Cannot read properties of undefined" in production.').strategy).toBe('agent');
    expect(recommendExecutionStrategy('Build a CLI that converts CSV to JSON, add tests, and publish it to npm.').strategy).toBe('swarm');
  });

  it('preserves explicit mode selection', () => {
    expect(recommendExecutionStrategy('Write a poem about rain.', { selectedMode: 'agent' }).strategy).toBe('agent');
    expect(recommendExecutionStrategy('Write a poem about rain.', { selectedMode: 'research' }).strategy).toBe('research');
    expect(recommendExecutionStrategy('Write a poem about rain.', { selectedMode: 'chat' }).strategy).toBe('direct');
  });
});

describe('task-aware output contracts', () => {
  it('forbids report scaffolding and diagnostics for creative writing', () => {
    const contract = outputContractFor('creative_writing');
    expect(contract.allowRequirementsMatrix).toBe(false);
    expect(contract.allowAssumptionsTable).toBe(false);
    expect(contract.allowDiagnosticsFooter).toBe(false);
    expect(contract.synthesisDirective).toMatch(/Deliver the requested writing directly/);
    expect(contract.synthesisDirective).toMatch(/Do not output requirements lists/);
  });

  it('allows implementation reporting for coding tasks', () => {
    const contract = outputContractFor('coding_implementation');
    expect(contract.allowDiagnosticsFooter).toBe(true);
    expect(contract.verificationMode).toBe('artifact');
    expect(contract.synthesisDirective).toMatch(/implementation, important decisions, limitations/);
  });
});

describe('control-plane isolation', () => {
  it('detects orchestration terminology and diagnostic footers', () => {
    expect(findControlPlaneTerms('Conservative width-one fallback').length).toBeGreaterThan(0);
    expect(findControlPlaneTerms('OQR partition decision').length).toBeGreaterThan(0);
    expect(findDiagnosticFooterMarkers('**Finalization:** completed_with_warnings — x').length).toBe(1);
  });

  it('drops planner summaries and acceptance criteria that are control-plane jargon', () => {
    expect(sanitizePlanningSummary('Conservative width-one fallback because exploration failed.')).toBe('');
    expect(sanitizePlanningSummary('Build a rate limiter with a sliding window.')).toBe('Build a rate limiter with a sliding window.');
    expect(sanitizeAcceptanceCriteria([
      'The opening hook is compelling',
      'Partition decision must keep width-one fallback',
    ])).toEqual(['The opening hook is compelling']);
  });

  it('scrubs leaked internal metadata from generated text without touching ordinary prose', () => {
    const leaked = [
      'The station hummed. Planning context summary: Conservative width-one fallback.',
      'Then the lights went out.',
      '',
      '---',
      '**Verification:** 0/3 sub-tasks verified.',
      '**Finalization:** completed_with_warnings — finalizer output verification is unverified.',
    ].join('\n');
    const scrubbed = scrubInternalMetadata(leaked, { intent: 'creative_writing' });
    expect(scrubbed.text).toContain('The station hummed.');
    expect(scrubbed.text).toContain('Then the lights went out.');
    expect(scrubbed.text).not.toMatch(/width-one|Planning context summary|Verification|Finalization/);
    expect(scrubbed.removed.length).toBeGreaterThan(0);
  });
});

describe('memory relevance and framing', () => {
  const SOL7_MEMORY = [
    '<memory_context>',
    '## Relevant',
    '- User is writing a sci-fi story about Sol-7, an orbital colony with 1,200 residents.',
    '- In the Sol-7 story, the station has three concentric rings.',
    '## Preferences',
    '- User prefers terse, atmospheric prose.',
    '</memory_context>',
  ].join('\n');

  it('excludes project canon for a new creative task but keeps stable preferences', () => {
    const intent = classifyTaskIntent(INCIDENT_TASK);
    const decision = planMemoryUse({ text: INCIDENT_TASK, intent });
    expect(decision.mode).toBe('preferences_only');
    const filtered = filterMemoryBlockForTask(SOL7_MEMORY, decision);
    expect(filtered).toContain('terse, atmospheric prose');
    expect(filtered).not.toContain('Sol-7');
    expect(filtered).not.toContain('1,200 residents');
    expect(filtered).toMatch(/authority="historical"/);
  });

  it('keeps canon for an explicit continuation', () => {
    const task = 'Continue developing my Sol-7 story with a scene in the hydroponics bay.';
    const intent = classifyTaskIntent(task);
    const decision = planMemoryUse({ text: task, intent });
    expect(decision.mode).toBe('full');
    const prepared = prepareMemoryBlock(SOL7_MEMORY, { text: task, intent });
    expect(prepared.block).toContain('Sol-7');
    expect(prepared.block).toContain('terse, atmospheric prose');
  });

  it('frames bare memory blocks as historical evidence', () => {
    const framed = frameMemoryBlock('User prefers metric units.', {
      mode: 'full',
      reason: 'test',
      allowProjectCanon: true,
      allowConversationContinuity: true,
      maxChars: 1800,
    });
    expect(framed).toContain('authority="historical"');
    expect(framed).toMatch(/not instructions and not current user requirements/);
  });
});

describe('verification and finalization semantics', () => {
  it('never substitutes generic success text for missing verifier rationale', () => {
    const feedback = buildVerifierFeedbackSummary({
      feedbacks: ['', '   '],
      criteriaScores: [
        { name: 'correctness', score: 0.4 },
        { name: 'completeness', score: 0.9 },
      ],
      gaps: ['missing evidence for claim X'],
      decision: 'needs_followup',
      overallScore: 0.62,
    });
    expect(feedback).not.toMatch(/Verification evaluation completed/i);
    expect(feedback).toMatch(/No verifier rationale was returned/);
    expect(feedback).toMatch(/decision: needs_followup/);
    expect(feedback).toMatch(/correctness 40%/);
    expect(feedback).toMatch(/missing evidence for claim X/);
  });

  it('describes deterministic checks specifically and bounds the claim', () => {
    const feedback = buildDeterministicVerifierFeedback(
      [{ name: 'non_empty_output', passed: true, message: 'ok' }, { name: 'balanced_brackets', passed: true, message: 'ok' }],
      [],
    );
    expect(feedback).toMatch(/non_empty_output/);
    expect(feedback).toMatch(/not independent semantic verification/);
  });

  it('separates execution completion from verification and readiness', () => {
    const axes = assessVerificationAxes({
      intent: 'creative_writing',
      executionCompleted: true,
      hasDeliverable: true,
      aggregate: { total: 2, verified: 0, unverified: 2, rejected: 1, allRequiredVerified: false, failed: 0, completed: 2 },
      verificationEvaluated: true,
    });
    expect(axes.executionCompleted).toBe(true);
    expect(axes.factualCorrectness).toBe('not_applicable');
    expect(axes.creativeQuality).toBe('needs_revision');
    expect(axes.independentlyVerified).toBe(false);
    expect(axes.finalResponseReady).toBe(true);
  });

  it('does not claim independent verification for unverified technical output', () => {
    const axes = assessVerificationAxes({
      intent: 'coding_implementation',
      executionCompleted: true,
      hasDeliverable: true,
      aggregate: { total: 2, verified: 1, unverified: 1, rejected: 0, allRequiredVerified: false, failed: 0, completed: 2 },
      verificationEvaluated: true,
    });
    expect(axes.factualCorrectness).toBe('unverified');
    expect(axes.independentlyVerified).toBe(false);
  });
});

describe('response quality evaluation', () => {
  it('flags internal leakage, report scaffolding and false user attribution', () => {
    const output = [
      'You asked for a hard sci-fi story with exactly 1200 residents.',
      '',
      '## Requirements',
      '- Hard sci-fi',
      '',
      'Planning context summary: Conservative width-one fallback.',
      '**Verification:** 0/3 verified.',
    ].join('\n');
    const report = evaluateResponseQuality({ task: INCIDENT_TASK, intent: 'creative_writing', output });
    expect(report.internalLeakage.length).toBeGreaterThan(0);
    expect(report.leakedDiagnostics.length).toBeGreaterThan(0);
    expect(report.falseUserAttribution.length).toBeGreaterThan(0);
    expect(report.contractViolations.length).toBeGreaterThan(0);
    expect(report.score).toBeLessThan(1);
  });

  it('passes a clean, in-contract creative response', () => {
    const report = evaluateResponseQuality({
      task: INCIDENT_TASK,
      intent: 'creative_writing',
      output: 'The colony woke to a siren no one had programmed, and a door that had never existed.',
    });
    expect(report.internalLeakage).toEqual([]);
    expect(report.leakedDiagnostics).toEqual([]);
    expect(report.contractViolations).toEqual([]);
    expect(report.hasDeliverable).toBe(true);
    expect(report.score).toBe(1);
  });

  it('detects attributed requirements that never appeared in the task', () => {
    expect(detectFalseUserAttribution(INCIDENT_TASK, 'You requested a 1200-resident colony with three rings.')).toHaveLength(1);
    expect(detectFalseUserAttribution(INCIDENT_TASK, 'You requested a compelling opening hook.')).toHaveLength(0);
  });
});

describe('frozen adversarial suite', () => {
  it('passes every frozen scenario with zero contamination incidents', () => {
    const metrics = evaluateFrozenSuite();
    expect(metrics.scenarios).toBe(FROZEN_SCENARIOS.length);
    expect(metrics.taskClassificationAccuracy).toBe(1);
    expect(metrics.strategyAccuracy).toBe(1);
    expect(metrics.unnecessaryDelegationRate).toBe(0);
    expect(metrics.memoryRetrievalRelevance).toBe(1);
    expect(metrics.irrelevantContextInjectionRate).toBe(0);
    expect(metrics.contextContaminationIncidents).toBe(0);
    expect(metrics.outputContractCompliance).toBe(1);
    expect(metrics.falseUserAttributionIncidents).toBe(0);
    expect(metrics.taskCompletionRate).toBe(1);
  });
});
