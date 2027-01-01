/**
 * Durable schedule parsing and occurrence computation.
 *
 * A recurring schedule fires on its own grid, never relative to when the last
 * run finished, so a slow run does not drift later slots. Missed-run policies
 * decide what a host that was down owes the task:
 * - `skip`: drop missed slots and resume at the next future occurrence;
 * - `once`: fire one catch-up (the most recent missed slot), then resume;
 * - `all`: fire every missed slot in order, capped by the caller's bound.
 *
 * The module is pure so the scheduler and its tests share one implementation of
 * cron fields, timezones and grid arithmetic.
 */

export type MissedRunPolicy = 'skip' | 'once' | 'all';
export const MISSED_RUN_POLICIES: readonly MissedRunPolicy[] = ['skip', 'once', 'all'];

export interface CronFields {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

export type ParsedSchedule =
  | { readonly kind: 'every'; readonly intervalMs: number }
  | { readonly kind: 'cron'; readonly fields: CronFields; readonly expression: string }
  | { readonly kind: 'at'; readonly atMs: number };

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

const DURATION_UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(input: string): number {
  const match = /^(\d+)\s*([smhd])$/i.exec(input.trim());
  if (!match) throw new ScheduleError(`Invalid duration "${input}". Use a value such as 30s, 10m, 4h or 1d.`);
  const amount = Number(match[1]);
  const unit = DURATION_UNITS[match[2]!.toLowerCase()]!;
  const ms = amount * unit;
  if (!Number.isFinite(ms) || ms < 1_000 || ms > 366 * 86_400_000) {
    throw new ScheduleError('Duration must be between 1 second and 366 days.');
  }
  return ms;
}

function parseField(spec: string, min: number, max: number, label: string): number[] {
  const values = new Set<number>();
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new ScheduleError(`Empty ${label} field in schedule.`);
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new ScheduleError(`Invalid step "${stepPart}" in ${label}.`);
    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart!.includes('-')) {
      const [a, b] = rangePart!.split('-');
      start = Number(a);
      end = Number(b);
    } else {
      start = Number(rangePart);
      end = stepPart === undefined ? Number(rangePart) : max;
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new ScheduleError(`Invalid range "${rangePart}" in ${label} (allowed ${min}-${max}).`);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

const WEEKDAY_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

function parseCron(expression: string): CronFields {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new ScheduleError('Cron schedules need five fields: minute hour day-of-month month day-of-week.');
  }
  const [minuteSpec, hourSpec, domSpec, monthSpec, dowSpec] = parts as [string, string, string, string, string];
  const normalizeDow = (spec: string): string =>
    spec
      .split(',')
      .map((entry) => {
        const upper = entry.trim().toUpperCase();
        if (WEEKDAY_NAMES[upper] !== undefined) return String(WEEKDAY_NAMES[upper]);
        return entry;
      })
      .join(',');
  const daysOfWeekRaw = parseField(normalizeDow(dowSpec), 0, 7, 'day-of-week').map((value) => (value === 7 ? 0 : value));
  return {
    minutes: parseField(minuteSpec, 0, 59, 'minute'),
    hours: parseField(hourSpec, 0, 23, 'hour'),
    daysOfMonth: parseField(domSpec, 1, 31, 'day-of-month'),
    months: parseField(monthSpec, 1, 12, 'month'),
    daysOfWeek: [...new Set(daysOfWeekRaw)].sort((a, b) => a - b),
    domWildcard: domSpec.trim() === '*',
    dowWildcard: dowSpec.trim() === '*',
  };
}

export function parseSchedule(expression: string): ParsedSchedule {
  const trimmed = expression.trim();
  if (!trimmed) throw new ScheduleError('Schedule expression is required.');
  if (trimmed.startsWith('@every ')) {
    return { kind: 'every', intervalMs: parseDurationMs(trimmed.slice('@every '.length)) };
  }
  if (trimmed.startsWith('@at ')) {
    const raw = trimmed.slice('@at '.length).trim();
    const atMs = Date.parse(raw);
    if (!Number.isFinite(atMs)) throw new ScheduleError(`Invalid one-shot time "${raw}". Use an ISO timestamp.`);
    return { kind: 'at', atMs };
  }
  return { kind: 'cron', fields: parseCron(trimmed), expression: trimmed };
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function zonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
  const lookup: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') lookup[part.type] = Number(part.value);
  }
  return {
    year: lookup.year ?? 1970,
    month: lookup.month ?? 1,
    day: lookup.day ?? 1,
    hour: lookup.hour === 24 ? 0 : (lookup.hour ?? 0),
    minute: lookup.minute ?? 0,
    second: lookup.second ?? 0,
  };
}

function offsetMsAt(utcMs: number, timeZone: string): number {
  const p = zonedParts(utcMs, timeZone);
  const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asIfUtc - Math.floor(utcMs / 1000) * 1000;
}

function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = naive;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    utc = naive - offsetMsAt(utc, timeZone);
  }
  return utc;
}

function dayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

const MAX_CRON_SCAN_MINUTES = 366 * 24 * 60;

function nextCronOccurrence(fields: CronFields, afterMs: number, timeZone: string): number | null {
  // Start at the first minute boundary strictly after `afterMs` in the target zone.
  const startParts = zonedParts(afterMs + 1_000, timeZone);
  let cursor = zonedTimeToUtc(
    startParts.year,
    startParts.month,
    startParts.day,
    startParts.hour,
    startParts.minute,
    timeZone,
  );
  if (cursor <= afterMs) cursor += 60_000;
  const local = { ...startParts };

  for (let scanned = 0; scanned < MAX_CRON_SCAN_MINUTES; scanned += 1) {
    const month = local.month;
    const day = local.day;
    const dow = dayOfWeek(local.year, month, day);
    const monthOk = fields.months.includes(month);
    const domOk = fields.daysOfMonth.includes(day);
    const dowOk = fields.daysOfWeek.includes(dow);
    // Standard cron: when both day fields are restricted, either may match.
    const dayOk = fields.domWildcard && fields.dowWildcard
      ? true
      : fields.domWildcard
        ? dowOk
        : fields.dowWildcard
          ? domOk
          : domOk || dowOk;

    if (monthOk && dayOk) {
      for (const hour of fields.hours) {
        if (hour < local.hour) continue;
        for (const minute of fields.minutes) {
          if (hour === local.hour && minute < local.minute) continue;
          const candidate = zonedTimeToUtc(local.year, local.month, local.day, hour, minute, timeZone);
          if (candidate > afterMs) return candidate;
        }
      }
    }

    // Advance to the next minute; recompute local calendar fields when the UTC
    // day boundary is crossed so DST transitions stay anchored to local time.
    const nextUtc = cursor + 60_000;
    cursor = nextUtc;
    const next = zonedParts(cursor, timeZone);
    if (next.year === local.year && next.month === local.month && next.day === local.day) {
      local.hour = next.hour;
      local.minute = next.minute;
    } else {
      local.year = next.year;
      local.month = next.month;
      local.day = next.day;
      local.hour = next.hour;
      local.minute = next.minute;
    }
  }
  return null;
}

/** The first occurrence of `schedule` strictly after `afterMs`. */
export function nextOccurrence(schedule: ParsedSchedule, afterMs: number, timeZone: string, anchorMs = afterMs): number | null {
  if (schedule.kind === 'at') return schedule.atMs > afterMs ? schedule.atMs : null;
  if (schedule.kind === 'every') {
    if (schedule.intervalMs <= 0) return null;
    const steps = Math.floor((afterMs - anchorMs) / schedule.intervalMs) + 1;
    return anchorMs + steps * schedule.intervalMs;
  }
  return nextCronOccurrence(schedule.fields, afterMs, timeZone);
}

export interface DueSlotsInput {
  readonly schedule: ParsedSchedule;
  readonly anchorMs: number;
  readonly lastScheduledMs: number | null;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly missedPolicy: MissedRunPolicy;
  readonly maxCatchup: number;
}

export interface DueSlotsResult {
  /** Slots whose occurrence is due and selected for execution, oldest first. */
  readonly slots: readonly number[];
  /** Timestamp of the grid position the automation has advanced to. */
  readonly cursorMs: number;
  readonly skipped: number;
  /** True when slots remain for a later tick because the catch-up bound was hit. */
  readonly pendingOverflow: boolean;
}

const MAX_SCAN_OCCURRENCES = 5_000;

/**
 * Compute which occurrences are due now and how far the schedule cursor moves.
 *
 * The cursor is the last grid position already accounted for (`null` before the
 * first evaluation). For one-shot schedules the only slot is the timestamp, and
 * it is due once the clock passes it.
 */
export function computeDueSlots(input: DueSlotsInput): DueSlotsResult {
  const maxCatchup = Math.max(1, Math.min(100, Math.trunc(input.maxCatchup)));
  // The cursor starts at the anchor, so the first occurrence is strictly after
  // creation rather than firing immediately at creation time.
  const cursor = input.lastScheduledMs ?? input.anchorMs;

  if (input.schedule.kind === 'at') {
    const at = input.schedule.atMs;
    if (input.lastScheduledMs !== null) {
      return { slots: [], cursorMs: Math.max(input.lastScheduledMs, at), skipped: 0, pendingOverflow: false };
    }
    if (at <= input.nowMs) return { slots: [at], cursorMs: at, skipped: 0, pendingOverflow: false };
    return { slots: [], cursorMs: cursor, skipped: 0, pendingOverflow: false };
  }

  const due: number[] = [];
  let scanCursor = cursor;
  let overflow = false;
  for (let count = 0; count < MAX_SCAN_OCCURRENCES; count += 1) {
    const next = nextOccurrence(input.schedule, scanCursor, input.timeZone, input.anchorMs);
    if (next === null || next > input.nowMs) break;
    due.push(next);
    scanCursor = next;
    // For catch-up policies only the count matters for skip/once; for `all` we
    // stop collecting after one batch and let the next tick continue.
    if (input.missedPolicy === 'all' && due.length >= maxCatchup) {
      overflow = true;
      break;
    }
  }

  if (due.length === 0) {
    return { slots: [], cursorMs: cursor, skipped: 0, pendingOverflow: false };
  }

  if (input.missedPolicy === 'all') {
    return {
      slots: due,
      cursorMs: due[due.length - 1]!,
      skipped: 0,
      pendingOverflow: overflow,
    };
  }

  const latest = due[due.length - 1]!;
  if (input.missedPolicy === 'once') {
    return { slots: [latest], cursorMs: latest, skipped: due.length - 1, pendingOverflow: false };
  }
  return { slots: [], cursorMs: latest, skipped: due.length, pendingOverflow: false };
}

export function describeSchedule(schedule: ParsedSchedule): string {
  if (schedule.kind === 'every') {
    const { intervalMs } = schedule;
    if (intervalMs % 86_400_000 === 0) return `every ${intervalMs / 86_400_000}d`;
    if (intervalMs % 3_600_000 === 0) return `every ${intervalMs / 3_600_000}h`;
    if (intervalMs % 60_000 === 0) return `every ${intervalMs / 60_000}m`;
    return `every ${intervalMs / 1_000}s`;
  }
  if (schedule.kind === 'at') return `at ${new Date(schedule.atMs).toISOString()}`;
  return `cron ${schedule.expression}`;
}
