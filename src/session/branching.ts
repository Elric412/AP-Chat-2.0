/**
 * Branch tree over session entries (P1 Workstream B).
 *
 * The message tree already stores parent links; this module is the read model
 * that makes a path explicit. A fork appends a child; it never rewrites or
 * removes the original path. Branch-scoped state (model, profile, context
 * checkpoint) is derived by walking the active path, so siblings cannot leak
 * one another's settings.
 *
 * Conversation branches and workspace isolation are separate fields. Two
 * conversation branches may share one mutable workspace; the isolation field
 * says so, and the workspace revision is part of the branch state.
 */

export type BranchEntryKind = 'root' | 'message' | 'checkpoint' | 'summary';

export interface BranchEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly at: number;
  readonly kind: BranchEntryKind;
  /** Checkpoint or summary this entry refers to, when applicable. */
  readonly refId?: string;
}

export interface WorkspaceBinding {
  readonly mode: 'shared' | 'isolated';
  readonly revision: string;
  /** Identifies the isolated worktree; absent for a shared workspace. */
  readonly worktreeId?: string;
}

export type BranchEvent =
  | { readonly type: 'branch/created'; readonly branchId: string; readonly name: string; readonly at: number }
  | { readonly type: 'branch/rename'; readonly branchId: string; readonly name: string }
  | { readonly type: 'branch/model'; readonly branchId: string; readonly modelId: string }
  | { readonly type: 'branch/profile'; readonly branchId: string; readonly profileId: string }
  | { readonly type: 'branch/bookmark'; readonly branchId: string; readonly label: string }
  | { readonly type: 'branch/workspace'; readonly branchId: string; readonly workspace: WorkspaceBinding };

export interface BranchInfo {
  readonly branchId: string;
  readonly name: string;
  readonly labels: readonly string[];
  readonly workspace: WorkspaceBinding;
  readonly modelId: string | null;
  readonly profileId: string | null;
  readonly checkpointId: string | null;
}

export interface ForkResult {
  readonly entries: readonly BranchEntry[];
  readonly leafId: string;
  readonly branchId: string;
  readonly sourceEntryId: string;
  readonly lineage: readonly string[];
  /** Historical tool results are history; a fork never re-runs them. */
  readonly replayedSideEffects: false;
}

export class BranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BranchError';
  }
}

export function pathToLeaf(entries: readonly BranchEntry[], leafId: string): BranchEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: BranchEntry[] = [];
  const seen = new Set<string>();
  let current = byId.get(leafId);
  if (!current) throw new BranchError(`Unknown session entry ${leafId}.`);
  while (current) {
    if (seen.has(current.id)) throw new BranchError(`Cycle in session tree at ${current.id}.`);
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
    if (current && !byId.has(current.id)) throw new BranchError(`Broken parent link at ${current.id}.`);
  }
  return path.reverse();
}

export function commonAncestor(entries: readonly BranchEntry[], a: string, b: string): string | null {
  const prefixA = new Set(pathToLeaf(entries, a).map((entry) => entry.id));
  const pathB = pathToLeaf(entries, b);
  for (let i = pathB.length - 1; i >= 0; i--) {
    if (prefixA.has(pathB[i].id)) return pathB[i].id;
  }
  return null;
}

export function isAncestor(entries: readonly BranchEntry[], ancestorId: string, descendantId: string): boolean {
  return pathToLeaf(entries, descendantId).some((entry) => entry.id === ancestorId);
}

/**
 * Append a new child at `fromEntryId` and return the new active leaf. The
 * original leaf keeps all of its descendants.
 */
export function forkAt(
  entries: readonly BranchEntry[],
  fromEntryId: string,
  input: { readonly newLeafId: string; readonly branchId: string; readonly at?: number; readonly kind?: BranchEntryKind },
): ForkResult {
  if (entries.some((entry) => entry.id === input.newLeafId)) {
    throw new BranchError(`Entry ${input.newLeafId} already exists.`);
  }
  const source = entries.find((entry) => entry.id === fromEntryId);
  if (!source) throw new BranchError(`Cannot fork from unknown entry ${fromEntryId}.`);
  const leaf: BranchEntry = {
    id: input.newLeafId,
    parentId: fromEntryId,
    at: input.at ?? Date.now(),
    kind: input.kind ?? 'message',
  };
  const lineage = pathToLeaf([...entries, leaf], leaf.id).map((entry) => entry.id);
  return {
    entries: [...entries, leaf],
    leafId: leaf.id,
    branchId: input.branchId,
    sourceEntryId: fromEntryId,
    lineage,
    replayedSideEffects: false,
  };
}

/** Deterministic sibling order: by time, then id. */
export function childrenOf(entries: readonly BranchEntry[], parentId: string | null): BranchEntry[] {
  return entries
    .filter((entry) => entry.parentId === parentId)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

export function deriveBranchInfo(
  events: readonly BranchEvent[],
  branchId: string,
  defaultWorkspace: WorkspaceBinding,
): BranchInfo {
  let name = 'Main';
  let workspace = defaultWorkspace;
  let modelId: string | null = null;
  let profileId: string | null = null;
  const labels: string[] = [];
  for (const event of events) {
    if (event.branchId !== branchId) continue;
    switch (event.type) {
      case 'branch/created':
        name = event.name;
        break;
      case 'branch/rename':
        name = event.name;
        break;
      case 'branch/model':
        modelId = event.modelId;
        break;
      case 'branch/profile':
        profileId = event.profileId;
        break;
      case 'branch/bookmark':
        if (!labels.includes(event.label)) labels.push(event.label);
        break;
      case 'branch/workspace':
        workspace = event.workspace;
        break;
    }
  }
  return {
    branchId,
    name,
    labels,
    workspace,
    modelId,
    profileId,
    checkpointId: null,
  };
}

export interface AbandonedBranchSummaryInput {
  readonly entries: readonly BranchEntry[];
  readonly fromLeafId: string;
  readonly toLeafId: string;
}

/**
 * A summary of the path that is being left. It is context for the new branch,
 * not state restored into it, and it is labelled generated.
 */
export function describeAbandonedPath(input: AbandonedBranchSummaryInput): {
  readonly sinceEntryId: string | null;
  readonly entryIds: readonly string[];
  readonly note: string;
} {
  const ancestor = commonAncestor(input.entries, input.fromLeafId, input.toLeafId);
  const path = pathToLeaf(input.entries, input.fromLeafId);
  const index = ancestor ? path.findIndex((entry) => entry.id === ancestor) : -1;
  const abandoned = path.slice(index + 1);
  return {
    sinceEntryId: ancestor,
    entryIds: abandoned.map((entry) => entry.id),
    note: abandoned.length === 0
      ? 'No work was left behind on this path.'
      : `${abandoned.length} entr${abandoned.length === 1 ? 'y' : 'ies'} left on the abandoned path. This is a generated summary for context only, not current state.`,
  };
}

/** Validate the branch-before-write rule for a shared mutable workspace. */
export function assertWorkspaceRevision(
  binding: WorkspaceBinding,
  expectedRevision: string,
  actualRevision: string,
): void {
  if (binding.mode === 'shared' && expectedRevision !== actualRevision) {
    throw new BranchError(
      `This branch expected workspace revision ${expectedRevision}, but the shared workspace is at ${actualRevision}. Reload the file or create an isolated workspace branch before writing.`,
    );
  }
}
