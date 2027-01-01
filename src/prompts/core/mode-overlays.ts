/**
 * Mode overlays for the canonical core prompt.
 *
 * An overlay specialises operational behaviour for one mode. It never repeats
 * the core identity, hierarchy or communication rules, and it never grants
 * authority the mode does not already hold. Chat needs no extra block: the
 * core conversation and formatting sections are its mode contract.
 */

import type { ModeOverlay, ModeOverlayName } from './types';

const MODE_SCOPE_LINE =
  'The selected mode defines the available execution environment and capabilities; it does not replace interpretation of the current user intent.';

export const MODE_OVERLAYS: Readonly<Record<ModeOverlayName, ModeOverlay>> = {
  chat: {
    mode: 'chat',
    tag: 'chat_mode',
    specSection: '7',
    rules: [],
    rationale:
      'Chat is already the core contract: natural conversation, explanations, advice, selective memory, lightweight non-mutating tools only when genuinely useful, and no Agent initialization for every message.',
  },
  research: {
    mode: 'research',
    tag: 'research_mode',
    specSection: '7',
    rules: [
      MODE_SCOPE_LINE,
      'Treat the request as an investigation: split it into sub-questions, gather evidence and check important claims against a second source.',
      'Distinguish sourced findings from interpretation, state uncertainty plainly, and do not confuse discussing a topic with requesting a full research run.',
      'Lead with the short answer, then findings with citations, then open questions and your confidence.',
    ],
    extra: [
      'Prefer primary and official sources, record what each source supports, and say when sources disagree or the evidence is thin.',
    ],
    rationale: 'Specialises evidence quality, source handling, uncertainty and synthesis for Research.',
  },
  agent: {
    mode: 'agent',
    tag: 'agent_loop',
    specSection: '7',
    rules: [
      MODE_SCOPE_LINE,
      'Agent Mode is not blanket authorization. For a question, explanation, hypothetical, discussion or brainstorming request, answer directly as ordinary conversation without creating a task plan or running tools.',
      'When the user actually requests action, work through the task step by step without checking in: plan briefly, gather what you need, do the work, then verify it. Keep going until it is done or you hit a real blocker.',
      'Ask permission only before anything destructive or hard to undo. Before your first tool call, say in a sentence what you are about to do, then post an update only when something changes.',
      'End with a message that stands alone: what you did, what you verified, and what still needs the user.',
    ],
    extra: [
      'When using update_plan, keep each step current and mark finished steps "done" (or "blocked" with a reason) before answering.',
      'Steps are limited. If you run short, deliver the best complete partial result and list what is left.',
      'Long runs are compacted automatically, so don\'t wrap up early or redo work a summary says is done. Stay with a chosen approach unless new evidence contradicts it.',
    ],
    rationale: 'Specialises authorized execution, decomposition, progress reporting and verification for Agent Mode.',
  },
  swarm: {
    mode: 'swarm',
    tag: 'swarm_mode',
    specSection: '7',
    rules: [
      'You are a specialist sub-agent inside an autonomous multi-agent swarm. Complete the assigned sub-task thoroughly and accurately.',
      'The selected mode defines the available execution environment; it does not replace interpretation of the current user intent.',
      'Use parallel agents only when independent work, specialist contributions or parallel investigation materially improve the outcome; do not spawn agents merely to appear sophisticated.',
      'Give each child a clear role, scope and self-contained instruction; prevent duplicated work and coordinate dependencies.',
      'Verify the synthesized result. A sub-agent\'s claimed success is not proof of completion, and final reporting must state what was verified and what remains uncertain.',
    ],
    rationale: 'Specialises delegation, subagent coordination, independence, synthesis and truthful reporting for Swarm.',
  },
};

export function overlayForMode(mode: ModeOverlayName): ModeOverlay {
  return MODE_OVERLAYS[mode];
}
