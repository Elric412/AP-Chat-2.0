/**
 * Time-zone helpers for the homepage greeting.
 *
 * The app follows the device time zone by default. A stored IANA zone wins
 * when the device zone is not the user's: a remote browser, a travel laptop,
 * or a preview that runs in another country. Nothing here hardcodes an offset;
 * `Intl` applies the zone rules and its daylight-saving transitions.
 */

export const AUTOMATIC_TIME_ZONE = 'auto';

export interface ZonedClock {
  /** 0-23 in the target zone. */
  hour: number;
  minute: number;
  /** Local calendar day as an integer, safe to compare across zones. */
  dayNumber: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

/** True for an IANA zone name that `Intl` accepts. Rejects "auto" and garbage. */
export function isSupportedTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone.trim() || zone === AUTOMATIC_TIME_ZONE) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone this device reports. Empty when the platform cannot say. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** Selectable zones, for the Settings picker. */
export function listTimeZones(): string[] {
  const supported = (
    Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  ).supportedValuesOf;
  let zones: string[] = [];
  try {
    zones = supported ? supported('timeZone') : [];
  } catch {
    zones = [];
  }
  const detected = browserTimeZone();
  if (detected && !zones.includes(detected)) zones = [detected, ...zones];
  return zones;
}

function zonedFormatter(zone: string): Intl.DateTimeFormat | null {
  const cached = formatterCache.get(zone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(zone, formatter);
    return formatter;
  } catch {
    return null;
  }
}

function dayNumberFrom(year: number, monthIndex: number, day: number): number {
  return Math.floor(Date.UTC(year, monthIndex, day) / 86_400_000);
}

/**
 * Hour, minute and local day for `date` in `zone`.
 * A missing or invalid zone falls back to the device clock; an invalid date
 * returns null so callers can use their own safe stand-in.
 */
export function getZonedClock(date: Date, zone?: string | null): ZonedClock | null {
  if (!Number.isFinite(date.getTime())) return null;

  if (!isSupportedTimeZone(zone)) {
    return {
      hour: date.getHours(),
      minute: date.getMinutes(),
      dayNumber: dayNumberFrom(date.getFullYear(), date.getMonth(), date.getDate()),
    };
  }

  const formatter = zonedFormatter(zone);
  if (!formatter) return null;

  const parts = formatter.formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((item) => item.type === type);
    return part ? Number(part.value) : Number.NaN;
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  const hour = read('hour');
  const minute = read('minute');

  if (![year, month, day, hour, minute].every(Number.isFinite)) return null;

  return {
    // Some engines report midnight as 24 even with h23; normalise it.
    hour: hour === 24 ? 0 : hour,
    minute,
    dayNumber: dayNumberFrom(year, month - 1, day),
  };
}
