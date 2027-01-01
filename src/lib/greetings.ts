/**
 * Hourly homepage greetings.
 *
 * One curated pool per local hour (00-23). Each pool holds several voices, so
 * the same hour does not read the same way every day. Selection is a pure
 * rotation over the local date, the local hour, and a stable identity offset:
 * no randomness, no backend, no re-render churn.
 *
 * A template may contain `{name}` only in the form `, {name}`. When the name is
 * missing the clause is dropped whole, so the sentence still reads naturally.
 */

import { getZonedClock } from './time-zone';

export const HOURLY_GREETINGS: readonly (readonly string[])[] = [
  /* 00 */ [
    "The world is quiet. What's on your mind?",
    'Midnight. This is where the good ideas usually start.',
    "It's late. What are you still thinking about?",
    'Awake at midnight? Stay a while.',
  ],
  /* 01 */ [
    'Late-night thoughts, anyone?',
    "One in the morning. Ask the question you've been avoiding.",
    'Still up? Bring the thought with you.',
    'The quietest hour of the day. Use it.',
  ],
  /* 02 */ [
    "Still awake? Let's make it interesting.",
    'Two in the morning. This is where the strange ideas live.',
    'The house is asleep. What are you working on?',
    '2 a.m. thoughts deserve a listener.',
  ],
  /* 03 */ [
    "Moonlight chat. What's keeping you up?",
    'Three in the morning. No judgement here.',
    "Can't sleep? Neither can the idea, apparently.",
    'The world is asleep. You do not have to be.',
  ],
  /* 04 */ [
    'A quiet hour for curious minds.',
    'Four in the morning. Rare company.',
    'The sky is changing. What are you thinking about?',
    "Yes, it's 4 a.m. Let's make it count.",
  ],
  /* 05 */ [
    'The early light brings new ideas.',
    "Five o'clock. The day hasn't started arguing yet.",
    "You're up before the noise. What's first?",
    'First light. What are we doing with it?',
  ],
  /* 06 */ [
    'Good morning, {name}.',
    "Morning. What's the plan?",
    'Coffee first, then the hard question.',
    'The day is fresh. What goes on it?',
  ],
  /* 07 */ [
    'A new day. What are we building?',
    'Seven already. Where do we start?',
    "Morning, {name}. What's the first move?",
    "Early enough to get ahead. What's the goal?",
  ],
  /* 08 */ [
    "Eight in the morning. What's the one thing today?",
    'Fresh start. What are we making?',
    "Morning, {name}. What's worth your attention?",
    'The day is open. Pick something good.',
  ],
  /* 09 */ [
    'Ready to make something happen?',
    "Nine o'clock. Let's turn a thought into work.",
    "What's the plan, {name}?",
    'Good hour for the thing you keep postponing.',
  ],
  /* 10 */ [
    "What's worth exploring today?",
    "Ten. The day has warmed up. What's next?",
    "Got a question you haven't asked yet?",
    "The morning's best hour. Use it on something real.",
  ],
  /* 11 */ [
    'Got something interesting brewing?',
    'Eleven. Almost lunch, plenty of time.',
    'What would make today a good one?',
    'Halfway to noon. What are we doing?',
  ],
  /* 12 */ [
    'Midday break or a new big idea?',
    'Noon. Eat something, then tell me the plan.',
    "Lunch can wait. What's on your mind?",
    "Midday. Let's get one more thing done.",
  ],
  /* 13 */ [
    "Let's make this afternoon count.",
    "One o'clock. The afternoon, properly started.",
    "What's the afternoon for, {name}?",
    "Post-lunch brain. What's it chewing on?",
  ],
  /* 14 */ [
    'What are we figuring out today?',
    'Two in the afternoon. The quiet working hours.',
    'Afternoon slump or afternoon idea?',
    "Something to work through? I'm here.",
  ],
  /* 15 */ [
    'Afternoon curiosity hits different.',
    "Three o'clock. The day's second wind.",
    'What have you been meaning to look into?',
    'Afternoon light and a good question. Go.',
  ],
  /* 16 */ [
    'One more idea before the day moves on?',
    "Four o'clock. The last good working hour.",
    "What's left on today's list, {name}?",
    "The day is turning. What's still open?",
  ],
  /* 17 */ [
    "What's on your mind this evening?",
    'Five. Work is ending. The ideas are not.',
    'Evening, {name}. How did today go?',
    "The light is going gold. What's next?",
  ],
  /* 18 */ [
    'Good evening, {name}.',
    'Evening. What are we exploring?',
    "Six o'clock. The day loosens its grip.",
    "Dinner can wait a minute. What's on your mind?",
  ],
  /* 19 */ [
    "Evening mode. Let's explore something.",
    'Seven. The good part of the day, some would say.',
    "What's interesting tonight?",
    'Evening, {name}. Where shall we go?',
  ],
  /* 20 */ [
    "The day's winding down. Ideas aren't.",
    "Eight o'clock. Still curious?",
    'Evening question: what did you learn today?',
    'The night is yours. What are we making?',
  ],
  /* 21 */ [
    'A little evening inspiration?',
    'Nine. One more thing before bed?',
    "What's been on your mind all day, {name}?",
    'Late evening. A good time for a big question.',
  ],
  /* 22 */ [
    'One last adventure for today?',
    "Ten o'clock. The responsible hour to stop. Or not.",
    'What are we doing with the last of the day?',
    'Night, {name}. Something on your mind?',
  ],
  /* 23 */ [
    "The night is young. What's on your mind?",
    'Eleven. One hour of today left. Spend it well.',
    'One more thought before midnight?',
    'Late, {name}. What are we doing up?',
  ],
];

const MAX_NAME_LENGTH = 32;
/** Midday is the safe stand-in when the clock cannot be read. */
const FALLBACK_HOUR = 12;

/**
 * The hour for the visitor, in `timeZone` when one is given, otherwise in the
 * device zone. `Intl` and `Date#getHours` apply the zone rules and the current
 * daylight-saving offset, so no offset is hardcoded here.
 */
export function getHourInZone(date: Date = new Date(), timeZone?: string | null): number {
  const hour = getZonedClock(date, timeZone)?.hour;
  return hour !== undefined && Number.isInteger(hour) && hour >= 0 && hour <= 23
    ? hour
    : FALLBACK_HOUR;
}

/** The device-local hour. */
export function getLocalHour(date: Date = new Date()): number {
  return getHourInZone(date);
}

/** Milliseconds from `date` to the next local hour boundary. */
export function msUntilNextHour(date: Date = new Date()): number {
  if (!Number.isFinite(date.getTime())) return 3_600_000;
  const intoHour =
    date.getMinutes() * 60_000 + date.getSeconds() * 1_000 + date.getMilliseconds();
  return 3_600_000 - intoHour;
}

/** Local calendar day in `timeZone` (or the device zone) as a stable integer. */
export function localDayNumber(date: Date, timeZone?: string | null): number {
  return getZonedClock(date, timeZone)?.dayNumber ?? 0;
}

/** FNV-1a. Only used to give each identity its own rotation offset. */
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function modulo(value: number, length: number): number {
  return ((value % length) + length) % length;
}

/**
 * The template for this date and identity. Deterministic: the same date, hour
 * and identity always give the same line, and the day and hour each move the
 * pool index by one, so consecutive days and consecutive hours differ.
 */
export function selectGreetingTemplate(
  date: Date,
  identity = '',
  timeZone?: string | null,
): string {
  const hour = getHourInZone(date, timeZone);
  const pool = HOURLY_GREETINGS[hour];
  const offset = identity ? hashString(identity) % pool.length : 0;
  const index = modulo(localDayNumber(date, timeZone) + hour + offset, pool.length);
  return pool[index];
}

/** A display name that is safe and useful, or null. Never an email address. */
export function sanitizeDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const printable = Array.from(raw, (char) =>
    char.codePointAt(0)! < 0x20 || char.codePointAt(0) === 0x7f ? ' ' : char,
  ).join('');
  const cleaned = printable.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.includes('@')) return null;
  return cleaned.slice(0, MAX_NAME_LENGTH);
}

/** Fill `{name}`, or drop the name clause when there is no name. */
export function renderGreeting(template: string, name: string | null = null): string {
  if (!template.includes('{name}')) return template;
  if (!name) {
    return template.replace(/\s*,\s*\{name\}/g, '').replace(/\s+/g, ' ').trim();
  }
  return template.replace(/\{name\}/g, name);
}

/** The ready-to-render headline for this date, identity and time zone. */
export function greetingFor(
  date: Date,
  options: { identity?: string; name?: string | null; timeZone?: string | null } = {},
): string {
  return renderGreeting(
    selectGreetingTemplate(date, options.identity ?? '', options.timeZone),
    sanitizeDisplayName(options.name),
  );
}
