/**
 * Source trust tiers.
 *
 * Corroboration counted origins but treated every origin as equal, so a vendor's
 * own documentation and a content-farm recap scored the same. The tier is a
 * small, explainable prior used when a claim's confidence is computed: primary
 * and official sources get a nudge, aggregators get a penalty.
 *
 * This is a ranking signal, never a truth verdict: a low-tier source can still
 * corroborate, and a high-tier one can still contradict.
 */

export type TrustTier = 0 | 1 | 2;

/** Official documentation hosts for the ecosystems this app talks about. */
const OFFICIAL_HOSTS = new Set([
  'nodejs.org',
  'python.org',
  'docs.python.org',
  'developer.mozilla.org',
  'react.dev',
  'docs.github.com',
  'kubernetes.io',
  'npmjs.com',
  'docs.npmjs.com',
  'typescriptlang.org',
  'go.dev',
  'rust-lang.org',
  'docs.rs',
]);

/** Hosts that are reposts, recaps or discussion, not evidence. */
const AGGREGATOR_HOSTS = new Set([
  'medium.com',
  'reddit.com',
  'quora.com',
  'pinterest.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'substack.com',
]);

function hostOf(domain: string): string {
  const trimmed = domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  return trimmed.split('/')[0].split(':')[0];
}

export function trustTierFor(domain: string | null | undefined): TrustTier {
  if (!domain) return 1;
  const host = hostOf(domain);
  if (!host) return 1;

  if (AGGREGATOR_HOSTS.has(host)) return 0;
  if (OFFICIAL_HOSTS.has(host)) return 2;
  if (/\.(gov|edu|int|mil)$/.test(host)) return 2;
  if (/^(docs?|developer|platform)\./.test(host)) return 2;
  return 1;
}

/** Confidence adjustment contributed by the source's tier. */
export function trustAdjustment(domain: string | null | undefined): number {
  const tier = trustTierFor(domain);
  return tier === 2 ? 0.05 : tier === 0 ? -0.05 : 0;
}
