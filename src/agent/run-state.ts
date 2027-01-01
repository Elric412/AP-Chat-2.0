/**
 * Deterministic run-state machine.
 *
 * States mirror the agent loop's lifecycle. Transitions are explicit and
 * rejected if not allowed, so a run cannot silently skip a phase.
 */

export type RunState =
  | "idle"
  | "receiving"
  | "preparing"
  | "requesting_model"
  | "streaming"
  | "dispatching_tools"
  | "waiting_tools"
  | "waiting_background"
  | "waiting_child"
  | "suspended"
  | "recovering"
  | "compacting"
  | "completed"
  | "failed"
  | "cancelled";

export const RUN_STATES: readonly RunState[] = [
  "idle",
  "receiving",
  "preparing",
  "requesting_model",
  "streaming",
  "dispatching_tools",
  "waiting_tools",
  "waiting_background",
  "waiting_child",
  "suspended",
  "recovering",
  "compacting",
  "completed",
  "failed",
  "cancelled",
];

const TERMINAL: ReadonlySet<RunState> = new Set(["completed", "failed", "cancelled"]);

export const ALLOWED_TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  idle: ["receiving", "cancelled"],
  receiving: ["preparing", "compacting", "cancelled"],
  preparing: ["requesting_model", "compacting", "failed", "cancelled"],
  requesting_model: ["streaming", "recovering", "failed", "cancelled"],
  streaming: ["dispatching_tools", "completed", "recovering", "failed", "cancelled"],
  dispatching_tools: ["waiting_tools", "waiting_background", "waiting_child", "streaming", "completed", "failed", "cancelled"],
  waiting_tools: ["streaming", "dispatching_tools", "recovering", "failed", "cancelled"],
  waiting_background: ["streaming", "recovering", "failed", "cancelled"],
  waiting_child: ["streaming", "recovering", "failed", "cancelled"],
  suspended: ["receiving", "recovering", "cancelled"],
  recovering: ["preparing", "requesting_model", "failed", "cancelled"],
  compacting: ["preparing", "requesting_model", "failed", "cancelled"],
  completed: [],
  failed: ["recovering"],
  cancelled: [],
};

export function isTerminal(state: RunState): boolean {
  return TERMINAL.has(state);
}

export function canTransition(from: RunState, to: RunState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class RunStateMachine {
  private state: RunState = "idle";
  private history: RunState[] = ["idle"];

  get current(): RunState {
    return this.state;
  }

  get trail(): readonly RunState[] {
    return this.history;
  }

  transition(to: RunState): RunState {
    if (!canTransition(this.state, to)) {
      throw new Error(`invalid run-state transition: ${this.state} -> ${to}`);
    }
    this.state = to;
    this.history.push(to);
    return this.state;
  }

  reset(): void {
    this.state = "idle";
    this.history = ["idle"];
  }
}