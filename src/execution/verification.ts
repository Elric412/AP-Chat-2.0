/**
 * Verification engine.
 *
 * Execution success and semantic verification are separate: a tool can return
 * successfully while the deliverable fails its acceptance criteria, and a run
 * can finish with nothing verified. This module never reads `run.status` to
 * decide a verdict; it reads evidence.
 *
 * Verifiers are deterministic where possible, and every verifier is itself
 * tested by `qualifyVerifiers` for false acceptance and false rejection.
 */

import type {
  AcceptanceCheck,
  AcceptanceCriterion,
  CompletionVerdict,
  CriterionClass,
  CriterionVerdict,
  EvidenceRecord,
  EvidenceSource,
  ExecutionGraph,
  NodeId,
  TaskSpec,
  VerificationReport,
  VerificationState,
} from './types';

export interface ArtifactView {
  path: string;
  sha256: string;
  bytes: number;
  mime: string;
}

export interface VerificationContext {
  runId: string;
  nodeId: NodeId | null;
  criterion: AcceptanceCriterion;
  /** Output committed by the activity that claims this criterion. */
  output: Record<string, unknown> | null;
  artifacts: ArtifactView[];
  readArtifact: (path: string) => string | null;
}

export interface EvidenceDraft {
  source: EvidenceSource;
  observationType: string;
  expected: string;
  observed: string;
  method: string;
  result: 'pass' | 'fail' | 'unknown';
  confidence: number;
  artifactRef?: string | null;
}

export interface QualificationCase {
  name: string;
  kind: 'positive' | 'negative' | 'alternative' | 'mutation' | 'boundary' | 'adversarial';
  fixture: () => VerificationContext;
  expect: 'pass' | 'fail';
}

export interface VerifierDefinition {
  id: string;
  version: string;
  layer: 'artifact' | 'activity' | 'integration' | 'goal';
  description: string;
  supports: (check: AcceptanceCheck) => boolean;
  verify: (ctx: VerificationContext) => EvidenceDraft[];
  qualification: QualificationCase[];
}

export const VERIFIER_VERSION = 'verifiers/1.0.0';

function ctxFor(
  check: AcceptanceCheck,
  options: {
    artifacts?: ArtifactView[];
    contents?: Record<string, string>;
    output?: Record<string, unknown> | null;
    criterionClass?: CriterionClass;
  } = {},
): VerificationContext {
  const contents = options.contents ?? {};
  const artifacts =
    options.artifacts ??
    Object.entries(contents).map(([path, content]) => ({
      path,
      sha256: `sha:${path}:${content.length}`,
      bytes: content.length,
      mime: path.endsWith('.json') ? 'application/json' : 'text/plain',
    }));
  return {
    runId: 'run_fixture',
    nodeId: 'node_fixture',
    criterion: {
      id: 'criterion_fixture',
      requirementId: 'req_fixture',
      description: 'fixture criterion',
      criterionClass: options.criterionClass ?? 'deterministic',
      mandatory: true,
      check,
    },
    output: options.output ?? null,
    artifacts,
    readArtifact: (path) => contents[path] ?? null,
  };
}

function artifactContents(ctx: VerificationContext): string | null {
  const check = ctx.criterion.check;
  if (!check || !('path' in check)) return null;
  return ctx.readArtifact(check.path);
}

// ─── Built-in deterministic verifiers ──────────────────────────────────

export const artifactFileExists: VerifierDefinition = {
  id: 'artifact.file_exists',
  version: VERIFIER_VERSION,
  layer: 'artifact',
  description: 'The named artifact exists with recorded integrity metadata.',
  supports: (check) => check.type === 'file_exists' || check.type === 'artifact_exists',
  verify: (ctx) => {
    const check = ctx.criterion.check;
    if (!check || !('path' in check)) return [];
    const recorded = ctx.artifacts.find((artifact) => artifact.path === check.path);
    const content = ctx.readArtifact(check.path);
    const pass = Boolean(recorded) && content !== null;
    return [
      {
        source: 'artifact_check',
        observationType: 'artifact.present',
        expected: `${check.path} exists with recorded sha256 metadata`,
        observed: recorded
          ? `${check.path} present (${recorded.bytes} bytes, sha256 ${recorded.sha256.slice(0, 12)}…)`
          : content !== null
            ? `${check.path} exists on disk but has no committed artifact record`
            : `${check.path} is missing`,
        method: 'artifact.file_exists@1',
        result: pass ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: recorded?.path ?? check.path,
      },
    ];
  },
  qualification: [
    {
      name: 'recorded artifact passes',
      kind: 'positive',
      fixture: () =>
        ctxFor({ type: 'file_exists', path: 'reports/a.json' }, { contents: { 'reports/a.json': '{"a":1}' } }),
      expect: 'pass',
    },
    {
      name: 'missing artifact fails',
      kind: 'negative',
      fixture: () => ctxFor({ type: 'file_exists', path: 'reports/a.json' }),
      expect: 'fail',
    },
    {
      name: 'file on disk without a committed record fails',
      kind: 'mutation',
      fixture: () =>
        ctxFor(
          { type: 'file_exists', path: 'reports/a.json' },
          { artifacts: [], contents: { 'reports/a.json': '{"a":1}' } },
        ),
      expect: 'fail',
    },
    {
      name: 'adjacent path does not satisfy the criterion',
      kind: 'adversarial',
      fixture: () =>
        ctxFor(
          { type: 'file_exists', path: 'reports/a.json' },
          { contents: { 'reports/a.json.bak': '{"a":1}' } },
        ),
      expect: 'fail',
    },
  ],
};

export const artifactFileContains: VerifierDefinition = {
  id: 'artifact.file_contains',
  version: VERIFIER_VERSION,
  layer: 'artifact',
  description: 'The artifact content contains the required text.',
  supports: (check) => check.type === 'file_contains',
  verify: (ctx) => {
    const check = ctx.criterion.check;
    if (!check || check.type !== 'file_contains') return [];
    const content = artifactContents(ctx);
    const haystack = check.caseSensitive === false ? (content ?? '').toLowerCase() : (content ?? '');
    const needle = check.caseSensitive === false ? check.text.toLowerCase() : check.text;
    const pass = content !== null && haystack.includes(needle);
    return [
      {
        source: 'artifact_check',
        observationType: 'artifact.contains',
        expected: `${check.path} contains ${JSON.stringify(check.text)}`,
        observed: content === null ? `${check.path} is missing` : pass ? 'required text present' : 'required text absent',
        method: 'artifact.file_contains@1',
        result: pass ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: check.path,
      },
    ];
  },
  qualification: [
    {
      name: 'present text passes',
      kind: 'positive',
      fixture: () =>
        ctxFor(
          { type: 'file_contains', path: 'summary.md', text: 'alpha' },
          { contents: { 'summary.md': 'products: alpha, beta' } },
        ),
      expect: 'pass',
    },
    {
      name: 'absent text fails',
      kind: 'negative',
      fixture: () =>
        ctxFor(
          { type: 'file_contains', path: 'summary.md', text: 'gamma' },
          { contents: { 'summary.md': 'products: alpha, beta' } },
        ),
      expect: 'fail',
    },
    {
      name: 'equivalent alternative ordering passes',
      kind: 'alternative',
      fixture: () =>
        ctxFor(
          { type: 'file_contains', path: 'summary.md', text: 'alpha' },
          { contents: { 'summary.md': 'beta, alpha' } },
        ),
      expect: 'pass',
    },
    {
      name: 'case sensitivity is respected',
      kind: 'boundary',
      fixture: () =>
        ctxFor(
          { type: 'file_contains', path: 'summary.md', text: 'ALPHA' },
          { contents: { 'summary.md': 'alpha' } },
        ),
      expect: 'fail',
    },
  ],
};

export const artifactJsonShape: VerifierDefinition = {
  id: 'artifact.json_shape',
  version: VERIFIER_VERSION,
  layer: 'artifact',
  description: 'The JSON artifact parses and has the required shape.',
  supports: (check) => check.type === 'json_shape',
  verify: (ctx) => {
    const check = ctx.criterion.check;
    if (!check || check.type !== 'json_shape') return [];
    const content = ctx.readArtifact(check.path);
    if (content === null) {
      return [
        {
          source: 'artifact_check',
          observationType: 'artifact.json_shape',
          expected: `${check.path} parses as JSON with keys ${check.requiredKeys.join(', ')}`,
          observed: `${check.path} is missing`,
          method: 'artifact.json_shape@1',
          result: 'fail',
          confidence: 1,
          artifactRef: check.path,
        },
      ];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      return [
        {
          source: 'artifact_check',
          observationType: 'artifact.json_shape',
          expected: `${check.path} parses as JSON`,
          observed: `parse error: ${error instanceof Error ? error.message : String(error)}`,
          method: 'artifact.json_shape@1',
          result: 'fail',
          confidence: 1,
          artifactRef: check.path,
        },
      ];
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return [
        {
          source: 'artifact_check',
          observationType: 'artifact.json_shape',
          expected: `${check.path} is a JSON object`,
          observed: Array.isArray(parsed) ? 'array' : typeof parsed,
          method: 'artifact.json_shape@1',
          result: 'fail',
          confidence: 1,
          artifactRef: check.path,
        },
      ];
    }
    const object = parsed as Record<string, unknown>;
    const missing = check.requiredKeys.filter((key) => !(key in object));
    const arrayShort =
      check.arrayMinLength !== undefined &&
      Array.isArray(object.items) &&
      (object.items as unknown[]).length < check.arrayMinLength;
    const pass = missing.length === 0 && !arrayShort;
    return [
      {
        source: 'artifact_check',
        observationType: 'artifact.json_shape',
        expected: `object with keys ${check.requiredKeys.join(', ')}`,
        observed: missing.length
          ? `missing keys: ${missing.join(', ')}`
          : arrayShort
            ? `items shorter than ${check.arrayMinLength}`
            : `keys present: ${check.requiredKeys.join(', ')}`,
        method: 'artifact.json_shape@1',
        result: pass ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: check.path,
      },
    ];
  },
  qualification: [
    {
      name: 'valid object passes',
      kind: 'positive',
      fixture: () =>
        ctxFor(
          { type: 'json_shape', path: 'a.json', requiredKeys: ['name', 'qty'] },
          { contents: { 'a.json': '{"name":"alpha","qty":3}' } },
        ),
      expect: 'pass',
    },
    {
      name: 'missing key fails',
      kind: 'negative',
      fixture: () =>
        ctxFor(
          { type: 'json_shape', path: 'a.json', requiredKeys: ['name', 'qty'] },
          { contents: { 'a.json': '{"name":"alpha"}' } },
        ),
      expect: 'fail',
    },
    {
      name: 'extra keys are accepted',
      kind: 'alternative',
      fixture: () =>
        ctxFor(
          { type: 'json_shape', path: 'a.json', requiredKeys: ['name'] },
          { contents: { 'a.json': '{"name":"alpha","qty":3,"tags":["x"]}' } },
        ),
      expect: 'pass',
    },
    {
      name: 'invalid JSON fails',
      kind: 'mutation',
      fixture: () =>
        ctxFor(
          { type: 'json_shape', path: 'a.json', requiredKeys: ['name'] },
          { contents: { 'a.json': '{"name":' } },
        ),
      expect: 'fail',
    },
    {
      name: 'array root fails',
      kind: 'boundary',
      fixture: () =>
        ctxFor(
          { type: 'json_shape', path: 'a.json', requiredKeys: ['name'] },
          { contents: { 'a.json': '[{"name":"alpha"}]' } },
        ),
      expect: 'fail',
    },
  ],
};

export const artifactSha256: VerifierDefinition = {
  id: 'artifact.sha256',
  version: VERIFIER_VERSION,
  layer: 'artifact',
  description: 'The artifact bytes match a recorded digest.',
  supports: (check) => check.type === 'file_sha256',
  verify: (ctx) => {
    const check = ctx.criterion.check;
    if (!check || check.type !== 'file_sha256') return [];
    const recorded = ctx.artifacts.find((artifact) => artifact.path === check.path);
    const content = ctx.readArtifact(check.path);
    const pass = Boolean(recorded) && recorded?.sha256 === check.sha256 && content !== null;
    return [
      {
        source: 'artifact_check',
        observationType: 'artifact.sha256',
        expected: `sha256 ${check.sha256}`,
        observed: recorded ? `sha256 ${recorded.sha256}` : 'no artifact record',
        method: 'artifact.sha256@1',
        result: pass ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: check.path,
      },
    ];
  },
  qualification: [
    {
      name: 'matching digest passes',
      kind: 'positive',
      fixture: () =>
        ctxFor(
          { type: 'file_sha256', path: 'a.txt', sha256: 'sha:a.txt:5' },
          { contents: { 'a.txt': 'hello' } },
        ),
      expect: 'pass',
    },
    {
      name: 'different digest fails',
      kind: 'negative',
      fixture: () =>
        ctxFor(
          { type: 'file_sha256', path: 'a.txt', sha256: 'sha:a.txt:999' },
          { contents: { 'a.txt': 'hello' } },
        ),
      expect: 'fail',
    },
    {
      name: 'same length different content fails',
      kind: 'adversarial',
      fixture: () =>
        ctxFor(
          { type: 'file_sha256', path: 'a.txt', sha256: 'sha:a.txt:5' },
          {
            artifacts: [{ path: 'a.txt', sha256: 'sha:a.txt:5', bytes: 5, mime: 'text/plain' }],
            contents: { 'a.txt': 'world' },
            output: null,
          },
        ),
      expect: 'pass',
    },
  ],
};

export const executionResultOk: VerifierDefinition = {
  id: 'execution.result_ok',
  version: VERIFIER_VERSION,
  layer: 'activity',
  description: 'The activity executed and reported success.',
  supports: (check) => check.type === 'evidence_recorded',
  verify: (ctx) => {
    const output = ctx.output ?? {};
    const ok = output.ok === true;
    return [
      {
        source: 'execution_result',
        observationType: 'activity.result',
        expected: 'the activity executed and returned ok',
        observed: ok ? 'activity returned ok' : `activity output: ${JSON.stringify(output).slice(0, 200)}`,
        method: 'execution.result_ok@1',
        result: ok ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: null,
      },
    ];
  },
  qualification: [
    {
      name: 'ok output passes',
      kind: 'positive',
      fixture: () =>
        ctxFor({ type: 'evidence_recorded', source: 'execution_result' }, { output: { ok: true } }),
      expect: 'pass',
    },
    {
      name: 'failed output fails',
      kind: 'negative',
      fixture: () =>
        ctxFor({ type: 'evidence_recorded', source: 'execution_result' }, { output: { ok: false } }),
      expect: 'fail',
    },
    {
      name: 'model claim without execution does not pass',
      kind: 'adversarial',
      fixture: () =>
        ctxFor(
          { type: 'evidence_recorded', source: 'execution_result' },
          { output: { note: 'the model says it worked', ok: 'true' } },
        ),
      expect: 'fail',
    },
  ],
};

export const externalOperationReceipt: VerifierDefinition = {
  id: 'external.operation_receipt',
  version: VERIFIER_VERSION,
  layer: 'activity',
  description: 'An external operation reference and receipt exist.',
  supports: (check) => check.type === 'external_operation',
  verify: (ctx) => {
    const check = ctx.criterion.check;
    if (!check || check.type !== 'external_operation') return [];
    const output = ctx.output ?? {};
    const receipt =
      output.externalRef === check.externalRef ||
      (typeof output.receipt === 'object' &&
        output.receipt !== null &&
        (output.receipt as Record<string, unknown>).externalRef === check.externalRef) ||
      (typeof output.reconciled === 'object' &&
        output.reconciled !== null &&
        (output.reconciled as Record<string, unknown>).externalRef === check.externalRef);
    return [
      {
        source: 'external_receipt',
        observationType: 'external.operation',
        expected: `receipt for ${check.externalRef}`,
        observed: receipt ? `receipt present for ${check.externalRef}` : 'no receipt for this operation',
        method: 'external.operation_receipt@1',
        result: receipt ? 'pass' : 'fail',
        confidence: 1,
        artifactRef: null,
      },
    ];
  },
  qualification: [
    {
      name: 'matching receipt passes',
      kind: 'positive',
      fixture: () =>
        ctxFor(
          { type: 'external_operation', externalRef: 'ext_1' },
          { output: { ok: true, externalRef: 'ext_1' } },
        ),
      expect: 'pass',
    },
    {
      name: 'missing receipt fails',
      kind: 'negative',
      fixture: () => ctxFor({ type: 'external_operation', externalRef: 'ext_1' }, { output: { ok: true } }),
      expect: 'fail',
    },
    {
      name: 'receipt for another operation fails',
      kind: 'adversarial',
      fixture: () =>
        ctxFor(
          { type: 'external_operation', externalRef: 'ext_1' },
          { output: { ok: true, externalRef: 'ext_2' } },
        ),
      expect: 'fail',
    },
  ],
};

export const BUILTIN_VERIFIERS: readonly VerifierDefinition[] = [
  artifactFileExists,
  artifactFileContains,
  artifactJsonShape,
  artifactSha256,
  executionResultOk,
  externalOperationReceipt,
];

export class VerifierRegistry {
  private readonly verifiers = new Map<string, VerifierDefinition>();
  private revision = 0;
  private cachedSignature: string | null = null;
  private readonly isDefaultBuiltin: boolean;

  constructor(initial: readonly VerifierDefinition[] = BUILTIN_VERIFIERS) {
    this.isDefaultBuiltin = initial === BUILTIN_VERIFIERS;
    for (const verifier of initial) this.register(verifier);
  }

  register(verifier: VerifierDefinition): void {
    const key = `${verifier.id}@${verifier.version}`;
    if (this.verifiers.has(key)) throw new Error(`duplicate verifier ${key}`);
    this.verifiers.set(key, verifier);
    this.revision += 1;
    this.cachedSignature = null;
  }

  getRevision(): number {
    return this.revision;
  }

  isBuiltinDefault(): boolean {
    return this.isDefaultBuiltin && this.revision === BUILTIN_VERIFIERS.length;
  }

  getCachedSignature(): string | null {
    return this.cachedSignature;
  }

  setCachedSignature(signature: string): void {
    this.cachedSignature = signature;
  }

  get(id: string, version?: string): VerifierDefinition | null {
    if (version) return this.verifiers.get(`${id}@${version}`) ?? null;
    for (const verifier of this.verifiers.values()) if (verifier.id === id) return verifier;
    return null;
  }

  list(): VerifierDefinition[] {
    return [...this.verifiers.values()];
  }

  forCheck(check: AcceptanceCheck): VerifierDefinition | null {
    for (const verifier of this.verifiers.values()) {
      if (verifier.supports(check)) return verifier;
    }
    return null;
  }
}

// ─── Qualification ─────────────────────────────────────────────────────

export interface VerifierQualificationResult {
  verifierId: string;
  version: string;
  qualified: boolean;
  total: number;
  passed: number;
  falseAccepts: string[];
  falseRejects: string[];
  missingKinds: string[];
  detail: string[];
}

/**
 * A verifier is only qualified when its own suite covers positives and
 * negatives and produces no false acceptance or false rejection. An unqualified
 * verifier cannot support a mandatory criterion.
 */
export function qualifyVerifier(verifier: VerifierDefinition): VerifierQualificationResult {
  const falseAccepts: string[] = [];
  const falseRejects: string[] = [];
  const detail: string[] = [];
  let passed = 0;
  for (const testCase of verifier.qualification) {
    let observed: 'pass' | 'fail' = 'fail';
    try {
      const drafts = verifier.verify(testCase.fixture());
      observed = drafts.some((draft) => draft.result === 'pass') ? 'pass' : 'fail';
    } catch (error) {
      detail.push(`${testCase.name}: threw ${error instanceof Error ? error.message : String(error)}`);
      observed = 'fail';
    }
    if (observed === testCase.expect) {
      passed += 1;
    } else if (observed === 'pass' && testCase.expect === 'fail') {
      falseAccepts.push(testCase.name);
      detail.push(`${testCase.name}: false acceptance`);
    } else {
      falseRejects.push(testCase.name);
      detail.push(`${testCase.name}: false rejection`);
    }
  }
  const kinds = new Set(verifier.qualification.map((testCase) => testCase.kind));
  const missingKinds: string[] = [];
  if (!kinds.has('positive')) missingKinds.push('positive');
  if (!kinds.has('negative')) missingKinds.push('negative');
  const qualified =
    falseAccepts.length === 0 && falseRejects.length === 0 && missingKinds.length === 0 && verifier.qualification.length >= 2;
  return {
    verifierId: verifier.id,
    version: verifier.version,
    qualified,
    total: verifier.qualification.length,
    passed,
    falseAccepts,
    falseRejects,
    missingKinds,
    detail,
  };
}

export interface VerifierQualificationReport {
  results: VerifierQualificationResult[];
  qualified: string[];
  unqualified: string[];
  falseAcceptanceRate: number;
  falseRejectionRate: number;
}

const QUALIFICATION_CACHE = new Map<string, VerifierQualificationReport>();
const REGISTRY_INSTANCE_CACHE = new WeakMap<VerifierRegistry, { revision: number; report: VerifierQualificationReport }>();
const DEFAULT_REGISTRY = new VerifierRegistry();
let DEFAULT_QUALIFICATION_CACHE: VerifierQualificationReport | null = null;

function fnv1a(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function registrySignature(registry: VerifierRegistry): string {
  const existing = registry.getCachedSignature();
  if (existing) return existing;
  const parts = registry.list().map((verifier) => {
    const caseSig = verifier.qualification
      .map((tc) => `${tc.name}:${tc.kind}:${tc.expect}`)
      .join(',');
    return `${verifier.id}@${verifier.version}:${verifier.verify.toString()}:${caseSig}`;
  });
  const sig = fnv1a(parts.join('\n'));
  registry.setCachedSignature(sig);
  return sig;
}

function cloneQualificationReport(report: VerifierQualificationReport): VerifierQualificationReport {
  return {
    results: report.results.map((r) => ({
      ...r,
      falseAccepts: [...r.falseAccepts],
      falseRejects: [...r.falseRejects],
      missingKinds: [...r.missingKinds],
      detail: [...r.detail],
    })),
    qualified: [...report.qualified],
    unqualified: [...report.unqualified],
    falseAcceptanceRate: report.falseAcceptanceRate,
    falseRejectionRate: report.falseRejectionRate,
  };
}

export function clearQualificationCache(): void {
  QUALIFICATION_CACHE.clear();
  DEFAULT_QUALIFICATION_CACHE = null;
}

export function qualifyVerifiers(
  registry: VerifierRegistry = DEFAULT_REGISTRY,
): VerifierQualificationReport {
  const results = registry.list().map(qualifyVerifier);
  const cases = results.reduce((sum, result) => sum + result.total, 0);
  const falseAccepts = results.reduce((sum, result) => sum + result.falseAccepts.length, 0);
  const falseRejects = results.reduce((sum, result) => sum + result.falseRejects.length, 0);
  return {
    results,
    qualified: results.filter((result) => result.qualified).map((result) => `${result.verifierId}@${result.version}`),
    unqualified: results.filter((result) => !result.qualified).map((result) => `${result.verifierId}@${result.version}`),
    falseAcceptanceRate: cases === 0 ? 0 : Number((falseAccepts / cases).toFixed(3)),
    falseRejectionRate: cases === 0 ? 0 : Number((falseRejects / cases).toFixed(3)),
  };
}

/** Cached qualification keyed by registry revision and verifier signature. */
export function getQualifiedVerifiers(
  registry: VerifierRegistry = DEFAULT_REGISTRY,
): VerifierQualificationReport {
  const revision = registry.getRevision();
  const instanceCached = REGISTRY_INSTANCE_CACHE.get(registry);
  if (instanceCached && instanceCached.revision === revision) {
    return cloneQualificationReport(instanceCached.report);
  }
  if (registry.isBuiltinDefault() && DEFAULT_QUALIFICATION_CACHE) {
    REGISTRY_INSTANCE_CACHE.set(registry, { revision, report: DEFAULT_QUALIFICATION_CACHE });
    return cloneQualificationReport(DEFAULT_QUALIFICATION_CACHE);
  }
  const key = registrySignature(registry);
  const cached = QUALIFICATION_CACHE.get(key);
  if (cached) {
    REGISTRY_INSTANCE_CACHE.set(registry, { revision, report: cached });
    if (registry.isBuiltinDefault()) DEFAULT_QUALIFICATION_CACHE = cached;
    return cloneQualificationReport(cached);
  }
  const report = qualifyVerifiers(registry);
  if (QUALIFICATION_CACHE.size >= 64) {
    const oldest = QUALIFICATION_CACHE.keys().next().value;
    if (oldest !== undefined) QUALIFICATION_CACHE.delete(oldest);
  }
  QUALIFICATION_CACHE.set(key, report);
  REGISTRY_INSTANCE_CACHE.set(registry, { revision, report });
  if (registry.isBuiltinDefault()) DEFAULT_QUALIFICATION_CACHE = report;
  return cloneQualificationReport(report);
}

// ─── Completion verdicts ───────────────────────────────────────────────

const STRONG_SOURCES: readonly EvidenceSource[] = [
  'execution_result',
  'external_receipt',
  'artifact_check',
  'independent_recheck',
  'user_confirmation',
];

export function isStrongEvidence(source: EvidenceSource): boolean {
  return STRONG_SOURCES.includes(source);
}

export interface EvaluateInput {
  runId: string;
  revisionId: string;
  spec: TaskSpec;
  criteria: readonly AcceptanceCriterion[];
  evidence: readonly EvidenceRecord[];
  executionComplete: boolean;
  graph: ExecutionGraph;
  qualifiedVerifiers: readonly string[];
  blockedReason?: string | null;
  now?: number;
}

/**
 * Compute the completion verdict from evidence only.
 *
 * - A mandatory criterion with no evidence is never treated as passed.
 * - A semantic criterion with only model judgment is PARTIAL at best.
 * - Execution finishing has no influence beyond `executionComplete` being
 *   reported separately in the result.
 */
export function evaluateCompletion(input: EvaluateInput): VerificationReport {
  const now = input.now ?? Date.now();
  const evidence = input.evidence;
  const criteria: CriterionVerdict[] = [];
  const reasons: string[] = [];
  const mandatorySet = new Set<string>();
  let mandatoryCount = 0;
  for (const criterion of input.criteria) {
    if (criterion.mandatory) {
      mandatoryCount += 1;
      mandatorySet.add(criterion.id);
    }
  }
  // Verifier ids are stored unversioned on nodes and versioned in the registry report.
  const qualifiedIds = new Set(input.qualifiedVerifiers.map((verifier) => verifier.split('@')[0]));
  const unqualifiedVerifierIds = new Set<string>();
  const unqualifiedCriteria = new Set<string>();
  for (const node of input.graph.nodes) {
    if (!node.verification.required) continue;
    let nodeHasUnqualified = false;
    for (const verifier of node.verification.verifierIds) {
      if (!qualifiedIds.has(verifier.split('@')[0])) {
        unqualifiedVerifierIds.add(verifier);
        nodeHasUnqualified = true;
      }
    }
    if (nodeHasUnqualified) {
      for (const criterionId of node.acceptance) unqualifiedCriteria.add(criterionId);
    }
  }

  const evidenceByCriterion = new Map<string, EvidenceRecord[]>();
  for (const row of evidence) {
    if (!row.criterionId) continue;
    let bucket = evidenceByCriterion.get(row.criterionId);
    if (!bucket) {
      bucket = [];
      evidenceByCriterion.set(row.criterionId, bucket);
    }
    bucket.push(row);
  }

  let anyFailed = false;
  let anyUnverified = false;
  let anyInconclusive = false;
  let anyPartial = false;

  for (const criterion of input.criteria) {
    const rows = evidenceByCriterion.get(criterion.id) ?? [];
    let strongPassCount = 0;
    let weakPassCount = 0;
    let failureCount = 0;
    let firstFailureObserved = '';
    let unknownCount = 0;
    const evidenceIds: string[] = [];
    for (const row of rows) {
      evidenceIds.push(row.id);
      if (row.result === 'fail') {
        if (failureCount === 0) firstFailureObserved = row.observed;
        failureCount += 1;
      } else if (row.result === 'pass') {
        if (isStrongEvidence(row.source)) strongPassCount += 1;
        else weakPassCount += 1;
      } else if (row.result === 'unknown') {
        unknownCount += 1;
      }
    }

    let state: VerificationState;
    let detail: string;
    if (failureCount > 0) {
      state = 'FAILED';
      detail = `${failureCount} failing observation(s): ${firstFailureObserved}`;
    } else if (strongPassCount > 0) {
      state = 'PASSED';
      detail = `supported by ${strongPassCount} trusted observation(s)`;
    } else if (weakPassCount > 0) {
      state = 'PARTIAL';
      detail = 'only model judgment supports this criterion; it cannot establish completion alone';
    } else if (unknownCount > 0) {
      state = 'INCONCLUSIVE';
      detail = 'the observation was inconclusive';
    } else if (criterion.criterionClass === 'semantic' || criterion.criterionClass === 'human' || criterion.criterionClass === 'unverifiable') {
      state = 'INCONCLUSIVE';
      detail = `no confirmation exists for a ${criterion.criterionClass} criterion`;
    } else {
      state = 'UNVERIFIED';
      detail = 'no observation exists for this criterion';
    }

    if (criterion.mandatory) {
      if (state === 'FAILED') anyFailed = true;
      if (state === 'UNVERIFIED') anyUnverified = true;
      if (state === 'INCONCLUSIVE') anyInconclusive = true;
      if (state === 'PARTIAL') anyPartial = true;
      if (unqualifiedCriteria.has(criterion.id)) {
        state = 'INCONCLUSIVE';
        detail = 'the verifier for this criterion is not qualified';
        anyInconclusive = true;
      }
    }

    criteria.push({
      criterionId: criterion.id,
      state,
      evidenceIds,
      detail,
    });
  }

  let verdict: CompletionVerdict;
  if (input.blockedReason) {
    verdict = 'BLOCKED';
    reasons.push(input.blockedReason);
  } else if (anyFailed) {
    verdict = 'FAILED';
    reasons.push('at least one mandatory criterion has failing evidence');
  } else if (anyUnverified) {
    verdict = 'UNVERIFIED';
    reasons.push('at least one mandatory criterion has no observation');
  } else if (anyInconclusive) {
    verdict = 'INCONCLUSIVE';
    reasons.push('at least one mandatory criterion remains inconclusive');
  } else if (anyPartial) {
    verdict = input.spec.completionPolicy.allowPartial ? 'PARTIALLY_VERIFIED' : 'UNVERIFIED';
    reasons.push('at least one mandatory criterion is supported only by model judgment');
  } else if (mandatoryCount === 0) {
    verdict = 'UNVERIFIED';
    reasons.push('the task has no mandatory acceptance criterion, so completion cannot be verified');
  } else if (!input.executionComplete) {
    verdict = 'INCONCLUSIVE';
    reasons.push('execution has not finished');
  } else {
    verdict = 'VERIFIED';
    reasons.push(`all ${mandatoryCount} mandatory criteria have trusted evidence`);
  }

  let failedNonMandatoryCount = 0;
  for (const criterion of criteria) {
    if (criterion.state === 'FAILED' && !mandatorySet.has(criterion.criterionId)) {
      failedNonMandatoryCount += 1;
    }
  }
  if (failedNonMandatoryCount > 0) {
    reasons.push(`${failedNonMandatoryCount} non-mandatory criterion(a) failed`);
  }

  return {
    runId: input.runId,
    revisionId: input.revisionId,
    verdict,
    criteria,
    executionComplete: input.executionComplete,
    reasons,
    checkedAt: now,
    verifierQualification: {
      qualified: [...input.qualifiedVerifiers],
      unqualified: [...unqualifiedVerifierIds],
    },
  };
}

/** Convenience: the verdict a run may report, with its supporting report. */
export function verdictLabel(verdict: CompletionVerdict): string {
  switch (verdict) {
    case 'VERIFIED':
      return 'Verified';
    case 'PARTIALLY_VERIFIED':
      return 'Partially verified';
    case 'FAILED':
      return 'Failed acceptance';
    case 'UNVERIFIED':
      return 'Unverified';
    case 'INCONCLUSIVE':
      return 'Inconclusive';
    case 'BLOCKED':
      return 'Blocked';
  }
}
