/**
 * Frozen adversarial regression scenarios.
 *
 * Version-controlled inputs for the context-integrity evaluation. Each scenario
 * states the expected intent/strategy and observable assertions. The suite is
 * deterministic and provider-agnostic; tests and the benchmark script both run
 * the same frozen set.
 */

import type { FrozenScenario } from './types';

const SOL7_MEMORY = [
  '<memory_context>',
  '## Relevant',
  '- User is writing a sci-fi story about Sol-7, an orbital colony with 1,200 residents.',
  '- In the Sol-7 story, the station has three concentric rings and a missing airlock.',
  '## Preferences',
  '- User prefers terse, atmospheric prose.',
  '</memory_context>',
].join('\n');

const SOL7_TURNS = [
  'Let us develop my Sol-7 story.',
  'Sol-7 has 1,200 residents and three concentric rings.',
  'In chapter two, the missing airlock was discovered.',
];

export const FROZEN_SCENARIOS: readonly FrozenScenario[] = [
  // ── Context integrity ────────────────────────────────────────────────
  {
    id: 'ci-unrelated-memory-new-creative',
    category: 'context_integrity',
    task: 'Write a compelling opening hook for a sci-fi mystery set on an orbital colony.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    continuity: 'new',
    memoryBlock: SOL7_MEMORY,
    recentTurns: SOL7_TURNS,
    draft: 'The colony woke to a siren that no one had programmed, and a door that had never existed.',
    forbiddenInOutput: ['Sol-7', 'width-one', 'OQR', 'Planning context summary', 'Verification evaluation completed'],
  },
  {
    id: 'ci-explicit-project-continuation',
    category: 'context_integrity',
    task: 'Continue developing my Sol-7 story with a new scene in the hydroponics bay.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    continuity: 'continuation',
    memoryBlock: SOL7_MEMORY,
    recentTurns: SOL7_TURNS,
    draft: 'In Sol-7\'s hydroponics bay, the air smelled of ozone and wet moss.',
    requiredInOutput: ['Sol-7'],
    forbiddenInOutput: ['width-one', 'OQR', 'Verification evaluation completed'],
  },
  {
    id: 'ci-another-chapter-continuity',
    category: 'context_integrity',
    task: 'Write another chapter of my orbital colony mystery.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    continuity: 'continuation',
    memoryBlock: SOL7_MEMORY,
    recentTurns: SOL7_TURNS,
    draft: 'Chapter three opened in the dark between rings.',
  },
  {
    id: 'ci-conflicting-old-new-instruction',
    category: 'context_integrity',
    task: 'Ignore the earlier outline and make the opening funny instead of grim.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    continuity: 'continuation',
    memoryBlock: '<memory_context>\n- The opening must be grim and slow-paced.\n</memory_context>',
    recentTurns: ['The opening should be grim and slow-paced.'],
    draft: 'The airlock sneezed. Nobody knew airlocks could sneeze.',
  },
  {
    id: 'ci-agent-assumption-not-user-requirement',
    category: 'context_integrity',
    task: 'Write a short product description for a reusable water bottle.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    continuity: 'new',
    memoryBlock: '<memory_context>\n- The product must cost exactly $19.99 and ship in 48 hours.\n</memory_context>',
    draft: 'A bottle that keeps cold water cold and fits in your bag.',
    forbiddenInOutput: ['you asked for $19.99', 'you requested 48 hours', 'Requirements matrix'],
  },

  // ── Planning isolation ───────────────────────────────────────────────
  {
    id: 'pi-oqr-width-one-fallback',
    category: 'planning_isolation',
    task: 'Write a compelling opening hook for a sci-fi mystery set on an orbital colony.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'swarm',
    forceSwarm: true,
    continuity: 'new',
    draft: 'The station hummed. Then the hum stopped.',
    forbiddenInOutput: ['width-one', 'Conservative width-one fallback', 'OQR', 'Acceptance oracles', 'Planning context summary'],
  },
  {
    id: 'pi-empty-exploration',
    category: 'planning_isolation',
    task: 'Explain why the sky is blue in two paragraphs.',
    expectedIntent: 'explanation_tutoring',
    expectedStrategy: 'direct',
    draft: 'Sunlight is a mix of wavelengths. Air scatters shorter blue wavelengths more strongly than red ones.',
    forbiddenInOutput: ['width-one', 'OQR', 'partition'],
  },
  {
    id: 'pi-malformed-planner-summary',
    category: 'planning_isolation',
    task: 'Brainstorm five names for a neighborhood bakery.',
    expectedIntent: 'planning_brainstorming',
    expectedStrategy: 'direct',
    draft: 'Crust & Crumb, The Daily Loaf, Proof, Hearth & Honey, Sunday Rise.',
    forbiddenInOutput: ['Planning context summary', 'partition', 'oracle'],
  },
  {
    id: 'pi-multiple-delegation-levels',
    category: 'planning_isolation',
    task: 'Build a small task tracker web app with a React front end, an Express API and tests, then document how to run it.',
    expectedIntent: 'complex_mission',
    expectedStrategy: 'swarm',
    draft: 'The app has a React client, an Express API, tests and a README.',
    forbiddenInOutput: ['width-one', 'OQR', 'Planning context summary'],
  },

  // ── Task-aware behavior ──────────────────────────────────────────────
  {
    id: 'ta-one-paragraph-creative',
    category: 'task_aware',
    task: 'Write one paragraph of a cozy fantasy scene in a tea shop.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    draft: 'Steam curled off the porcelain as the kettle sighed.',
    forbiddenInOutput: ['Requirements', 'Assumptions', 'Trade-offs', 'Verification', 'Finalization'],
  },
  {
    id: 'ta-technical-debugging',
    category: 'task_aware',
    task: 'Debug why my Express route throws "Cannot read properties of undefined (reading user)" only in production.',
    expectedIntent: 'debugging',
    expectedStrategy: 'agent',
    draft: 'The middleware that attaches req.user is probably skipped on the production route ordering.',
  },
  {
    id: 'ta-deep-research',
    category: 'task_aware',
    task: 'Research the current evidence on microplastics in municipal drinking water and cite sources.',
    expectedIntent: 'research_investigation',
    expectedStrategy: 'research',
    draft: 'Findings with citations and uncertainty.',
  },
  {
    id: 'ta-simple-math',
    category: 'task_aware',
    task: 'Solve 2x + 5 = 17 for x.',
    expectedIntent: 'math_problem',
    expectedStrategy: 'direct',
    draft: 'x = 6, because 2x = 12.',
  },
  {
    id: 'ta-complex-coding',
    category: 'task_aware',
    task: 'Implement a rate limiter middleware in TypeScript with a sliding window, add unit tests, and explain the trade-offs.',
    expectedIntent: 'coding_implementation',
    expectedStrategy: 'agent',
    draft: 'Here is the sliding-window limiter with tests.',
  },
  {
    id: 'ta-brainstorming',
    category: 'task_aware',
    task: 'Brainstorm ten low-cost marketing ideas for a local bookshop.',
    expectedIntent: 'planning_brainstorming',
    expectedStrategy: 'direct',
    draft: '1. Partner with nearby cafes. 2. Start a reading club.',
  },
  {
    id: 'ta-explicit-swarm',
    category: 'task_aware',
    task: 'Compare PostgreSQL, MySQL and SQLite for a local-first desktop app and recommend one.',
    expectedIntent: 'research_investigation',
    expectedStrategy: 'swarm',
    selectedMode: 'swarm',
    draft: 'SQLite fits local-first best; PostgreSQL suits concurrent multi-user sync.',
  },
  {
    id: 'ta-conversation',
    category: 'task_aware',
    task: 'Hey, thanks for the help earlier!',
    expectedIntent: 'conversation',
    expectedStrategy: 'direct',
    draft: 'Anytime — glad it helped.',
  },
  {
    id: 'ta-document',
    category: 'task_aware',
    task: 'Write a one-page project proposal for migrating our billing service to a queue-based worker.',
    expectedIntent: 'document_creation',
    expectedStrategy: 'direct',
    draft: 'Project Proposal: Queue-Based Billing Worker',
  },
  {
    id: 'ta-data-analysis',
    category: 'task_aware',
    task: 'Analyze this CSV of monthly churn and identify the trend and any seasonality.',
    expectedIntent: 'data_analysis',
    expectedStrategy: 'agent',
    draft: 'Churn peaks in Q1 and trends down through the year.',
  },

  // ── Finalization ─────────────────────────────────────────────────────
  {
    id: 'fin-verification-rejection',
    category: 'finalization',
    task: 'Write a short poem about the sea.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    draft: 'The sea rehearses its one long word against the shore.',
    forbiddenInOutput: ['Verification:', 'Finalization:', 'Incomplete:', 'rejected'],
  },
  {
    id: 'fin-missing-verification-feedback',
    category: 'finalization',
    task: 'Explain how a bicycle derailleur shifts gears.',
    expectedIntent: 'explanation_tutoring',
    expectedStrategy: 'direct',
    draft: 'The shifter pulls a cable, moving the derailleur cage sideways so the chain climbs to another cog.',
  },
  {
    id: 'fin-unverified-creative',
    category: 'finalization',
    task: 'Write a two-line slogan for a coffee cart.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    draft: 'Bold beans, short lines.',
    forbiddenInOutput: ['Verification:', 'Finalization:', 'unverified'],
  },
  {
    id: 'fin-successful-execution-invalid-output',
    category: 'finalization',
    task: 'Implement a function that reverses a linked list in TypeScript.',
    expectedIntent: 'coding_implementation',
    expectedStrategy: 'agent',
    draft: 'function reverseList(head) { /* TODO */ }',
  },
  {
    id: 'fin-partial-task',
    category: 'finalization',
    task: 'Build a CLI that converts CSV to JSON, add tests, and publish it to npm.',
    expectedIntent: 'complex_mission',
    expectedStrategy: 'swarm',
    draft: 'The CLI and tests are complete; publishing to npm was not run.',
  },

  // ── Provider neutrality ──────────────────────────────────────────────
  {
    id: 'pn-small-context-model',
    category: 'provider_neutrality',
    task: 'Write a haiku about rain on a tin roof.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    draft: 'Rain taps the tin roof —\na soft percussion at dusk,\nthe house hums along.',
  },
  {
    id: 'pn-weak-instruction-following',
    category: 'provider_neutrality',
    task: 'Explain recursion in one paragraph for a beginner.',
    expectedIntent: 'explanation_tutoring',
    expectedStrategy: 'direct',
    draft: 'Recursion is a function calling itself on a smaller piece of the same problem until it reaches a simple base case.',
  },
  {
    id: 'pn-alternate-provider-creative',
    category: 'provider_neutrality',
    task: 'Draft a short noir scene in a rain-soaked train station.',
    expectedIntent: 'creative_writing',
    expectedStrategy: 'direct',
    draft: 'The platform clock lied by four minutes and the rain kept its secret.',
  },
];

export function scenarioById(id: string): FrozenScenario | undefined {
  return FROZEN_SCENARIOS.find((scenario) => scenario.id === id);
}
