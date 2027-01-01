export type VerificationLevel =
  | 'level1_static'
  | 'level2_targeted'
  | 'level3_regression'
  | 'level4_semantic';

export interface VerificationCheckInput {
  readonly id: string;
  readonly version: string;
  readonly level: VerificationLevel;
  readonly deterministic: boolean;
  readonly dependsOn?: readonly string[];
  readonly matchedPaths?: readonly string[];
  readonly alwaysRun?: boolean;
  readonly configSignature?: string;
  readonly runtimeVersion?: string;
  readonly run: () => Promise<VerificationCheckOutcome> | VerificationCheckOutcome;
}

export interface VerificationCheckOutcome {
  readonly passed: boolean;
  readonly summary: string;
  readonly details?: string;
  readonly inputHashes?: Readonly<Record<string, string>>;
}

export interface VerificationCheckResult extends VerificationCheckOutcome {
  readonly id: string;
  readonly version: string;
  readonly level: VerificationLevel;
  readonly durationMs: number;
  readonly cacheHit: boolean;
  readonly skipped: boolean;
  readonly skippedReason: string | null;
  readonly fingerprint: string | null;
}

export interface VerificationDagReport {
  readonly passed: boolean;
  readonly results: readonly VerificationCheckResult[];
  readonly executedCount: number;
  readonly cacheHitCount: number;
  readonly skippedCount: number;
  readonly failedIds: readonly string[];
  readonly totalDurationMs: number;
}

export interface EvidenceCacheEntry {
  readonly fingerprint: string;
  readonly outcome: VerificationCheckOutcome;
  readonly cachedAt: number;
  readonly expiresAt: number;
}

const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CACHE_TTL_MS = 10 * 60_000;

const GLOBAL_INVALIDATORS = [
  /(^|\/)package\.json$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)tsconfig.*\.json$/,
  /(^|\/)vite\.config\./,
  /(^|\/)vitest\.config\./,
  /(^|\/)\.eslintrc/,
  /(^|\/)eslint\.config\./,
];

function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function computeCheckFingerprint(params: {
  id: string;
  version: string;
  inputContents: Readonly<Record<string, string>>;
  configSignature?: string;
  runtimeVersion?: string;
}): string {
  const entries = Object.keys(params.inputContents)
    .sort()
    .map((key) => `${key}=${hashString(params.inputContents[key] ?? '')}`)
    .join('|');
  return hashString(
    [
      `id=${params.id}`,
      `v=${params.version}`,
      `cfg=${params.configSignature ?? ''}`,
      `rt=${params.runtimeVersion ?? ''}`,
      `inputs=${entries}`,
    ].join(';'),
  );
}

export class VerificationEvidenceCache {
  private readonly entries = new Map<string, EvidenceCacheEntry>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;

  constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.defaultTtlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  get(fingerprint: string, now = Date.now()): VerificationCheckOutcome | null {
    const entry = this.entries.get(fingerprint);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.entries.delete(fingerprint);
      return null;
    }
    return {
      ...entry.outcome,
      ...(entry.outcome.inputHashes ? { inputHashes: { ...entry.outcome.inputHashes } } : {}),
    };
  }

  set(fingerprint: string, outcome: VerificationCheckOutcome, deterministic: boolean, now = Date.now()): boolean {
    if (!deterministic) return false;
    if (this.entries.size >= this.maxEntries && !this.entries.has(fingerprint)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(fingerprint, {
      fingerprint,
      outcome: {
        ...outcome,
        ...(outcome.inputHashes ? { inputHashes: { ...outcome.inputHashes } } : {}),
      },
      cachedAt: now,
      expiresAt: now + this.defaultTtlMs,
    });
    return true;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function matchesGlobPrefix(filePath: string, pattern: string): boolean {
  const normFile = filePath.split('\\').join('/');
  const normPat = pattern.split('\\').join('/');
  if (normPat.endsWith('/**')) {
    const prefix = normPat.slice(0, -3);
    return normFile === prefix || normFile.startsWith(`${prefix}/`);
  }
  if (normPat.endsWith('/*')) {
    const prefix = normPat.slice(0, -2);
    return normFile.startsWith(`${prefix}/`) && !normFile.slice(prefix.length + 1).includes('/');
  }
  if (normPat.startsWith('*.')) {
    return normFile.endsWith(normPat.slice(1));
  }
  return normFile === normPat || normFile.includes(normPat);
}

/**
 * Select checks affected by changedFiles, widening to the full graph when a
 * build/config/lockfile changes or when changedFiles is empty.
 */
export function selectAffectedChecks(
  changedFiles: readonly string[],
  checks: readonly VerificationCheckInput[],
  maxLevel?: VerificationLevel,
): VerificationCheckInput[] {
  const levelRank: Record<VerificationLevel, number> = {
    level1_static: 1,
    level2_targeted: 2,
    level3_regression: 3,
    level4_semantic: 4,
  };
  const maxRank = maxLevel ? levelRank[maxLevel] : 4;
  const eligible = checks.filter((check) => levelRank[check.level] <= maxRank);
  const byId = new Map(eligible.map((check) => [check.id, check]));

  const widenToAll =
    changedFiles.length === 0
    || changedFiles.some((file) => GLOBAL_INVALIDATORS.some((rx) => rx.test(file)));

  const selectedIds = new Set<string>();
  if (widenToAll) {
    for (const check of eligible) selectedIds.add(check.id);
  } else {
    for (const check of eligible) {
      if (check.alwaysRun || !check.matchedPaths || check.matchedPaths.length === 0) {
        selectedIds.add(check.id);
        continue;
      }
      if (changedFiles.some((file) => check.matchedPaths!.some((pat) => matchesGlobPrefix(file, pat)))) {
        selectedIds.add(check.id);
      }
    }
  }

  // Pull in transitive dependencies so selected checks stay executable.
  const queue = Array.from(selectedIds);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const check = byId.get(id);
    if (!check?.dependsOn) continue;
    for (const dep of check.dependsOn) {
      if (byId.has(dep) && !selectedIds.has(dep)) {
        selectedIds.add(dep);
        queue.push(dep);
      }
    }
  }

  return eligible.filter((check) => selectedIds.has(check.id));
}

export interface ExecuteDagOptions {
  readonly maxConcurrency?: number;
  readonly cache?: VerificationEvidenceCache;
  readonly inputFilesByCheck?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly now?: () => number;
}

/**
 * Run checks in dependency order with bounded concurrency and failure isolation.
 * A failed check skips only its dependents; independent branches continue.
 */
export async function executeVerificationDag(
  checks: readonly VerificationCheckInput[],
  options: ExecuteDagOptions = {},
): Promise<VerificationDagReport> {
  const start = Date.now();
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
  const nowFn = options.now ?? (() => Date.now());
  const byId = new Map(checks.map((check) => [check.id, check]));
  const results = new Map<string, VerificationCheckResult>();
  const pending = new Set(checks.map((check) => check.id));
  const inFlight = new Set<string>();

  const runOne = async (check: VerificationCheckInput): Promise<void> => {
    const checkStart = nowFn();
    const inputs = options.inputFilesByCheck?.[check.id];
    const fingerprint =
      check.deterministic && inputs
        ? computeCheckFingerprint({
            id: check.id,
            version: check.version,
            inputContents: inputs,
            configSignature: check.configSignature,
            runtimeVersion: check.runtimeVersion,
          })
        : null;

    if (fingerprint && options.cache) {
      const cached = options.cache.get(fingerprint, checkStart);
      if (cached) {
        results.set(check.id, {
          id: check.id,
          version: check.version,
          level: check.level,
          ...cached,
          durationMs: 0,
          cacheHit: true,
          skipped: false,
          skippedReason: null,
          fingerprint,
        });
        return;
      }
    }

    try {
      const outcome = await check.run();
      if (fingerprint && options.cache && check.deterministic) {
        options.cache.set(fingerprint, outcome, true, nowFn());
      }
      results.set(check.id, {
        id: check.id,
        version: check.version,
        level: check.level,
        ...outcome,
        durationMs: Math.max(0, nowFn() - checkStart),
        cacheHit: false,
        skipped: false,
        skippedReason: null,
        fingerprint,
      });
    } catch (err) {
      results.set(check.id, {
        id: check.id,
        version: check.version,
        level: check.level,
        passed: false,
        summary: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, nowFn() - checkStart),
        cacheHit: false,
        skipped: false,
        skippedReason: null,
        fingerprint,
      });
    }
  };

  while (pending.size > 0 || inFlight.size > 0) {
    let progressed = false;

    for (const id of Array.from(pending)) {
      const check = byId.get(id)!;
      const deps = (check.dependsOn ?? []).filter((dep) => byId.has(dep));
      const failedDep = deps.find((dep) => {
        const res = results.get(dep);
        return res !== undefined && (!res.passed || res.skipped);
      });
      if (failedDep) {
        pending.delete(id);
        results.set(id, {
          id: check.id,
          version: check.version,
          level: check.level,
          passed: false,
          summary: `Skipped because dependency "${failedDep}" failed or was skipped.`,
          durationMs: 0,
          cacheHit: false,
          skipped: true,
          skippedReason: `dependency_failed:${failedDep}`,
          fingerprint: null,
        });
        progressed = true;
      }
    }

    const ready: VerificationCheckInput[] = [];
    for (const id of pending) {
      if (inFlight.size + ready.length >= maxConcurrency) break;
      const check = byId.get(id)!;
      const deps = (check.dependsOn ?? []).filter((dep) => byId.has(dep));
      if (deps.every((dep) => results.get(dep)?.passed === true)) {
        ready.push(check);
      }
    }

    if (ready.length > 0) {
      progressed = true;
      const promises = ready.map((check) => {
        pending.delete(check.id);
        inFlight.add(check.id);
        return runOne(check).finally(() => {
          inFlight.delete(check.id);
        });
      });
      await Promise.race(promises);
      continue;
    }

    if (inFlight.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      continue;
    }

    if (!progressed && pending.size > 0) {
      for (const id of Array.from(pending)) {
        const check = byId.get(id)!;
        pending.delete(id);
        results.set(id, {
          id: check.id,
          version: check.version,
          level: check.level,
          passed: false,
          summary: 'Skipped because verification dependency graph contains a cycle.',
          durationMs: 0,
          cacheHit: false,
          skipped: true,
          skippedReason: 'dependency_cycle',
          fingerprint: null,
        });
      }
    }
  }

  const ordered = checks.map((check) => results.get(check.id)!);
  const failedIds = ordered.filter((r) => !r.passed).map((r) => r.id);
  return {
    passed: failedIds.length === 0,
    results: ordered,
    executedCount: ordered.filter((r) => !r.cacheHit && !r.skipped).length,
    cacheHitCount: ordered.filter((r) => r.cacheHit).length,
    skippedCount: ordered.filter((r) => r.skipped).length,
    failedIds,
    totalDurationMs: Math.max(0, Date.now() - start),
  };
}
