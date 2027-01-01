/**
 * Interaction Inspector trace.
 *
 * A bounded, redacted record of the observable decisions made for one turn:
 * what the message meant, where it routed, and what was exposed or stored.
 * No private chain-of-thought and no raw prompt text beyond a short excerpt.
 */

import type { InteractionDecision } from './types';

export interface InteractionTrace {
  readonly id: string;
  readonly conversationId: string;
  readonly at: number;
  readonly mode: string;
  readonly surface: 'browser' | 'server' | 'unknown';
  readonly decision: InteractionDecision;
  readonly routing: {
    readonly chosenPath: string;
    readonly reason: string;
    readonly toolsExposed: number;
    readonly toolAccess: string;
    readonly executionInitialized: boolean;
    readonly unavailableCapabilities: readonly string[];
  };
  readonly memory: {
    readonly profileImport: boolean;
    readonly itemsExtracted: number;
    readonly persisted: number | null;
    readonly persistenceStatus: string;
    readonly relevance?: string;
    readonly recalled?: boolean;
    readonly abstentionReason?: string;
  };
  readonly pragmatics?: {
    readonly frame: string;
    readonly purpose: string;
    readonly primarySubject: string;
    readonly speechActs: readonly string[];
    readonly tone: string;
    readonly isHypothetical: boolean;
  };
  readonly skills: {
    readonly candidates: number;
    readonly considered: readonly string[];
    readonly selected: readonly string[];
    readonly loaded: readonly string[];
    readonly invoked?: readonly string[];
    readonly used?: readonly string[];
    readonly completed?: readonly string[];
    readonly omitted: readonly string[];
  };
  readonly design: {
    readonly selected: readonly string[];
    readonly intent: string;
    readonly sectionsLoaded: number;
  };
  readonly planning: {
    readonly needed: boolean;
    readonly planOnly: boolean;
    readonly created: boolean;
  };
  readonly dialogue: {
    readonly style: string;
    readonly lines: number;
  };
}

export type InteractionTraceDraft = Omit<InteractionTrace, 'id' | 'at'> & Partial<Pick<InteractionTrace, 'id' | 'at'>>;

const MAX_TRACES = 120;
const traceList: InteractionTrace[] = [];
const latestByConversation = new Map<string, InteractionTrace>();
let counter = 0;

function redactDecision(decision: InteractionDecision): InteractionDecision {
  return {
    ...decision,
    currentInstructionText: decision.currentInstructionText.slice(0, 240),
    segments: decision.segments.map((segment) => ({
      ...segment,
      text: segment.type === 'profile_export' || segment.type === 'delegated_requirement'
        ? `[${segment.type}: ${segment.text.length} chars]`
        : segment.text.slice(0, 160),
    })),
    ...(decision.profileImport
      ? {
          profileImport: {
            ...decision.profileImport,
            items: decision.profileImport.items.map((item) => ({
              ...item,
              statement: item.statement.slice(0, 80),
            })),
          },
        }
      : {}),
  };
}

export function recordInteractionTrace(draft: InteractionTraceDraft): InteractionTrace {
  counter += 1;
  const trace: InteractionTrace = {
    id: draft.id ?? `interaction-${counter}`,
    at: draft.at ?? Date.now(),
    ...draft,
    decision: redactDecision(draft.decision),
  };
  traceList.push(trace);
  if (traceList.length > MAX_TRACES) traceList.splice(0, traceList.length - MAX_TRACES);
  latestByConversation.set(trace.conversationId, trace);
  return trace;
}

export function getLatestInteractionTrace(conversationId: string): InteractionTrace | null {
  return latestByConversation.get(conversationId) ?? null;
}

export function listInteractionTraces(conversationId?: string): readonly InteractionTrace[] {
  if (!conversationId) return [...traceList];
  return traceList.filter((trace) => trace.conversationId === conversationId);
}

export function clearInteractionTraces(): void {
  traceList.length = 0;
  latestByConversation.clear();
}
