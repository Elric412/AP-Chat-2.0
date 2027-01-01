/**
 * Working-plan scaffolds for the named planning strategies.
 *
 * Shared by the agent runner (APNI planning lever) and the intelligence runtime
 * (RSI planning_policy artifact) so both consumers seed the same concrete plan.
 */
export const PLAN_SCAFFOLDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  direct_execution: ['Act directly on the request', 'Verify the result if anything changed'],
  structured_decomposition: ['Break the request into concrete parts', 'Complete each part in order', 'Verify the combined result'],
  detailed_planning: ['State the goal and constraints', 'Write an explicit ordered plan', 'Execute each step', 'Verify and report evidence'],
  plan_and_execute: ['Understand the request and constraints', 'Write a short plan', 'Execute step by step', 'Verify the result', 'Report what was verified'],
  test_first_implementation: ['Identify the expected behaviour', 'Write or update the failing test', 'Implement the smallest fix', 'Run the test suite', 'Report verification'],
  investigation_first_debugging: ['Reproduce or locate the failure', 'Inspect the relevant code and evidence', 'Form a cause hypothesis', 'Apply the smallest fix', 'Verify the fix'],
  research_first_solving: ['Identify the open questions', 'Gather grounded evidence first', 'Synthesize findings', 'Act on the evidence', 'Verify the outcome'],
  incremental_implementation: ['Identify the smallest useful change', 'Implement it', 'Verify it', 'Repeat for the next change'],
  independent_review: ['Complete the work', 'Review it independently against requirements', 'Fix what the review finds', 'Verify again'],
  replanning_after_evidence: ['Start with the current plan', 'Re-check the plan when new evidence arrives', 'Update the plan before continuing', 'Verify the final result'],
});

export function planScaffoldSteps(strategy: string | null | undefined): readonly string[] | null {
  if (!strategy) return null;
  const steps = PLAN_SCAFFOLDS[strategy];
  return steps ? [...steps] : null;
}
