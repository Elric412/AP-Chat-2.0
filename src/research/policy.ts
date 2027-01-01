/**
 * Research execution policy.
 *
 * This is deliberately server-safe and independent of the composer: a client
 * cannot disable search for a research run by sending `webSearchEnabled: false`.
 */
export interface ResearchSearchPolicy {
  enabled: true;
  /** True when the request tried to disable the mandatory capability. */
  forced: boolean;
}

export function enforceResearchSearch(requested: boolean | undefined): ResearchSearchPolicy {
  return { enabled: true, forced: requested !== true };
}
