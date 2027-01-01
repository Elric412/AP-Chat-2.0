/**
 * A model-visible plan.
 *
 * The agent's todo bar used to scrape tool names for anything containing
 * "task" while nothing ever produced such a call, so the bar was permanently
 * empty. The plan is now an explicit, validated object the model mutates with
 * `update_plan`, and the UI reads it from state.
 */

export type PlanStepStatus =
  | 'pending'
  | 'ready'
  | 'active'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'skipped'
  | 'cancelled';

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  /** When the step actually started, from the runtime, never inferred. */
  startedAt?: number | null;
  /** When the step reached a terminal state. */
  finishedAt?: number | null;
  /** Why the step failed or is blocked. */
  failureReason?: string;
  /** What the step produced, when the runtime recorded it. */
  result?: string;
  /** Successful tool calls the runtime attributed to this step. */
  evidenceCount?: number;
  /** The tool or operation that executed this step, when one is known. */
  executionRef?: string;
  /** Plan revision this step belongs to. */
  revision?: number;
  /**
   * Ids of steps that must be done before this one may start.
   *
   * Optional and additive: a plan without dependencies behaves exactly as it
   * always has, and the runtime falls back to plan order for it. A dependency
   * on an id the plan does not contain is dropped (with a note) rather than
   * failing the update, because a truncated plan is a formatting detail.
   */
  dependsOn?: string[];
}

/** A plan longer than this is narration, not a plan. */
export const MAX_PLAN_STEPS = 12;

const STATUSES = new Set<PlanStepStatus>([
  'pending', 'ready', 'active', 'waiting', 'done', 'failed', 'blocked', 'skipped', 'cancelled',
]);

/**
 * An id for a step that arrived without one.
 *
 * `step-<index>` renumbered whenever the model inserted or removed a step, so
 * every later step changed identity and the panel reset instead of updating in
 * place. Deriving the id from the title keeps the same outcome on the same row
 * across a re-plan; a title that repeats gets a suffix rather than a rejection.
 */
function deriveStepId(title: string, taken: ReadonlySet<string>): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'step';
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export type ParsedPlan =
  /** `notes` explains anything corrected on the way in; shown to the model. */
  | { ok: true; steps: PlanStep[]; notes: string[] }
  | { ok: false; error: string };

export interface ParsePlanOptions {
  /**
   * One step at a time. A plan claiming two active steps used to be rejected
   * outright, which left the user's checklist on the previous plan and cost the
   * model a turn to find out why. It is corrected instead: the first active step
   * is kept and the rest return to pending, with a note in the tool result.
   */
  singleActive?: boolean;
}

const STATUS_ALIASES: Record<string, PlanStepStatus> = {
  pending: 'pending',
  todo: 'pending',
  queued: 'pending',
  not_started: 'pending',
  ready: 'ready',
  active: 'active',
  in_progress: 'active',
  'in-progress': 'active',
  running: 'active',
  started: 'active',
  waiting: 'waiting',
  waiting_approval: 'waiting',
  waiting_for_approval: 'waiting',
  needs_approval: 'waiting',
  approval: 'waiting',
  done: 'done',
  completed: 'done',
  complete: 'done',
  blocked: 'blocked',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  skipped: 'skipped',
  skip: 'skipped',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  stopped: 'cancelled',
};

export function normalizePlanStatus(raw: unknown): PlanStepStatus {
  if (typeof raw !== 'string') return 'pending';
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, '_');
  if (STATUSES.has(normalized as PlanStepStatus)) return normalized as PlanStepStatus;
  return STATUS_ALIASES[normalized] ?? 'pending';
}

/**
 * A step's declared dependencies, reduced to usable ids.
 *
 * Bounded and quiet on purpose: a duplicated or self dependency is dropped
 * here because it is a formatting detail, and the plan must not be lost over
 * one. Dependencies on ids the plan does not contain are dropped below, once
 * every id is known.
 */
function normalizeDependsOn(raw: unknown, id: string): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const dependency = entry.trim();
    if (!dependency || dependency === id || out.includes(dependency)) continue;
    if (!STEP_ID_RE.test(dependency)) continue;
    out.push(dependency);
    if (out.length >= 8) break;
  }
  return out;
}

function planArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  // Models sometimes send the array as a JSON string inside the argument
  // object. Parsing it is safe (it is validated below); rejecting it cost a
  // whole turn for a formatting detail the tool can resolve itself.
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/** Step ids end up in prompts, React keys and follow-up tool calls. */
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function normalizeStepId(raw: string, title: string, taken: ReadonlySet<string>): { id: string; corrected: boolean } {
  if (STEP_ID_RE.test(raw)) return { id: raw, corrected: false };
  // A malformed id is not worth losing the plan over. Derive a stable slug
  // from the title, which is what an omitted id already does.
  return { id: deriveStepId(title, taken), corrected: true };
}

export function parsePlanSteps(raw: unknown, options: ParsePlanOptions = {}): ParsedPlan {
  const list = planArray(raw);
  if (!list) {
    return { ok: false, error: '`steps` must be an array of {id, title, status}.' };
  }
  if (list.length === 0) {
    return { ok: false, error: 'A plan needs at least one step.' };
  }
  if (list.length > MAX_PLAN_STEPS) {
    return { ok: false, error: `A plan has at most ${MAX_PLAN_STEPS} steps; got ${list.length}.` };
  }

  const steps: PlanStep[] = [];
  const ids = new Set<string>();
  const notes: string[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: `Step ${index + 1} must be an object.` };
    }
    const record = entry as Record<string, unknown>;
    const rawTitle = typeof record.title === 'string' ? record.title.trim() : '';
    if (!rawTitle) {
      return { ok: false, error: `Step ${index + 1} needs a non-empty title.` };
    }
    const title = rawTitle.slice(0, 200);
    if (title !== rawTitle) {
      notes.push(`Step ${index + 1}'s title was shortened to 200 characters. Keep titles short outcomes.`);
    }
    const rawId = typeof record.id === 'string' ? record.id.trim() : '';
    const normalized = rawId
      ? normalizeStepId(rawId, title, ids)
      : { id: deriveStepId(title, ids), corrected: false };
    const id = normalized.id;
    if (normalized.corrected) {
      notes.push(`Step ${index + 1}'s id "${rawId}" is not a valid id (letters, digits, dot, colon, dash, underscore; max 64); used "${id}" instead.`);
    }
    if (ids.has(id)) {
      return { ok: false, error: `Duplicate step id "${id}" (step ${index + 1}). Give every step a distinct id so the checklist updates in place.` };
    }
    ids.add(id);
    const status = normalizePlanStatus(record.status);
    const dependsOn = normalizeDependsOn(record.dependsOn, id);
    const startedAt = typeof record.startedAt === 'number' && Number.isFinite(record.startedAt) ? record.startedAt : undefined;
    const finishedAt = typeof record.finishedAt === 'number' && Number.isFinite(record.finishedAt) ? record.finishedAt : undefined;
    const rawFailure = record.failureReason ?? record.reason ?? record.error;
    const failureReason = typeof rawFailure === 'string' && rawFailure.trim() ? rawFailure.trim().slice(0, 500) : undefined;
    const result = typeof record.result === 'string' && record.result.trim() ? record.result.trim().slice(0, 1000) : undefined;
    const evidenceCount = typeof record.evidenceCount === 'number' && Number.isFinite(record.evidenceCount)
      ? Math.max(0, Math.floor(record.evidenceCount))
      : undefined;
    const executionRef = typeof record.executionRef === 'string' && record.executionRef.trim()
      ? record.executionRef.trim().slice(0, 200)
      : undefined;
    const revision = typeof record.revision === 'number' && Number.isFinite(record.revision) ? record.revision : undefined;
    const step: PlanStep = { id, title, status };
    if (dependsOn.length > 0) step.dependsOn = dependsOn;
    if (startedAt !== undefined) step.startedAt = startedAt;
    if (finishedAt !== undefined) step.finishedAt = finishedAt;
    if (failureReason) step.failureReason = failureReason;
    if (result) step.result = result;
    if (evidenceCount !== undefined) step.evidenceCount = evidenceCount;
    if (executionRef) step.executionRef = executionRef;
    if (revision !== undefined) step.revision = revision;
    steps.push(step);
  }
  // Dependencies are checked once every id is known, because a step may
  // legitimately depend on one that appears later in the plan.
  if (steps.some((step) => (step.dependsOn?.length ?? 0) > 0)) {
    const known = new Set(steps.map((step) => step.id));
    for (const step of steps) {
      if (!step.dependsOn) continue;
      const kept = step.dependsOn.filter((dependency) => known.has(dependency));
      if (kept.length !== step.dependsOn.length) {
        notes.push(`Step "${step.id}" depended on steps that are not in the plan; those dependencies were dropped.`);
      }
      if (kept.length > 0) step.dependsOn = kept;
      else delete step.dependsOn;
    }
  }

  if (options.singleActive) {
    const active = steps.filter((step) => step.status === 'active');
    if (active.length > 1) {
      const [first, ...demoted] = active;
      for (const step of demoted) step.status = 'pending';
      notes.push(
        `Only one step can be active at a time: kept "${first!.id}" active and moved ${demoted.map((step) => `"${step.id}"`).join(', ')} back to pending. Mark a step done before starting the next.`,
      );
    }
  }
  return { ok: true, steps, notes };
}

/** What the model sees after a successful update: its own plan, compactly. */
export function renderPlan(steps: readonly PlanStep[]): string {
  const marker: Record<PlanStepStatus, string> = {
    pending: '[ ]',
    ready: '[ ]',
    active: '[~]',
    waiting: '[?]',
    done: '[x]',
    failed: '[!]',
    blocked: '[!]',
    skipped: '[-]',
    cancelled: '[-]',
  };
  const next = steps.find((step) => step.status === 'active')
    ?? steps.find((step) => step.status === 'ready')
    ?? steps.find((step) => step.status === 'pending');
  const blocked = steps.filter((step) => step.status === 'blocked' || step.status === 'failed');
  const guidance = next
    ? `Next: ${next.id} — ${next.title}`
    : blocked.length > 0
      ? `Blocked: ${blocked.map((step) => step.id).join(', ')}. Resolve or re-plan before finishing.`
      : 'Every step is done. Verify the result against the request before you report it.';
  return [
    `Plan (${steps.filter((step) => step.status === 'done').length}/${steps.length} done):`,
    ...steps.map((step) => `${marker[step.status]} ${step.id}: ${step.title}`),
    '',
    guidance,
  ].join('\n');
}

/**
 * The tool result for a plan update: the stored plan, then a note for anything
 * that had to be corrected. A correction is information, not a failure, so the
 * model sees it alongside a plan that was actually applied.
 */
export function renderPlanUpdate(steps: readonly PlanStep[], notes: readonly string[] = []): string {
  return [renderPlan(steps), ...notes.map((note) => `Note: ${note}`)].join('\n\n');
}
