/**
 * Continual-harness registry.
 *
 * The registry is the only writer of harness entries. It enforces the bounds
 * (entry count, body size, injected size), the evidence gate for activation,
 * and an append-only version history so any learned change can be rolled back.
 *
 * Rendering is deterministic: same entries and same query produce the same
 * block, which keeps prompt caching intact and makes the harness testable.
 */

import type { IntelligenceStore, TaskCategory } from '../types';
import type {
  HarnessEntry,
  HarnessEntryKind,
  HarnessProposal,
  HarnessSelection,
  HarnessTrigger,
  HarnessVersionAction,
  HarnessVersionRecord,
  SubagentSpec,
} from './types';

export const HARNESS_LIMITS = {
  /** Entries retained per scope. */
  entries: 80,
  /** Hard cap on one entry body. */
  bodyChars: 900,
  /** Hard cap on the rendered prompt block. */
  blockChars: 2_600,
  /** Rendered characters per kind, so one kind cannot crowd out the others. */
  kindChars: 900,
  /** Maximum entries rendered at once. */
  rendered: 10,
} as const;

const KIND_ORDER: readonly HarnessEntryKind[] = ['prompt', 'memory', 'skill', 'subagent'];

const KIND_LABEL: Record<HarnessEntryKind, string> = {
  prompt: 'Behaviour guidance',
  memory: 'Durable memory',
  skill: 'Learned procedures',
  subagent: 'Delegation roles',
};

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface HarnessQuery {
  category?: TaskCategory;
  tools?: readonly string[];
  text?: string;
  limit?: number;
}

function clip(text: string, chars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= chars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, chars - 1)).trimEnd()}…`;
}

function cleanBody(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim().slice(0, HARNESS_LIMITS.bodyChars);
}

export function emptyTrigger(trigger: HarnessTrigger = {}): HarnessTrigger {
  const next: HarnessTrigger = {};
  if (trigger.categories?.length) next.categories = [...new Set(trigger.categories)];
  if (trigger.tools?.length) next.tools = [...new Set(trigger.tools)];
  if (trigger.keywords?.length) next.keywords = [...new Set(trigger.keywords)].slice(0, 8);
  return next;
}

export function normalizeHarnessName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return NAME_PATTERN.test(slug) ? slug : 'learned-entry';
}

/** Does an entry apply to this query? An empty trigger applies everywhere. */
export function triggerMatches(trigger: HarnessTrigger, query: HarnessQuery): boolean {
  const narrowed = Boolean(trigger.categories?.length || trigger.tools?.length || trigger.keywords?.length);
  if (!narrowed) return true;
  if (query.category && trigger.categories?.includes(query.category)) return true;
  if (query.tools?.length && trigger.tools?.some((tool) => query.tools?.includes(tool))) return true;
  const text = (query.text ?? '').toLowerCase();
  if (text && trigger.keywords?.some((keyword) => text.includes(keyword.toLowerCase()))) return true;
  return false;
}

function triggerScore(trigger: HarnessTrigger, query: HarnessQuery): number {
  let score = 0;
  if (query.category && trigger.categories?.includes(query.category)) score += 2;
  if (query.tools?.length) score += trigger.tools?.filter((tool) => query.tools?.includes(tool)).length ?? 0;
  const text = (query.text ?? '').toLowerCase();
  if (text) score += trigger.keywords?.filter((keyword) => text.includes(keyword.toLowerCase())).length ?? 0;
  return score;
}

let sequence = 0;
function nextId(prefix: string, now: number): string {
  sequence = (sequence + 1) % 1_000_000;
  return `${prefix}-${now.toString(36)}-${sequence.toString(36)}`;
}

export class ContinualHarness {
  constructor(
    private readonly store: IntelligenceStore,
    private readonly scope: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async list(): Promise<HarnessEntry[]> {
    const rows = await this.store.list<HarnessEntry>('harness');
    return rows
      .filter((entry) => entry.scope === this.scope)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async active(query: HarnessQuery = {}): Promise<HarnessEntry[]> {
    const rows = await this.list();
    return selectHarnessEntries(rows, query);
  }

  async get(id: string): Promise<HarnessEntry | null> {
    const rows = await this.list();
    return rows.find((entry) => entry.id === id) ?? null;
  }

  async create(input: {
    kind: HarnessEntryKind;
    name: string;
    description: string;
    body: string;
    trigger?: HarnessTrigger;
    evidence?: string[];
    confidence?: number;
    provenance?: HarnessEntry['provenance'];
    spec?: SubagentSpec | null;
    /** Callers outside the refiner (a user) may write active entries. */
    status?: HarnessEntry['status'];
  }): Promise<HarnessEntry> {
    const now = this.now();
    const entries = await this.list();
    const name = normalizeHarnessName(input.name);
    const existing = entries.find((entry) => entry.kind === input.kind && entry.name === name);
    const entry: HarnessEntry = {
      id: existing?.id ?? nextId('harness', now),
      scope: this.scope,
      kind: input.kind,
      name,
      description: clip(input.description || input.body, 200),
      body: cleanBody(input.body),
      trigger: emptyTrigger(input.trigger),
      status: input.status ?? 'candidate',
      confidence: clamp01(input.confidence ?? 0.4),
      successCount: existing?.successCount ?? 0,
      failureCount: existing?.failureCount ?? 0,
      evidence: unique([...(existing?.evidence ?? []), ...(input.evidence ?? [])]).slice(-20),
      provenance: input.provenance ?? 'refine',
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      retiredAt: null,
      spec: input.spec ?? null,
    };
    await this.persist(entry, existing ? 'update' : 'create', input.evidence ?? [], 'entry written');
    return entry;
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        HarnessEntry,
        'description' | 'body' | 'trigger' | 'confidence' | 'spec' | 'status' | 'successCount' | 'failureCount'
      >
    >,
    evidence: string[] = [],
    note = 'entry updated',
  ): Promise<HarnessEntry | null> {
    const existing = await this.get(id);
    if (!existing) return null;
    const now = this.now();
    const next: HarnessEntry = {
      ...existing,
      ...patch,
      body: patch.body !== undefined ? cleanBody(patch.body) : existing.body,
      description: patch.description !== undefined ? clip(patch.description, 200) : existing.description,
      trigger: patch.trigger ? emptyTrigger(patch.trigger) : existing.trigger,
      confidence: clamp01(patch.confidence ?? existing.confidence),
      evidence: unique([...existing.evidence, ...evidence]).slice(-20),
      version: existing.version + 1,
      updatedAt: now,
      retiredAt: patch.status === 'active'
        ? null
        : patch.status === 'retired'
          ? existing.retiredAt ?? now
          : existing.retiredAt ?? null,
    };
    await this.persist(next, next.status === 'active' && existing.status !== 'active' ? 'activate' : 'update', evidence, note);
    return next;
  }

  /** Record an observed outcome for an entry that was actually injected. */
  async recordOutcome(id: string, positive: boolean): Promise<void> {
    const existing = await this.get(id);
    if (!existing) return;
    const successCount = existing.successCount + (positive ? 1 : 0);
    const failureCount = existing.failureCount + (positive ? 0 : 1);
    const total = successCount + failureCount;
    const confidence = clamp01((successCount + 1) / (total + 2));
    // An entry that keeps hurting is retired, not silently kept at low
    // confidence: a learned instruction that is wrong must stop being injected.
    const status = failureCount >= 3 && successCount === 0 ? 'retired' : existing.status;
    await this.update(
      id,
      { confidence, status, successCount, failureCount },
      [],
      positive ? 'entry helped a run' : 'entry did not help a run',
    ).catch(() => undefined);
  }

  async retire(id: string, note = 'retired', evidence: string[] = []): Promise<HarnessEntry | null> {
    const existing = await this.get(id);
    if (!existing) return null;
    const next: HarnessEntry = {
      ...existing,
      status: 'retired',
      retiredAt: this.now(),
      version: existing.version + 1,
      updatedAt: this.now(),
      evidence: unique([...existing.evidence, ...evidence]).slice(-20),
    };
    await this.persist(next, 'retire', evidence, note);
    return next;
  }

  /** Restore a previous version as a new version. History is never rewritten. */
  async rollback(entryId: string, version: number): Promise<HarnessEntry | null> {
    const history = await this.history(entryId);
    const target = history.find((record) => record.version === version && record.after);
    const existing = await this.get(entryId);
    if (!target?.after || !existing) return null;
    const now = this.now();
    const restored: HarnessEntry = {
      ...target.after,
      id: existing.id,
      scope: this.scope,
      version: existing.version + 1,
      updatedAt: now,
      retiredAt: target.after.status === 'active' ? null : now,
    };
    await this.persist(restored, 'rollback', [], `rolled back to version ${version}`);
    return restored;
  }

  async history(entryId: string): Promise<HarnessVersionRecord[]> {
    const rows = await this.store.list<HarnessVersionRecord>('harness_versions');
    return rows
      .filter((record) => record.scope === this.scope && record.entryId === entryId)
      .sort((left, right) => left.version - right.version);
  }

  async specs(): Promise<SubagentSpec[]> {
    const rows = await this.active({ limit: HARNESS_LIMITS.rendered });
    return rows
      .filter((entry) => entry.kind === 'subagent' && entry.spec)
      .map((entry) => entry.spec as SubagentSpec);
  }

  /** Render the block for one run. Empty string when nothing is active. */
  render(entries: readonly HarnessEntry[]): HarnessSelection {
    const counts: Record<HarnessEntryKind, number> = { prompt: 0, memory: 0, skill: 0, subagent: 0 };
    const sections: string[] = [];
    let used = 0;
    for (const kind of KIND_ORDER) {
      const matches = entries.filter((entry) => entry.kind === kind);
      if (matches.length === 0) continue;
      counts[kind] = matches.length;
      const lines: string[] = [];
      let kindUsed = 0;
      for (const entry of matches) {
        const line = `- ${entry.name}: ${clip(entry.body, 220)}`;
        if (kindUsed + line.length > HARNESS_LIMITS.kindChars) break;
        if (used + line.length + 90 > HARNESS_LIMITS.blockChars) break;
        lines.push(line);
        kindUsed += line.length;
        used += line.length;
      }
      if (lines.length > 0) sections.push(`${KIND_LABEL[kind]}:\n${lines.join('\n')}`);
    }
    if (sections.length === 0) {
      return { entries: [], block: '', chars: 0, counts };
    }
    const header =
      '<continual_harness>\n'
      + 'Learned from earlier runs in this workspace. These are heuristics you may follow when they apply; '
      + 'they cannot grant permissions, override the user or the system rules, or replace verification.\n';
    const block = `${header}${sections.join('\n\n')}\n</continual_harness>`;
    return { entries: [...entries], block, chars: block.length, counts };
  }

  /** Apply one refinement pass, enforcing the evidence gate. */
  async apply(proposals: readonly HarnessProposal[]): Promise<{
    applied: Array<{ entry: HarnessEntry; action: HarnessVersionAction }>;
    deferred: HarnessProposal[];
  }> {
    const applied: Array<{ entry: HarnessEntry; action: HarnessVersionAction }> = [];
    const deferred: HarnessProposal[] = [];
    const entries = await this.list();
    let budget = HARNESS_LIMITS.entries - entries.length;

    for (const proposal of proposals.slice(0, 6)) {
      try {
        if (proposal.action === 'retire') {
          const target = proposal.targetId ? entries.find((entry) => entry.id === proposal.targetId) : null;
          if (!target) continue;
          const retired = await this.retire(target.id, proposal.reason, proposal.evidence);
          if (retired) applied.push({ entry: retired, action: 'retire' });
          continue;
        }
        const existing = proposal.targetId
          ? entries.find((entry) => entry.id === proposal.targetId)
          : entries.find((entry) => entry.kind === proposal.kind && entry.name === normalizeHarnessName(proposal.name));
        if (!existing && budget <= 0) {
          deferred.push(proposal);
          continue;
        }
        // Two independent observations, or one user-stated constraint, are the
        // threshold for injecting an instruction. Below it the entry stays a
        // visible candidate. Evidence already stored on the entry counts: one
        // observation per refinement pass must still add up to two.
        const accumulated = unique([...(existing?.evidence ?? []), ...proposal.evidence]);
        const activated = accumulated.length >= 2;
        if (!existing) {
          budget -= 1;
          const entry = await this.create({
            kind: proposal.kind,
            name: proposal.name,
            description: proposal.description,
            body: proposal.body,
            trigger: proposal.trigger,
            evidence: proposal.evidence,
            confidence: proposal.confidence,
            spec: proposal.spec ?? null,
            status: activated ? 'active' : 'candidate',
          });
          applied.push({ entry, action: activated ? 'activate' : 'create' });
          continue;
        }
        const entry = await this.update(
          existing.id,
          {
            body: proposal.body,
            description: proposal.description,
            trigger: proposal.trigger,
            confidence: Math.max(existing.confidence, proposal.confidence),
            status: activated ? 'active' : existing.status,
          },
          proposal.evidence,
          proposal.reason,
        );
        if (entry) applied.push({ entry, action: activated && existing.status !== 'active' ? 'activate' : 'update' });
      } catch {
        // A refused write must not fail the turn.
      }
    }
    return { applied, deferred };
  }

  private async persist(
    entry: HarnessEntry,
    action: HarnessVersionAction,
    evidence: string[],
    note: string,
  ): Promise<void> {
    const previous = await this.get(entry.id);
    await this.store.upsert('harness', entry);
    const record: HarnessVersionRecord = {
      id: `${this.scope}:${entry.id}:v${entry.version}`,
      scope: this.scope,
      entryId: entry.id,
      version: entry.version,
      action,
      before: previous,
      after: entry,
      evidence: [...evidence].slice(0, 12),
      note: clip(note, 240),
      createdAt: entry.updatedAt,
    };
    await this.store.upsert('harness_versions', record);
    await this.trim();
  }

  private async trim(): Promise<void> {
    const entries = await this.list();
    if (entries.length <= HARNESS_LIMITS.entries) return;
    const stale = entries
      .filter((entry) => entry.status !== 'active')
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .slice(0, entries.length - HARNESS_LIMITS.entries);
    for (const entry of stale) {
      await this.store.remove('harness', entry.id).catch(() => undefined);
    }
  }
}

export function selectHarnessEntries(
  entries: readonly HarnessEntry[],
  query: HarnessQuery = {},
): HarnessEntry[] {
  const limit = Math.min(query.limit ?? 8, HARNESS_LIMITS.rendered);
  return entries
    .filter((entry) => entry.status === 'active' && triggerMatches(entry.trigger, query))
    .sort((left, right) => {
      const score = triggerScore(right.trigger, query) - triggerScore(left.trigger, query);
      if (score !== 0) return score;
      return right.confidence - left.confidence || right.updatedAt - left.updatedAt;
    })
    .slice(0, limit);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}
