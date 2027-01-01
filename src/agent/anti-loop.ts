/**
 * Anti-loop detection for agent execution.
 *
 * This is deliberately diagnostic rather than a call counter. A legitimate
 * iterative workflow (read → edit → read → test) repeats tools constantly; a
 * run that is stuck repeats the *same operation with no new information*. The
 * detector therefore combines four cheap deterministic signals:
 *
 *  - exact fingerprints (tool + normalized arguments),
 *  - semantic fingerprints (argument token sets, so a reworded or reordered
 *    payload is still recognised as the same operation),
 *  - progress (did the operation return output the run has not seen before, or
 *    change a file?),
 *  - state transitions (a plan that alternates between two revisions).
 *
 * It never makes a model call and never executes anything. `check()` answers
 * what the runtime should do **before** dispatch, `record()` learns from the
 * outcome, and the caller owns the intervention (nudge, reuse, refuse, stop).
 * The graduated order is: observe → reuse → warn → request a replan → block →
 * terminate, so a suspicion cannot end a productive run on its first hit.
 */

export type LoopKind =
  | 'exact_repetition'
  | 'semantic_repetition'
  | 'failure_loop'
  | 'planning_loop'
  | 'discovery_loop'
  | 'reparation_loop';

export type LoopIntervention =
  | 'allow'
  | 'reuse'
  | 'warn'
  | 'request_replan'
  | 'block'
  | 'terminate';

export type ToolEffect = 'read_only' | 'write' | 'unknown';

export interface LoopCheckInput {
  toolName: string;
  args: Record<string, unknown>;
  effect: ToolEffect;
  /** Definition says the tool may legitimately be polled/repeated. */
  repeatable?: boolean;
}

export interface ToolOutcome {
  toolName: string;
  args: Record<string, unknown>;
  success: boolean;
  /** Normalized error text, so two wordings of the same failure match. */
  errorSignature?: string;
  /** Fingerprint of the result text; identical output means no new information. */
  outputSignature?: string;
  /** The caller observed progress the arguments alone cannot show. */
  progress?: boolean;
}

export interface LoopDecision {
  intervention: LoopIntervention;
  kind: LoopKind | null;
  fingerprint: string;
  /** How many times this exact operation has already been observed. */
  occurrences: number;
  /** How many consecutive times it returned nothing new. */
  unchanged: number;
  confidence: 'low' | 'medium' | 'high';
  reason: string;
}

export interface AntiLoopTelemetry {
  repetitionsDetected: number;
  byKind: Partial<Record<LoopKind, number>>;
  interventions: Partial<Record<LoopIntervention, number>>;
  suppressedCalls: number;
  blockedCalls: number;
  warnings: number;
  invalidRepetitions: number;
  plansObserved: number;
  discoveriesObserved: number;
  lastReason: string | null;
}

/**
 * How many identical side-effecting calls are tolerated before refusal.
 * Two: the second is allowed (a retry after a transient failure is real), the
 * third identical attempt cannot produce a different outcome.
 */
const SIDE_EFFECT_REPEAT_LIMIT = 2;
/** Ceiling for reads and declared polls, well above any real use. */
const REPEATABLE_LIMIT = 8;
/** Identical semantic bucket hits before the run is asked to change approach. */
const SEMANTIC_WARN_AT = 3;
const SEMANTIC_REPLAN_AT = 5;
/** Consecutive failures of the same tool with the same error class. */
const FAILURE_WARN_AT = 3;
const FAILURE_TERMINATE_AT = 5;
/** Identical malformed payloads before the runtime stops re-validating it. */
const INVALID_REPEAT_LIMIT = 2;
/** Bounded memory: old fingerprints are evicted, never the recent ones. */
const MAX_TRACKED = 512;
const MAX_RECENT = 16;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is',
  'are', 'be', 'this', 'that', 'it', 'as', 'at', 'by', 'from', 'true', 'false',
  'null', 'undefined',
]);

/** FNV-1a: cheap, deterministic, and short enough to keep in a map. */
function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Key-sorted JSON so argument order cannot hide an identical call. */
export function stableArgsKey(value: unknown, depth = 0): string {
  if (depth > 4) return '"…"';
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableArgsKey(item, depth + 1)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableArgsKey(item, depth + 1)}`).join(',')}}`;
}

/** Exact execution fingerprint: the same tool with the same arguments. */
export function executionFingerprint(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}#${hashText(stableArgsKey(args))}`;
}

/** Result fingerprint, so "same output" is cheap to compare. */
export function outputSignature(text: string): string {
  return `${text.length.toString(36)}:${hashText(text)}`;
}

/** Argument token set used for semantic (not exact) repetition. */
export function argumentTokens(args: Record<string, unknown>): string[] {
  const tokens = new Set<string>();
  const add = (value: string): void => {
    for (const token of value.toLowerCase().split(/[^a-z0-9_.-]+/)) {
      if (token.length > 1 && !STOPWORDS.has(token)) tokens.add(token);
    }
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      add(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      add(key);
      walk(item, depth + 1);
    }
  };
  walk(args, 0);
  return [...tokens].sort();
}

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function normalizeError(error: string | undefined): string {
  return (error ?? '')
    .toLowerCase()
    .replace(/[0-9a-f]{8,}/g, '<id>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

interface FingerprintEntry {
  occurrences: number;
  unchanged: number;
  outputs: string[];
  success: boolean;
}

interface RecentObservation {
  toolName: string;
  tokens: Set<string>;
}

const ALLOW: Omit<LoopDecision, 'fingerprint' | 'occurrences' | 'unchanged'> = {
  intervention: 'allow',
  kind: null,
  confidence: 'low',
  reason: 'no repetition detected',
};

/**
 * One detector per run. Nested agents share their parent's instance when the
 * caller wants a collective budget; a fresh instance per run is the default.
 */
export class AntiLoopDetector {
  private readonly entries = new Map<string, FingerprintEntry>();
  private readonly recent: RecentObservation[] = [];
  private readonly semanticCounts = new Map<string, number>();
  private readonly failureStreaks = new Map<string, { signature: string; count: number }>();
  private readonly invalid = new Map<string, { attempts: number; lastErrors: string }>();
  private readonly planHistory: string[] = [];
  private readonly callHistory: Array<{ fingerprint: string; toolName: string; progress: boolean }> = [];
  private readonly discoveries = new Map<string, number>();
  private readonly stats: AntiLoopTelemetry = {
    repetitionsDetected: 0,
    byKind: {},
    interventions: {},
    suppressedCalls: 0,
    blockedCalls: 0,
    warnings: 0,
    invalidRepetitions: 0,
    plansObserved: 0,
    discoveriesObserved: 0,
    lastReason: null,
  };

  public telemetry(): AntiLoopTelemetry {
    return {
      ...this.stats,
      byKind: { ...this.stats.byKind },
      interventions: { ...this.stats.interventions },
    };
  }

  /**
   * Forget what is known about one exact call. Used when the state it observed
   * changed under it (a file was edited): its earlier result can no longer be
   * reused, and its repetition count described reads of different content.
   */
  public expire(toolName: string, args: Record<string, unknown>): boolean {
    return this.entries.delete(executionFingerprint(toolName, args));
  }

  private note(decision: LoopDecision): LoopDecision {
    this.stats.interventions[decision.intervention] = (this.stats.interventions[decision.intervention] ?? 0) + 1;
    if (decision.kind) {
      this.stats.repetitionsDetected += 1;
      this.stats.byKind[decision.kind] = (this.stats.byKind[decision.kind] ?? 0) + 1;
      this.stats.lastReason = decision.reason;
    }
    if (decision.intervention === 'reuse') this.stats.suppressedCalls += 1;
    if (decision.intervention === 'block' || decision.intervention === 'terminate') this.stats.blockedCalls += 1;
    if (decision.intervention === 'warn' || decision.intervention === 'request_replan') this.stats.warnings += 1;
    return decision;
  }

  private semanticBucket(toolName: string, tokens: string[]): string {
    return `${toolName}|${tokens.slice(0, 10).join('.')}`;
  }

  private semanticNeighbours(toolName: string, tokens: string[]): RecentObservation[] {
    if (tokens.length === 0) return [];
    const current = new Set(tokens);
    return this.recent.filter((item) => item.toolName === toolName && jaccard(current, item.tokens) >= 0.8);
  }

  /**
   * Decide what to do with a call before it is dispatched. Never mutates the
   * counters — `record()` owns that, so a refused call cannot inflate history.
   */
  public check(input: LoopCheckInput): LoopDecision {
    const fingerprint = executionFingerprint(input.toolName, input.args);
    const entry = this.entries.get(fingerprint);
    const occurrences = entry?.occurrences ?? 0;
    const unchanged = entry?.unchanged ?? 0;
    const repeatLimit = input.repeatable ? REPEATABLE_LIMIT : SIDE_EFFECT_REPEAT_LIMIT;

    // Repeated capability discovery is its own loop: the answer cannot change,
    // so it is checked before the generic repetition rules.
    if (input.toolName === 'discover_tools' || input.toolName === 'discover_capabilities') {
      const query = String((input.args as { query?: unknown }).query ?? '').toLowerCase().trim();
      const seen = this.discoveries.get(query) ?? 0;
      if (seen >= 2) {
        return this.note({
          intervention: 'block',
          kind: 'discovery_loop',
          fingerprint,
          occurrences,
          unchanged,
          confidence: 'high',
          reason: `Capability "${query}" has already been discovered in this run. Use it directly instead of searching again.`,
        });
      }
      if (seen >= 1) {
        return this.note({
          intervention: 'warn',
          kind: 'discovery_loop',
          fingerprint,
          occurrences,
          unchanged,
          confidence: 'medium',
          reason: `Capability "${query}" was already revealed earlier in this run.`,
        });
      }
    }

    if (occurrences >= repeatLimit) {
      return this.note({
        intervention: 'block',
        kind: 'exact_repetition',
        fingerprint,
        occurrences,
        unchanged,
        confidence: 'high',
        reason: `"${input.toolName}" has already been called ${occurrences} times with these exact arguments and repeating it cannot produce new information.`,
      });
    }

    // Detect alternating A → B → A → B ping-pong calls with no observed progress
    // before weaker warn/reuse checks so stuck cycles escalate to a replan.
    const histLen = this.callHistory.length;
    if (histLen >= 3) {
      const h1 = this.callHistory[histLen - 1]!;
      const h2 = this.callHistory[histLen - 2]!;
      const h3 = this.callHistory[histLen - 3]!;
      const noProgress = !h1.progress && !h2.progress && !h3.progress;
      if (noProgress && h2.fingerprint === fingerprint && h1.fingerprint === h3.fingerprint && h1.fingerprint !== h2.fingerprint) {
        return this.note({
          intervention: 'request_replan',
          kind: 'semantic_repetition',
          fingerprint,
          occurrences,
          unchanged,
          confidence: 'high',
          reason: `The run is oscillating between "${h1.toolName}" and "${input.toolName}" without making progress. Change the strategy instead of alternating the same two calls.`,
        });
      }
    }

    // A read whose previous answer did not change can be answered from the
    // earlier observation instead of running it again.
    if (input.repeatable && occurrences >= 1 && unchanged >= 1) {
      return this.note({
        intervention: 'reuse',
        kind: 'exact_repetition',
        fingerprint,
        occurrences,
        unchanged,
        confidence: 'medium',
        reason: `"${input.toolName}" already ran with these arguments and returned identical output; the earlier result is reused.`,
      });
    }

    if (!input.repeatable && occurrences >= 1) {
      return this.note({
        intervention: 'warn',
        kind: 'exact_repetition',
        fingerprint,
        occurrences,
        unchanged,
        confidence: 'medium',
        reason: `This is identical call #${occurrences + 1} to "${input.toolName}" with the same arguments.`,
      });
    }

    if (input.effect !== 'write') {
      const tokens = argumentTokens(input.args);
      const bucket = this.semanticBucket(input.toolName, tokens);
      const semanticHits = this.semanticCounts.get(bucket) ?? 0;
      const neighbours = this.semanticNeighbours(input.toolName, tokens);
      const nearMisses = semanticHits + neighbours.length;
      if (nearMisses >= SEMANTIC_REPLAN_AT) {
        return this.note({
          intervention: 'request_replan',
          kind: 'semantic_repetition',
          fingerprint,
          occurrences,
          unchanged,
          confidence: 'medium',
          reason: `"${input.toolName}" has been attempted ${nearMisses + 1} times with only wording or ordering changes and no new information. Change the approach, not the phrasing.`,
        });
      }
      if (nearMisses >= SEMANTIC_WARN_AT) {
        return this.note({
          intervention: 'warn',
          kind: 'semantic_repetition',
          fingerprint,
          occurrences,
          unchanged,
          confidence: 'low',
          reason: `"${input.toolName}" has been attempted ${nearMisses + 1} times with essentially the same arguments. Vary the inputs meaningfully or use a different tool.`,
        });
      }
    }

    const streak = this.failureStreaks.get(input.toolName);
    if (streak && streak.count >= FAILURE_TERMINATE_AT) {
      return this.note({
        intervention: 'terminate',
        kind: 'failure_loop',
        fingerprint,
        occurrences,
        unchanged,
        confidence: 'high',
        reason: `"${input.toolName}" has failed ${streak.count} consecutive times with the same error. Continuing cannot succeed.`,
      });
    }
    if (streak && streak.count >= FAILURE_WARN_AT) {
      return this.note({
        intervention: 'warn',
        kind: 'failure_loop',
        fingerprint,
        occurrences,
        unchanged,
        confidence: 'medium',
        reason: `"${input.toolName}" has failed ${streak.count} consecutive times with the same error; another identical attempt will fail the same way.`,
      });
    }

    return { ...ALLOW, fingerprint, occurrences, unchanged };
  }

  /** Learn from a dispatched call. This is what makes repetition measurable. */
  public record(outcome: ToolOutcome): void {
    const fingerprint = executionFingerprint(outcome.toolName, outcome.args);
    const entry = this.entries.get(fingerprint) ?? { occurrences: 0, unchanged: 0, outputs: [], success: false };
    entry.occurrences += 1;
    entry.success = outcome.success;
    const signature = outcome.outputSignature;
    const knownOutput = signature !== undefined && entry.outputs.includes(signature);
    if (signature !== undefined && !knownOutput) {
      entry.outputs.push(signature);
      if (entry.outputs.length > 8) entry.outputs.shift();
    }
    const newInformation = outcome.progress === true || (outcome.success && signature !== undefined && !knownOutput);
    entry.unchanged = outcome.success && !newInformation ? entry.unchanged + 1 : 0;
    if (this.entries.size >= MAX_TRACKED && !this.entries.has(fingerprint)) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(fingerprint, entry);

    const tokens = argumentTokens(outcome.args);
    if (tokens.length > 0) {
      this.recent.push({ toolName: outcome.toolName, tokens: new Set(tokens) });
      if (this.recent.length > MAX_RECENT) this.recent.shift();
      const bucket = this.semanticBucket(outcome.toolName, tokens);
      if (newInformation) this.semanticCounts.set(bucket, 0);
      else this.semanticCounts.set(bucket, (this.semanticCounts.get(bucket) ?? 0) + 1);
    }

    if (outcome.success) {
      this.failureStreaks.delete(outcome.toolName);
    } else {
      const signatureText = normalizeError(outcome.errorSignature);
      const streak = this.failureStreaks.get(outcome.toolName);
      this.failureStreaks.set(
        outcome.toolName,
        streak && streak.signature === signatureText
          ? { signature: signatureText, count: streak.count + 1 }
          : { signature: signatureText, count: 1 },
      );
    }

    this.callHistory.push({ fingerprint, toolName: outcome.toolName, progress: newInformation });
    if (this.callHistory.length > 8) this.callHistory.shift();

    if (outcome.toolName === 'discover_tools' || outcome.toolName === 'discover_capabilities') {
      const query = String((outcome.args as { query?: unknown }).query ?? '').toLowerCase().trim();
      this.discoveries.set(query, (this.discoveries.get(query) ?? 0) + 1);
      this.stats.discoveriesObserved += 1;
    }
  }

  /**
   * Track a published plan revision. Two revisions alternating, or the same
   * revision republished three times, is a planning loop: the agent is editing
   * the checklist instead of doing the work.
   */
  public observePlan(signature: string): LoopDecision | null {
    this.stats.plansObserved += 1;
    this.planHistory.push(signature);
    if (this.planHistory.length > 8) this.planHistory.shift();
    const history = this.planHistory;
    const last = history[history.length - 1];
    const identical = history.filter((item) => item === last).length;
    const length = history.length;
    const oscillating =
      length >= 4
      && history[length - 1] !== history[length - 2]
      && history[length - 1] === history[length - 3]
      && history[length - 2] === history[length - 4];
    if (oscillating) {
      return this.note({
        intervention: 'request_replan',
        kind: 'planning_loop',
        fingerprint: last ?? '',
        occurrences: identical,
        unchanged: identical,
        confidence: 'high',
        reason: 'The plan is alternating between two revisions without any work being completed.',
      });
    }
    if (identical >= 3) {
      return this.note({
        intervention: 'warn',
        kind: 'planning_loop',
        fingerprint: last ?? '',
        occurrences: identical,
        unchanged: identical,
        confidence: 'medium',
        reason: 'The same plan has been republished three times. Execute a step instead of rewriting the checklist.',
      });
    }
    return null;
  }

  /**
   * A malformed call is not a dispatched call, so it never reaches `record()`.
   * Identical invalid payloads are tracked separately: re-validating the same
   * bytes produces the same error, and telling the model so twice is enough.
   */
  public checkInvalid(toolName: string, args: Record<string, unknown>): {
    attempts: number;
    blocked: boolean;
    lastError: string | null;
  } {
    const fingerprint = executionFingerprint(toolName, args);
    const entry = this.invalid.get(fingerprint);
    const attempts = entry?.attempts ?? 0;
    return {
      attempts,
      blocked: attempts >= INVALID_REPEAT_LIMIT,
      lastError: entry?.lastErrors ?? null,
    };
  }

  public recordInvalid(toolName: string, args: Record<string, unknown>, errors: string): number {
    const fingerprint = executionFingerprint(toolName, args);
    const entry = this.invalid.get(fingerprint) ?? { attempts: 0, lastErrors: '' };
    entry.attempts += 1;
    this.stats.invalidRepetitions += 1;
    entry.lastErrors = errors.slice(0, 500);
    if (this.invalid.size >= MAX_TRACKED && !this.invalid.has(fingerprint)) {
      const oldest = this.invalid.keys().next();
      if (!oldest.done) this.invalid.delete(oldest.value);
    }
    this.invalid.set(fingerprint, entry);
    return entry.attempts;
  }
}
