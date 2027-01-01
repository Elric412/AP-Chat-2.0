/**
 * WebSearchStatus — the web-search indicator for one assistant message.
 *
 * Sources come from the message's own citations, the query from the arguments
 * of the search tool call it actually made, and the "searching" state only
 * while that call is genuinely in flight. A turn that never searched renders
 * nothing at all.
 */

import { useMemo } from 'react';
import { WebSearch, type WebSource } from '../ui/web-search';
import type { MessageNode } from '../../types/messages';
import { deriveSearchActivity } from '../../lib/assistant-activity';

function faviconFor(url: string): string | undefined {
  try {
    return `https://www.google.com/s2/favicons?domain=${new URL(url).hostname}&sz=64`;
  } catch {
    return undefined;
  }
}

interface WebSearchStatusProps {
  message: MessageNode;
  isStreaming?: boolean;
  embedded?: boolean;
}

export function WebSearchStatus({ message, isStreaming = false, embedded = false }: WebSearchStatusProps): JSX.Element | null {
  const activity = useMemo(
    () => deriveSearchActivity(message, isStreaming),
    [message, isStreaming],
  );

  if (!activity) return null;

  const sources: WebSource[] = activity.sources.map((result, index) => ({
    id: `${result.url}#${index}`,
    title: result.title || result.url,
    url: result.url,
    snippet: result.snippet || undefined,
    favicon: faviconFor(result.url),
  }));

  return (
    <WebSearch
      sources={sources}
      status={activity.searching ? 'searching' : 'done'}
      query={activity.query}
      progress={activity.progress}
      defaultOpen={false}
      embedded={embedded}
      className="min-w-0"
    />
  );
}
