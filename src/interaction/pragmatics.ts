/**
 * Conversational pragmatics, perspective resolution, and memory abstention.
 *
 * Pure, deterministic layer inside Interaction Intelligence. Interprets the
 * whole utterance — speech acts, communicative purpose, non-literal framing,
 * speaker/referent perspective, and whether personal memory would materially
 * help — before memory recall, tool exposure, or task initialization run.
 */

import type { InteractionMode } from '../lib/interaction-modes';
import type {
  CommunicationIntent,
  ConversationalFrame,
  ConversationalPurpose,
  EmotionalTone,
  ExpectedResponseBehavior,
  MemoryRelevanceDecision,
  PerspectiveReferent,
  PerspectiveResolution,
  PragmaticUnderstanding,
  PronounReference,
  RequestedEffect,
  SocialPromptKind,
  SpeechAct,
} from './types';

// Non-literal and hypothetical framing cues evaluated over the whole utterance.
const HYPOTHETICAL_CLAUSE =
  /\b(?:if (?:your|you|my|i|we|they|humans?|everyone|the world|life|time|gravity|internet|history)\b[^.?\n]{0,80}\b(?:were|was|had|could|would|might|didn'?t|did not|stopped|became|turned into|disappeared)|imagine (?:if |that |you |we |a |living )?|suppose (?:we |you |i |that |there )?|what if\b|what happens if\b|what would (?:happen|you|we|i|it)\b|in a world where\b|hypothetical(?:ly)?\b|if i were starting over\b|if you were (?:in my|me|a |an |human|alive|the)\b|if your\b[^.?\n]{0,60}\bwere\b)/i;

const METAPHORICAL_CUE =
  /\b(?:were a (?:video ?game|movie|book|song|chapter|season|rpg|board ?game|animal|city|weather|food|genre|character|planet)|what (?:level|chapter|season|genre|character|boss|npc|quest|title|soundtrack|arc) (?:are you|would you|am i|is (?:your|my) life)|life (?:as|like|is|were) a\b|metaphor(?:ically)?|figurative(?:ly)?|spirit animal|theme song)\b/i;

const FICTIONAL_CUE =
  /\b(?:in (?:a|the) (?:story|novel|sci-fi|fantasy|fictional|universe|lore|game world)|fictional|alternate universe|time travel(?:er)?|superpower|aliens?|zombies?|dragons?|magic|teleport)\b/i;

const ANALOGY_CUE =
  /\b(?:is (?:just )?like|similar to how|think of it as|by analogy|analogous to|like a\b[^.?\n]{0,30}\bfor\b|eli5|explain like i'?m)\b/i;

const SARCASM_CUE =
  /\b(?:oh great|yeah right|sure thing|totally worked|love when|thanks a lot|just brilliant|wonderful,? another|as if that)\b|\/s\b/i;

const HUMOR_CUE =
  /\b(?:haha|lol|lmao|rofl|jk|just kidding|kidding|joke|funny|hilarious|teasing|roast|dad joke|pun)\b|[\u{1F602}\u{1F923}\u{1F604}\u{1F605}\u{1F606}\u{1F609}\u{1F61C}\u{1F60F}]/u;

const RHETORICAL_CUE =
  /\b(?:why is it always|isn'?t it funny how|who even|what even is|how is that even|don'?t you hate when|ever notice how|can you believe)\b/i;

const ROLEPLAY_CUE =
  /\b(?:roleplay|pretend (?:to be|you'?re|you are)|act as|in character|stay in character|you are now a)\b/i;

// Explicit user-memory requests. These require user-directed intent, never a lone "what" or "current".
const EXPLICIT_MEMORY_LOOKUP =
  /\b(?:what do you (?:know|remember)|do you (?:know|remember)|tell me what you (?:know|remember)|show (?:me )?(?:my|what you) (?:memories|remember|stored)|based on (?:everything |all |what )?(?:you know|your memory|my (?:history|profile|notes|memories))|from (?:our|my) (?:past|previous|earlier|last) (?:conversations?|chats?|sessions?|discussions?)|remember when (?:i|we)|what did (?:i|we) (?:say|talk about|discuss|decide|agree)|what was i working on|what have i been working on|what am i working on|my (?:previous|earlier|stored|saved) (?:projects?|preferences?|goals?|notes?|memories|context)|what have you learned about me|what('s| is) in my memory|list my memories)\b/i;

const MEMORY_INSPECTION_CUE =
  /\b(?:what do you (?:know|remember)|show (?:me )?(?:my |your )?(?:stored |saved )?memor(?:y|ies)|what('s| is) in my memory|list my memories|what have you learned about me|memory (?:summary|audit|inspection|status)|did you check (?:my )?memory)\b/i;

const PROJECT_CONTINUATION_CUE =
  /\b(?:continue (?:our|my|the|from)|pick up where (?:we|i) left off|back to (?:our|my|the)|resume (?:our|my|the)|last (?:week|month|time|session)|earlier (?:we|i)|previous (?:discussion|conversation|session|chat|project|work)|remember (?:my|our|that))\b/i;

/**
 * A new standalone creative request ("write a sci-fi opening hook"). It is not
 * a question about the user, so personal/project memory is unnecessary and
 * could contaminate the piece. Continuations ("continue my story") are
 * handled by PROJECT_CONTINUATION_CUE above and still recall canon.
 */
const CREATIVE_WRITING_REQUEST =
  /\b(?:write|draft|compose|craft|imagine|narrate)\b[^.?!\n]{0,80}\b(?:story|poem|poetry|sonnet|haiku|lyrics?|fiction|novel|chapter|prologue|epilogue|opening|hook|scene|screenplay|monologue|dialogue|narrative|flash\s+fiction|fable|myth|legend|character|sci[- ]?fi|mystery|fantasy|thriller|horror|romance)\b|\b(?:short\s+story|opening\s+hook|creative\s+writing)\b/i;

const USER_PERSONAL_STATE_QUERY =
  /\b(?:what|which|who|where|when|how)\b[^.?\n]{0,50}\b(?:(?:i|we) (?:use|prefer|like|dislike|work on|worked on|own|built|decided|chose|said|asked|need to stay on|should (?:i|we) (?:cook|eat|use|pick|choose))|(?:this|the|my|our) (?:project|app|repo|service|module|workspace) (?:should )?(?:use|uses|need|needs|run|runs)|my (?:projects?|preferences?|goals?|stack|setup|workflow|tabs|indentation|commit messages?|package manager|database|editor|diet|schedule|notes?|team|role|constraints?|node version))\b|\bdo i (?:like|prefer|enjoy|use|have|dislike)\b|\bam i (?:working on|using|supposed to)\b|\bwhich (?:package manager|database|framework|language|tool|stack) should\b/i;

const GENERAL_SELF_CONTAINED_QUESTION =
  /^\s*(?:what (?:is|are) (?:a|an|the) (?!project|level i|chapter i|goal i|preference i|stack i|database i|package manager i)|define |explain (?:how|what|why) (?!i |my |we |our )|how (?:does|do) (?!i |my |we |our )|why (?:is|are|do|does) (?!i |my |we |our )|who (?:is|was|invented|wrote|discovered) (?!i |my |we |our )|when (?:did|was) (?!i |we |my |our ))/i;

const ASSISTANT_NATURE_QUERY =
  /\b(?:what (?:do you think|are you) about yourself|who are you|what (?:model|assistant) are you|tell me about yourself|describe yourself|do you have (?:feelings|emotions|memories|a body|a life|consciousness)|what is it like to be (?:you|an ai))\b/i;

const OPINION_PROMPT =
  /\b(?:what do you think|your thoughts|your take|your opinion|how do you feel about|do you agree|hot take|honest opinion|what would you (?:say|think|pick|do|choose|recommend)|which do you prefer)\b/i;

const ICEBREAKER_CUE =
  /\b(?:two truths and a lie|would you rather|desert island|dinner with (?:anyone|three people)|if you could (?:have|be|visit|meet|eat|live|spend)|favorite (?:movie|book|song|game|color|food|word)|what keeps you up|unpopular opinion|fun fact)\b/i;

const REFLECTIVE_CUE =
  /\b(?:i'?ve been thinking|lately i'?ve been|sometimes i wonder|it feels like|i realized|looking back|meaning of|what makes a|what matters most|hard to tell whether|wrestling with)\b/i;

const FRUSTRATION_CUE =
  /\b(?:ugh|argh|sigh|so annoying|so frustrating|driving me crazy|sick of|tired of|hate when|why does this always|still broken|nothing works|gives me a headache|keeps breaking|robotic|so literal|missed the point|not what i meant|stop doing that)\b/i;

const UNCERTAINTY_CUE =
  /\b(?:i'?m not sure|unsure|i don'?t know|idk|torn between|can'?t decide|confused about|hard to say|maybe|not certain|no idea|guessing)\b/i;

const EXCITEMENT_CUE =
  /\b(?:finally worked|awesome|amazing|excited|can'?t wait|love this|nailed it|so hyped|huge win|that worked|yes!|woohoo|stoked)\b/i;

const DISAGREEMENT_CUE =
  /\b(?:i disagree|not really|i don'?t think so|actually,? no|that'?s not right|that'?s wrong|no,? i meant|that missed)\b/i;

const LIGHT_TEASING_CUE =
  /\b(?:classic (?:ai|bot|you)|you'?re so|don'?t go skynet|overthinking (?:it|this) again|fancy bot|nerd|calm down,? (?:bot|ai|hal)|nice try)\b/i;

const INVITATION_CUE =
  /\b(?:let'?s (?:chat|talk|hang out|brainstorm|think out loud|riff|explore)|want to (?:chat|talk|hear|play|brainstorm)|got a (?:weird|random|fun|silly|philosophical) question|curious what you think|just thinking out loud)\b/i;

const INDIRECT_FRUSTRATION_CUE =
  /\b(?:again\?|seriously\?|really\?)|\b(?:why did you just|that wasn'?t helpful|you didn'?t even|here we go again|every single time|never mind)\b/i;

const SENSITIVE_CONTENT_CUE =
  /\b(?:password|passphrase|api[_ ]?key|secret key|private key|ssn|social security|credit card|bank account|medical diagnosis|therapy notes?)\b/i;

const HISTORICAL_QUERY_CUE =
  /\b(?:previously|used to|back in \d{4}|last (?:year|month|week|time|session)|earlier|formerly|in the past|previously discussed|we discussed|remember when|history of my|what was i|what did (?:i|we))\b/i;

const ACTION_DIRECTIVE_CUE =
  /^\s*(?:please\s+|can you\s+|could you\s+|would you\s+|go ahead and\s+|i need you to\s+|i want you to\s+)?(?:implement|fix|refactor|edit|update|modify|patch|rewrite|migrate|rename|delete|remove|build|create|write|run|execute|deploy|install|set up|configure|commit|ship|apply|test|verify)\b/i;

const CRITICISM_CUE =
  /\b(?:critique|too (?:robotic|verbose|literal|long|short|formal|stiff|generic)|doesn'?t work|is broken|flaw|problem with|missed the point|wrong approach|bad idea|review this)\b/i;

const SUGGESTION_CUE =
  /\b(?:we could|maybe we|what if we|how about|you could|might be worth|i suggest|suggestion:|idea:)\b/i;

const ADVICE_CUE =
  /\b(?:what should i|should i|any advice|help me decide|help me choose|what would you do if you were (?:in my|me)|how should i handle|stuck on|recommend)\b/i;

const BRAINSTORM_CUE =
  /\b(?:brainstorm|ideas for|think of ways|options for|let'?s explore|riff on|come up with ideas)\b/i;

const CONTINUATION_CUE =
  /^\s*(?:and also|also,|wait,|actually,|follow[- ]?up|continuing|continue|go on|keep going|what about|how about|same for|now do|next)\b/i;

const TECHNICAL_TERM_CUE =
  /\b(?:hash map|binary tree|algorithm|complexity|typescript|javascript|python|react|database|sql|api|endpoint|schema|compiler|memory leak|latency|concurrency|http|tcp|dns|docker|kubernetes|git|regex|async|promise|bundle|runtime|cache|index|package manager|node|pnpm|npm|component|module|feature|form|auth|migration|unit test)\b/i;

const PERSONAL_BUILD_QUESTION_CUE =
  /\b(?:how (?:should|can|do|would) i|where should i)\s+(?:add|build|implement|create|fix|refactor|structure|wire|set up|configure|test|deploy|write|migrate|debug|style|organize|integrate)\b/i;

const PERSONAL_RECOMMENDATION_CUE =
  /\b(?:recommend|suggest|what should i|which (?:one|approach|tool|stack|package|database|language|framework) should i|best (?:for me|for my)|tailored to me|fit my (?:style|goals|stack|workflow))\b/i;

const PRONOUN_PATTERNS: ReadonlyArray<{
  readonly regex: RegExp;
  readonly role: PronounReference['role'];
  readonly defaultReferent: PerspectiveReferent;
}> = [
  { regex: /\b(?:i|i'm|i've|i'll|i'd)\b/gi, role: 'subject', defaultReferent: 'user' },
  { regex: /\bme\b/gi, role: 'object', defaultReferent: 'user' },
  { regex: /\bmy\b/gi, role: 'possessive', defaultReferent: 'user' },
  { regex: /\b(?:you|you're|you've|you'll|you'd)\b/gi, role: 'subject', defaultReferent: 'assistant' },
  { regex: /\byour(?:self)?\b/gi, role: 'possessive', defaultReferent: 'assistant' },
  { regex: /\b(?:we|we're|we've|we'll|we'd)\b/gi, role: 'subject', defaultReferent: 'shared' },
  { regex: /\bus\b/gi, role: 'object', defaultReferent: 'shared' },
  { regex: /\bour\b/gi, role: 'possessive', defaultReferent: 'shared' },
  { regex: /\b(?:they|them|their)\b/gi, role: 'subject', defaultReferent: 'third_party' },
  { regex: /\b(?:this|that|it|its)\b/gi, role: 'demonstrative', defaultReferent: 'abstract' },
];

/** Resolve speaker, target, and pronoun referents for an utterance. */
export function resolvePerspective(
  text: string,
  recentUserTexts: readonly string[] = [],
): PerspectiveResolution {
  const trimmed = text.trim();
  const pronouns: PronounReference[] = [];
  const seen = new Set<string>();

  for (const entry of PRONOUN_PATTERNS) {
    entry.regex.lastIndex = 0;
    const match = entry.regex.exec(trimmed);
    if (!match) continue;
    const token = match[0].toLowerCase().replace(/'(m|ve|ll|d|re)$/, '');
    if (seen.has(`${token}:${entry.role}`)) continue;
    seen.add(`${token}:${entry.role}`);
    pronouns.push({
      token,
      referent: entry.defaultReferent,
      role: entry.role,
    });
  }

  const hasSecondPerson = pronouns.some((p) => p.referent === 'assistant');
  const hasFirstPerson = pronouns.some((p) => p.referent === 'user');
  const hasShared = pronouns.some((p) => p.referent === 'shared');
  const hasThirdParty = pronouns.some((p) => p.referent === 'third_party');

  const asksAboutUserMemory = EXPLICIT_MEMORY_LOOKUP.test(trimmed);
  const asksAboutAssistantNature = ASSISTANT_NATURE_QUERY.test(trimmed);
  const asksForSharedSynthesis =
    /\b(?:based on (?:everything |all |what )?(?:you know|your memory)|what would you recommend we|if you were in my (?:shoes|situation))\b/i.test(trimmed);

  // "If your life were..." / "What would you do..." focuses on the assistant.
  // "If my life were..." / "What do you know about me..." focuses on the user.
  const assistantCenteredPhrase =
    /\b(?:if your\b|if you (?:had|were|could)|your (?:life|body|mind|favorite|opinion|thoughts|take|perspective)|what would you (?:do|be|say|pick|choose|name|title|call))\b/i.test(trimmed);
  const userCenteredPhrase =
    /\b(?:about me|my (?:life|projects?|preferences?|goals?|history|work|notes?|level|chapter|situation|workflow|stack)|if i (?:had|were|could)|for me\b|do i (?:like|prefer|use|enjoy)|am i\b|was i\b|did i\b)\b/i.test(trimmed);

  let primarySubject: PerspectiveReferent = 'none';
  let reason = 'No personal pronoun or speaker target dominates the utterance.';

  if (asksForSharedSynthesis && userCenteredPhrase) {
    primarySubject = 'user';
    reason = 'The user asks the assistant to synthesize perspective from known user context.';
  } else if (asksAboutUserMemory) {
    primarySubject = 'user';
    reason = 'The user explicitly asks about what the assistant remembers about them.';
  } else if (assistantCenteredPhrase && !userCenteredPhrase) {
    primarySubject = 'assistant';
    reason = 'Second-person references target the assistant, not the user or stored user memory.';
  } else if (asksAboutAssistantNature && !userCenteredPhrase) {
    primarySubject = 'assistant';
    reason = 'The question asks about the assistant itself.';
  } else if (userCenteredPhrase && !assistantCenteredPhrase) {
    primarySubject = 'user';
    reason = 'First-person references center the utterance on the user.';
  } else if (hasShared && !hasFirstPerson && !assistantCenteredPhrase) {
    primarySubject = 'shared';
    reason = 'First-person plural references frame a shared or collaborative subject.';
  } else if (hasSecondPerson && !hasFirstPerson && !asksAboutUserMemory) {
    primarySubject = 'assistant';
    reason = 'Second-person pronouns address the assistant directly.';
  } else if (hasFirstPerson && !hasSecondPerson) {
    primarySubject = 'user';
    reason = 'First-person pronouns center on the user.';
  } else if (hasFirstPerson && hasSecondPerson) {
    primarySubject = OPINION_PROMPT.test(trimmed) || assistantCenteredPhrase ? 'assistant' : 'user';
    reason = primarySubject === 'assistant'
      ? 'The user addresses the assistant for its view or hypothetical response while referencing themselves.'
      : 'The user asks the assistant about something centered on the user.';
  } else if (hasThirdParty) {
    primarySubject = 'third_party';
    reason = 'The utterance centers on a third party.';
  } else if (pronouns.some((p) => p.role === 'demonstrative') && recentUserTexts.length > 0) {
    primarySubject = 'abstract';
    reason = 'Demonstrative pronoun may refer back to the prior turn.';
  }

  return {
    primarySubject,
    pronouns,
    directedAtAssistant: hasSecondPerson || asksAboutAssistantNature || assistantCenteredPhrase,
    referencesUser: hasFirstPerson || userCenteredPhrase || asksAboutUserMemory,
    asksAboutUserMemory,
    asksAboutAssistantNature,
    asksForSharedSynthesis,
    reason,
  };
}

function detectTone(text: string): EmotionalTone {
  if (INDIRECT_FRUSTRATION_CUE.test(text) || FRUSTRATION_CUE.test(text)) return 'frustrated';
  if (DISAGREEMENT_CUE.test(text)) return 'disagreeing';
  if (EXCITEMENT_CUE.test(text)) return 'excited';
  if (HUMOR_CUE.test(text) || LIGHT_TEASING_CUE.test(text) || SARCASM_CUE.test(text)) return 'playful';
  if (REFLECTIVE_CUE.test(text)) return 'reflective';
  if (UNCERTAINTY_CUE.test(text)) return 'uncertain';
  if (INVITATION_CUE.test(text)) return 'casual';
  if (/\?\s*$/.test(text.trim())) return 'curious';
  return 'neutral';
}

function detectSocialPrompt(
  text: string,
  frame: ConversationalFrame,
  tone: EmotionalTone,
  perspective: PerspectiveResolution,
): SocialPromptKind {
  if (INDIRECT_FRUSTRATION_CUE.test(text)) return 'indirect_frustration';
  if (LIGHT_TEASING_CUE.test(text)) return 'light_teasing';
  if (ICEBREAKER_CUE.test(text)) return 'icebreaker';
  if (frame === 'humor' || HUMOR_CUE.test(text)) return 'humorous_observation';
  if (frame === 'hypothetical' || frame === 'metaphorical') return 'playful';
  if (/\b(?:meaning of life|consciousness|free will|what makes (?:us|a life)|philosoph|existential)\b/i.test(text)) {
    return 'philosophical';
  }
  if (tone === 'reflective' || REFLECTIVE_CUE.test(text)) return 'reflective';
  if (INVITATION_CUE.test(text)) return 'conversational_invitation';
  if (OPINION_PROMPT.test(text)) return 'opinion_seeking';
  if (perspective.asksAboutAssistantNature) return 'casual_personal';
  return 'none';
}

function detectFrames(text: string): { frame: ConversationalFrame; secondaryFrames: ConversationalFrame[] } {
  const frames: ConversationalFrame[] = [];
  if (ROLEPLAY_CUE.test(text)) frames.push('roleplay');
  if (HYPOTHETICAL_CLAUSE.test(text)) frames.push('hypothetical');
  if (METAPHORICAL_CUE.test(text)) frames.push('metaphorical');
  if (FICTIONAL_CUE.test(text)) frames.push('fictional');
  if (SARCASM_CUE.test(text)) frames.push('sarcasm');
  if (HUMOR_CUE.test(text) || LIGHT_TEASING_CUE.test(text)) frames.push('humor');
  if (RHETORICAL_CUE.test(text)) frames.push('rhetorical');
  if (ANALOGY_CUE.test(text)) frames.push('analogy');
  if (/^\s*>/.test(text) || /^\s*["'“].+["'”]\s*$/.test(text.trim())) frames.push('quoted');

  if (frames.length === 0) return { frame: 'literal', secondaryFrames: [] };
  return { frame: frames[0]!, secondaryFrames: frames.slice(1) };
}

function detectSpeechActs(
  text: string,
  frame: ConversationalFrame,
  perspective: PerspectiveResolution,
  hasQuestion: boolean,
): SpeechAct[] {
  const acts: SpeechAct[] = [];
  const add = (act: SpeechAct) => {
    if (!acts.includes(act)) acts.push(act);
  };

  if (frame === 'hypothetical' || frame === 'fictional' || frame === 'metaphorical') add('hypothetical');
  if (frame === 'humor' || frame === 'sarcasm' || HUMOR_CUE.test(text)) add('joke');
  if (CONTINUATION_CUE.test(text)) add('continuation');
  if (CRITICISM_CUE.test(text)) add('criticism');
  if (UNCERTAINTY_CUE.test(text)) add('uncertainty');
  if (REFLECTIVE_CUE.test(text)) add('reflection');
  if (BRAINSTORM_CUE.test(text)) add('brainstorming');
  if (SUGGESTION_CUE.test(text)) add('suggestion');
  if (ADVICE_CUE.test(text)) add('advice_seeking');
  if (OPINION_PROMPT.test(text)) add('opinion_request');
  if (/^\s*(?:please\s+)?(?:explain|describe|define|how (?:does|do)|why (?:is|are|does|do))\b/i.test(text)) {
    add('explanation_request');
  }
  if (ACTION_DIRECTIVE_CUE.test(text) && frame !== 'hypothetical' && frame !== 'fictional' && frame !== 'quoted') {
    add('instruction');
  }
  if (hasQuestion) add('question');
  if (!hasQuestion && !acts.includes('instruction')) {
    if (perspective.referencesUser && /\b(?:i am|i'm|i have|i built|i worked|i prefer|i like|i use|my )\b/i.test(text)) {
      add('information_sharing');
    } else if (acts.length === 0) {
      add('assertion');
    }
  }
  if (acts.length === 0) add('assertion');
  return acts;
}

export interface PragmaticInput {
  readonly text: string;
  readonly recentUserTexts?: readonly string[];
  readonly hasQuotedOrReferenceOnly?: boolean;
}

/** Interpret the communicative pragmatics of a single user utterance. */
export function resolvePragmatics(input: PragmaticInput): PragmaticUnderstanding {
  const text = (input.text ?? '').trim();
  const perspective = resolvePerspective(text, input.recentUserTexts);
  const hasQuestion = /\?\s*$/.test(text)
    || /^\s*(?:what|which|who|where|when|why|how|do|does|did|is|are|can|could|would|should|will|if)\b[^.\n]{3,}\?/i.test(text);

  const detectedFrames = input.hasQuotedOrReferenceOnly
    ? { frame: 'quoted' as ConversationalFrame, secondaryFrames: [] as ConversationalFrame[] }
    : detectFrames(text);
  const frame = detectedFrames.frame;
  const secondaryFrames = detectedFrames.secondaryFrames;
  const tone = detectTone(text);
  const socialPrompt = detectSocialPrompt(text, frame, tone, perspective);
  const speechActs = detectSpeechActs(text, frame, perspective, hasQuestion);

  const isHypothetical =
    frame === 'hypothetical'
    || frame === 'fictional'
    || frame === 'roleplay'
    || secondaryFrames.includes('hypothetical')
    || (frame === 'metaphorical' && /\b(?:if|were|would|could|suppose|imagine)\b/i.test(text));
  const isNonLiteral = frame !== 'literal' || secondaryFrames.some((f) => f !== 'literal');

  let conversationalPurpose: ConversationalPurpose;
  let expectedResponse: ExpectedResponseBehavior;
  let reason: string;

  if (tone === 'frustrated' && !ACTION_DIRECTIVE_CUE.test(text)) {
    conversationalPurpose = 'emotional_acknowledgement';
    expectedResponse = 'conversational_contribution';
    reason = 'The user expresses frustration; acknowledge directly and address the core issue.';
  } else if (isHypothetical || frame === 'metaphorical' || frame === 'humor' || socialPrompt === 'icebreaker' || socialPrompt === 'light_teasing') {
    conversationalPurpose = 'playful_exchange';
    expectedResponse = frame === 'hypothetical' || frame === 'metaphorical' || frame === 'fictional' || frame === 'roleplay'
      ? 'imaginative_answer'
      : 'conversational_contribution';
    reason = perspective.primarySubject === 'assistant'
      ? 'Non-literal or playful prompt directed at the assistant; respond naturally inside the frame.'
      : 'Non-literal or playful conversational frame; respond within the frame without factual lookups.';
  } else if (speechActs.includes('instruction') && !isNonLiteral) {
    conversationalPurpose = 'execution';
    expectedResponse = 'practical_action';
    reason = 'Literal directive requesting concrete work.';
  } else if (speechActs.includes('brainstorming') || speechActs.includes('suggestion')) {
    conversationalPurpose = 'collaborative_exploration';
    expectedResponse = 'conversational_contribution';
    reason = 'Open-ended exploration or ideation rather than an execution command.';
  } else if (speechActs.includes('advice_seeking')) {
    conversationalPurpose = 'recommendation';
    expectedResponse = 'recommendation';
    reason = 'The user is asking for advice or a clear recommendation.';
  } else if (speechActs.includes('opinion_request')) {
    conversationalPurpose = 'casual_conversation';
    expectedResponse = 'concise_opinion';
    reason = 'The user wants a direct perspective or opinion.';
  } else if (socialPrompt === 'philosophical' || socialPrompt === 'reflective') {
    conversationalPurpose = 'thoughtful_reflection';
    expectedResponse = 'conversational_contribution';
    reason = 'Reflective or philosophical prompt best answered thoughtfully and conversationally.';
  } else if (speechActs.includes('explanation_request') || GENERAL_SELF_CONTAINED_QUESTION.test(text)) {
    conversationalPurpose = TECHNICAL_TERM_CUE.test(text) ? 'technical_analysis' : 'explanation';
    expectedResponse = TECHNICAL_TERM_CUE.test(text) && /\b(?:compare|trade[- ]?offs?|deep|detailed|architecture)\b/i.test(text)
      ? 'detailed_analysis'
      : 'direct_answer';
    reason = 'Self-contained explanation or factual question.';
  } else if (speechActs.includes('question')) {
    conversationalPurpose = perspective.asksAboutUserMemory || perspective.primarySubject === 'user'
      ? 'informational_answer'
      : SOCIAL_OR_CASUAL(socialPrompt) ? 'casual_conversation' : 'informational_answer';
    expectedResponse = 'direct_answer';
    reason = 'Question seeking a direct, concise answer.';
  } else if (speechActs.includes('information_sharing') || socialPrompt === 'conversational_invitation') {
    conversationalPurpose = 'casual_conversation';
    expectedResponse = 'conversational_contribution';
    reason = 'Conversational sharing or invitation to dialogue.';
  } else {
    conversationalPurpose = 'casual_conversation';
    expectedResponse = 'conversational_contribution';
    reason = 'Ordinary conversational turn.';
  }

  return {
    speechActs,
    conversationalPurpose,
    frame,
    secondaryFrames,
    expectedResponse,
    tone,
    socialPrompt,
    perspective,
    isNonLiteral,
    isHypothetical,
    confidence: isNonLiteral || perspective.asksAboutUserMemory ? 0.9 : 0.82,
    reason,
  };
}

function SOCIAL_OR_CASUAL(kind: SocialPromptKind): boolean {
  return kind === 'casual_personal' || kind === 'conversational_invitation' || kind === 'humorous_observation';
}

export interface MemoryRelevanceInput {
  readonly text: string;
  readonly mode: InteractionMode;
  readonly pragmatics: PragmaticUnderstanding;
  readonly communicationIntent: CommunicationIntent;
  readonly requestedEffect: RequestedEffect;
  readonly memoryEnabled?: boolean;
  readonly incognito?: boolean;
  readonly recentUserTexts?: readonly string[];
  readonly isProfileImport?: boolean;
}

/**
 * Decide whether personal memory should be consulted before any retrieval runs.
 * Abstention is an explicit, healthy outcome — never a personalization failure.
 */
export function evaluateMemoryRelevance(input: MemoryRelevanceInput): MemoryRelevanceDecision {
  const { text, pragmatics, communicationIntent, requestedEffect } = input;
  const trimmed = text.trim();

  if (input.memoryEnabled === false || input.incognito === true) {
    return {
      category: 'unavailable',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: input.incognito ? 'Incognito turn: memory disabled for this message.' : 'Memory is disabled.',
    };
  }

  if (!trimmed || input.isProfileImport || communicationIntent === 'profile_import') {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: input.isProfileImport || communicationIntent === 'profile_import'
        ? 'Incoming profile export is stored as background data; retrieval is skipped for this turn.'
        : 'Empty message requires no memory.',
    };
  }

  // 1. Explicit inspection or recall of user memory -> required.
  if (pragmatics.perspective.asksAboutUserMemory || MEMORY_INSPECTION_CUE.test(trimmed)) {
    const historical = HISTORICAL_QUERY_CUE.test(trimmed);
    const inspection = MEMORY_INSPECTION_CUE.test(trimmed);
    return {
      category: 'required',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: true,
      allowStandingConstraints: true,
      exposeDisclosure: inspection,
      temporalScope: historical ? 'both' : 'current',
      reason: inspection
        ? 'The user explicitly asked what is remembered about them.'
        : 'The user explicitly referenced stored history or personal context.',
    };
  }

  // 2. Non-literal / hypothetical prompts about the assistant, humanity, or fiction -> skip.
  if (
    (pragmatics.isHypothetical || pragmatics.frame === 'metaphorical' || pragmatics.frame === 'fictional' || pragmatics.frame === 'humor' || pragmatics.frame === 'roleplay')
    && !pragmatics.perspective.asksAboutUserMemory
  ) {
    if (
      pragmatics.perspective.primarySubject === 'user'
      && !pragmatics.perspective.asksAboutAssistantNature
      && (pragmatics.isHypothetical || pragmatics.frame === 'metaphorical')
      && pragmatics.frame !== 'humor'
      && pragmatics.socialPrompt !== 'humorous_observation'
      && pragmatics.socialPrompt !== 'light_teasing'
    ) {
      // e.g. "If my life were a video game..." or "If I were starting over, what would you recommend?"
      return {
        category: 'potentially_useful',
        shouldRecall: true,
        allowProfile: true,
        allowMemoryTool: false,
        allowStandingConstraints: false,
        exposeDisclosure: false,
        temporalScope: 'current',
        reason: 'User-centered hypothetical may benefit lightly from relevant personal context without announcing it.',
      };
    }
    return {
      category: 'irrelevant',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Hypothetical, metaphorical, or playful prompt directed away from user history; skipping memory retrieval.',
    };
  }

  // 3. Quoted / embedded context-only turns -> skip.
  if (communicationIntent === 'context_sharing' && requestedEffect === 'none') {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Context-only message without a request for recall.',
    };
  }

  // 4. Sensitive credentials / private secrets mentioned without memory request -> restricted.
  if (SENSITIVE_CONTENT_CUE.test(trimmed) && !pragmatics.perspective.asksAboutUserMemory) {
    return {
      category: 'sensitive_restricted',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Sensitive credential/private terms detected; skipping broad personal recall.',
    };
  }

  // 5. Explicit historical or project-continuation queries -> required/clearly useful.
  if (PROJECT_CONTINUATION_CUE.test(trimmed) || (HISTORICAL_QUERY_CUE.test(trimmed) && pragmatics.perspective.referencesUser)) {
    return {
      category: 'clearly_useful',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: true,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: HISTORICAL_QUERY_CUE.test(trimmed) ? 'both' : 'current',
      reason: 'Turn requests continuity with earlier work or user history.',
    };
  }

  // 6. User-specific factual or preference questions -> clearly useful.
  if (USER_PERSONAL_STATE_QUERY.test(trimmed)) {
    return {
      category: 'clearly_useful',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: true,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: HISTORICAL_QUERY_CUE.test(trimmed) ? 'both' : 'current',
      reason: 'Question asks about the user’s own facts, preferences, or active project state.',
    };
  }

  // 7. Assistant-directed opinion/nature or ordinary social prompts -> unnecessary.
  if (
    pragmatics.perspective.asksAboutAssistantNature
    || (pragmatics.perspective.primarySubject === 'assistant' && !pragmatics.perspective.referencesUser)
    || pragmatics.socialPrompt === 'icebreaker'
    || pragmatics.socialPrompt === 'light_teasing'
    || pragmatics.socialPrompt === 'humorous_observation'
    || pragmatics.socialPrompt === 'philosophical'
    || (pragmatics.socialPrompt === 'opinion_seeking' && !PERSONAL_RECOMMENDATION_CUE.test(trimmed))
  ) {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Social, opinion, or assistant-directed question does not benefit from user memory.',
    };
  }

  // 8. Pure self-contained general questions ("What is a hash map?", "Capital of France?") -> unnecessary.
  if (
    GENERAL_SELF_CONTAINED_QUESTION.test(trimmed)
    && !pragmatics.perspective.referencesUser
    && requestedEffect === 'none'
  ) {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Self-contained general question; personal memory is unnecessary.',
    };
  }

  // 8b. New standalone creative request -> memory is unnecessary and could
  // contaminate the piece; continuations keep their canon.
  if (
    CREATIVE_WRITING_REQUEST.test(trimmed)
    && !PROJECT_CONTINUATION_CUE.test(trimmed)
    && !pragmatics.perspective.asksAboutUserMemory
  ) {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'New creative task: personal or project memory is not needed and could contaminate the piece.',
    };
  }

  // 9. Explicit workspace actions / coding / agent execution -> clearly useful for technical prefs & constraints.
  if (requestedEffect === 'workspace_mutation' || requestedEffect === 'external_side_effect' || requestedEffect === 'persistent_mission' || requestedEffect === 'read_only') {
    return {
      category: 'clearly_useful',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: true,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: 'current',
      reason: 'Action or investigation may depend on standing constraints, tools, or project context.',
    };
  }

  // 10. Personal recommendations or advice involving the user -> potentially useful.
  if (
    (PERSONAL_RECOMMENDATION_CUE.test(trimmed) || communicationIntent === 'recommendation')
    && (pragmatics.perspective.referencesUser || /\b(?:my|our|this project|this app|new module|new service|this codebase)\b/i.test(trimmed))
  ) {
    return {
      category: 'potentially_useful',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: false,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: 'current',
      reason: 'Personal recommendation may benefit from relevant user preferences or constraints.',
    };
  }

  // 11. Coding or implementation questions referencing the user ("How should I add a billing form?").
  if (
    (pragmatics.perspective.referencesUser || input.mode === 'agent')
    && (TECHNICAL_TERM_CUE.test(trimmed) || PERSONAL_BUILD_QUESTION_CUE.test(trimmed))
    && !GENERAL_SELF_CONTAINED_QUESTION.test(trimmed)
  ) {
    return {
      category: 'potentially_useful',
      shouldRecall: true,
      allowProfile: true,
      allowMemoryTool: false,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: 'current',
      reason: 'Technical or implementation question referencing the user may benefit from relevant environment preferences.',
    };
  }

  // 12. Very short follow-up continuation ("go on", "continue", "same for...") with prior turn.
  if (
    communicationIntent === 'follow_up'
    && (input.recentUserTexts?.length ?? 0) > 0
  ) {
    return {
      category: 'potentially_useful',
      shouldRecall: true,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: true,
      exposeDisclosure: false,
      temporalScope: 'current',
      reason: 'Follow-up turn may rely on recent context.',
    };
  }

  // 13. Short ordinary greetings/acknowledgements -> unnecessary.
  if (/^(?:hi|hello|hey|yo|thanks?(?: you)?|thank you|ok(?:ay)?|cool|nice|great|got it|sure|bye|good ?night|how are you)[.!?\s]*$/i.test(trimmed)) {
    return {
      category: 'unnecessary',
      shouldRecall: false,
      allowProfile: false,
      allowMemoryTool: false,
      allowStandingConstraints: false,
      exposeDisclosure: false,
      temporalScope: 'none',
      reason: 'Casual greeting or acknowledgement does not need memory recall.',
    };
  }

  // Default: abstain unless the message actually touches user context, coding, or action.
  return {
    category: 'unnecessary',
    shouldRecall: false,
    allowProfile: false,
    allowMemoryTool: false,
    allowStandingConstraints: true,
    exposeDisclosure: false,
    temporalScope: 'none',
    reason: 'No clear benefit from retrieving personal memory for this turn.',
  };
}
