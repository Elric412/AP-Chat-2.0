/**
 * Capability resolution: from a request to a small, addressable candidate set.
 *
 * The registry answers "which tools is this run allowed to use?". That is an
 * authorization question and this module never answers it differently — it
 * calls `selectTools` for eligibility and only ranks what already passed.
 * Semantic or statistical similarity can never make an ineligible tool
 * eligible.
 *
 * Two things make the result usable by a weak model:
 *  - candidates carry a short, stable id (`c1`, `c2`, …) that the model can
 *    name instead of reproducing a function name and a nested JSON schema;
 *  - each candidate carries a contract hash, so a proposal is bound to the
 *    immutable contract that was actually offered.
 */

import { hashContent } from '../execution/graph';
import type { ToolAvailability } from './registry';
import { selectTools } from './registry';
import type { ToolSelectionContext } from './registry';
import type { ToolContract } from './tool-contract';
import { listToolContracts, toolContractFor } from './tool-contract';
import { getToolSpec } from './registry';

export type DisclosureLevel = 'L0' | 'L1' | 'L2';

export interface ExperiencePrior {
  toolName: string;
  /** Runs that used this tool and were verified as achieving their goal. */
  verifiedRuns: number;
  /** Runs that used this tool and failed verification. */
  failedRuns: number;
}

export interface ResolveRequest {
  intent: string;
  /** Every gate, surface and allowlist constraint the run already carries. */
  eligibility: ToolSelectionContext;
  limit?: number;
  /** Candidate ids are stable for a given table; override for tests. */
  idPrefix?: string;
  experience?: readonly ExperiencePrior[];
  /** Cards are rendered at this level. Defaults to L1. */
  level?: DisclosureLevel;
}

export interface CapabilityCandidate {
  /** `c1`, `c2`, … — the only identity a proposal may name. */
  candidateId: string;
  toolName: string;
  contractId: string;
  contractHash: string;
  score: number;
  /** Why this ranked here, for diagnostics. Never shown as authority. */
  reasons: string[];
  card: string;
}

export type ResolveOutcome =
  | 'candidates'
  | 'no_eligible_capability'
  | 'more_capabilities_required';

export interface ResolveResult {
  intent: string;
  outcome: ResolveOutcome;
  candidates: CapabilityCandidate[];
  /** Stable across a retry of the same intent + candidate set. */
  tableHash: string;
  /** Tools that passed the gates but did not fit the request. */
  rankedOut: CapabilityCandidate[];
  /** Every tool the gates refused, with the runtime's own reason. */
  excluded: ToolAvailability[];
  /** Hard constraints applied before ranking, in order. */
  constraints: string[];
}

/** Words that carry no selection signal. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'a', 'an', 'to',
  'of', 'in', 'on', 'is', 'are', 'it', 'be', 'me', 'my', 'we', 'our', 'you',
  'can', 'could', 'would', 'should', 'please', 'then', 'than', 'some', 'any',
]);

/**
 * Intent keywords that map to a tool capability rather than to a name. This is
 * a deterministic hint table, not an embedding: it is cheap, auditable, and
 * cannot be poisoned by retrieved content.
 */
const CAPABILITY_HINTS: Readonly<Record<string, readonly string[]>> = {
  web_search: ['search', 'web', 'internet', 'google', 'lookup', 'find', 'online', 'news', 'source'],
  code: ['run', 'execute', 'compute', 'calculate', 'python', 'javascript', 'code', 'script', 'plot', 'test'],
  files: ['file', 'files', 'read', 'write', 'edit', 'directory', 'folder', 'save', 'workspace', 'path'],
  memory: ['remember', 'recall', 'memory', 'forget', 'preference'],
  skills: ['skill', 'skills', 'procedure', 'playbook'],
  system: ['sandbox', 'reset', 'install', 'package', 'shell', 'command'],
};

const CAPABILITY_HINT_SETS: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(
  Object.entries(CAPABILITY_HINTS).map(([k, words]) => [k, new Set(words)]),
);

const contractWordCache = new WeakMap<ToolContract, ReadonlySet<string>>();

function contractWordsFor(contract: ToolContract): ReadonlySet<string> {
  let cached = contractWordCache.get(contract);
  if (!cached) {
    cached = new Set(
      `${contract.name} ${contract.description} ${contract.security.capability}`
        .toLowerCase()
        .split(/[^a-z0-9_]+/),
    );
    contractWordCache.set(contract, cached);
  }
  return cached;
}

const toolCardCache = new WeakMap<ToolContract, Partial<Record<DisclosureLevel, string>>>();

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

/**
 * Cold-start must not be punished: fewer than three observations returns a
 * neutral prior, so an untested tool is not permanently suppressed by a tool
 * that happens to have history.
 */
const MIN_OBSERVATIONS = 3;

function reliabilityPrior(prior: ExperiencePrior | undefined): { value: number; reason: string | null } {
  if (!prior) return { value: 0, reason: null };
  const total = prior.verifiedRuns + prior.failedRuns;
  if (total < MIN_OBSERVATIONS) return { value: 0, reason: null };
  const rate = prior.verifiedRuns / total;
  return {
    value: (rate - 0.5) * 0.4,
    reason: `experienced: ${prior.verifiedRuns}/${total} verified runs`,
  };
}

interface ScoredTool {
  contract: ToolContract;
  score: number;
  reasons: string[];
}

function scoreContract(
  contract: ToolContract,
  intentTokens: readonly string[],
  intentLower: string,
  prior: ExperiencePrior | undefined,
): ScoredTool {
  const reasons: string[] = [];
  let score = 0;

  const nameLower = contract.name.toLowerCase();
  if (intentLower.includes(nameLower)) {
    // An explicit mention is the strongest deterministic signal there is.
    score += 6;
    reasons.push('intent names the tool');
  }

  const words = contractWordsFor(contract);
  let overlap = 0;
  for (const token of intentTokens) {
    if (words.has(token)) overlap += 1;
  }
  if (overlap > 0) {
    score += Math.min(overlap, 4) * 0.5;
    reasons.push(`shares ${overlap} term(s) with the request`);
  }

  const hintSet = CAPABILITY_HINT_SETS[contract.security.capability];
  let hintHits = 0;
  if (hintSet) {
    for (const token of intentTokens) {
      if (hintSet.has(token)) hintHits += 1;
    }
  }
  if (hintHits > 0) {
    score += Math.min(hintHits, 3) * 0.75;
    reasons.push(`matches the ${contract.security.capability} intent`);
  }

  // A capability that needs approval is not worse, but when two capabilities
  // are equally plausible the one that does not interrupt the user wins.
  if (contract.security.requiresApproval) {
    score -= 0.25;
    reasons.push('requires approval');
  }
  if (contract.effects.kind !== 'read_only') {
    // Read-only work is preferable to a write for the same intent; a genuine
    // write intent is already carried by the term overlap.
    score -= 0.1;
  }

  const priorResult = reliabilityPrior(prior);
  if (priorResult.reason) {
    score += priorResult.value;
    reasons.push(priorResult.reason);
  }

  return { contract, score: Number(score.toFixed(3)), reasons };
}

/**
 * Render a capability card. L0 is one line, L1 is the compact interface a model
 * usually needs, L2 is the full contract for a model that must construct a
 * nontrivial argument object. Schemas are always the registry's, never a
 * paraphrase generated by a model.
 */
export function renderToolCard(contract: ToolContract, level: DisclosureLevel = 'L1'): string {
  let byLevel = toolCardCache.get(contract);
  const cached = byLevel?.[level];
  if (cached !== undefined) return cached;

  const headline = `${contract.name} [${contract.security.capability}] — ${firstSentence(contract.description)}`;
  let rendered: string;
  if (level === 'L0') {
    rendered = headline;
  } else {
    const schema = contract.inputSchema as {
      properties?: Record<string, { type?: string; description?: string; enum?: unknown[] }>;
      required?: string[];
    };
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const params = Object.entries(schema.properties ?? {}).map(([name, property]) => {
      const kind = typeof property?.type === 'string' ? property.type : 'any';
      const optional = required.has(name) ? 'required' : 'optional';
      return `  - ${name}: ${kind} (${optional})`;
    });

    const lines = [headline, ...params];

    if (level === 'L1') {
      const notes: string[] = [];
      if (contract.security.requiresApproval) notes.push('needs user approval');
      if (contract.effects.kind === 'non_idempotent_write') notes.push('not safely repeatable');
      if (contract.execution.surfaces.length === 1) notes.push(`${contract.execution.surfaces[0]}-only`);
      if (notes.length > 0) lines.push(`  notes: ${notes.join('; ')}`);
      rendered = lines.join('\n');
    } else {
      lines.push(
        '',
        `effects: ${contract.effects.kind}; retryable: ${contract.effects.retryable ? 'yes' : 'no'}`,
        `risk: ${contract.security.riskLevel}; gate: ${contract.security.gate}`,
        `output: ${contract.output.status}`,
        `errors: ${contract.errors.join(', ')}`,
        `input schema: ${JSON.stringify(contract.inputSchema)}`,
      );
      rendered = lines.join('\n');
    }
  }

  if (!byLevel) {
    byLevel = {};
    toolCardCache.set(contract, byLevel);
  }
  byLevel[level] = rendered;
  return rendered;
}

function firstSentence(text: string): string {
  const match = /^.*?[.!?](\s|$)/.exec(text.trim());
  const sentence = (match ? match[0] : text).trim();
  return sentence.length > 220 ? `${sentence.slice(0, 217)}…` : sentence;
}

/** Reuse the registry's own contract projection for a mounted tool name. */
function contractForName(name: string): ToolContract | null {
  const spec = getToolSpec(name);
  return spec ? toolContractFor(spec) : null;
}

/**
 * Resolve the candidate set for one request.
 *
 * Order is deliberate and must stay this way: eligibility (hard) → scoring
 * (soft) → truncation. A tool the run may not use is never ranked, listed as a
 * candidate, or offered through discovery.
 */
export function resolveCapabilities(request: ResolveRequest): ResolveResult {
  const limit = Math.max(1, Math.min(request.limit ?? 8, 24));
  const level = request.level ?? 'L1';
  const selection = selectTools(request.eligibility);
  const constraints: string[] = [];

  if (request.eligibility.allow) constraints.push('allowlist');
  if (request.eligibility.surface === 'server') constraints.push('server surface');
  for (const gate of ['webSearchEnabled', 'sandboxEnabled', 'memoryEnabled', 'agentMode'] as const) {
    if (!request.eligibility[gate]) constraints.push(`${gate} closed`);
  }

  const eligible = new Set(selection.definitions.map((definition) => definition.name));
  const excluded = selection.availability.filter((entry) => !entry.available);

  const priorByName = new Map((request.experience ?? []).map((prior) => [prior.toolName, prior]));
  const intentTokens = tokenize(request.intent);
  const intentLower = request.intent.toLowerCase();

  const scored: ScoredTool[] = [];
  for (const name of eligible) {
    const contract = contractForName(name);
    if (!contract) continue;
    scored.push(scoreContract(contract, intentTokens, intentLower, priorByName.get(name)));
  }

  // Deterministic tie-break: score, then a stable name comparison. Ranking
  // must not depend on registry insertion order, or two identical requests
  // could receive different candidate ids.
  scored.sort((a, b) => (b.score - a.score) || a.contract.name.localeCompare(b.contract.name));

  const prefix = request.idPrefix ?? 'c';
  const toCandidate = (entry: ScoredTool, index: number): CapabilityCandidate => ({
    candidateId: `${prefix}${index + 1}`,
    toolName: entry.contract.name,
    contractId: entry.contract.id,
    contractHash: entry.contract.contractHash,
    score: entry.score,
    reasons: entry.reasons,
    card: renderToolCard(entry.contract, level),
  });

  const chosen = scored.slice(0, limit).map(toCandidate);
  const rankedOut = scored.slice(limit).map((entry, index) => toCandidate(entry, limit + index));

  const tableHash = hashContent({
    intent: request.intent,
    candidates: chosen.map((candidate) => [candidate.toolName, candidate.contractHash]),
    excluded: excluded.map((entry) => entry.name),
  });

  const outcome: ResolveOutcome =
    chosen.length > 0
      ? rankedOut.length > 0 ? 'more_capabilities_required' : 'candidates'
      : 'no_eligible_capability';

  return {
    intent: request.intent,
    // `more_capabilities_required` is reported only when the request itself
    // needs a wider set; merely having more eligible tools is normal.
    outcome: chosen.length > 0 ? 'candidates' : outcome,
    candidates: chosen,
    tableHash,
    rankedOut,
    excluded,
    constraints,
  };
}

/**
 * The model's own signal that the first set was insufficient. Returns the next
 * slice, never the previously offered candidates again.
 */
export function expandCandidates(
  result: ResolveResult,
  limit = 8,
  level: DisclosureLevel = 'L1',
): ResolveResult {
  const already = new Set(result.candidates.map((candidate) => candidate.toolName));
  const cap = Math.max(1, Math.min(limit, 24));
  const extra: CapabilityCandidate[] = [];
  for (let i = 0; i < result.rankedOut.length && extra.length < cap; i++) {
    const candidate = result.rankedOut[i];
    if (already.has(candidate.toolName)) continue;
    const contract = contractForName(candidate.toolName);
    extra.push({
      ...candidate,
      candidateId: `x${result.candidates.length + 1 + i}`,
      card: contract ? renderToolCard(contract, level) : candidate.card,
    });
  }
  return {
    ...result,
    outcome: extra.length > 0 ? 'candidates' : result.rankedOut.length > 0 ? 'more_capabilities_required' : 'no_eligible_capability',
    candidates: [...result.candidates, ...extra],
  };
}

export interface CandidateTable {
  tableHash: string;
  candidates: readonly CapabilityCandidate[];
}

export function candidateTable(result: ResolveResult): CandidateTable {
  return { tableHash: result.tableHash, candidates: result.candidates };
}

/**
 * A table over an already-authorized toolset.
 *
 * The agent runner receives the tools a turn may use, not the gates that
 * produced them. Re-deriving eligibility there would be a second, weaker
 * authorization path, so the table is built from exactly those definitions:
 * identity and contract hash only, no re-ranking and no widening.
 */
export function candidateTableFromDefinitions(
  definitions: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
): CandidateTable {
  const candidates: CapabilityCandidate[] = [...definitions]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((definition, index) => {
      const spec = getToolSpec(definition.name);
      const contract = spec ? toolContractFor(spec) : null;
      return {
        candidateId: `c${index + 1}`,
        toolName: definition.name,
        contractId: contract?.id ?? `tool:${definition.name}`,
        contractHash: contract?.contractHash ?? hashContent({ name: definition.name, parameters: definition.parameters }),
        score: 0,
        reasons: ['authorized for this turn'],
        card: contract ? renderToolCard(contract, 'L1') : `${definition.name} — ${firstSentence(definition.description)}`,
      };
    });
  return {
    tableHash: hashContent(candidates.map((candidate) => [candidate.toolName, candidate.contractHash])),
    candidates,
  };
}

/**
 * Resolve a candidate id the model named. A hash mismatch is rejected: the
 * table it saw is not the table it is proposing against.
 */
export function resolveCandidate(
  table: CandidateTable,
  candidateId: string,
  expectedHash?: string,
): CapabilityCandidate | null {
  if (expectedHash && expectedHash !== table.tableHash) return null;
  const normalized = candidateId.trim().toLowerCase();
  return table.candidates.find((candidate) => candidate.candidateId.toLowerCase() === normalized) ?? null;
}

/** Everything currently mounted, projected. Used by parity tests and the UI. */
export function allToolContracts(): ToolContract[] {
  return listToolContracts();
}
