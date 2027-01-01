/**
 * Gym layer — Pillar 1 (Prime-Agent) primitives.
 *
 * The agent loop is a Markov Decision Process, not an open-ended chat:
 *
 *   step(action) -> observation
 *
 * Four deterministic action kinds cover the tool surface — `bash`, `editor`,
 * `browser`, `evaluator`. `control` is deliberate and narrow: it records
 * harness/control-plane tools (memory, skill loading, spill reads) that are not
 * part of the scored action space, so a trajectory never silently drops a step.
 *
 * Everything here is data. No provider calls, no UI, no ambient state, which is
 * what makes a trajectory replayable and forkable.
 */

export type GymActionKind = 'bash' | 'editor' | 'browser' | 'evaluator' | 'control';

export type GymLanguage = 'shell' | 'python' | 'javascript' | 'typescript';

export type EditorOp = 'view' | 'create' | 'str_replace' | 'insert_at_line';

export interface BashAction {
  kind: 'bash';
  command: string;
  /** `shell` runs the command; other languages execute `command` as source. */
  language?: GymLanguage;
}

export interface EditorAction {
  kind: 'editor';
  op: EditorOp;
  path: string;
  content?: string;
  /** Exact text to replace for `str_replace`. */
  target?: string;
  replacement?: string;
  /** 1-indexed insertion point for `insert_at_line`. */
  line?: number;
  /** 1-indexed inclusive window for `view`. */
  viewRange?: readonly [number, number];
}

export interface BrowserAction {
  kind: 'browser';
  query: string;
}

export interface EvaluatorAction {
  kind: 'evaluator';
  /** Check name, e.g. `vitest`, `tsc`, `pytest`. */
  suite: string;
  command: string;
}

export interface ControlAction {
  kind: 'control';
  tool: string;
}

export type GymAction = BashAction | EditorAction | BrowserAction | EvaluatorAction | ControlAction;

export type ObservationStatus = 'ok' | 'error' | 'timeout' | 'refused';

/** The deterministic result of one action. Never contains a model claim. */
export interface GymObservation {
  /** Id of the action that produced it (the tool-call id where one exists). */
  actionId: string;
  kind: GymActionKind;
  status: ObservationStatus;
  /** Process exit code when one exists; `null` for non-process actions. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** One-line semantic summary used for compaction. */
  summary: string;
  changedFiles: string[];
  durationMs: number;
  at: number;
}

/** An immutable rollout node. `stateHash` chains it to its parent. */
export interface TrajectoryNode {
  id: string;
  parentId: string | null;
  /** 1-indexed position on this branch. */
  step: number;
  action: GymAction;
  observation: GymObservation;
  /** Content fingerprint of the whole prefix ending at this node. */
  stateHash: string;
  createdAt: number;
}

export interface Trajectory {
  /** Id of the branch these nodes live on. */
  branchId: string;
  nodes: readonly TrajectoryNode[];
  /** Set when this branch was forked from another rollout. */
  fork: { fromBranchId: string; atNodeId: string } | null;
}

/**
 * `off` — never gate.
 * `when-mutated` — require a passing verification once the workspace changed.
 * `always` — require one even when nothing was written.
 */
export type VerificationPolicy = 'off' | 'when-mutated' | 'always';

export interface VerificationResult {
  required: boolean;
  passed: boolean;
  issues: string[];
  /** Trajectory node that satisfied the gate, if any. */
  evidenceNodeId: string | null;
  checkedAt: number;
}

/** Per-run configuration handed to `runAgent`. */
export interface GymRunConfig {
  policy?: VerificationPolicy;
  /** How many times the loop may ask the model to verify. Default 1. */
  maxEvaluations?: number;
}

/** Host capabilities the environment needs to execute actions directly. */
export interface GymPorts {
  run(
    command: string,
    options?: { language?: GymLanguage; stdin?: string },
  ): Promise<{ stdout: string; stderr: string; exitCode: number; changedFiles?: string[] }>;
  readFile(path: string): Promise<string | undefined>;
  writeFile(path: string, content: string): Promise<void>;
  search(query: string): Promise<{ markdown: string }>;
  now?: () => number;
}
