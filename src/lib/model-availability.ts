/**
 * Model availability for a BYOK workspace.
 *
 * Whirl decides availability from a subscription entitlement; this app decides
 * from the vault. A provider is usable when the user has stored a key for it —
 * except for providers that never take a key (a local Ollama), which stay
 * selectable but are never chosen automatically, because "no key needed" is not
 * "a server is running".
 *
 * The set is tri-state on purpose: `null` means availability is not known yet
 * (the vault has not finished loading), and nothing must be dimmed or silently
 * reselected in that state.
 */

import type { ModelEntry, ProviderId } from '../types/models';
import { PROVIDER_META } from '../constants/provider-meta';

export type AvailableProviders = ReadonlySet<ProviderId> | null;

/** Providers that run without a credential. */
const KEYLESS_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>(['ollama']);

export function isKeylessProvider(providerId: ProviderId): boolean {
  return KEYLESS_PROVIDERS.has(providerId);
}

function isProviderId(value: string): value is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDER_META, value);
}

/**
 * Provider ids whose stored credential can still be used.
 *
 * A key the vault has verified as invalid is present but useless, so it is
 * excluded: the picker must not present a model as ready on the strength of a
 * credential the provider has already rejected. Unverified keys still count —
 * the vault validates format on save and most keys are never probed.
 */
export function providersWithKeys(
  records: readonly { providerId: string; healthStatus?: string }[],
): Set<ProviderId> {
  const available = new Set<ProviderId>();
  for (const record of records) {
    if (!isProviderId(record.providerId)) continue;
    if (record.healthStatus === 'invalid') continue;
    available.add(record.providerId);
  }
  return available;
}

/** Whether the picker should present a model as ready to run. */
export function isModelAvailable(
  providerId: string,
  available: AvailableProviders,
): boolean {
  if (available === null) return true;
  if (!isProviderId(providerId)) return false;
  return available.has(providerId) || isKeylessProvider(providerId);
}

/** Human-readable reason a model cannot run, for the picker's row label. */
export function unavailableReason(providerId: string): string {
  const meta = isProviderId(providerId) ? PROVIDER_META[providerId] : undefined;
  const name = meta?.displayName ?? providerId;
  return `No usable ${name} API key`;
}

/**
 * The model a turn should use given what the vault can actually reach.
 *
 * - unknown availability → keep the user's choice;
 * - the current choice's provider has a key → keep it;
 * - otherwise the first current, non-legacy model backed by a keyed provider;
 * - no keyed provider at all → keep the choice, so the send path surfaces the
 *   real missing-key error instead of this function inventing a different one.
 */
export function resolveModelSelection(
  models: readonly ModelEntry[],
  available: AvailableProviders,
  currentId: string,
): string {
  if (available === null || available.size === 0) return currentId;

  const current = models.find((model) => model.id === currentId);
  // A keyless provider is usable too; treating it as unkeyed here silently
  // replaced a selected Ollama model as soon as any other provider had a key.
  if (current && isModelAvailable(current.providerId, available)) return currentId;

  const fallback = models.find(
    (model) =>
      !model.isLegacy &&
      !model.deprecated &&
      available.has(model.providerId),
  );
  return fallback?.id ?? currentId;
}

/** Providers present in a lineup, keyed ones first, for filter menus. */
export function orderByAvailability<T extends { providerId: string }>(
  items: readonly T[],
  available: AvailableProviders,
): T[] {
  if (available === null) return [...items];
  const ready: T[] = [];
  const unready: T[] = [];
  for (const item of items) {
    if (isModelAvailable(item.providerId, available)) ready.push(item);
    else unready.push(item);
  }
  return [...ready, ...unready];
}
