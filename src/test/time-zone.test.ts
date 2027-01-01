import { describe, expect, it } from 'vitest';
import {
  AUTOMATIC_TIME_ZONE,
  browserTimeZone,
  getZonedClock,
  isSupportedTimeZone,
  listTimeZones,
} from '../lib/time-zone';
import {
  greetingFor,
  HOURLY_GREETINGS,
  renderGreeting,
  selectGreetingTemplate,
} from '../lib/greetings';

const instant = (iso: string) => new Date(iso);

describe('time zone clock', () => {
  it('reads the hour in the requested zone, not on the device', () => {
    // 13:37 UTC is 19:37 in Dhaka (UTC+6) and 08:37 in New York in December.
    const now = instant('2026-12-09T13:37:00.000Z');
    expect(getZonedClock(now, 'Asia/Dhaka')?.hour).toBe(19);
    expect(getZonedClock(now, 'Asia/Dhaka')?.minute).toBe(37);
    expect(getZonedClock(now, 'America/New_York')?.hour).toBe(8);
  });

  it('applies daylight saving in the target zone', () => {
    const summer = instant('2026-07-09T13:37:00.000Z');
    expect(getZonedClock(summer, 'America/New_York')?.hour).toBe(9);
    expect(getZonedClock(summer, 'Asia/Dhaka')?.hour).toBe(19);
  });

  it('crosses the date line into the right calendar day', () => {
    const lateUtc = instant('2026-12-09T18:30:00.000Z');
    const dhaka = getZonedClock(lateUtc, 'Asia/Dhaka');
    const utc = getZonedClock(lateUtc, 'UTC');
    expect(dhaka?.hour).toBe(0);
    expect(dhaka?.dayNumber).toBe((utc?.dayNumber ?? 0) + 1);
  });

  it('falls back to the device zone for a missing or invalid zone', () => {
    const now = instant('2026-12-09T13:37:00.000Z');
    expect(getZonedClock(now, null)?.hour).toBe(now.getHours());
    expect(getZonedClock(now, 'Not/AZone')?.hour).toBe(now.getHours());
    expect(getZonedClock(now, AUTOMATIC_TIME_ZONE)?.hour).toBe(now.getHours());
  });

  it('returns null for an invalid date', () => {
    expect(getZonedClock(new Date('nope'), 'Asia/Dhaka')).toBeNull();
  });

  it('validates zone names', () => {
    expect(isSupportedTimeZone('Asia/Dhaka')).toBe(true);
    expect(isSupportedTimeZone('Not/AZone')).toBe(false);
    expect(isSupportedTimeZone(AUTOMATIC_TIME_ZONE)).toBe(false);
    expect(isSupportedTimeZone('')).toBe(false);
    expect(isSupportedTimeZone(undefined)).toBe(false);
  });

  it('offers the detected zone in the picker list', () => {
    const zones = listTimeZones();
    const detected = browserTimeZone();
    expect(Array.isArray(zones)).toBe(true);
    if (detected) expect(zones).toContain(detected);
  });
});

describe('greeting selection in a zone', () => {
  it('picks the pool for the hour in that zone', () => {
    const now = instant('2026-12-09T13:37:00.000Z');
    const evening = selectGreetingTemplate(now, '', 'Asia/Dhaka');
    const morning = selectGreetingTemplate(now, '', 'America/New_York');
    expect(HOURLY_GREETINGS[19]).toContain(evening);
    expect(HOURLY_GREETINGS[8]).toContain(morning);
    expect(evening).not.toBe(morning);
    expect(greetingFor(now, { timeZone: 'Asia/Dhaka' })).toBe(renderGreeting(evening));
  });
});
