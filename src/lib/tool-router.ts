/**
 * Lazy tool exposure for Chat.
 *
 * Sending a full tool catalog on every chat turn costs tokens and latency for
 * turns that cannot use a tool. This decides whether the turn's *current
 * instruction* looks like it needs one. Pasted profiles, quoted text,
 * historical notes and documents are context, never tool signals.
 */

import { capabilityBearingText, resolveInteraction, segmentMessage } from '../interaction';
import { extractExplicitCommand, extractExplicitSkillRefs } from './explicit-request';

const TOOL_SIGNAL = [
  /https?:\/\/\S+/i,
  /```/,
  /\b(?:src|app|lib|test|docs)\/[\w./-]+/i,
  /\b[\w-]+\.(?:ts|tsx|js|jsx|py|md|json|css|html|txt|ya?ml|sh)\b/i,
  /\b(search|look\s*up|google|browse|fetch|download|open|read|inspect|check|verify|fact[- ]?check|cite|sources?)\b/i,
  /\b(latest|current|currently|today|tonight|yesterday|this\s+week|this\s+month|this\s+year|recent|recently|news|breaking|announced?|release[ds]?|price|pricing|cost|version|docs|documentation|changelog|score|winner|won|standings|schedule|weather|forecast|stock|earnings|tariff|election|ceo|202[4-9]|203\d)\b/i,
  /\b(who\s+(?:is|was|are|won|leads?)|when\s+(?:is|was|did|does|will)|what\s+(?:happened|is\s+the\s+latest))\b/i,
  /\b(compare|comparison|versus|vs\.?|benchmark|benchmarks)\b/i,
  /\b(run|execute|install|compile|build|test|benchmark)\b/i,
];

function isNonLiteralNoEffect(decision: ReturnType<typeof resolveInteraction>): boolean {
  return (
    decision.requestedEffect === 'none'
    && (decision.pragmatics.isHypothetical
      || decision.pragmatics.frame === 'metaphorical'
      || decision.pragmatics.frame === 'fictional'
      || decision.pragmatics.frame === 'humor'
      || decision.pragmatics.frame === 'roleplay')
  );
}

const NON_LITERAL_HYPOTHETICAL_CUE =
  /^\s*(?:if\s+(?:your|you|my|i|we|humans?|the\s+world|life)\b|imagine\b|suppose\b|pretend\b|what\s+if\b|hypothetical(?:ly)?\b)/i;

/** True when the turn's text suggests a tool could help. */
export function textWantsTools(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (extractExplicitCommand(trimmed)) return true;
  if (NON_LITERAL_HYPOTHETICAL_CUE.test(trimmed) && !/https?:\/\/\S+|```|\b(?:src|app|lib|test|docs)\/|\b(?:search|look\s*up|google|browse|fetch|open|read|inspect|verify|fact[- ]?check)\b/i.test(trimmed)) {
    return false;
  }
  return TOOL_SIGNAL.some((pattern) => pattern.test(trimmed));
}

const PLUGIN_SIGNAL =
  /\b(plugins?|extensions?|extend\s+(?:the\s+|your\s+)?(?:workspace|app|tools?)|add\s+(?:a\s+)?(?:new\s+)?tool|automate\s+(?:this|that|my))\b/i;

/** Plugin authoring is reachable without sandbox or search being on. */
export function textWantsPluginWork(text: string): boolean {
  return PLUGIN_SIGNAL.test(text);
}

const SKILL_SIGNAL =
  /\b(?:use|apply|follow|load)\s+(?:a\s+|the\s+|your\s+)?(?:expert\s+)?skills?|@[a-z0-9_-]{2,}|--skill\s|\/skill:[a-z0-9_-]+/i;

export function textWantsSkills(text: string): boolean {
  return SKILL_SIGNAL.test(text) || extractExplicitSkillRefs(text).length > 0;
}

export interface ToolExposureInput {
  agentMode: boolean;
  webSearchEnabled: boolean;
  sandboxEnabled: boolean;
  memoryEnabled?: boolean;
  hasSkills?: boolean;
  skillMatched?: boolean;
  userText: string;
}

/**
 * Whether this turn should carry tool schemas at all.
 *
 * Agent mode keeps tools for real work, while profile imports, pure context
 * pastes, and non-literal hypotheticals stay conversational even there. Chat
 * offers tools only when the current instruction signals a lookup/file, plugin
 * work, memory recall, or an applicable skill.
 */
export function shouldExposeTools(input: ToolExposureInput): boolean {
  if (input.agentMode) {
    const decision = resolveInteraction({
      text: input.userText,
      mode: 'agent',
      agentMode: true,
      memoryEnabled: input.memoryEnabled,
    });
    if (decision.communicationIntent === 'profile_import') return false;
    if (decision.communicationIntent === 'context_sharing' && decision.requestedEffect === 'none') return false;
    if (isNonLiteralNoEffect(decision)) return false;
    return true;
  }
  const segmentation = segmentMessage(input.userText);
  const decision = resolveInteraction({
    text: input.userText,
    mode: 'chat',
    agentMode: false,
    memoryEnabled: input.memoryEnabled,
  });
  if (decision.communicationIntent === 'profile_import') return false;
  if (isNonLiteralNoEffect(decision)) return false;
  const signalText = capabilityBearingText(input.userText, segmentation);
  const skillActive = Boolean(
    input.hasSkills && (input.skillMatched || textWantsSkills(signalText)),
  );
  if (!input.webSearchEnabled && !input.sandboxEnabled) {
    return textWantsPluginWork(signalText) || skillActive || decision.memoryRelevance.allowMemoryTool;
  }
  return textWantsTools(signalText) || textWantsPluginWork(signalText) || skillActive || decision.memoryRelevance.allowMemoryTool;
}
