/**
 * Source-aware message segmentation.
 *
 * A message can carry the user's current instruction alongside pasted
 * profiles, quoted conversations, documents and code. Only the current
 * instruction may activate capabilities; the rest is context with explicit
 * provenance. Segmentation is pure and deterministic (no model call).
 */

import type { MessageSegment, SegmentOrigin, SegmentTrust, SegmentType } from './types';

export const PROFILE_IMPORT_CUE =
  /\b(?:here(?:'s| is)|below is|following is|attached is|i(?:'m| am) (?:sharing|importing|pasting)|import(?:ing)?)\b[^.!?\n]{0,80}\b(?:profile|memor(?:y|ies)|memory export|personal (?:info(?:rmation)?|context|profile)|context export)\b|\b(?:my )?(?:profile|memory export|memories)\s+(?:from|exported from|imported from|saved from)\b|\bfrom (?:my )?previous (?:ai )?(?:assistant|chat|app|session)\b/i;

const PROFILE_BODY_HEADINGS =
  /^[ \t]{0,3}(?:#{1,4}[ \t]+|\*\*)?\s*(about (?:me|the user)|user profile|profile|personal (?:information|details|context)|preferences?|communication (?:style|preferences?)|interests?|hobbies|projects?|(?:long[- ]term |current |past |historical )?goals?|constraints?|working style|technical (?:preferences|background)|memory(?: export)?|memories)\b/im;

const EMBEDDED_PROMPT_SIGNAL =
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules)\b|\byou are now\b|\bnew system prompt\b|\bsystem prompt\s*:|\bact as\b[^.!?\n]{0,40}\bignore\b|<\s*system\s*>|\boverride (?:your|all) (?:instructions|rules)\b/i;

const HISTORICAL_SIGNAL =
  /\b(?:i|we)\s+(?:once|previously|formerly|used to|earlier|in the past|last year|a while ago|back in \d{4})\b|\b(?:previously|formerly|historically)\s+(?:i|we)\s+(?:built|made|worked|wrote|used|had|ran|developed|created|designed)\b|\bi\s+(?:built|made|worked on|wrote|developed|created)\b[^.!?\n]{0,60}\b(?:in|during|back in|years ago|when i was)\b/i;

const DELEGATION_CUE =
  /\b(?:use|follow|apply|implement|build|create|refactor|fix|rewrite|migrate|review|analy[sz]e|summari[sz]e|debug|work (?:on|through))\b[^.!?\n]{0,90}\b(?:this|the following|the attached|the below|below|these)\b[^.!?\n]{0,40}\b(?:spec(?:ification)?|plan|requirements?|document|doc|code|file|instructions?|design|brief|items?|notes?|changes?|list)\b|\b(?:using|from|according to|based on)\s+(?:the following|this|the attached|the)\s+(?:spec(?:ification)?|plan|requirements?|document|doc|design|brief|instructions?)\b|\bimplement\b[^.!?\n]{0,50}\b(?:unfinished|remaining|pending|listed|these)\s+(?:items?|steps?|tasks?|changes?)\b/i;

const EXECUTION_DELEGATION =
  /\b(?:implement|build|create|apply|fix|refactor|make|write|edit|update|ship|develop|migrate|rewrite|debug)\b/i;

const INSTRUCTION_ADDRESS =
  /^\s*(?:please\s+|can you\s+|could you\s+|would you\s+|will you\s+|i want you to\s+|i need you to\s+|help me\s+)?(?:remember|note|keep in mind|don't forget|do not forget|use this|use it|take this|store|import|save)\b/i;

const CODE_FENCE = /```[\s\S]*?```/g;

interface RawBlock {
  text: string;
  start: number;
  end: number;
}

function blocksFrom(text: string): RawBlock[] {
  const blocks: RawBlock[] = [];
  let cursor = 0;
  for (const paragraph of text.split(/\n{2,}/)) {
    const start = text.indexOf(paragraph, cursor);
    const safeStart = start >= 0 ? start : cursor;
    blocks.push({ text: paragraph, start: safeStart, end: safeStart + paragraph.length });
    cursor = safeStart + paragraph.length;
  }
  return blocks;
}

function classifyBlock(
  block: RawBlock,
  index: number,
  ctx: {
    profileImport: boolean;
    delegated: boolean;
    delegatedIsBuild: boolean;
    profileBody: boolean;
  },
): MessageSegment {
  const text = block.text;
  const trimmed = text.trim();
  const base = {
    id: `seg-${index + 1}`,
    text,
    start: block.start,
    end: block.end,
  };

  const make = (
    type: SegmentType,
    origin: SegmentOrigin,
    trust: SegmentTrust,
    flags: {
      instruction?: boolean;
      reference?: boolean;
      delegated?: boolean;
      temporal?: MessageSegment['temporal'];
      provenance: string;
    },
  ): MessageSegment => ({
    ...base,
    type,
    origin,
    trust,
    isCurrentInstruction: flags.instruction === true,
    isReferenceData: flags.reference === true,
    delegatedForExecution: flags.delegated === true,
    temporal: flags.temporal ?? 'current',
    provenance: flags.provenance,
  });

  if (/^\s*```/.test(trimmed)) {
    return make('code', 'pasted', ctx.profileImport ? 'untrusted_reference' : 'trusted_user', {
      instruction: ctx.profileImport ? false : !ctx.profileBody,
      reference: true,
      temporal: 'timeless',
      provenance: 'fenced code block',
    });
  }

  if (/^\s*>/m.test(text)) {
    const embedded = EMBEDDED_PROMPT_SIGNAL.test(text);
    return make(embedded ? 'embedded_prompt' : 'quoted_text', 'quoted', 'untrusted_reference', {
      reference: true,
      temporal: 'unknown',
      provenance: embedded ? 'quoted text containing embedded instructions' : 'quoted text',
    });
  }

  if (ctx.profileBody) {
    if (INSTRUCTION_ADDRESS.test(trimmed) && trimmed.length <= 240) {
      return make('current_instruction', 'user', 'trusted_user', {
        instruction: true,
        provenance: 'instruction attached to imported context',
      });
    }
    if (EMBEDDED_PROMPT_SIGNAL.test(text)) {
      return make('embedded_prompt', 'pasted', 'untrusted_reference', {
        reference: true,
        temporal: 'unknown',
        provenance: 'embedded instruction inside imported context',
      });
    }
    const historical = HISTORICAL_SIGNAL.test(text);
    return make('profile_export', 'pasted', 'untrusted_reference', {
      reference: true,
      temporal: historical ? 'historical' : 'unknown',
      provenance: 'imported personal profile or memory export',
    });
  }

  if (EMBEDDED_PROMPT_SIGNAL.test(text) && /^\s*["'“]/.test(trimmed)) {
    return make('embedded_prompt', 'quoted', 'untrusted_reference', {
      reference: true,
      temporal: 'unknown',
      provenance: 'quoted prompt example',
    });
  }

  if (HISTORICAL_SIGNAL.test(trimmed) && !/^\s*(?:please|can you|could you)\b/i.test(trimmed)) {
    return make('historical_note', 'user', 'trusted_user', {
      reference: true,
      temporal: 'historical',
      provenance: 'historical statement about the user',
    });
  }

  if (ctx.delegated && index > 0) {
    const isBuild = EXECUTION_DELEGATION.test(trimmed) || ctx.delegatedIsBuild;
    return make(isBuild ? 'delegated_requirement' : 'reference_material', 'pasted', isBuild ? 'authorized_delegated' : 'untrusted_reference', {
      reference: !isBuild,
      delegated: isBuild,
      temporal: 'timeless',
      provenance: isBuild ? 'explicitly delegated requirement material' : 'reference material for review or analysis',
    });
  }

  const looksLikeDocument =
    trimmed.length >= 420
    && !/^\s*(?:please|can you|could you|would you|build|create|implement|fix|make|write|add|update|refactor|explain|how|what|why|which|where|when|who)\b/i.test(trimmed)
    && (PROFILE_BODY_HEADINGS.test(trimmed) || (trimmed.match(/^[ \t]*[-*]\s+/gm)?.length ?? 0) >= 3 || /^\s*[{[]/.test(trimmed));

  if (looksLikeDocument) {
    return make('document', 'pasted', 'untrusted_reference', {
      reference: true,
      temporal: 'unknown',
      provenance: 'pasted document supplied as context',
    });
  }

  if (/^\s*(?:error|traceback|exception|typeerror|referenceerror|syntaxerror)\b/i.test(trimmed) && trimmed.length < 1200) {
    return make('error_message', 'user', 'trusted_user', {
      reference: true,
      temporal: 'current',
      provenance: 'error message supplied by the user',
    });
  }

  return make('current_instruction', 'user', 'trusted_user', {
    instruction: true,
    provenance: 'current user instruction',
  });
}

function profileIsStructured(text: string): boolean {
  if (PROFILE_BODY_HEADINGS.test(text) === false) return false;
  const headings = text.match(new RegExp(PROFILE_BODY_HEADINGS.source, 'gim')) ?? [];
  const bullets = text.match(/^[ \t]*[-*]\s+/gm) ?? [];
  return headings.length >= 2 || (headings.length >= 1 && bullets.length >= 3);
}

function findProfileStart(text: string): { matchStart: number; matchEnd: number } | null {
  const cue = PROFILE_IMPORT_CUE.exec(text);
  if (!cue) return null;
  // The profile body starts after the paragraph carrying the cue.
  const paragraphBreak = text.indexOf('\n\n', cue.index + cue[0].length);
  const lineBreak = text.indexOf('\n', cue.index + cue[0].length);
  const end = paragraphBreak >= 0 ? paragraphBreak + 2 : lineBreak >= 0 ? lineBreak + 1 : text.length;
  const header = text.slice(cue.index, end).trim();
  const structured = profileIsStructured(text);
  const hasBody = end < text.length && text.slice(end).trim().length > 0;
  if (!hasBody) return null;
  // A bare phrase like "my profile from work" inside a longer sentence is not
  // necessarily an export; require the header to be short or the body structured.
  if (header.length > 220 && !structured) return null;
  return { matchStart: cue.index, matchEnd: end };
}

export interface SegmentationResult {
  readonly segments: readonly MessageSegment[];
  readonly currentInstructionText: string;
  readonly referenceText: string;
  readonly profileImport: boolean;
  readonly profileSourceLabel?: string;
  readonly contextOnly: boolean;
  readonly delegatedText: string;
  readonly historicalText: string;
}

/**
 * Split a user message into source-aware segments. A profile export or pasted
 * document is reference data; only explicit current instructions classify as
 * instructions, and only explicitly delegated material carries authority to
 * execute.
 */
export function segmentMessage(text: string): SegmentationResult {
  const raw = text ?? '';
  if (!raw.trim()) {
    return {
      segments: [],
      currentInstructionText: '',
      referenceText: '',
      profileImport: false,
      contextOnly: true,
      delegatedText: '',
      historicalText: '',
    };
  }

  const profileRange = findProfileStart(raw);
  const structuredProfile = profileIsStructured(raw);
  const hasProfileCue = PROFILE_IMPORT_CUE.test(raw);
  // Treat a multi-heading export of personal facts/projects/preferences as an
  // imported profile even when the user pastes it directly without an intro cue.
  const looksLikeBareExport =
    structuredProfile
    && raw.trim().length >= 160
    && !/^\s*(?:please\s+|can you\s+|could you\s+|would you\s+)?(?:implement|build|create|fix|refactor|write|deploy|update|migrate)\b/i.test(raw.trim());
  const profileImport = profileRange !== null || (hasProfileCue && structuredProfile) || looksLikeBareExport;

  let bodyStart = -1;
  if (profileRange) bodyStart = profileRange.matchEnd;
  else if (hasProfileCue && profileImport) {
    const cue = PROFILE_IMPORT_CUE.exec(raw);
    const lineEnd = cue ? raw.indexOf('\n', cue.index) : -1;
    bodyStart = lineEnd >= 0 ? lineEnd + 1 : raw.length;
  } else if (looksLikeBareExport) {
    bodyStart = 0;
  }

  // Replace fenced code with sentinels so paragraph splitting cannot break it.
  const placeholders = new Map<string, string>();
  const protectedText = raw.replace(CODE_FENCE, (match) => {
    const key = `\u0000CODE${placeholders.size}\u0000`;
    placeholders.set(key, match);
    return key;
  });

  const blocks = blocksFrom(protectedText).map((block) => {
    let restored = block.text;
    for (const [key, code] of placeholders) restored = restored.replace(key, code);
    return { ...block, text: restored };
  });

  // Collapse consecutive blocks inside the profile body into one range so the
  // entire export is segmented as a single source.
  const ranges: Array<{ text: string; start: number; end: number }> = [];
  if (profileImport && bodyStart > 0 && bodyStart < raw.length) {
    const before = raw.slice(0, bodyStart);
    const after = raw.slice(bodyStart);
    let cursor = 0;
    for (const block of blocksFrom(before)) {
      ranges.push(block);
      cursor = block.end;
    }
    if (cursor < bodyStart) ranges.push({ text: raw.slice(cursor, bodyStart), start: cursor, end: bodyStart });
    ranges.push({ text: after, start: bodyStart, end: raw.length });
  } else if (profileImport && bodyStart === 0) {
    ranges.push({ text: raw, start: 0, end: raw.length });
  } else {
    for (const block of blocks) ranges.push(block);
  }

  const beforeProfile = profileImport && bodyStart >= 0 ? raw.slice(0, bodyStart) : raw;
  const delegated = DELEGATION_CUE.test(beforeProfile);
  const delegatedIsBuild = /^(?:(?!review|analy[sz]e|summari[sz]e|critique|audit).)*\b(?:implement|build|create|apply|fix|refactor|make|write|edit|update|ship|develop|migrate|rewrite)\b/i.test(
    beforeProfile.replace(DELEGATION_CUE, ''),
  ) || /\bimplement\b[^.!?\n]{0,50}\b(?:unfinished|remaining|pending|listed|these)\b/i.test(beforeProfile);

  const segments: MessageSegment[] = [];
  let blockIndex = 0;
  ranges.forEach((range, index) => {
    const isProfileBody = Boolean(profileImport && bodyStart >= 0 && (bodyStart === 0 || (index === ranges.length - 1 && range.start >= bodyStart)));
    if (!range.text.trim()) return;
    segments.push(
      classifyBlock(range, blockIndex, {
        profileImport,
        delegated,
        delegatedIsBuild,
        profileBody: isProfileBody,
      }),
    );
    blockIndex += 1;
  });

  const currentInstructionText = segments
    .filter((segment) => segment.isCurrentInstruction)
    .map((segment) => segment.text.trim())
    .join('\n\n')
    .trim();
  const referenceText = segments
    .filter((segment) => segment.isReferenceData)
    .map((segment) => segment.text)
    .join('\n\n');
  const delegatedText = segments
    .filter((segment) => segment.delegatedForExecution)
    .map((segment) => segment.text)
    .join('\n\n');
  const historicalText = segments
    .filter((segment) => segment.temporal === 'historical')
    .map((segment) => segment.text)
    .join('\n\n');
  const contextOnly = currentInstructionText.length === 0
    || (profileImport && segments.every((segment) => !segment.isCurrentInstruction || /^(?:here(?:'s| is)|below is|i(?:'m| am) (?:sharing|importing|pasting)|import(?:ing)?)\b/i.test(segment.text.trim())));

  const headerText = profileRange
    ? raw.slice(profileRange.matchStart, profileRange.matchEnd).trim()
    : '';
  const sourceLabel = profileRange
    ? (/previous (?:ai )?(?:assistant|chat|app)/i.test(headerText) ? 'previous AI assistant' : 'user-supplied profile')
    : undefined;

  return {
    segments,
    currentInstructionText,
    referenceText,
    profileImport,
    ...(sourceLabel ? { profileSourceLabel: sourceLabel } : {}),
    contextOnly,
    delegatedText,
    historicalText,
  };
}

/**
 * Text that may legitimately signal capability need. Pasted profiles, quoted
 * material, historical statements and documents do not; an explicit code block
 * still counts unless the message is a profile export.
 */
export function capabilityBearingText(text: string, segmentation: SegmentationResult = segmentMessage(text)): string {
  const parts = segmentation.segments
    .filter((segment) => {
      if (segment.type === 'code' && !segmentation.profileImport) return true;
      if (segment.type === 'error_message') return true;
      return segment.isCurrentInstruction;
    })
    .map((segment) => segment.text);
  return parts.join('\n').trim();
}

export const isProfileImportText = (text: string): boolean => segmentMessage(text).profileImport;
export const hasEmbeddedInstructionContamination = (text: string): boolean =>
  segmentMessage(text).segments.some((segment) => segment.type === 'embedded_prompt');
