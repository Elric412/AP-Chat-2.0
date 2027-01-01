/**
 * Generated-code execution policy — deliberately closed.
 *
 * The brief's Phase 8 allows arbitrary generated code only behind a verified
 * isolation boundary. This build has none: PTC runs model-written JavaScript in
 * a worker with globals removed, which is a *containment* measure, not a
 * security boundary for hostile multi-tenant code. So the gate is implemented,
 * and it says no.
 *
 * A configuration flag must never be able to open it. That is why there is no
 * environment switch here: enabling this requires a code change that also names
 * the isolation mechanism, which is the review checkpoint.
 */

export type IsolationMechanism =
  | 'none'
  | 'worker'
  | 'wasm_wasi'
  | 'microvm'
  | 'gvisor';

export interface CodegenPolicy {
  enabled: false;
  isolation: IsolationMechanism;
  reason: string;
  /** What must exist before this gate can be opened. */
  requiredControls: readonly string[];
}

/**
 * Controls that must be demonstrably present before generated code runs.
 * Kept as data so the test suite can assert the gate is still closed and the
 * list has not been quietly shortened.
 */
export const REQUIRED_ISOLATION_CONTROLS: readonly string[] = [
  'separate isolation boundary (WASM/WASI, microVM or equivalent) — not a Node worker or subprocess',
  'no application database credentials in the execution environment',
  'no general environment secrets',
  'no unrestricted network egress',
  'no runtime package installation',
  'pinned dependency digests and a build manifest/SBOM',
  'immutable artifacts with versioning and rollback',
  'CPU, memory, wall-clock, filesystem and output limits',
  'process-tree termination',
  'explicit operator approval before enabling',
  'attack-suite tests covering escape, egress and resource exhaustion',
];

const CLOSED: CodegenPolicy = Object.freeze({
  enabled: false,
  isolation: 'none',
  reason:
    'No verified isolation boundary is implemented in this build. Model-generated code is not executed by the kernel; PTC worker confinement is not a security boundary.',
  requiredControls: REQUIRED_ISOLATION_CONTROLS,
});

export function codegenPolicy(): CodegenPolicy {
  return CLOSED;
}

/** The only place that could ever answer "yes". It answers no. */
export function authorizeGeneratedCode(_request: { capabilityId: string }): {
  allowed: false;
  reason: string;
} {
  return {
    allowed: false,
    reason:
      'Generated code execution is disabled until the isolation controls are implemented and verified; use a declarative composition instead.',
  };
}

/** Compositions are the supported alternative, so the refusal can point there. */
export function preferDeclarativeComposition(): string {
  return 'Compose existing capabilities (Typed Workflow DSL) instead of generating code.';
}
