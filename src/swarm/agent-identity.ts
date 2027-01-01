/**
 * Orchestrator-owned Swarm agent naming.
 *
 * The main orchestrator is the single naming authority. Planners and delegated
 * agents may propose a display name, but this allocator validates, normalizes,
 * de-duplicates and persists the final assignment.
 */
import type { AgentId, TaskId } from '../types/swarm/ids';
import type {
  AgentIdentity,
  AgentNameAssignment,
  AgentNamingOutcome,
  AgentNamingSource,
} from '../types/swarm/agent-identity';

interface NamePool {
  test: RegExp;
  names: readonly string[];
}

const SECURITY_POOL: readonly string[] = ['Sentry', 'Ward', 'Aegis', 'Vera', 'Declan', 'Mara', 'Oren', 'Talia', 'Bram', 'Tess'];
const RESEARCH_POOL: readonly string[] = ['Quill', 'Sage', 'Lark', 'Wren', 'Orin', 'Lyra', 'Nia', 'Corin', 'Willa', 'Hollis'];
const TEST_POOL: readonly string[] = ['Orion', 'Tessa', 'Felix', 'Nadia', 'Milo', 'Juno', 'Pax', 'Rhea', 'Tobin', 'Ivy'];
const SYNTH_POOL: readonly string[] = ['Echo', 'Sable', 'Cora', 'Bren', 'Solene', 'Alto', 'Vesper', 'Della', 'Hugo', 'Mina'];
const DATA_POOL: readonly string[] = ['Vega', 'Ada', 'Lin', 'Pearl', 'Oren', 'Jora', 'Cato', 'Nell', 'Soren', 'Uma'];
const ARCHITECT_POOL: readonly string[] = ['Atlas', 'Bram', 'Cleo', 'Dara', 'Elio', 'Faye', 'Gideon', 'Hera', 'Ivo', 'Juno'];
const IMPLEMENTER_POOL: readonly string[] = ['Mira', 'Cass', 'Dax', 'Fiona', 'Hale', 'Ivo', 'Kian', 'Nova', 'Otto', 'Pia', 'Riven', 'Taro', 'Zane', 'Bly', 'Egan', 'Lio'];
const DEFAULT_POOL: readonly string[] = ['Atlas', 'Mira', 'Quill', 'Sentry', 'Orion', 'Echo', 'Vela', 'Kestrel', 'Juno', 'Sable', 'Flint', 'Harbor', 'Lyra', 'Ren', 'Tess', 'Wren', 'Cedar', 'Niko', 'Orla', 'Pax', 'Rune', 'Tamsin', 'Vale', 'Yara'];

const ROLE_POOLS: readonly NamePool[] = [
  { test: /\b(security|audit|review|critic|verify|verifier|permission|policy|guard|compliance)\b/i, names: SECURITY_POOL },
  { test: /\b(architect|architecture|design|planner|planning|strategy|requirements)\b/i, names: ARCHITECT_POOL },
  { test: /\b(test|tester|qa|quality|validation|validator)\b/i, names: TEST_POOL },
  { test: /\b(synth|synthesi[sz]er|editor|final|integrat|summar|writer|draft)\b/i, names: SYNTH_POOL },
  { test: /\b(data|analy|metric|statistic|quant|ledger)\b/i, names: DATA_POOL },
  { test: /\b(research|researcher|scout|investigat|search|discover|explore|gather|source)\b/i, names: RESEARCH_POOL },
  { test: /\b(implement|implementer|build|builder|engineer|code|developer|backend|frontend|software|worker|remediat|fix|solver)\b/i, names: IMPLEMENTER_POOL },
];

const ALL_NAMES: readonly string[] = Array.from(new Set([
  ...SECURITY_POOL,
  ...RESEARCH_POOL,
  ...TEST_POOL,
  ...SYNTH_POOL,
  ...DATA_POOL,
  ...ARCHITECT_POOL,
  ...IMPLEMENTER_POOL,
  ...DEFAULT_POOL,
]));

const GENERIC_WORDS = /^(agent|assistant|bot|specialist|worker|sub-?agent|task|unknown|orchestrator|oqr|implementer|researcher|architect|reviewer|builder|scout|tester|critic|synthesizer|analyst|generalist|expert|pro|guru|ninja|master|admin|system|user)$/i;
const PERSONA_CLAIMS = /\b(hacker|ninja|guru|wizard|genius|god|ceo|owner|official|support|expert|master|pro)\b/i;
const NAME_WORD = /^[A-Za-z][A-Za-z'-]*$/;
const MAX_WORDS = 2;
const MAX_NAME_LENGTH = 24;

function cleanName(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCaseWord(word: string): string {
  const lower = word.toLowerCase();
  const special: Record<string, string> = { 'o\'brien': 'O\'Brien', 'd\'arcy': 'D\'Arcy' };
  if (special[lower]) return special[lower];
  return lower
    .split('-')
    .map((part) => (part ? `${part[0].toUpperCase()}${part.slice(1)}` : part))
    .join('-');
}

export interface NameValidation {
  name?: string;
  normalized: boolean;
  reason?: string;
}

/**
 * Validate and normalize a proposed display name. A cleaned candidate is
 * accepted with `normalized: true` when it is only a whitespace/case/format fix.
 */
export function normalizeAgentDisplayName(
  raw: string | null | undefined,
  context: { role?: string | null; taskTitle?: string | null } = {},
): NameValidation {
  if (typeof raw !== 'string') return { normalized: false, reason: 'missing_proposal' };
  const cleaned = cleanName(raw);
  if (!cleaned) return { normalized: false, reason: 'empty_proposal' };
  const words = cleaned.split(' ');
  if (words.length > MAX_WORDS) return { normalized: false, reason: 'too_many_words' };
  if (!words.every((word) => NAME_WORD.test(word))) return { normalized: false, reason: 'malformed_characters' };
  if (cleaned.length < 2 || cleaned.length > MAX_NAME_LENGTH) return { normalized: false, reason: 'invalid_length' };
  if (words.every((word) => GENERIC_WORDS.test(word))) return { normalized: false, reason: 'generic_label' };
  if (words.some((word) => PERSONA_CLAIMS.test(word))) return { normalized: false, reason: 'inappropriate_persona' };
  if (/\d/.test(cleaned)) return { normalized: false, reason: 'identifier_not_name' };

  const normalizedName = words.map(titleCaseWord).join(' ');
  const role = cleanName(context.role ?? '').toLowerCase();
  const title = cleanName(context.taskTitle ?? '').toLowerCase();
  const candidate = normalizedName.toLowerCase();
  if ((role && candidate === role) || (title && candidate === title)) {
    return { normalized: false, reason: 'repeats_role_or_title' };
  }
  if (role && role.includes(candidate)) return { normalized: false, reason: 'repeats_role_or_title' };
  return {
    name: normalizedName,
    normalized: normalizedName !== raw.trim(),
  };
}

function seedHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function poolFor(role: string, taskTitle: string, taskDescription: string): readonly string[] {
  const haystack = `${role} ${taskTitle} ${taskDescription}`;
  const byRole = ROLE_POOLS.find((pool) => pool.test.test(role));
  if (byRole) return byRole.names;
  const byTask = ROLE_POOLS.find((pool) => pool.test.test(haystack));
  return byTask ? byTask.names : DEFAULT_POOL;
}

export interface AllocateNameArgs {
  role?: string | null;
  taskTitle: string;
  taskDescription?: string;
  taskId?: string;
  proposedName?: string | null;
  source: AgentNamingSource;
  now?: number;
}

export interface AllocatedAgentName {
  assignment: AgentNameAssignment;
}

/**
 * Run-scoped allocator. Names are unique case-insensitively within one run.
 * Fallback selection is deterministic for the same role/task/used-name state.
 */
export class AgentNameAllocator {
  private readonly used = new Set<string>();

  constructor(initialNames: Iterable<string> = []) {
    this.reserveMany(initialNames);
  }

  has(name: string): boolean {
    return this.used.has(name.trim().toLowerCase());
  }

  reserve(name: string): boolean {
    const cleaned = cleanName(name).toLowerCase();
    if (!cleaned || this.used.has(cleaned)) return false;
    this.used.add(cleaned);
    return true;
  }

  reserveMany(names: Iterable<string>): void {
    for (const name of names) this.reserve(name);
  }

  get usedNames(): string[] {
    return Array.from(this.used);
  }

  allocate(args: AllocateNameArgs): AllocatedAgentName {
    const assignedAt = args.now ?? Date.now();
    const role = args.role?.trim() || 'Specialist';
    const rawProposal = typeof args.proposedName === 'string' ? args.proposedName : undefined;
    const validation = normalizeAgentDisplayName(rawProposal, { role, taskTitle: args.taskTitle });
    let fallbackReason = validation.reason;
    let outcome: AgentNamingOutcome = 'fallback';
    let displayName: string | undefined;

    if (validation.name) {
      if (this.has(validation.name)) {
        fallbackReason = 'duplicate_name';
      } else {
        displayName = validation.name;
        outcome = validation.normalized ? 'normalized' : 'accepted';
        this.reserve(displayName);
      }
    }

    if (!displayName) {
      displayName = this.pickFallback(role, args.taskTitle, args.taskDescription ?? '', args.taskId ?? '');
      this.reserve(displayName);
      if (!fallbackReason) fallbackReason = 'fallback_selected';
    }

    return {
      assignment: {
        displayName,
        source: args.source,
        outcome,
        ...(rawProposal !== undefined ? { proposedName: rawProposal } : {}),
        ...(outcome === 'fallback' && fallbackReason ? { fallbackReason } : {}),
        assignedAt,
      },
    };
  }

  private pickFallback(role: string, taskTitle: string, taskDescription: string, taskId: string): string {
    const preferred = poolFor(role, taskTitle, taskDescription);
    const seed = seedHash(`${role}\n${taskTitle}\n${taskId}`);
    const candidates = [...preferred, ...ALL_NAMES];
    for (let offset = 0; offset < candidates.length; offset += 1) {
      const candidate = candidates[(seed + offset) % candidates.length];
      if (!this.has(candidate)) return candidate;
    }

    // A full pool is unlikely (dozens of names). Keep deterministic two-word
    // fallback names semantic rather than random identifiers.
    const secondary = ['Vale', 'Reed', 'Wren', 'Lark', 'Hale', 'Rook', 'Fen', 'Briar', 'Cove', 'Ash'];
    for (let i = 0; i < candidates.length; i += 1) {
      const first = candidates[(seed + i) % candidates.length];
      for (const second of secondary) {
        const candidate = `${first} ${second}`;
        if (!this.has(candidate)) return candidate;
      }
    }
    // Exhaustive guard; never return an empty name.
    let suffix = 2;
    while (this.has(`${candidates[0]} ${suffix}`)) suffix += 1;
    return `${candidates[0]} ${suffix}`;
  }
}

/** Deterministic fallback for old graphs/checkpoints with no identity metadata. */
export function fallbackDisplayName(args: {
  role?: string | null;
  taskTitle: string;
  taskDescription?: string;
  taskId?: string;
  used?: Iterable<string>;
}): string {
  const allocator = new AgentNameAllocator(args.used ?? []);
  return allocator.allocate({
    role: args.role,
    taskTitle: args.taskTitle,
    taskDescription: args.taskDescription ?? '',
    taskId: args.taskId ?? '',
    source: 'legacy',
  }).assignment.displayName;
}

/** True when a legacy stored name is just the old "Role: title" label. */
export function isLegacyGenericName(name: string | undefined, role?: string | null, title?: string | null): boolean {
  if (!name) return true;
  const cleaned = name.trim();
  if (!cleaned) return true;
  if (role && title && cleaned === `${role}: ${title}`) return true;
  if (role && cleaned === role) return true;
  if (title && cleaned === title) return true;
  return /^OQR Implementer$/i.test(cleaned);
}

export function buildAgentIdentity(args: {
  agentId: AgentId;
  node: { title: string; instruction: string; agentRole?: string | null; depth?: number };
  assignment: AgentNameAssignment;
  parentAgentId: AgentId | null;
  parentTaskId: TaskId | null;
  depth: number;
}): AgentIdentity {
  return {
    id: args.agentId,
    displayName: args.assignment.displayName,
    role: args.node.agentRole ?? 'Specialist',
    taskTitle: args.node.title,
    taskDescription: args.node.instruction,
    parentAgentId: args.parentAgentId,
    parentTaskId: args.parentTaskId,
    depth: args.depth,
    namingSource: args.assignment.source,
    namingOutcome: args.assignment.outcome,
    ...(args.assignment.proposedName !== undefined ? { proposedName: args.assignment.proposedName } : {}),
    ...(args.assignment.fallbackReason !== undefined ? { fallbackReason: args.assignment.fallbackReason } : {}),
    assignedAt: args.assignment.assignedAt,
  };
}
