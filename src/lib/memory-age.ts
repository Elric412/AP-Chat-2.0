/**
 * Age helpers for learned memory items.
 *
 * Adapted from Claude Code's `memdir/memoryAge`: models are poor at date
 * arithmetic, so a raw ISO timestamp does not trigger staleness reasoning
 * the way "47 days ago" does. Staleness is only surfaced for items older
 * than one day; fresher items read as noise.
 */

export function memoryAgeDays(value: string | number | Date, now: number = Date.now()): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.floor((now - ms) / 86_400_000));
}

export function memoryAge(value: string | number | Date, now?: number): string {
  const days = memoryAgeDays(value, now);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

export function isStaleMemory(value: string | number | Date, now?: number): boolean {
  return memoryAgeDays(value, now) > 1;
}