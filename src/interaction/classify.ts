/**
 * Deterministic interaction resolution.
 *
 * Classifies the current instruction only — never pasted profile bodies,
 * historical statements or quoted text — into a typed decision with intent,
 * requested effect, execution intent and explicitness. Fast, pure, and safe
 * when uncertain: a consequential request is only routed to execution when the
 * current instruction supports it.
 */

import type { InteractionMode } from '../lib/interaction-modes';
import { parseProfileImport } from './profile-import';
import { evaluateMemoryRelevance, resolvePragmatics } from './pragmatics';
import { segmentMessage } from './segment';
import type {
  CommunicationIntent,
  ExecutionIntent,
  Explicitness,
  InteractionCapability,
  InteractionDecision,
  InteractionGoal,
  InteractionInput,
  InteractionPlanHint,
  PragmaticUnderstanding,
  RequestedEffect,
  RiskLevel,
} from './types';

const MISSION_CONTROL =
  /^\s*(?:please\s+)?(?:pause|resume|unpause|cancel|stop|abort|check|show(?: me)?|list)\b[^.!?\n]{0,40}\bmission\b|\bmission\b[^.!?\n]{0,30}\b(?:status|control)\b/i;

const MISSION_CREATE =
  /\b(?:start|create|launch|begin|kick off|spin up|make)\b[^.!?\n]{0,30}\b(?:a |new |persistent )?mission\b|\bturn (?:this|that) into (?:a |an )?mission\b/i;

const DELEGATED_DESIGN_SELECTION =
  /\b(?:select|choose|pick|decide(?:\s+on)?)\b[^.!?\n]{0,70}\b(?:design\s+system|design\s+language|style\s+system)\b|\b(?:select|choose|pick)\b[^.!?\n]{0,50}\bone\b[^.!?\n]{0,30}\b(?:from|in) the library\b|\b(?:select|choose|pick)\b[^.!?\n]{0,30}\b(?:best|most suitable|suitable|appropriate|right)\b[^.!?\n]{0,40}\b(?:design|style)\b/i;

const PLAN_REQUEST =
  /\b(?:create|make|write|draft|build|prepare|generate|outline|produce|give me|show me|lay out|put together|come up with)\b[^.!?\n]{0,40}\b(?:a |an |the )?(?:plan|roadmap|strategy|steps|approach)\b|\bplan\s+(?:out|for|how|this|the)\b|\bhow (?:would|should) (?:you|we) (?:plan|approach|structure)\b|\bwhat(?:'s| is) (?:your|the) plan\b/i;
const PLAN_EXECUTION_CONTINUATION =
  /\b(?:and|then|also)\s+(?:implement|execute|carry out|do|apply|perform|build|make the changes)\b|\b(?:implement|execute|carry out|do)\s+(?:it|that|this|the plan|them)\b|\band\s+(?:execute|perform)\s+(?:it|them|the work)\b/i;
const PLAN_EXPLANATION = /\bhow (?:does|do) (?:planning|plans|the planner|the plan)\b|\bwhy (?:does|is|do) (?:the )?planner\b/i;

const INVESTIGATION_IMPERATIVE =
  /^\s*(?:please\s+|can you\s+|could you\s+|would you\s+)?(?:investigate|inspect|examine|trace|look into|look at|look up|find(?: out)?|figure out|check|diagnose|audit|review|analy[sz]e|explore|debug|understand why|read through|go through|study|research|gather|collect)\b/i;
const INVESTIGATION_TARGET =
  /\b(?:why|what(?:'s| is) (?:happening|wrong|going on|broken|failing)|how (?:does|do|is)|fails?|failure|broken|bug|error|regression|issue|problem|code|file|repo|repository|module|function|architecture|planner|router|implementation|latest|current|news|release|notes|web|search|online|sources?|docs?|documentation|changelog)\b/i;

const ACTION_IMPERATIVE =
  /^\s*(?:please\s+|can you\s+|could you\s+|would you\s+|will you\s+|i want you to\s+|i need you to\s+|go ahead and\s+|let'?s\s+)?(implement|fix|refactor|edit|update|modify|patch|rewrite|migrate|rename|delete|remove|add|build|create|write|run|execute|deploy|install|set up|setup|configure|generate|produce|save|commit|scaffold|wire|integrate|extend|finish|complete|continue|ship|apply|change|replace|move|test|verify|document|draft)\b/i;

const CONTENT_GENERATION =
  /\b(?:write|draft|create|generate|compose|produce|give|tell|make)\b[^.!?\n]{0,40}\b(?:me\s+|us\s+)?(?:a |an |some )?(?:poem|story|essay|email|message|letter|tweet|post|caption|joke|summary|outline|list|brainstorm|ideas|example|explanation|description|name|names|suggestion|suggestions|recommendation|recommendations)\b/i;

const WORKSPACE_OBJECT =
  /\b(?:code|codebase|file|files|project|app|application|website|web app|page|component|feature|bug|issue|test|tests|suite|planner|router|memory|system|module|function|class|endpoint|api|database|schema|migration|script|build|deploy|config|plugin|tool|skill|design system|implementation|branch|repo|repository|workspace|sandbox|dependency|dependencies|architecture|auth|authentication|login|ui|frontend|backend|service|worker|queue|pipeline)\b/i;

const READ_ONLY_REQUEST =
  /\b(?:look at|read|inspect|check|review|analy[sz]e|trace|examine|investigate|diagnose|explain)\b[^.!?\n]{0,60}\b(?:this|the|that|my|our)?\s*(?:code|file|repo|repository|module|function|implementation|architecture|planner|router|diagram|config|logs?|error|failure|bug|test output)\b/i;

const EXTERNAL_SIDE_EFFECT =
  /\b(?:send|email|post|publish|deploy|tweet|message|upload|share|submit|pay|purchase|book|schedule)\b[^.!?\n]{0,50}\b(?:email|message|tweet|post|site|app|server|production|production|to production|external|webhook|api|user|customer|client|team|slack|github|pr|pull request|issue)\b|\b(?:publish|deploy|release)\s+(?:it|this|that|the\s+\w+)\b/i;

const DESTRUCTIVE =
  /\b(?:delete|drop|wipe|erase|reset|force[- ]?push|destroy|rm -rf|truncate|purge|overwrite)\b/i;

const MULTI_STEP =
  /\b(?:build|implement|migrate|refactor|rewrite|redesign|create|develop|ship|set up|scaffold|integrate|overhaul|in phases|step by step|end[- ]to[- ]end|complex|full(?:y)?)\b[^.!?\n]{0,60}\b(?:app|application|website|system|feature|service|project|plan|changes|phases|steps|architecture|pipeline|workflow|implementation)\b|\b(?:in phases|phase by phase|step by step|multi[- ]step)\b|\b(?:these|those|the following|multiple|several|all(?: the)?)\s+(?:changes|items|steps|tasks|improvements|features|requirements)\b/i;

const CONTINUATION_ACTION =
  /\bcontinue\b[^.!?\n]{0,60}\b(?:implementation|work|task|project|feature|building|fixing|migration|refactor|unfinished|remaining|where (?:you|we) left off)\b|\b(?:resume|finish|complete|carry on with)\b[^.!?\n]{0,50}\b(?:implementation|work|task|project|feature|unfinished|remaining|building|fixing)\b/i;

const BRAINSTORMING =
  /\b(?:brainstorm|ideas?|what could we (?:improve|change|do|build)|what do you think (?:about|of)|thoughts (?:on|about)|let'?s (?:think|explore|discuss|talk (?:about|through))|can we discuss|(?:could|should) we discuss|how might we|what if we|maybe we (?:should|could)|perhaps we|we could|explore options|options for|what are the options|trade[- ]?offs)\b/i;

const RECOMMENDATION =
  /\b(?:recommend|recommendation|which (?:approach|option|way|tool|library|framework|method|one|design system)\b[^.!?\n]{0,40}\b(?:would|should|do|to|is best|is better)|what (?:approach )?would you (?:choose|take|pick|use|recommend)|which would you|what would you (?:choose|recommend|do|pick)|what(?:'s| is) the best|advise|suggest (?:a|an|the|which)|help me choose|help me decide)\b/i;
const RECOMMENDATION_FOR_DESIGN = /\b(?:recommend|suggest)\b[^.!?\n]{0,40}\bdesign system\b/i;

const COMPARISON =
  /\b(?:compare|comparison|versus|vs\.?|differences? between|pros and cons|which is better)\b/i;

const CRITIQUE =
  /\b(?:critique|what(?:'s| is) wrong with|find (?:problems|issues|flaws)|review (?:this|the|my)|give me feedback|feedback on|tear (?:this|it) apart|evaluate)\b/i;

const EXPLANATION =
  /^\s*(?:please\s+)?(?:explain|describe|define|what (?:is|are|does|do|did)|how (?:does|do|did|can|should)|why (?:is|are|does|do|did)|when (?:should|do)|where (?:is|does)|who (?:is|are))\b/i;

const QUESTION_END = /\?\s*$/;

const CONVERSATION =
  /^\s*(?:hi|hello|hey|yo|good (?:morning|afternoon|evening)|how are you|how(?:'s| is) it going|thanks?(?: you)?|thank you|cheers|ok(?:ay)?|cool|nice|great|got it|sure|alright|let'?s talk(?: about something)?|let'?s chat|can we just talk|talk to me|tell me something|good ?night|bye|see you)\b[^.!?\n]{0,80}[.!?]*\s*$/i;

const HEDGE = /^\s*(?:maybe|perhaps|possibly|i guess|sort of|kind of|might|we might|should we|do you think we should|what about)\b/i;

const FOLLOW_UP = /^\s*(?:continue|go on|keep going|proceed|carry on|do it|do that|yes do it|yes,? please|go ahead|and then|next)\b/i;

const DELIVERABLE =
  /\b(?:report|document|doc|file|script|app|application|website|page|component|feature|fix|tests?|plan|implementation|summary|readme|migration|endpoint|api|refactor|design)\b/gi;

const PROJECT_NAME =
  /\b(?:from|in|for)\s+(?:our|my|the)\s+(?:existing\s+|current\s+)?(?:project|repo|repository|codebase|workspace)\s+(?:called\s+|named\s+)?["']?([A-Z][\w.-]*|[a-z][\w-]*\.[a-z]+)["']?|\bcontinue\b[^.!?\n]{0,80}\bfrom\s+([A-Z][\w.-]+)\b/i;

function capMode(mode: InteractionMode | undefined, agentMode: boolean | undefined): InteractionMode {
  if (mode) return mode;
  return agentMode ? 'agent' : 'chat';
}

interface ClauseResult {
  intent: CommunicationIntent;
  effect: RequestedEffect;
  execution: ExecutionIntent;
  explicitness: Explicitness;
  confidence: number;
  reason: string;
  planning: InteractionPlanHint;
  capabilities: InteractionCapability[];
  secondary: InteractionGoal[];
}

function emptyResult(
  intent: CommunicationIntent,
  reason: string,
  options: Partial<ClauseResult> = {},
): ClauseResult {
  return {
    intent,
    effect: 'none',
    execution: 'direct_response',
    explicitness: 'not_requested',
    confidence: 0.82,
    reason,
    planning: { required: false, planOnly: false },
    capabilities: [],
    secondary: [],
    ...options,
  };
}

function detectModeExecution(mode: InteractionMode): ExecutionIntent | null {
  if (mode === 'research') return 'research';
  if (mode === 'swarm') return 'swarm';
  return null;
}

function classifyClause(text: string, isWholeMessage: boolean): ClauseResult {
  const trimmed = text.trim();
  if (!trimmed) return emptyResult('conversation', 'Empty message.', { confidence: 0.5 });

  if (MISSION_CONTROL.test(trimmed)) {
    const creating = MISSION_CREATE.test(trimmed);
    return emptyResult(creating ? 'action' : 'mission_control', creating ? 'The user asked to create a mission.' : 'The user is controlling an existing mission.', {
      effect: creating ? 'persistent_mission' : 'none',
      execution: 'mission_orchestration',
      explicitness: 'explicit',
      confidence: 0.9,
      capabilities: ['mission'],
      planning: { required: false, planOnly: false },
    });
  }

  if (RECOMMENDATION_FOR_DESIGN.test(trimmed) && !/\b(?:choose|select|pick|apply)\b/i.test(trimmed)) {
    return emptyResult('recommendation', 'The user asked for a design-system recommendation, not a selection.', {
      explicitness: 'explicit',
      confidence: 0.86,
      capabilities: ['design'],
    });
  }

  if (DELEGATED_DESIGN_SELECTION.test(trimmed)) {
    const buildingUi = /\b(?:build|create|redesign|restyle|implement|make)\b[^.!?\n]{0,50}\b(?:website|web app|app|page|dashboard|interface|ui|frontend|landing|component)\b/i.test(trimmed);
    return emptyResult('action', 'The user delegated choosing and applying a design system.', {
      effect: buildingUi ? 'workspace_mutation' : 'none',
      execution: buildingUi ? 'bounded_action' : 'direct_response',
      explicitness: 'delegated',
      confidence: 0.9,
      capabilities: ['design'],
      planning: { required: false, planOnly: false },
    });
  }

  if (PLAN_EXPLANATION.test(trimmed)) {
    return emptyResult('explanation', 'The user asked how planning works.', {
      explicitness: 'explicit', confidence: 0.88,
    });
  }

  if (PLAN_REQUEST.test(trimmed)) {
    const continuesToExecute = PLAN_EXECUTION_CONTINUATION.test(trimmed)
      || /\bimplement (?:these|this|the)\b/i.test(trimmed)
      || /\band (?:build|implement|execute|do)\b/i.test(trimmed);
    if (!continuesToExecute) {
      return emptyResult('planning', 'The user asked for a plan only.', {
        effect: 'none',
        execution: 'direct_response',
        explicitness: 'explicit',
        confidence: 0.9,
        capabilities: ['planning'],
        planning: { required: true, planOnly: true },
      });
    }
    const multi = MULTI_STEP.test(trimmed);
    return emptyResult('action', 'The user asked for a plan and its execution.', {
      effect: 'workspace_mutation',
      execution: multi ? 'multi_step_agent' : 'bounded_action',
      explicitness: 'explicit',
      confidence: 0.86,
      capabilities: ['planning'],
      planning: { required: true, planOnly: false },
    });
  }

  if (EXTERNAL_SIDE_EFFECT.test(trimmed) && ACTION_IMPERATIVE.test(trimmed)) {
    return emptyResult('action', 'The user requested an external side effect.', {
      effect: 'external_side_effect',
      execution: MULTI_STEP.test(trimmed) ? 'multi_step_agent' : 'bounded_action',
      explicitness: 'explicit',
      confidence: 0.86,
      capabilities: ['web'],
    });
  }

  if (CONTINUATION_ACTION.test(trimmed)) {
    const investigation = /\b(?:review|inspect|investigate)\b/i.test(trimmed);
    return emptyResult(investigation ? 'read_only_investigation' : 'action', investigation
      ? 'The user asked to continue by reviewing the existing work.'
      : 'The user asked to continue an existing implementation.', {
      effect: investigation ? 'read_only' : 'workspace_mutation',
      execution: investigation ? 'read_only_investigation' : 'multi_step_agent',
      explicitness: 'implied',
      confidence: 0.82,
      capabilities: ['files', 'code', 'planning'],
      planning: { required: true, planOnly: false },
    });
  }

  if (INVESTIGATION_IMPERATIVE.test(trimmed) && INVESTIGATION_TARGET.test(trimmed)) {
    return emptyResult('read_only_investigation', 'The user asked for a read-only investigation.', {
      effect: 'read_only',
      execution: 'read_only_investigation',
      explicitness: 'explicit',
      confidence: 0.86,
      capabilities: ['files', 'code', 'web'],
    });
  }

  if (READ_ONLY_REQUEST.test(trimmed) && !/\b(?:fix|implement|change|update|edit|refactor|rewrite)\b/i.test(trimmed.replace(/\brefactor\b[^.!?\n]{0,20}\bplan\b/gi, ''))) {
    return emptyResult('read_only_investigation', 'The user asked to inspect or review existing material without changing it.', {
      effect: 'read_only',
      execution: 'read_only_investigation',
      explicitness: 'explicit',
      confidence: 0.8,
      capabilities: ['files', 'code'],
    });
  }

  if (CONTENT_GENERATION.test(trimmed) && !/\b(?:file|code|app|website|component|project|system|feature|test|script|plugin)\b/i.test(trimmed)) {
    return emptyResult('action', 'The user asked for generated content, not a workspace change.', {
      effect: 'none',
      execution: 'direct_response',
      explicitness: 'explicit',
      confidence: 0.84,
    });
  }

  if (ACTION_IMPERATIVE.test(trimmed)) {
    const hasWorkspaceObject = WORKSPACE_OBJECT.test(trimmed);
    const hasCodeOrSystemWord = /\b(?:code|file|project|app|application|website|page|component|feature|bug|test|planner|router|memory|system|module|function|endpoint|api|database|schema|migration|script|config|plugin|tool|skill|implementation|architecture|auth|authentication|ui|frontend|backend|service|worker|queue|pipeline|design system|sandbox|dependency|dependencies|changes)\b/i.test(trimmed);
    const actionVerb = /\b(?:implement|fix|refactor|edit|update|modify|patch|rewrite|migrate|rename|delete|remove|add|build|create|write|run|execute|deploy|install|set up|setup|configure|generate|produce|save|commit|scaffold|wire|integrate|extend|finish|complete|continue|ship|apply|change|replace|move|test|verify|document|draft)\b/i.test(trimmed);
    if (!actionVerb) return emptyResult('conversation', 'No actionable request found.');
    const explicitChange = hasWorkspaceObject || hasCodeOrSystemWord || /\b(?:fix|implement|refactor|deploy|install|run|execute|delete|remove|migrate|commit|ship|test|verify)\b/i.test(trimmed);
    if (!explicitChange) {
      return emptyResult('conversation', 'The message is not a workspace action request.');
    }
    const multi = MULTI_STEP.test(trimmed);
    const destructive = DESTRUCTIVE.test(trimmed);
    return emptyResult('action', destructive
      ? 'The user requested a destructive workspace change.'
      : multi
        ? 'The user requested multi-step implementation work.'
        : 'The user requested a bounded workspace action.', {
      effect: 'workspace_mutation',
      execution: multi ? 'multi_step_agent' : 'bounded_action',
      explicitness: 'explicit',
      confidence: 0.88,
      capabilities: ['files', 'code', ...(multi ? ['planning' as const] : [])],
      planning: { required: multi, planOnly: false },
    });
  }

  // Questions and hedged discussion before conversation, so "Maybe we should
  // change the architecture" stays a discussion instead of a command.
  if (HEDGE.test(trimmed) || QUESTION_END.test(trimmed)) {
    if (BRAINSTORMING.test(trimmed) || HEDGE.test(trimmed)) {
      return emptyResult('brainstorming', 'The user is exploring an idea, not requesting a change.', {
        explicitness: HEDGE.test(trimmed) ? 'ambiguous' : 'explicit',
        confidence: 0.82,
        capabilities: [],
      });
    }
    if (RECOMMENDATION.test(trimmed)) {
      return emptyResult('recommendation', 'The user asked for a recommendation.', {
        explicitness: 'explicit', confidence: 0.88,
      });
    }
    if (COMPARISON.test(trimmed)) {
      return emptyResult('comparison', 'The user asked for a comparison.', {
        explicitness: 'explicit', confidence: 0.88,
      });
    }
    if (CRITIQUE.test(trimmed)) {
      return emptyResult('critique', 'The user asked for a critique.', {
        explicitness: 'explicit', confidence: 0.85,
      });
    }
    if (EXPLANATION.test(trimmed)) {
      return emptyResult('explanation', 'The user asked for an explanation.', {
        explicitness: 'explicit', confidence: 0.9,
      });
    }
    return emptyResult('inquiry', 'The user asked a question.', {
      explicitness: 'explicit', confidence: 0.8,
    });
  }

  if (BRAINSTORMING.test(trimmed)) {
    return emptyResult('brainstorming', 'The user is brainstorming.', { explicitness: 'explicit', confidence: 0.84 });
  }
  if (RECOMMENDATION.test(trimmed)) {
    return emptyResult('recommendation', 'The user asked for a recommendation.', { explicitness: 'explicit', confidence: 0.88 });
  }
  if (COMPARISON.test(trimmed)) {
    return emptyResult('comparison', 'The user asked for a comparison.', { explicitness: 'explicit', confidence: 0.88 });
  }
  if (CRITIQUE.test(trimmed)) {
    return emptyResult('critique', 'The user asked for a critique or feedback.', { explicitness: 'explicit', confidence: 0.82 });
  }
  if (EXPLANATION.test(trimmed)) {
    return emptyResult('explanation', 'The user asked for an explanation.', { explicitness: 'explicit', confidence: 0.9 });
  }
  if (CONVERSATION.test(trimmed)) {
    return emptyResult('conversation', 'The user is making ordinary conversation.', { explicitness: 'not_requested', confidence: 0.9 });
  }
  if (isWholeMessage && CONTINUATION_ACTION.test(trimmed)) {
    return emptyResult('follow_up', 'The user is continuing previous work.', {
      effect: 'workspace_mutation', execution: 'bounded_action', explicitness: 'implied', confidence: 0.75,
    });
  }
  if (isWholeMessage && FOLLOW_UP.test(trimmed)) {
    return emptyResult('follow_up', 'The user is following up on the previous turn.', {
      explicitness: 'implied', confidence: 0.7,
    });
  }
  if (isWholeMessage && QUESTION_END.test(trimmed)) {
    return emptyResult('inquiry', 'The user asked a question.', { explicitness: 'explicit', confidence: 0.75 });
  }
  if (isWholeMessage && /\b(?:built|worked on|used to|previously|once)\b/i.test(trimmed)) {
    return emptyResult('context_sharing', 'The user is sharing background information.', { explicitness: 'not_requested', confidence: 0.78 });
  }
  return emptyResult('conversation', 'No execution request found; answering conversationally.', {
    explicitness: 'ambiguous',
    confidence: 0.6,
  });
}

function splitClauses(text: string): string[] {
  const clauses: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    // Split "review this plan and implement the items" only at a second
    // imperative, never at a noun phrase like "build and test a page".
    const parts = trimmed.split(/\s+(?:and|then)\s+(?=(?:please\s+)?(?:implement|fix|build|create|run|execute|deploy|add|update|refactor|investigate|inspect|review|analy[sz]e|write|apply|test|verify|ship)\b)/i);
    for (const part of parts) {
      const clean = part.trim();
      if (clean.length > 1) clauses.push(clean);
    }
  }
  return clauses;
}

const PRIMARY_PRIORITY: Record<CommunicationIntent, number> = {
  action: 100,
  mission_control: 95,
  planning: 90,
  read_only_investigation: 80,
  follow_up: 60,
  critique: 50,
  recommendation: 45,
  comparison: 40,
  brainstorming: 35,
  explanation: 30,
  inquiry: 25,
  profile_import: 20,
  context_sharing: 15,
  conversation: 10,
};

function riskFor(effect: RequestedEffect, text: string): RiskLevel {
  if (effect === 'external_side_effect' || DESTRUCTIVE.test(text)) return 'high';
  if (effect === 'workspace_mutation' || effect === 'persistent_mission') return 'medium';
  return 'low';
}

function capabilitiesFor(
  clause: ClauseResult,
  text: string,
  pragmatics: PragmaticUnderstanding,
  memoryShouldRecall: boolean,
): InteractionCapability[] {
  const caps = new Set<InteractionCapability>(clause.capabilities);
  if (memoryShouldRecall) caps.add('memory');
  else caps.delete('memory');

  // Non-literal hypotheticals and social prompts should not trigger web/design/skill
  // lookups merely because they contain words like "currently", "remember", or "game".
  if (pragmatics.isHypothetical || pragmatics.frame === 'metaphorical' || pragmatics.frame === 'humor' || pragmatics.frame === 'fictional' || pragmatics.frame === 'roleplay') {
    caps.delete('web');
    return [...caps];
  }
  if (/\b(?:latest|news|today|web|search|online|look ?up|research|sources?|cite)\b/i.test(text)) caps.add('web');
  if (/\b(?:current(?:ly)?)\b/i.test(text) && !/\b(?:my|our|your|am i|are you|level|chapter|life)\b/i.test(text)) caps.add('web');
  if (/\b(?:design system|style|ui|ux|frontend|landing|dashboard|interface|page|website|component|theme)\b/i.test(text)) caps.add('design');
  if (/\b(?:skill|expert|workflow|guidelines?)\b/i.test(text)) caps.add('skills');
  return [...caps];
}

function collectDeliverables(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(DELIVERABLE)) found.add(match[0].toLowerCase());
  return [...found].slice(0, 6);
}

function collectConstraints(text: string): string[] {
  const out: string[] = [];
  const patterns: Array<[RegExp, string]> = [
    [/\b(?:do not|don'?t|never|without)\s+(?:use|include|change|touch|modify|create)[^.!?\n]{0,80}/i, 'negative constraint'],
    [/\b(?:only|just)\s+(?:read|explain|answer|tell|show|review)[^.!?\n]{0,60}/i, 'read-only constraint'],
    [/\bkeep\s+(?:our|my|the)\s+[^.!?\n]{0,60}/i, 'preserve constraint'],
  ];
  for (const [pattern, label] of patterns) {
    const match = pattern.exec(text);
    if (match) out.push(`${label}: ${match[0].trim()}`);
  }
  return out.slice(0, 4);
}

/**
 * Resolve one incoming user turn into an inspectable interaction decision.
 */
export function resolveInteraction(input: InteractionInput): InteractionDecision {
  const raw = input.text ?? '';
  const mode = capMode(input.mode, input.agentMode);
  const agentMode = input.agentMode === true || mode === 'agent';
  const segmentation = segmentMessage(raw);
  const instructionText = segmentation.currentInstructionText;

  const hasReferenceOnly = !instructionText && segmentation.segments.some((segment) => segment.isReferenceData);
  const pragmaticsText = instructionText || (segmentation.profileImport ? '' : raw);
  const pragmatics = resolvePragmatics({
    text: pragmaticsText,
    recentUserTexts: input.recentUserTexts,
    hasQuotedOrReferenceOnly: hasReferenceOnly,
  });

  const baseDecision = (
    result: ClauseResult,
    extra: Partial<InteractionDecision> = {},
  ): InteractionDecision => {
    const planOnly = result.planning.planOnly;
    const isConversation = result.effect === 'none' && result.execution === 'direct_response';
    const isProfileImport = result.intent === 'profile_import' || Boolean(extra.profileImport);
    const memoryRelevance = evaluateMemoryRelevance({
      text: pragmaticsText || raw,
      mode,
      pragmatics,
      communicationIntent: result.intent,
      requestedEffect: result.effect,
      memoryEnabled: input.memoryEnabled,
      incognito: input.incognito,
      recentUserTexts: input.recentUserTexts,
      isProfileImport,
    });
    const canComputeDesign = !pragmatics.isHypothetical
      && (result.capabilities.includes('design') || (result.intent === 'action' && /\bdesign system\b/i.test(instructionText)));
    const missingProject = /\b(?:existing|current|our|my)\s+(?:project|repo|repository|codebase)\b/i.test(instructionText)
      && !PROJECT_NAME.test(instructionText);
    const ambiguities: string[] = [];
    if (result.explicitness === 'ambiguous' && !pragmatics.isNonLiteral && pragmatics.socialPrompt === 'none') {
      ambiguities.push('The request is hedged; treated as discussion, not a command.');
    }
    if (missingProject && (result.intent === 'action' || result.intent === 'follow_up')) {
      ambiguities.push('The user referred to an existing project without naming it; workspace context must resolve it before acting.');
    }
    const plan: InteractionPlanHint = {
      required: result.planning.required,
      planOnly,
    };
    const capabilities = capabilitiesFor(result, instructionText || raw, pragmatics, memoryRelevance.shouldRecall);
    if (canComputeDesign) capabilities.push('design');
    return {
      communicationIntent: result.intent,
      requestedEffect: result.effect,
      executionIntent: result.execution,
      explicitness: result.explicitness,
      summary: result.reason,
      mode,
      agentMode,
      confidence: result.confidence,
      reason: result.reason,
      risk: riskFor(result.effect, instructionText || raw),
      segments: segmentation.segments,
      currentInstructionText: instructionText,
      secondaryGoals: result.secondary,
      requiredCapabilities: [...new Set(capabilities)],
      deliverables: pragmatics.isHypothetical ? [] : collectDeliverables(instructionText),
      constraints: collectConstraints(instructionText),
      ...(missingProject ? {} : {}),
      plan,
      ambiguities,
      isConversation,
      pragmatics,
      memoryRelevance,
      ...extra,
    };
  };

  // 1. An imported profile is context, never a command list.
  if (segmentation.profileImport) {
    const explicitImport = /\b(?:remember|save|store|import|memori[sz]e|learn from|keep (?:this|these)|note (?:this|these)|add (?:this|these) to (?:my )?memory)\b/i.test(instructionText)
      || !segmentation.contextOnly;
    const items = parseProfileImport(segmentation.referenceText || raw);
    const trailingInstruction = segmentation.contextOnly ? '' : instructionText;
    // Only an explicit trailing instruction can ask for more than import.
    const trailing = trailingInstruction && /\b(?:implement|build|create|fix|run|deploy|write|edit|generate|execute)\b/i.test(trailingInstruction)
      && !/\b(?:remember|save|store|import|memori[sz]e|keep|note|record)\b/i.test(trailingInstruction)
      ? classifyClause(trailingInstruction, false)
      : null;
    if (trailing && trailing.effect !== 'none') {
      return baseDecision(trailing, {
        profileImport: { detected: true, sourceLabel: segmentation.profileSourceLabel ?? 'user-supplied profile', items: items.items, skipped: items.skipped },
      });
    }
    return baseDecision(
      emptyResult('profile_import', explicitImport
        ? 'The user shared a personal profile to import as background memory, not as instructions.'
        : 'The user shared a personal profile as context; no task was requested.', {
        explicitness: explicitImport ? 'explicit' : 'not_requested',
        confidence: 0.93,
        capabilities: ['memory'],
      }),
      {
        profileImport: {
          detected: true,
          sourceLabel: segmentation.profileSourceLabel ?? 'user-supplied profile',
          items: items.items,
          skipped: items.skipped,
        },
        requiredCapabilities: ['memory'],
      },
    );
  }

  // 2. Pasted reference material with no instruction: context sharing.
  if (!instructionText && segmentation.segments.some((segment) => segment.isReferenceData)) {
    const hasDelegated = segmentation.delegatedText.length > 0;
    if (!hasDelegated) {
      return baseDecision(emptyResult('context_sharing', 'The user supplied reference material without an instruction.', {
        explicitness: 'not_requested',
        confidence: 0.84,
      }));
    }
  }

  // 3. Historical self-description alone is context, not a plugin or build order.
  if (
    segmentation.segments.length > 0
    && segmentation.segments.every((segment) => segment.type === 'historical_note' || !segment.isCurrentInstruction)
  ) {
    return baseDecision(emptyResult('context_sharing', 'The user shared historical background, not a current request.', {
      explicitness: 'not_requested',
      confidence: 0.86,
    }));
  }

  // 4. Non-literal hypothetical, metaphorical, or playful frames never become workspace actions.
  if (
    pragmatics.isHypothetical
    || pragmatics.frame === 'metaphorical'
    || pragmatics.frame === 'fictional'
    || pragmatics.frame === 'roleplay'
  ) {
    return baseDecision(
      emptyResult(
        pragmatics.speechActs.includes('advice_seeking') ? 'recommendation' : 'conversation',
        pragmatics.reason,
        {
          effect: 'none',
          execution: 'direct_response',
          explicitness: 'not_requested',
          confidence: pragmatics.confidence,
        },
      ),
    );
  }

  const classifiedText = instructionText || raw;
  const clauses = splitClauses(classifiedText);

  if (clauses.length === 0) {
    return baseDecision(emptyResult('conversation', 'No instruction found; answering conversationally.', {
      explicitness: 'ambiguous', confidence: 0.55,
    }));
  }

  const results = clauses.map((clause) => ({ clause, result: classifyClause(clause, clauses.length === 1) }));
  const ranked = [...results].sort((a, b) => PRIMARY_PRIORITY[b.result.intent] - PRIMARY_PRIORITY[a.result.intent]);
  const primary = ranked[0]!;
  const secondaryGoals: InteractionGoal[] = ranked
    .slice(1)
    .filter((entry) => entry.result.intent !== primary.result.intent || entry.result.effect !== primary.result.effect)
    .map((entry) => ({
      communicationIntent: entry.result.intent,
      requestedEffect: entry.result.effect,
      executionIntent: entry.result.execution,
      explicitness: entry.result.explicitness,
      summary: entry.clause.slice(0, 160),
    }));

  // The selected mode is a ceiling, not intent. Research and Swarm own their
  // engine; the interaction decides whether ordinary Chat/Agent is a task.
  const modeExecution = detectModeExecution(mode);
  if (modeExecution && primary.result.intent !== 'conversation' && primary.result.execution !== 'direct_response') {
    primary.result = {
      ...primary.result,
      execution: modeExecution,
    };
  }

  // Planning only: an explicit plan request without execution stays plan-only
  // even when the primary clause also touches investigation verbs.
  const planOnlyClause = results.find((entry) => entry.result.planning.planOnly);
  if (planOnlyClause && !results.some((entry) => entry.result.intent === 'action' && entry.result.effect !== 'none')) {
    primary.result = planOnlyClause.result;
  }

  // An explicit action always outranks an accompanying review clause; the
  // review becomes a secondary goal.
  const decision = baseDecision(primary.result, {
    secondaryGoals,
  });
  return decision;
}

export function isActionableDecision(decision: InteractionDecision): boolean {
  return decision.executionIntent !== 'none' && decision.executionIntent !== 'direct_response';
}

export function isConsequentialDecision(decision: InteractionDecision): boolean {
  return decision.requestedEffect === 'workspace_mutation'
    || decision.requestedEffect === 'external_side_effect'
    || decision.requestedEffect === 'persistent_mission';
}
