/**
 * Browser bridge to the server's mission intent router.
 *
 * Local chat runs in the browser, but mission state is server-authoritative.
 * This call is best-effort and bounded: a slow, unavailable or unauthenticated
 * server never delays or blocks ordinary conversation.
 */

export interface AutomaticMissionNotice {
  readonly decision: string;
  readonly missionId: string | null;
  readonly created: boolean;
  readonly detail: string;
}

export interface AutomaticMissionRequest {
  readonly text: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly recentTurns?: ReadonlyArray<{ readonly role: 'user' | 'assistant'; readonly text: string }>;
  readonly timeoutMs?: number;
}

export async function notifyAutomaticMission(
  input: AutomaticMissionRequest,
): Promise<AutomaticMissionNotice | null> {
  if (typeof fetch !== 'function') return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(500, input.timeoutMs ?? 2_500));
  try {
    const response = await fetch('/api/intelligence-os/intent', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        text: input.text,
        conversationId: input.conversationId,
        messageId: input.messageId,
        recentTurns: input.recentTurns ?? [],
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    if (typeof body.decision !== 'string') return null;
    return {
      decision: body.decision,
      missionId: typeof body.missionId === 'string' ? body.missionId : null,
      created: body.created === true,
      detail: typeof body.detail === 'string' ? body.detail : '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
