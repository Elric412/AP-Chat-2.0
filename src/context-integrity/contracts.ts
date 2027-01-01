/**
 * Task-aware output contracts.
 *
 * One universal synthesis structure forced creative writing into a technical
 * report. A contract states what the user is owed, what shape fits, and what
 * must not be appended or invented. The synthesizer reads the contract for the
 * classified intent instead of applying a single reporting template to every
 * task.
 */

import type { OutputContract, TaskIntent, TaskIntentClassification } from './types';
import { isDefaultDirectClassification } from './intent';

const COMMON_PROHIBITIONS: readonly string[] = [
  'Do not mention agents, planning, oracles, partitions, verification states, finalization, or internal run diagnostics.',
  'Do not attribute agent assumptions, proposed defaults or generated details to the user.',
  'Do not fabricate sources, measurements, benchmarks or user constraints.',
];

const CONTRACTS: Readonly<Record<TaskIntent, OutputContract>> = {
  creative_writing: {
    intent: 'creative_writing',
    label: 'Creative writing',
    deliverable: 'The requested creative piece itself, delivered directly and complete.',
    structure: ['The piece, in the requested form and length', 'Only as much framing as the request asks for'],
    prohibited: [
      ...COMMON_PROHIBITIONS,
      'No requirements matrices, assumptions tables, trade-off analyses, pseudocode, implementation plans or execution reports.',
      'No verification, finalization, incomplete-work or citations-checked footers.',
      'No meta-commentary about drafts, planning or how the piece was produced.',
      'No invented constraints presented as things the user specified.',
    ],
    lengthGuidance: 'Match the requested length. A one-paragraph request gets one paragraph, not a report.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'creative_quality',
    expectsInvention: true,
    synthesisDirective: [
      'This is a creative-writing task. Deliver the requested writing directly as the final answer.',
      'Preserve the requested genre, tone, pacing, point of view and narrative coherence.',
      'Establish a clear viewpoint, concrete events and specific details. Keep physical and narrative coherence; avoid piling up familiar metaphors.',
      'Create a genuine hook and a real narrative event rather than generic atmosphere.' ,
      'Invention inside the creative piece is expected and welcome; inventing requirements and attributing them to the user is not.',
      'If drafts are supplied, choose and polish the strongest coherent version; resolve contradictions in favour of a single consistent story.',
      'Do not output requirements lists, assumptions tables, design notes, pseudocode, verification notes, finalization notes or any explanation of the execution.',
      'Do not mention drafts, agents, planning, oracles or internal process. Return only the piece (plus any framing the user explicitly asked for).',
    ].join('\n'),
  },
  conversation: {
    intent: 'conversation',
    label: 'General conversation',
    deliverable: 'A natural, direct reply that answers or responds to what was said.',
    structure: ['Natural prose; no headings unless the reply genuinely needs them'],
    prohibited: [...COMMON_PROHIBITIONS, 'No formal report scaffolding, checklists or diagnostic footers.'],
    lengthGuidance: 'Be as brief as the exchange warrants.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'none',
    expectsInvention: false,
    synthesisDirective: [
      'This is ordinary conversation. Answer naturally and directly in the user\'s language.',
      'Do not impose report structure, requirements tables, or execution diagnostics.',
      'Do not mention internal orchestration or verification machinery.',
    ].join('\n'),
  },
  simple_factual_explanation: {
    intent: 'simple_factual_explanation',
    label: 'Simple factual explanation',
    deliverable: 'A direct, correct explanation in plain language, with any analogy supporting the actual mechanism.',
    structure: ['Answer directly in plain language', 'One short explanation or analogy that matches the science'],
    prohibited: [
      ...COMMON_PROHIBITIONS,
      'No technical report structure, requirements lists or diagnostics.',
      'No analogy that contradicts the explanation.',
      'No tool use or skill injection for a fact that needs no external work.',
    ],
    lengthGuidance: 'Short and clear unless the user asks for more detail.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'none',
    expectsInvention: false,
    synthesisDirective: [
      'This is a simple factual explanation. Answer directly in plain language.',
      'Check that any analogy or example is scientifically consistent with the explanation; drop or fix it if it contradicts the mechanism.',
      'Do not add headings, implementation notes, tool commentary or execution diagnostics.',
    ].join('\n'),
  },
  explanation_tutoring: {
    intent: 'explanation_tutoring',
    label: 'Explanation and tutoring',
    deliverable: 'A clear explanation pitched at the right level, with the reasoning a learner needs.',
    structure: ['Lead with the answer or core idea', 'Then the steps, intuition or example that make it click'],
    prohibited: [...COMMON_PROHIBITIONS, 'No unrequested implementation report or diagnostics footer.'],
    lengthGuidance: 'Enough detail to teach the idea; no padding or repetitive recap.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'none',
    expectsInvention: false,
    synthesisDirective: [
      'This is an explanation or tutoring task. Lead with the answer, then explain clearly at the appropriate level with useful steps, examples or shortcuts.',
      'Do not turn the answer into a formal report or append execution diagnostics.',
    ].join('\n'),
  },
  math_problem: {
    intent: 'math_problem',
    label: 'Mathematical problem solving',
    deliverable: 'The solution with enough working to follow and trust it.',
    structure: ['State the result clearly', 'Show the key steps and any assumptions'],
    prohibited: [...COMMON_PROHIBITIONS, 'No unsupported claims of verification; no diagnostic footers.'],
    lengthGuidance: 'Show the working that matters; skip filler.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'artifact',
    expectsInvention: false,
    synthesisDirective: [
      'This is a mathematical problem. Present the result clearly and show the essential working.',
      'Check arithmetic and units; if a step is uncertain, say so rather than asserting it.',
      'Do not append execution diagnostics or invent verification claims.',
    ].join('\n'),
  },
  project_implementation: {
    intent: 'project_implementation',
    label: 'Project implementation',
    deliverable: 'A coherent project implementation with the important engineering decisions, file map, limitations and actual verification results.',
    structure: ['What was implemented and how the pieces fit', 'Files or modules changed', 'Decisions, limitations and what was actually verified'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not claim tests or builds passed unless they were actually run.'],
    lengthGuidance: 'Cover the architecture and key decisions; avoid reproducing entire files unless asked.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: true,
    allowDiagnosticsFooter: true,
    verificationMode: 'artifact',
    expectsInvention: false,
    synthesisDirective: [
      'This is a project implementation task. Explain what was implemented, how the pieces fit, the important engineering decisions, limitations, and actual verification results.',
      'Preserve source attribution. Do not claim work was tested unless a command result proves it.',
    ].join('\n'),
  },
  explicit_command_execution: {
    intent: 'explicit_command_execution',
    label: 'Explicit command execution',
    deliverable: 'The real result of executing the requested command: exact command, exit code, relevant stdout/stderr and the files or instructions it produced.',
    structure: ['Execution status and exact command', 'Exit code and complete relevant output (or the file reference for large output)', 'Resulting files or next instructions actually read'],
    prohibited: [
      ...COMMON_PROHIBITIONS,
      'Do not replace execution with an explanation, installation guide or proposed command.',
      'Do not claim the command ran without exit code and output evidence.',
      'Do not silently truncate important output; point to the saved file and read it.',
    ],
    lengthGuidance: 'Show the evidence needed to verify execution; omit unrelated narration.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: true,
    verificationMode: 'evidence',
    expectsInvention: false,
    synthesisDirective: [
      'This task requires executing a command the user named. Report only what actually ran.',
      'Include the command, exit code, key stdout/stderr, where complete output was saved if large, and any generated supporting files that were read.',
      'If execution was blocked or failed, say so plainly with the failure. Never invent results, endpoints, statistics or integrations.',
    ].join('\n'),
  },
  explicit_skill_invocation: {
    intent: 'explicit_skill_invocation',
    label: 'Explicit skill invocation',
    deliverable: 'The outcome of following the explicitly requested skill, including any missing input the skill requires.',
    structure: ['What the requested skill asks for', 'Work actually performed under that skill', 'Missing inputs or next step'],
    prohibited: [
      ...COMMON_PROHIBITIONS,
      'Do not substitute a different automatically selected skill for the one the user named.',
      'Do not invent project details or integrations the skill did not supply.',
    ],
    lengthGuidance: 'Follow the skill workflow; keep the answer focused on its actual result.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: true,
    verificationMode: 'evidence',
    expectsInvention: false,
    synthesisDirective: [
      'The user explicitly requested this skill. Follow its actual workflow and report the real result.',
      'Do not replace it with another skill. If the workflow needs an input the user did not provide, ask for that input.',
      'Never present invented integration details, endpoints or usage statistics as real.',
    ].join('\n'),
  },
  coding_implementation: {
    intent: 'coding_implementation',
    label: 'Coding and implementation',
    deliverable: 'Working implementation (or clearly labelled sketch), key decisions, limitations and actual verification results.',
    structure: ['What changed / what the code does', 'The code or patch', 'Important decisions, limitations and what was actually verified'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not claim code was executed unless a tool result proves it.'],
    lengthGuidance: 'Detailed enough to implement and trust; omit unrelated explanation.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: true,
    allowDiagnosticsFooter: true,
    verificationMode: 'artifact',
    expectsInvention: false,
    synthesisDirective: [
      'This is an implementation task. Explain the implementation, important decisions, limitations, and actual verification results.',
      'Distinguish user-stated requirements from assumptions/defaults introduced by the work. Never attribute an assumption to the user.',
      'Only state performance numbers as measured when a measurement or source exists; otherwise label them illustrative.',
      'Do not claim code was executed unless a tool result proves execution.',
    ].join('\n'),
  },
  debugging: {
    intent: 'debugging',
    label: 'Debugging and diagnosis',
    deliverable: 'The diagnosis (or ranked hypotheses), the evidence for it, and the concrete fix.',
    structure: ['Likely cause and evidence', 'Fix or next diagnostic step', 'What remains uncertain'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not present an unverified hypothesis as a confirmed root cause.'],
    lengthGuidance: 'Lead with the cause and fix; include evidence and remaining uncertainty.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: true,
    verificationMode: 'evidence',
    expectsInvention: false,
    synthesisDirective: [
      'This is a debugging task. Lead with the most likely cause supported by evidence, give the concrete fix or next diagnostic step, and state what remains unconfirmed.',
      'Separate observed evidence from hypotheses. Do not claim a fix was verified unless it was actually run.',
    ].join('\n'),
  },
  research_investigation: {
    intent: 'research_investigation',
    label: 'Research and investigation',
    deliverable: 'Findings, evidence, citations, uncertainty and unresolved questions.',
    structure: ['Key findings with evidence', 'Uncertainty, contradictions and unresolved questions', 'Sources'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not cite URLs that were not retrieved in this run.'],
    lengthGuidance: 'Evidence-dense; keep every claim proportional to its support.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: true,
    verificationMode: 'evidence',
    expectsInvention: false,
    synthesisDirective: [
      'This is a research task. Organise the answer around the actual question: important advances, best primary evidence, methodology, results, study population, limitations, comparison and what remains unproven.',
      'Present findings with their evidence and citations, state uncertainty and unresolved questions, and separate verified findings from provisional ones.',
      'Respect incomplete research status: when the evidence threshold was not met, label findings preliminary, avoid definitive rankings and state the gaps plus a continuation path.',
      'Keep run IDs, search budgets, internal queues and stage diagnostics out of the main answer unless the user explicitly requested them.',
      'Never present an unsourced claim as established fact. If evidence is thin or conflicting, say so plainly.',
    ].join('\n'),
  },
  planning_brainstorming: {
    intent: 'planning_brainstorming',
    label: 'Planning and brainstorming',
    deliverable: 'Useful, concrete ideas or a workable plan, presented without turning every point into a formal report.',
    structure: ['The ideas or plan, grouped where useful', 'Key trade-offs or open questions only when they help'],
    prohibited: [...COMMON_PROHIBITIONS, 'No unrequested execution report or diagnostics footer.'],
    lengthGuidance: 'Generous with useful ideas, economical with ceremony.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'none',
    expectsInvention: true,
    synthesisDirective: [
      'This is a planning or brainstorming task. Generate useful, concrete ideas or a clear plan without converting each idea into a formal report section.',
      'Be honest about weak ideas and trade-offs; keep the format light and scannable.',
      'Do not append execution diagnostics or verification notes.',
    ].join('\n'),
  },
  data_analysis: {
    intent: 'data_analysis',
    label: 'Data analysis',
    deliverable: 'The analysis, the numbers that support it, and the limits of the data.',
    structure: ['Main finding', 'Supporting numbers/method', 'Caveats and data limits'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not invent data points or statistical results.'],
    lengthGuidance: 'Quantitative and concise; show the method where it affects trust.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: true,
    verificationMode: 'artifact',
    expectsInvention: false,
    synthesisDirective: [
      'This is a data-analysis task. Lead with the main finding, support it with the actual numbers/method available, and state data limits.',
      'Never invent data points, metrics or statistical significance.',
    ].join('\n'),
  },
  document_creation: {
    intent: 'document_creation',
    label: 'Document creation',
    deliverable: 'The requested document in the appropriate format and tone.',
    structure: ['The document itself, in the requested format'],
    prohibited: [...COMMON_PROHIBITIONS, 'No execution diagnostics appended to the document.'],
    lengthGuidance: 'Follow the requested length and format; do not pad.',
    allowRequirementsMatrix: false,
    allowAssumptionsTable: false,
    allowDiagnosticsFooter: false,
    verificationMode: 'artifact',
    expectsInvention: false,
    synthesisDirective: [
      'This is a document-creation task. Produce the requested document in the appropriate format and tone.',
      'Keep internal planning and verification machinery out of the document.',
    ].join('\n'),
  },
  complex_mission: {
    intent: 'complex_mission',
    label: 'Complex multi-part mission',
    deliverable: 'A coherent deliverable that covers every part of the mission with honest status per part.',
    structure: ['Integrated result addressing each part', 'Important decisions and limitations', 'What is verified, provisional or missing'],
    prohibited: [...COMMON_PROHIBITIONS, 'Do not claim all parts are complete or verified unless the evidence shows it.'],
    lengthGuidance: 'Detailed where the mission requires it; no repetitive recap.',
    allowRequirementsMatrix: true,
    allowAssumptionsTable: true,
    allowDiagnosticsFooter: true,
    verificationMode: 'evidence',
    expectsInvention: false,
    synthesisDirective: [
      'This is a multi-part mission. Integrate the parts into one coherent deliverable, keep decisions and limitations explicit, and distinguish verified results from provisional or missing ones.',
      'Never attribute agent assumptions to the user and never claim completion the evidence does not establish.',
    ].join('\n'),
  },
};

/**
 * Contract for a task whose intent the classifier could not identify. It stays
 * permissive about diagnostics and verification so an unknown instruction is
 * never silently treated as ordinary conversation and stripped of honesty
 * signals.
 */
const GENERAL_TASK_CONTRACT: OutputContract = {
  intent: 'complex_mission',
  label: 'General task',
  deliverable: 'The requested result, with its important decisions, limitations and actual verification status.',
  structure: ['The requested result', 'Important decisions, limitations and what was actually verified'],
  prohibited: [...COMMON_PROHIBITIONS, 'Do not claim work was verified unless the evidence shows it.'],
  lengthGuidance: 'Match the request; omit unrelated explanation and ceremony.',
  allowRequirementsMatrix: false,
  allowAssumptionsTable: true,
  allowDiagnosticsFooter: true,
  verificationMode: 'evidence',
  expectsInvention: false,
  synthesisDirective: [
    'This is a general task. Deliver the requested result directly, state important decisions and limitations, and distinguish verified results from provisional or missing ones.',
    'Never attribute agent assumptions to the user and never claim completion the evidence does not establish.',
  ].join('\n'),
};

export function outputContractFor(intent: TaskIntent): OutputContract {
  return CONTRACTS[intent] ?? CONTRACTS.conversation;
}

/**
 * Contract for a full classification. The default_direct fallback is handled
 * as a general task rather than conversation, because "no signal" does not
 * mean the user asked for a chat reply.
 */
export function contractForClassification(classification: TaskIntentClassification): OutputContract {
  if (isDefaultDirectClassification(classification)) return GENERAL_TASK_CONTRACT;
  return outputContractFor(classification.intent);
}

/** True when diagnostics footers may be appended for this contract. */
export function allowsDiagnosticsFooter(intent: TaskIntent): boolean {
  return outputContractFor(intent).allowDiagnosticsFooter;
}

/**
 * Whether a verification/incomplete/finalization note is material to the
 * requested deliverable. Creative and conversational answers never get raw
 * internal diagnostics; they only get a notice when there is no deliverable.
 */
export function shouldSurfaceDiagnostics(
  intent: TaskIntent,
  facts: { readonly hasDeliverable: boolean; readonly hasMaterialFailure?: boolean },
  contract: OutputContract = outputContractFor(intent),
): boolean {
  if (contract.allowDiagnosticsFooter) return true;
  // A real failure (rejected verification, failed or skipped task) is material
  // even for a light contract, except inside a creative deliverable where a
  // footer would break the piece itself.
  if (contract.intent !== 'creative_writing' && facts.hasMaterialFailure) return true;
  return !facts.hasDeliverable;
}
