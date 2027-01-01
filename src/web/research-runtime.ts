/**
 * Session-scoped research runtime.
 *
 * One research engine per conversation, backed by a dedicated WebEngine with
 * the research budget tier. Reusing it across turns keeps citation handles and
 * source caches valid while keeping research evidence separate from ordinary
 * web-search turns.
 */

import { WebEngine, getConversationProvenance } from './engine';
import { TIER_CAPS } from './budget';
import { createWebResearchPort } from './research-port';
import { createPlatformResearchPort } from '../sources/research-port';
import { ResearchEngine } from '../research/engine';
import { browserResearchRunStore } from '../research/repo';
import { browserContextArchiveStore } from '../context/archive';
import { publishResearchEvent } from '../research/event-bus';
import type { ResearchModel } from '../research/types';

const engines = new Map<string, ResearchEngine>();
const webEngines = new Map<string, WebEngine>();
const researchModels = new Map<string, ResearchModel>();
const researchObjectives = new Map<string, string>();
const MAX_ENGINES = 8;

function objectiveTokens(text: string): Set<string> {
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'about', 'into', 'some', 'please', 'research', 'investigate', 'comprehensive', 'overview']);
  return new Set(
    text.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').split(/\s+/)
      .filter((token) => token.length > 2 && !stop.has(token)),
  );
}

/** Records that the dedicated research workflow ran for this conversation's request. */
export function markResearchInvocation(conversationId: string | null | undefined, objective: string): void {
  if (!objective.trim()) return;
  researchObjectives.set(keyOf(conversationId), objective);
}

/**
 * True when web_research (or a continuation) was already invoked for this
 * request. A different request in the same conversation still needs its own
 * research invocation, so a stale flag cannot disable the routing guard.
 */
export function hasResearchInvocation(conversationId: string | null | undefined, objective?: string): boolean {
  const recorded = researchObjectives.get(keyOf(conversationId));
  if (!recorded) return false;
  if (!objective) return true;
  const a = objectiveTokens(recorded);
  const b = objectiveTokens(objective);
  if (a.size === 0 || b.size === 0) return recorded.trim() === objective.trim();
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / Math.min(a.size, b.size) >= 0.35;
}

function keyOf(conversationId?: string | null): string {
  return conversationId || 'research';
}

/** Register the provider-backed advisor for this conversation's next calls. */
export function registerResearchModel(
  conversationId: string | null | undefined,
  model: ResearchModel | undefined,
): void {
  const key = keyOf(conversationId);
  if (model) researchModels.set(key, model);
  else researchModels.delete(key);
}

export function getResearchEngine(
  conversationId?: string | null,
  searchContext?: { userId?: string; credentials?: Record<string, string> },
): ResearchEngine {
  const key = keyOf(conversationId);
  const model = researchModels.get(key);
  const existing = engines.get(key);
  if (existing) {
    existing.setModel(model);
    if (searchContext) {
      webEngines.get(key)?.setSearchContext(searchContext);
    }
    return existing;
  }
  if (engines.size >= MAX_ENGINES) {
    const oldest = engines.keys().next();
    if (!oldest.done) {
      engines.delete(oldest.value);
      webEngines.delete(oldest.value);
    }
  }
  const web = new WebEngine({
    conversationId: `research:${key}`,
    caps: TIER_CAPS[4],
    // Research sources stay openable from the chat's web_open / source_read,
    // and chat search results stay openable from research continuations.
    provenance: getConversationProvenance(key),
    ...(searchContext ? { searchContext } : {}),
  });
  const engine = new ResearchEngine({
    // The platform decorator keeps the web port intact and adds X, Reddit,
    // Hacker News and App Store reads, so Research Mode uses the same channels
    // as the agent's `source_*` tools.
    tools: createPlatformResearchPort(createWebResearchPort(web)),
    store: browserResearchRunStore,
    archiveStore: browserContextArchiveStore,
    emit: (event) => publishResearchEvent(event, keyOf(conversationId)),
    ...(model ? { model } : {}),
  });
  engines.set(key, engine);
  webEngines.set(key, web);
  return engine;
}

/** URLs the user typed are openable by any research run in this conversation. */
export function registerResearchUserText(conversationId: string | null | undefined, text: string): void {
  if (!text) return;
  const key = keyOf(conversationId);
  const web = webEngines.get(key);
  if (web) web.registerUserText(text);
}

export function resetResearchEngines(): void {
  engines.clear();
  webEngines.clear();
  researchModels.clear();
  researchObjectives.clear();
}
