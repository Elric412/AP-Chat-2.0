import { classifyResearchIntent } from './research-intent';

const RESEARCH_FIRST = new Set(['web_research', 'web_plan', 'research_inspect']);

/**
 * Put the dedicated research tools ahead of web_search when the request is a
 * broad research task. Ordering is advisory to the model; the host-side guard
 * in executeWebTool is the enforcement. A small model that copies the first
 * plausible tool is far more likely to pick web_research when it is listed
 * first.
 */
export function prioritizeResearchTools<T extends { name: string }>(
  definitions: readonly T[],
  requestText: string | undefined,
): T[] {
  const copy = [...definitions];
  if (!requestText || !classifyResearchIntent(requestText).research) return copy;
  if (!copy.some((definition) => definition.name === 'web_research')) return copy;
  const first = copy.filter((definition) => RESEARCH_FIRST.has(definition.name));
  const rest = copy.filter((definition) => !RESEARCH_FIRST.has(definition.name));
  return [...first, ...rest];
}
