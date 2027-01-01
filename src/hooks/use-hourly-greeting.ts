import { useEffect, useMemo, useState } from 'react';
import { useAuth } from './use-auth';
import { useAppStore } from '../store';
import {
  getHourInZone,
  msUntilNextHour,
  renderGreeting,
  sanitizeDisplayName,
  selectGreetingTemplate,
} from '../lib/greetings';
import { AUTOMATIC_TIME_ZONE, getZonedClock } from '../lib/time-zone';

export interface HourlyGreeting {
  /** Local hour (0-23) in the active zone, or null until the clock is read. */
  hour: number | null;
  /** The headline to render, or null until the client clock has been read. */
  headline: string | null;
}

/** The same local day and hour in the active zone: nothing to re-render. */
function sameBucket(a: Date, b: Date, timeZone: string | null): boolean {
  const left = getZonedClock(a, timeZone);
  const right = getZonedClock(b, timeZone);
  if (!left || !right) return false;
  return left.hour === right.hour && left.dayNumber === right.dayNumber;
}

function readDisplayName(user: ReturnType<typeof useAuth>['user']): string | null {
  const meta = user?.user_metadata as Record<string, unknown> | undefined;
  return (
    sanitizeDisplayName(meta?.display_name) ??
    sanitizeDisplayName(meta?.full_name) ??
    sanitizeDisplayName(meta?.name)
  );
}

/**
 * Time-aware headline for the empty state.
 *
 * The clock is read after mount, never during render, so a server render and
 * its first client render agree. The hour comes from the stored time zone when
 * the user set one, otherwise from the device. One timeout is re-armed at each
 * hour boundary; the tab regaining focus re-syncs in case the timer was
 * throttled.
 */
export function useHourlyGreeting(): HourlyGreeting {
  const { user } = useAuth();
  const name = readDisplayName(user);
  const identity = user?.id ?? '';
  const storedTimeZone = useAppStore((state) => state.timeZone);
  const timeZone = storedTimeZone === AUTOMATIC_TIME_ZONE ? null : storedTimeZone;
  const [clock, setClock] = useState<Date | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const sync = () => {
      if (stopped) return;
      const now = new Date();
      setClock((previous) => (previous && sameBucket(previous, now, timeZone) ? previous : now));
      timer = setTimeout(sync, msUntilNextHour(now) + 50);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (timer) clearTimeout(timer);
      sync();
    };

    // A zone change must also re-read the clock.
    sync();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [timeZone]);

  const headline = useMemo(() => {
    if (!clock) return null;
    return renderGreeting(selectGreetingTemplate(clock, identity, timeZone), name);
  }, [clock, identity, name, timeZone]);

  return { hour: clock ? getHourInZone(clock, timeZone) : null, headline };
}
