import { describe, expect, it } from 'vitest';
import {
  HOURLY_GREETINGS,
  getLocalHour,
  greetingFor,
  localDayNumber,
  msUntilNextHour,
  renderGreeting,
  sanitizeDisplayName,
  selectGreetingTemplate,
} from '../lib/greetings';

/** Local-time constructor: `getHours()` returns `hour` in any timezone. */
const at = (hour: number, minute = 0, day = 15, month = 6) =>
  new Date(2026, month - 1, day, hour, minute, 0, 0);

const MAX_HEADLINE_LENGTH = 60;

describe('hourly greeting library', () => {
  it('has a curated pool for every hour of the day', () => {
    expect(HOURLY_GREETINGS).toHaveLength(24);
    for (let hour = 0; hour < 24; hour += 1) {
      const pool = HOURLY_GREETINGS[hour];
      expect(pool.length, `hour ${hour}`).toBeGreaterThanOrEqual(4);
      for (const template of pool) {
        expect(template.trim().length, `hour ${hour}`).toBeGreaterThan(0);
        expect(template, `hour ${hour}`).not.toContain('—');
        expect(renderGreeting(template, null).length, `hour ${hour}: ${template}`)
          .toBeLessThanOrEqual(MAX_HEADLINE_LENGTH);
      }
    }
  });

  it('keeps the variations inside an hour distinct', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const pool = HOURLY_GREETINGS[hour];
      expect(new Set(pool).size, `hour ${hour}`).toBe(pool.length);
    }
  });

  it('selects from the pool for the current local hour', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const template = selectGreetingTemplate(at(hour));
      expect(HOURLY_GREETINGS[hour], `hour ${hour}`).toContain(template);
    }
  });

  it('changes the message when the hour changes', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const next = (hour + 1) % 24;
      expect(greetingFor(at(hour)), `${hour} -> ${next}`).not.toBe(
        greetingFor(at(next)),
      );
    }
  });

  it('changes the variation across different dates at the same hour', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const seen = new Set<string>();
      for (let day = 1; day <= 4; day += 1) {
        seen.add(greetingFor(at(hour, 0, day)));
      }
      expect(seen.size, `hour ${hour}`).toBe(4);
    }
  });

  it('is stable for the same date, hour and identity', () => {
    const date = at(9, 41);
    const first = greetingFor(date, { identity: 'session-abc', name: 'Elric' });
    for (let i = 0; i < 25; i += 1) {
      expect(greetingFor(date, { identity: 'session-abc', name: 'Elric' })).toBe(first);
    }
  });

  it('gives different identities their own rotation offset', () => {
    const date = at(14);
    const plain = new Set<string>();
    for (let day = 1; day <= 4; day += 1) {
      plain.add(selectGreetingTemplate(at(14, 0, day), 'user-a'));
    }
    expect(plain.size).toBe(4);
    // Still inside the correct pool, just a different starting point.
    expect(HOURLY_GREETINGS[14]).toContain(selectGreetingTemplate(date, 'user-a'));
  });

  it('crosses midnight into the next hour pool', () => {
    const beforeMidnight = new Date(2026, 5, 15, 23, 59, 59, 999);
    const afterMidnight = new Date(2026, 5, 16, 0, 0, 0, 0);

    expect(getLocalHour(beforeMidnight)).toBe(23);
    expect(getLocalHour(afterMidnight)).toBe(0);
    expect(HOURLY_GREETINGS[23]).toContain(selectGreetingTemplate(beforeMidnight));
    expect(HOURLY_GREETINGS[0]).toContain(selectGreetingTemplate(afterMidnight));
    expect(selectGreetingTemplate(beforeMidnight)).not.toBe(
      selectGreetingTemplate(afterMidnight),
    );
    expect(localDayNumber(afterMidnight)).toBe(localDayNumber(beforeMidnight) + 1);
  });

  it('measures the wait to the next local hour boundary', () => {
    expect(msUntilNextHour(at(10, 0))).toBe(3_600_000);
    expect(msUntilNextHour(at(10, 15))).toBe(45 * 60_000);
    expect(
      msUntilNextHour(new Date(2026, 5, 15, 23, 59, 30, 500)),
    ).toBe(29_500);
  });

  it('reads the browser local hour, including daylight-saving shifts', () => {
    for (let month = 0; month < 12; month += 1) {
      const date = new Date(2026, month, 15, 3, 30, 0, 0);
      expect(getLocalHour(date), `month ${month + 1}`).toBe(3);
    }
  });

  it('falls back safely when the clock value is invalid', () => {
    const invalid = new Date('not a date');
    expect(getLocalHour(invalid)).toBe(12);
    expect(msUntilNextHour(invalid)).toBe(3_600_000);
    expect(localDayNumber(invalid)).toBe(0);
    expect(HOURLY_GREETINGS[12]).toContain(selectGreetingTemplate(invalid));
  });
});

describe('greeting name interpolation', () => {
  it('fills the name into a template that wants one', () => {
    expect(renderGreeting('Good morning, {name}.', 'Elric')).toBe('Good morning, Elric.');
    expect(renderGreeting("What's the plan, {name}?", 'Elric')).toBe(
      "What's the plan, Elric?",
    );
  });

  it('drops the name clause cleanly when the name is missing', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      for (const template of HOURLY_GREETINGS[hour]) {
        const text = renderGreeting(template, null);
        expect(text, template).not.toContain('{name}');
        expect(text, template).not.toMatch(/,\s*[.?!]/);
        expect(text, template).not.toMatch(/\s{2,}/);
        expect(/[.?]$/.test(text), template).toBe(true);
      }
    }
  });

  it('accepts a clean display name', () => {
    expect(sanitizeDisplayName('  Elric  ')).toBe('Elric');
    expect(sanitizeDisplayName('Elric\nRahman')).toBe('Elric Rahman');
    expect(sanitizeDisplayName('A'.repeat(80))?.length).toBe(32);
  });

  it('rejects an email, an empty name, and a non-string', () => {
    expect(sanitizeDisplayName('elric@example.com')).toBeNull();
    expect(sanitizeDisplayName('   ')).toBeNull();
    expect(sanitizeDisplayName(null)).toBeNull();
    expect(sanitizeDisplayName(42)).toBeNull();
  });

  it('never renders a placeholder or an email as a name', () => {
    const headline = greetingFor(at(6), { name: 'elric@example.com' });
    expect(headline).not.toContain('@');
    expect(headline).not.toContain('{name}');
  });
});
