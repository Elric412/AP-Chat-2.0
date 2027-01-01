/**
 * Task Control Plane.
 *
 * A deterministic orchestration layer for Agent Mode: contracts in, a compiled
 * and validated plan out, dependency-aware scheduling, and a controller that
 * owns every state transition, the evidence behind it, and the final gate.
 *
 * It has no provider dependency and does no I/O, so a weak model's claims are
 * checked by the runtime rather than trusted.
 */

export * from './types';
export * from './complexity';
export * from './compiler';
export * from './scheduler';
export * from './controller';
export * from './plan-guard';
export * from './runtime-bridge';
export * from './persistence';
export * from './swarm-bridge';
