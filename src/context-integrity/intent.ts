/**
 * Deterministic task-intent classification and proportional execution routing.
 *
 * The classifier reads the user's current request and scores general signal
 * families (deliverable nouns, action verbs, domain markers, complexity
 * structure). It never matches a fixed list of example prompts: a new phrasing
 * that carries the same signals lands in the same class.
 *
 * Classification is intentionally deterministic and model-free: it runs in
 * microseconds, costs no tokens, and its decision can be explained from the
 * returned signal list.
 */

import type {
  ExecutionRoutingDecision,
  ExecutionStrategy,
  IntentSignal,
  RejectedSkillDecision,
  RoutingToolRequirement,
  RoutingTrace,
  TaskComplexity,
  TaskContinuity,
  TaskIntent,
  TaskIntentClassification,
} from './types';
import { extractExplicitCommand, extractExplicitSkillRefs } from '../lib/explicit-request';

interface SignalFamily {
  readonly intent: TaskIntent;
  readonly patterns: ReadonlyArray<{ id: string; regex: RegExp; weight: number }>;
  /** Multiplier applied when another family has an overwhelming signal. */
  readonly negative?: ReadonlyArray<RegExp>;
}

const CREATIVE_DELIVERABLE =
  /\b(?:short\s+story|story|poem|poetry|sonnet|haiku|verse|lyrics?|fiction|novel|novella|chapter|prologue|epilogue|opening\s+(?:hook|scene|line|paragraph)|hook|screenplay|script\s+for|monologue|dialogue|scene|narrative|flash\s+fiction|fable|myth|legend|fanfic|fan\s+fiction|character\s+sketch|world[- ]?building|creative\s+writing|prose|memoir|personal\s+essay)\b/i;

const CREATIVE_GENRE =
  /\b(?:sci[- ]?fi|science\s+fiction|fantasy|mystery|thriller|horror|romance|western|dystopian|cyberpunk|space\s+opera|detective|fairy\s+tale|gothic|noir|paranormal|steampunk|post[- ]?apocalyptic)\b/i;

const CREATIVE_VERB =
  /\b(?:write|draft|compose|craft|pen|imagine|narrate|tell\s+me\s+a\s+story|create\s+a\s+(?:story|scene|character|world)|invent\s+a|write\s+me)\b/i;

const CREATIVE_FRAME =
  /\b(?:set\s+(?:in|on|during|at)|opening|hook|first\s+(?:line|paragraph|page)|voice|tone|pacing|protagonist|antagonist|narrator|plot\s+twist|cliffhanger|atmosphere)\b/i;

const CODING_NOUN =
  /\b(?:function|method|class|component|module|endpoint|api|route|schema|migration|query|regex|algorithm|data\s+structure|library|package|sdk|cli|service|pipeline|compiler|runtime|adapter|hook|reducer|store|typescript|javascript|python|rust|go|react|sql|css|html|rate\s+limiter|token\s+bucket|throughput|latency|database|redis|postgres(?:ql)?|mysql|sqlite|mongo(?:db)?|cache|caching|queue|worker|backend|frontend|server|client|architecture|distributed\s+system|microservice|load\s+balancer|protocol|http|tcp|websocket|oauth|jwt|encryption|transaction|index|docker|kubernetes|deployment|infrastructure|concurrency|scalab\w*|fault[- ]toleran\w*)\b/i;

const CODING_VERB =
  /\b(?:implement|refactor|code|program|develop|add\s+(?:a|an|the)?\s*(?:feature|endpoint|function|component|module|test|hook|route)|build\s+(?:a|an|the)?\s*(?:app|api|service|tool|library|cli|component|feature)|write\s+(?:a|an|the)?\s*(?:function|class|script|program|test|migration|query)|integrate|wire\s+up|set\s+up)\b/i;

const DEBUG_NOUN =
  /\b(?:bug|error|exception|stack\s+trace|crash|failure|failing\s+test|regression|flaky\s+test|race\s+condition|memory\s+leak|deadlock|timeout|undefined\s+is\s+not|type\s+error|null\s+pointer|segfault|panic)\b/i;

const DEBUG_VERB =
  /\b(?:debug|fix|diagnose|troubleshoot|investigate\s+(?:why|the\s+error|the\s+bug)|root[- ]cause|why\s+(?:does|is|doesn'?t|isn'?t)\b[^.?\n]{0,80}\b(?:fail|crash|break|error|throw|return|work)|not\s+working|breaks?\s+when|throws?\s+an?\s+error)\b/i;

const MATH_MARKER =
  /\b(?:solve|evaluate|simplify|prove|derive|integral|derivative|equation|inequality|matrix|determinant|eigenvalue|probability|permutation|combination|modulo|prime\s+factor|gcd|lcm|polynomial|limit\s+as|series\s+sum|geometry|trigonometry|calculus|algebra|arithmetic)\b|\d+\s*[+\-*/^=]\s*\d+/i;

const RESEARCH_MARKER =
  /\b(?:research|literature\s+review|survey\s+the|sources?|citations?|peer[- ]reviewed|state\s+of\s+the\s+art|evidence\s+(?:on|for|about)|investigate\s+(?:whether|how|the\s+state)|fact[- ]check|compare\s+(?:the\s+)?(?:evidence|studies|approaches|papers)|find\s+(?:studies|papers|data)\s+(?:on|about))\b/i;

const COMPARISON_MARKER =
  /\b(?:compare|contrast|versus|vs\.?|trade[- ]?offs?|pros\s+and\s+cons|recommend(?:ation)?|which\s+(?:is|one|should))\b/i;

const EXPLAIN_MARKER =
  /\b(?:explain|teach\s+me|tutor|walk\s+me\s+through|help\s+me\s+understand|what\s+(?:is|are|does|do)\b|why\s+(?:does|do|is|are)\b|how\s+(?:does|do|is|are)\b[^.?\n]{0,60}\bwork|intuition\s+(?:behind|for)|difference\s+between|concept\s+of|meaning\s+of|step[- ]by[- ]step\s+explanation)\b/i;

const PLANNING_MARKER =
  /\b(?:brainstorm|ideas?\s+for|come\s+up\s+with|options\s+for|ways\s+to|plan\s+(?:for|out|a|the)|roadmap|strategy|approach\s+to|outline\s+(?:a|the)|pros\s+and\s+cons|trade[- ]?offs?|alternatives?)\b/i;

const DATA_MARKER =
  /\b(?:dataset|data\s+set|csv|spreadsheet|table\s+of|statistics|statistical|correlation|regression|distribution|trend|metric|kpi|dashboard|analy[sz]e\s+(?:the\s+)?data|aggregate|group\s+by|pivot|forecast|time\s+series)\b/i;

const DOCUMENT_MARKER =
  /\b(?:report|proposal|specification|spec\b|memo|email|letter|press\s+release|documentation|readme|whitepaper|white\s+paper|policy\s+document|contract|prd|design\s+doc|meeting\s+notes|summary\s+report|blog\s+post|article|newsletter|resume|cover\s+letter)\b/i;

const CONVERSATION_MARKER =
  /^(?:hi|hello|hey|yo|thanks?(?:\s+you)?|thank\s+you|ok(?:ay)?|cool|nice|great|got\s+it|sure|bye|good\s*(?:morning|night|evening|afternoon)|how\s+are\s+you|what'?s\s+up)[\s!.?]*$/i;

const CONTINUATION_CUE =
  /\b(?:continue|continuing|pick\s+up\s+where|where\s+we\s+left\s+off|another\s+(?:chapter|scene|paragraph|section|installment|part)|next\s+(?:chapter|scene|section|part|paragraph)|same\s+(?:story|project|character|world|setting)|my\s+[\w-]+\s+(?:story|novel|book|project|app|codebase)|back\s+to\s+(?:my|our|the)|previous\s+(?:draft|chapter|scene|version|discussion)|earlier\s+(?:draft|we|i)|expand\s+on\s+(?:that|this|the\s+last)|rewrite\s+(?:it|that|the\s+last)|make\s+it\s+(?:darker|funnier|shorter|longer|more)\b|revise\s+(?:it|that|the\s+draft)|keep\s+going|go\s+on|as\s+discussed|like\s+before|in\s+the\s+same\s+(?:style|voice|world))\b/i;

const COMPLEX_STRUCTURE =
  /\b(?:first\b[\s\S]*\bthen\b|\band\s+then\b|\bafter\s+that\b|\bfollowed\s+by\b|\bstep\s*\d|\b(?:also|plus|as\s+well\s+as|in\s+addition)\b[\s\S]{0,120}\b(?:and|plus|also)\b)/i;

const ENUMERATION_LINE = /(?:^|\n)\s*(?:\d+[.)]|[-*•]|[a-z][.)])\s+\S/g;

const TOOL_MARKER =
  /\b(?:read\s+(?:the\s+)?(?:file|repo|codebase)|in\s+(?:the\s+)?(?:repo|repository|workspace|codebase)|run\s+(?:the\s+)?(?:tests?|command|script|build)|use\s+(?:the\s+)?(?:web|browser|search|terminal|sandbox)|latest|current\s+(?:price|news|data)|search\s+(?:the\s+)?web|download|upload|open\s+the\s+file)\b/i;

const SIMPLE_EXPLANATION_CUE =
  /\b(?:in\s+simple\s+terms|in\s+plain\s+(?:english|language)|keep\s+it\s+simple|like\s+i(?:'m|\s+am)\s+five|eli5|simply\s+put|explain\s+simply)\b/i;

const TUTORING_CUE = /\b(?:teach|tutor|step[- ]by[- ]step|walk\s+me\s+through|exercise|homework|lesson|quiz|practice\s+problem)\b/i;

const PROJECT_IMPLEMENTATION_MARKER =
  /\b(?:implement(?:ing)?\s+(?:the\s+|a\s+|this\s+)?(?:project|codebase|app|application|service)|build(?:ing)?\s+(?:the\s+)?(?:entire\s+|full\s+)?(?:project|full[- ]stack|codebase)|scaffold\s+(?:the\s+)?(?:project|codebase|repo)|set\s+up\s+(?:the\s+)?(?:project|codebase|repository))\b/i;

const SIGNAL_FAMILIES: readonly SignalFamily[] = [
  {
    intent: 'creative_writing',
    patterns: [
      { id: 'creative.deliverable', regex: CREATIVE_DELIVERABLE, weight: 4 },
      { id: 'creative.genre', regex: CREATIVE_GENRE, weight: 2 },
      { id: 'creative.verb', regex: CREATIVE_VERB, weight: 2 },
      { id: 'creative.frame', regex: CREATIVE_FRAME, weight: 1.5 },
    ],
  },
  {
    intent: 'debugging',
    patterns: [
      { id: 'debug.noun', regex: DEBUG_NOUN, weight: 3 },
      { id: 'debug.verb', regex: DEBUG_VERB, weight: 3 },
      { id: 'debug.code', regex: CODING_NOUN, weight: 1 },
    ],
  },
  {
    intent: 'coding_implementation',
    patterns: [
      { id: 'coding.noun', regex: CODING_NOUN, weight: 2 },
      { id: 'coding.verb', regex: CODING_VERB, weight: 3 },
    ],
  },
  {
    intent: 'math_problem',
    patterns: [
      { id: 'math.marker', regex: MATH_MARKER, weight: 4 },
    ],
  },
  {
    intent: 'research_investigation',
    patterns: [
      { id: 'research.marker', regex: RESEARCH_MARKER, weight: 3.5 },
      { id: 'research.tool', regex: /\b(?:latest|sources?|studies|papers|citations?|survey)\b/i, weight: 1.5 },
      { id: 'research.comparison', regex: COMPARISON_MARKER, weight: 2.5 },
    ],
  },
  {
    intent: 'explanation_tutoring',
    patterns: [
      { id: 'explain.marker', regex: EXPLAIN_MARKER, weight: 3 },
    ],
  },
  {
    intent: 'planning_brainstorming',
    patterns: [
      { id: 'planning.marker', regex: PLANNING_MARKER, weight: 3 },
    ],
  },
  {
    intent: 'data_analysis',
    patterns: [
      { id: 'data.marker', regex: DATA_MARKER, weight: 3.5 },
    ],
  },
  {
    intent: 'document_creation',
    patterns: [
      { id: 'document.marker', regex: DOCUMENT_MARKER, weight: 3 },
      { id: 'document.verb', regex: /\b(?:write|draft|prepare|create|produce)\b/i, weight: 1.5 },
    ],
  },
];

function matchSignals(text: string, family: SignalFamily): IntentSignal[] {
  const out: IntentSignal[] = [];
  for (const pattern of family.patterns) {
    const match = pattern.regex.exec(text);
    if (match) out.push({ id: pattern.id, weight: pattern.weight, evidence: match[0].slice(0, 80) });
  }
  return out;
}

function detectContinuity(text: string): TaskContinuity {
  return CONTINUATION_CUE.test(text) ? 'continuation' : 'new';
}

function estimateComplexity(text: string): TaskComplexity {
  const trimmed = text.trim();
  let score = 0;
  const sentences = trimmed.split(/[.!?]+\s+/).filter((part) => part.trim().length > 0);
  if (trimmed.length > 600) score += 2;
  else if (trimmed.length > 260) score += 1;
  if (sentences.length >= 4) score += 1;
  const enumerated = trimmed.match(ENUMERATION_LINE);
  if (enumerated && enumerated.length >= 3) score += 2;
  else if (enumerated && enumerated.length >= 2) score += 1;
  if (COMPLEX_STRUCTURE.test(trimmed) || /,\s*then\b/i.test(trimmed)) score += 1;
  // Distinct deliverable verbs: "build X, add tests, and publish it".
  const deliverableVerbs = new Set(
    (trimmed.match(/\b(?:implement|build|create|write|design|research|analy[sz]e|fix|debug|compare|plan|refactor|test|document|deliver|produce|draft|solve|explain|add|publish|deploy|migrate|update|review|evaluate|recommend|summari[sz]e|convert)\b/gi) ?? [])
      .map((verb) => verb.toLowerCase().replace(/s$/, '')),
  );
  if (deliverableVerbs.size >= 3) score += 4;
  else if (deliverableVerbs.size >= 2) score += 2;
  // A compound list attached to a deliverable ("with a client, an API and tests").
  if (/\b(?:with|including|plus)\b[^.?!]{0,100}(?:,|\band\b)[^.?!]{0,80}\b(?:and|,)\b/i.test(trimmed)) score += 1;
  if (/\b(?:and|plus|also)\b[^.?!]{0,80}\b(?:and|plus|also)\b/i.test(trimmed)) score += 1;
  if (score >= 4) return 'complex';
  if (score >= 2) return 'moderate';
  return 'simple';
}

function outputModeFor(intent: TaskIntent): TaskIntentClassification['outputMode'] {
  switch (intent) {
    case 'creative_writing':
      return 'prose';
    case 'conversation':
    case 'simple_factual_explanation':
    case 'explanation_tutoring':
      return 'conversational';
    case 'coding_implementation':
    case 'project_implementation':
    case 'debugging':
      return 'code';
    case 'document_creation':
      return 'artifact';
    default:
      return 'structured';
  }
}

function requiresToolsFor(intent: TaskIntent, text: string): boolean {
  if (TOOL_MARKER.test(text)) return true;
  return intent === 'coding_implementation'
    || intent === 'debugging'
    || intent === 'data_analysis'
    || intent === 'research_investigation';
}

function requiresVerificationFor(intent: TaskIntent, complexity: TaskComplexity): boolean {
  switch (intent) {
    case 'creative_writing':
    case 'conversation':
    case 'simple_factual_explanation':
    case 'explanation_tutoring':
    case 'planning_brainstorming':
      return false;
    case 'math_problem':
    case 'coding_implementation':
    case 'project_implementation':
    case 'debugging':
    case 'data_analysis':
    case 'explicit_command_execution':
    case 'explicit_skill_invocation':
      return true;
    case 'research_investigation':
      return true;
    case 'document_creation':
      return complexity !== 'simple';
    case 'complex_mission':
      return true;
    default:
      return false;
  }
}

/**
 * Classify the current request. Only the current user instruction is read;
 * conversation history and memory must be passed separately to continuity
 * analysis, never folded into this text by the caller.
 */
export function classifyTaskIntent(rawText: string): TaskIntentClassification {
  const text = (rawText ?? '').trim();
  const continuity = detectContinuity(text);
  const complexity = estimateComplexity(text);

  if (!text) {
    return {
      intent: 'conversation',
      confidence: 0.4,
      signals: [],
      complexity: 'simple',
      continuity: 'new',
      creative: false,
      requiresTools: false,
      requiresVerification: false,
      outputMode: 'conversational',
      singleDeliverable: true,
    };
  }

  if (CONVERSATION_MARKER.test(text) && text.length < 80) {
    return {
      intent: 'conversation',
      confidence: 0.9,
      signals: [{ id: 'conversation.greeting', weight: 4, evidence: text.slice(0, 60) }],
      complexity: 'simple',
      continuity,
      creative: false,
      requiresTools: false,
      requiresVerification: false,
      outputMode: 'conversational',
      singleDeliverable: true,
      toolsRequired: [],
      externalExecutionRequired: false,
    };
  }

  // Explicit requests take precedence over automatic classification. A user who
  // names an exact command is asking for execution, not a topic to discuss.
  const explicitSkills = extractExplicitSkillRefs(text);
  const explicitCommand = extractExplicitCommand(text);
  if (explicitCommand) {
    const signals: IntentSignal[] = [
      { id: 'explicit.command', weight: 10, evidence: explicitCommand.command.slice(0, 80) },
      ...(explicitSkills.length > 0
        ? [{ id: 'explicit.skill', weight: 6, evidence: explicitSkills.join(', ').slice(0, 80) }]
        : []),
    ];
    return {
      intent: 'explicit_command_execution',
      confidence: 0.97,
      signals,
      complexity: estimateComplexity(text),
      continuity,
      creative: false,
      requiresTools: true,
      requiresVerification: true,
      outputMode: 'structured',
      singleDeliverable: true,
      explicitCommand: explicitCommand.command,
      ...(explicitSkills.length > 0 ? { explicitSkills } : {}),
      toolsRequired: ['run_shell', 'read_file', 'write_file'],
      externalExecutionRequired: true,
    };
  }
  if (explicitSkills.length > 0) {
    const externalExecutionRequired = /\b(?:run|execute|install|command|terminal|shell)\b/i.test(text);
    return {
      intent: 'explicit_skill_invocation',
      confidence: 0.95,
      signals: [{ id: 'explicit.skill', weight: 10, evidence: explicitSkills.join(', ').slice(0, 80) }],
      complexity: estimateComplexity(text),
      continuity,
      creative: false,
      requiresTools: true,
      requiresVerification: true,
      outputMode: 'structured',
      singleDeliverable: true,
      explicitSkills,
      toolsRequired: externalExecutionRequired
        ? ['load_skill', 'read_skill_file', 'run_shell', 'read_file']
        : ['load_skill', 'read_skill_file'],
      externalExecutionRequired,
    };
  }

  const scored = SIGNAL_FAMILIES.map((family) => {
    const signals = matchSignals(text, family);
    const score = signals.reduce((sum, signal) => sum + signal.weight, 0);
    return { intent: family.intent, signals, score };
  }).sort((a, b) => b.score - a.score);

  const top = scored[0]!;
  const second = scored[1];

  // Creative intent is not displaced by incidental technical vocabulary unless
  // the technical family is clearly dominant (e.g. "debug my story generator").
  let intent: TaskIntent;
  let signals: IntentSignal[];
  let score: number;
  const creativeEntry = scored.find((entry) => entry.intent === 'creative_writing')!;
  const creativeHasDeliverable = creativeEntry.signals.some((signal) => signal.id === 'creative.deliverable');
  if (
    creativeHasDeliverable
    && creativeEntry.score >= 4
    && (top.intent === 'creative_writing' || creativeEntry.score >= top.score - 1.5)
    && !(second && second.intent === 'debugging' && second.score >= 6)
  ) {
    intent = 'creative_writing';
    signals = creativeEntry.signals;
    score = creativeEntry.score;
  } else if (top.score <= 0) {
    // A bare instruction with no family marker: treat as a direct request.
    intent = 'conversation';
    signals = [{ id: 'intent.default_direct', weight: 0.5 }];
    score = 0.5;
  } else {
    intent = top.intent;
    signals = top.signals;
    score = top.score;
  }

  // Planning vs document: a "plan" or "brainstorm" that explicitly asks for a
  // written artifact (report/proposal/spec) stays document creation only when
  // the document noun is the dominant signal; otherwise planning wins.
  if (intent === 'document_creation' && PLANNING_MARKER.test(text) && !DOCUMENT_MARKER.test(text)) {
    intent = 'planning_brainstorming';
  }

  const complexMission =
    complexity === 'complex'
    && (intent === 'coding_implementation' || intent === 'research_investigation' || intent === 'document_creation' || intent === 'data_analysis' || intent === 'complex_mission')
    && /\b(?:and\s+then|then|followed\s+by|multiple|end[- ]to[- ]end|full\s+(?:system|pipeline|platform)|across\s+(?:the\s+)?(?:repo|codebase|files|modules)|deliverables?|publish|deploy|phase\s*\d)\b/i.test(text);
  if (complexMission) intent = 'complex_mission';

  // A simple explanation is distinct from tutoring: the user asked for plain
  // language, not a lesson. Keep the scientific mechanism in the answer and
  // prevent tool/skill pipelines from firing for a self-contained fact.
  if (intent === 'explanation_tutoring' && SIMPLE_EXPLANATION_CUE.test(text) && !TUTORING_CUE.test(text)) {
    intent = 'simple_factual_explanation';
    signals = [...signals, { id: 'explain.simple', weight: 2, evidence: 'plain-language cue' }];
  }

  // Project implementation is larger than a single coding edit, but must not
  // steal explicit complex missions (those were handled above).
  if (intent === 'coding_implementation' && complexity !== 'complex' && PROJECT_IMPLEMENTATION_MARKER.test(text)) {
    intent = 'project_implementation';
    signals = [...signals, { id: 'project.marker', weight: 2, evidence: 'project-level implementation' }];
  }

  const confidence = Math.max(0.35, Math.min(0.98, 0.45 + score / 16));

  const singleDeliverable = intent === 'creative_writing'
    || intent === 'conversation'
    || intent === 'simple_factual_explanation'
    || intent === 'explanation_tutoring'
    || intent === 'math_problem'
    || intent === 'explicit_command_execution'
    || intent === 'explicit_skill_invocation'
    || (intent === 'planning_brainstorming' && complexity !== 'complex')
    || ((intent === 'coding_implementation' || intent === 'project_implementation' || intent === 'debugging' || intent === 'document_creation') && complexity !== 'complex');

  const toolsRequired: RoutingToolRequirement[] = requiresToolsFor(intent, text)
    ? ['run_shell', 'read_file', ...(intent === 'coding_implementation' || intent === 'project_implementation' ? ['write_file'] : [])]
    : [];

  return {
    intent,
    confidence,
    signals,
    complexity,
    continuity,
    creative: intent === 'creative_writing',
    requiresTools: toolsRequired.length > 0,
    requiresVerification: requiresVerificationFor(intent, complexity),
    outputMode: outputModeFor(intent),
    singleDeliverable,
    toolsRequired,
    externalExecutionRequired: TOOL_MARKER.test(text) || intent === 'explicit_command_execution',
  };
}

/**
 * True when the classifier found no intent signal and fell back to a bare
 * direct reply. Callers must not treat this fallback as a confident
 * conversational classification: an unknown instruction is not a greeting.
 */
export function isDefaultDirectClassification(classification: TaskIntentClassification): boolean {
  return classification.signals.length === 1 && classification.signals[0]?.id === 'intent.default_direct';
}

export interface RoutingOptions {
  /** Mode the user explicitly selected, if any. */
  readonly selectedMode?: 'chat' | 'agent' | 'research' | 'swarm' | null;
  /** Legacy force-swarm flag. */
  readonly forceSwarm?: boolean;
  /** Skills requested explicitly (may be supplied by the skill layer). */
  readonly explicitSkills?: readonly string[];
  readonly automaticallyConsideredSkills?: readonly string[];
  readonly selectedSkills?: readonly string[];
  readonly rejectedSkills?: readonly RejectedSkillDecision[];
  readonly capabilitiesAvailable?: readonly string[];
}

export function buildRoutingTrace(
  classification: TaskIntentClassification,
  strategy: ExecutionStrategy,
  explicit: boolean,
  reason: string,
  options: RoutingOptions = {},
): RoutingTrace {
  const explicitSkills = classification.explicitSkills ?? options.explicitSkills ?? [];
  return {
    detectedIntent: classification.intent,
    intentConfidence: classification.confidence,
    executionStrategy: strategy,
    strategyExplicit: explicit,
    reason,
    explicitSkillsRequested: [...explicitSkills],
    automaticallyConsideredSkills: [...(options.automaticallyConsideredSkills ?? [])],
    selectedSkills: [...(options.selectedSkills ?? explicitSkills)],
    rejectedSkills: [...(options.rejectedSkills ?? [])],
    toolsRequired: [...(classification.toolsRequired ?? [])],
    externalExecutionRequired: classification.externalExecutionRequired ?? classification.requiresTools,
    capabilitiesAvailable: [...(options.capabilitiesAvailable ?? [])],
    ...(classification.explicitCommand ? { explicitCommand: classification.explicitCommand } : {}),
  };
}

function decideWithTrace(
  classification: TaskIntentClassification,
  strategy: ExecutionStrategy,
  explicit: boolean,
  reason: string,
  swarmProfile: 'creative' | 'technical' | 'single',
  options: RoutingOptions,
): ExecutionRoutingDecision {
  return {
    strategy,
    explicit,
    reason,
    swarmProfile,
    intent: classification,
    trace: buildRoutingTrace(classification, strategy, explicit, reason, options),
  };
}

/**
 * Decide an execution strategy proportional to the task.
 *
 * Explicit user mode selection is preserved. Within an explicitly selected
 * Swarm, the profile is still chosen by task intent so orchestration stays
 * proportional (a creative piece gets a writer/editor pair, not a technical
 * investigation).
 */
export function recommendExecutionStrategy(
  rawText: string,
  options: RoutingOptions = {},
  classification: TaskIntentClassification = classifyTaskIntent(rawText),
): ExecutionRoutingDecision {
  const explicitMode = options.forceSwarm ? 'swarm' : options.selectedMode ?? null;

  if (explicitMode === 'swarm') {
    const swarmProfile = classification.intent === 'creative_writing'
      ? 'creative'
      : classification.singleDeliverable && classification.complexity === 'simple' && classification.intent === 'conversation'
        ? 'single'
        : 'technical';
    const reason = swarmProfile === 'creative'
      ? 'Swarm mode selected explicitly; a writer/editor pair fits this creative deliverable.'
      : 'Swarm mode selected explicitly.';
    return decideWithTrace(classification, 'swarm', true, reason, swarmProfile, options);
  }
  if (explicitMode === 'research') {
    return decideWithTrace(classification, 'research', true, 'Research mode selected explicitly.', 'single', options);
  }
  if (explicitMode === 'agent') {
    return decideWithTrace(classification, 'agent', true, 'Agent mode selected explicitly.', 'single', options);
  }
  if (explicitMode === 'chat') {
    return decideWithTrace(classification, 'direct', true, 'Chat mode selected explicitly.', 'single', options);
  }

  // Automatic routing.
  const strategy = automaticStrategy(classification);
  return decideWithTrace(
    classification,
    strategy,
    false,
    automaticReason(strategy, classification),
    strategy === 'swarm' ? 'technical' : 'single',
    options,
  );
}

function automaticStrategy(c: TaskIntentClassification): ExecutionStrategy {
  if (c.intent === 'explicit_command_execution') return 'agent';
  if (c.intent === 'explicit_skill_invocation') {
    return c.externalExecutionRequired ? 'agent' : 'direct';
  }
  if (c.intent === 'simple_factual_explanation') return 'direct';
  if (c.intent === 'creative_writing') {
    return c.complexity === 'complex' ? 'agent' : 'direct';
  }
  if (c.intent === 'conversation' || c.intent === 'explanation_tutoring' || c.intent === 'math_problem') {
    return c.complexity === 'complex' ? 'agent' : 'direct';
  }
  if (c.intent === 'project_implementation') return 'agent';
  if (c.intent === 'planning_brainstorming') {
    return c.complexity === 'complex' ? 'agent' : 'direct';
  }
  if (c.intent === 'research_investigation') {
    return 'research';
  }
  if (c.intent === 'complex_mission') return 'swarm';
  if (c.intent === 'coding_implementation' || c.intent === 'debugging' || c.intent === 'data_analysis' || c.intent === 'document_creation') {
    if (c.complexity === 'simple' && !c.requiresTools) return 'direct';
    return 'agent';
  }
  return 'direct';
}

function automaticReason(strategy: ExecutionStrategy, c: TaskIntentClassification): string {
  switch (strategy) {
    case 'direct':
      return c.intent === 'creative_writing'
        ? 'Single creative deliverable; answering directly keeps the piece coherent.'
        : c.intent === 'simple_factual_explanation'
          ? 'Self-contained factual explanation; answering directly avoids unnecessary tools or skills.'
          : `Direct answer fits a ${c.complexity} ${c.intent.replace(/_/g, ' ')} request.`;
    case 'agent':
      return `${c.intent.replace(/_/g, ' ')} task needs tools or multi-step work; Agent mode fits.`;
    case 'research':
      return 'Investigation needs evidence collection and source evaluation.';
    case 'swarm':
      return 'Multiple coupled deliverables warrant decomposition.';
  }
}

/**
 * True when a short follow-up clearly continues earlier work (used to decide
 * whether conversation continuity and project memory may be inherited).
 */
export function isContinuationRequest(text: string): boolean {
  return detectContinuity(text) === 'continuation';
}

/** Exposed for routing layers that already scored structure. */
export function classifyTask(text: string): TaskIntentClassification {
  return classifyTaskIntent(text);
}
